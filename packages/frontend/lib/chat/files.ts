import { fromByteArray, toByteArray } from 'base64-js';
import type { Engine } from './engine';
import type { Attachment } from './record';

const CHUNK = 1024 * 1024;
const MAX_BYTES = 100 * CHUNK;
const TAG = 16;
export interface FileSource {
  bytes: Uint8Array;
  name: string;
  mime: string;
  width?: number;
  height?: number;
  duration?: number;
}
function chunks(plain: number, chunk: number) {
  return Math.max(Math.ceil(plain / chunk), 1);
}

export function validFile(value: unknown): value is Attachment {
  if (!value || typeof value !== 'object') return false;
  const file = value as Attachment;
  return (
    typeof file.id === 'string' &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(file.id) &&
    typeof file.key === 'string' &&
    file.key.length === 44 &&
    Number.isInteger(file.chunk) &&
    file.chunk >= 1024 &&
    file.chunk <= 8 * CHUNK &&
    Number.isInteger(file.plain) &&
    file.plain >= 0 &&
    file.plain <= MAX_BYTES &&
    file.size === file.plain + TAG * chunks(file.plain, file.chunk) &&
    ['image', 'video', 'file'].includes(file.kind) &&
    typeof file.mime === 'string' &&
    file.mime.length <= 255 &&
    typeof file.name === 'string' &&
    file.name.length <= 255
  );
}

export async function sealFile(
  engine: Engine,
  file: FileSource,
  upload: (bytes: Uint8Array<ArrayBuffer>) => Promise<string>,
): Promise<Attachment> {
  const plain = file.bytes.length;
  if (plain > MAX_BYTES) throw new Error('file_too_large');
  const count = chunks(plain, CHUNK);
  const key = await engine.call<string>('fileKey');
  const ciphertext = new Uint8Array(plain + count * TAG);
  for (let index = 0; index < count; index++) {
    const plaintext = fromByteArray(file.bytes.subarray(index * CHUNK, (index + 1) * CHUNK));
    const data = await engine.call<string>('fileSeal', {
      key,
      index,
      last: index === count - 1,
      plaintext,
    });
    ciphertext.set(toByteArray(data), index * (CHUNK + TAG));
  }
  const id = await upload(ciphertext);
  const kind = file.mime.startsWith('image/')
    ? 'image'
    : file.mime.startsWith('video/')
      ? 'video'
      : 'file';
  return {
    id,
    key,
    chunk: CHUNK,
    size: ciphertext.length,
    plain,
    kind,
    mime: file.mime.slice(0, 255),
    name: file.name.slice(0, 255),
    width: file.width ?? 0,
    height: file.height ?? 0,
    duration: file.duration ?? 0,
    thumb: '',
    blurhash: '',
  };
}

export async function openFile(engine: Engine, file: Attachment, bytes: Uint8Array) {
  if (!validFile(file) || bytes.length !== file.size) throw new Error('invalid_file');
  const count = chunks(file.plain, file.chunk);
  const data = new Uint8Array(file.plain);
  const width = file.chunk + TAG;
  for (let index = 0; index < count; index++) {
    const ciphertext = fromByteArray(bytes.subarray(index * width, (index + 1) * width));
    const plain = await engine.call<string>('fileOpen', {
      key: file.key,
      index,
      last: index === count - 1,
      ciphertext,
    });
    data.set(toByteArray(plain), index * file.chunk);
  }
  return data;
}
