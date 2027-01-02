import { CryptoDigestAlgorithm, digest } from 'expo-crypto';
import { type AccountClient, accountRequest, assertCurrent } from '../requests';
import { validId } from '../links';
import type { Attachment } from '../chat/record';
import { validFile } from '../chat/files';
import { multipart } from './transfer';

const filename = 'attachment.bin';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
interface FileIdentity {
  id: string;
}
interface Session {
  uploadId?: string;
  status: string;
  file?: FileIdentity;
  partSize: number;
  partCount: number;
  parts?: { partNumber: number; url: string }[];
  uploadedParts?: { partNumber: number }[];
}
async function largeUpload(account: AccountClient, bytes: Uint8Array<ArrayBuffer>) {
  const hash = await digest(CryptoDigestAlgorithm.SHA256, bytes);
  const sha256 = Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('');
  async function session(path: string, body?: unknown, method: 'GET' | 'POST' = 'POST') {
    const result = await accountRequest<Session | { data: Session }>(
      account,
      '/assets/uploads' + path,
      method,
      body,
      account.oxyServices.baseURL,
    );
    return 'data' in result ? result.data : result;
  }
  const opened = await session('', {
    filename,
    sha256,
    size: bytes.length,
    mime: 'application/octet-stream',
    visibility: 'private',
    encrypted: true,
    app: account.clientId,
  });
  if (!opened.uploadId) return opened.file;
  const path = '/' + encodeURIComponent(opened.uploadId);
  const size = opened.partSize;
  if (!(size > 0) || opened.partCount !== Math.ceil(bytes.length / size))
    throw new Error('invalid_session');
  const done = new Set(opened.uploadedParts?.map((part) => part.partNumber));
  const targets = new Map(opened.parts?.map((part) => [part.partNumber, part.url]));
  for (let number = 1; number <= opened.partCount; number++) {
    if (done.has(number)) continue;
    const data = bytes.subarray((number - 1) * size, number * size);
    for (let attempt = 0; attempt < 3; attempt++) {
      assertCurrent(account);
      if (!targets.has(number)) {
        const fresh = await session(path + '/parts', { partNumbers: [number] });
        for (const part of fresh.parts ?? []) targets.set(part.partNumber, part.url);
      }
      const url = targets.get(number);
      if (!url?.startsWith('https://')) throw new Error('invalid_upload_url');
      try {
        const response = await fetch(url, {
          method: 'PUT',
          body: data,
          credentials: 'omit',
          redirect: 'error',
        });
        if (!response.ok) throw new Error('part_failed');
        break;
      } catch (error) {
        if (attempt === 2) throw error;
        targets.delete(number);
        await sleep(500 * 2 ** attempt);
      }
    }
  }
  let status = await session(path + '/complete');
  for (let n = 0; n < 120 && ['verifying', 'uploading'].includes(status.status); n++) {
    await sleep(2000);
    status = await session(path, undefined, 'GET');
  }
  if (status.status !== 'completed') throw new Error('upload_failed');
  return status.file;
}
export async function sendEncrypted(account: AccountClient, bytes: Uint8Array<ArrayBuffer>) {
  const token = assertCurrent(account);
  let file: FileIdentity | undefined;
  if (bytes.length > 94_371_840) {
    file = await largeUpload(account, bytes);
  } else {
    const form = new FormData();
    form.append('visibility', 'private');
    form.append('encrypted', 'true');
    form.append('app', account.clientId);
    const response = await multipart(
      form,
      filename,
      bytes,
      account.oxyServices.baseURL + '/assets/upload',
      token,
    );
    if (!response.ok) throw new Error('upload_failed');
    type Result = { file?: FileIdentity; files?: FileIdentity[] };
    const raw = (await response.json()) as Result | { data: Result };
    const result = 'data' in raw ? raw.data : raw;
    file = result.file ?? result.files?.[0];
  }
  assertCurrent(account);
  if (!file || !validId(file.id)) throw new Error('missing_file');
  return file.id;
}

export async function downloadEncrypted(account: AccountClient, file: Attachment) {
  if (!validFile(file)) throw new Error('invalid_file');
  const answer = await accountRequest<{ data?: { url: string }; url?: string }>(
    account,
    '/assets/' + encodeURIComponent(file.id) + '/url',
    'GET',
    undefined,
    account.oxyServices.baseURL,
  );
  const url = answer.data?.url ?? answer.url;
  if (!url?.startsWith('https://')) throw new Error('missing_file');
  const response = await fetch(url, { credentials: 'omit', redirect: 'error' });
  if (!response.ok || Number(response.headers.get('content-length')) > file.size)
    throw new Error('missing_file');
  const data = await response.arrayBuffer();
  assertCurrent(account);
  if (data.byteLength !== file.size) throw new Error('invalid_file');
  return new Uint8Array(data);
}
