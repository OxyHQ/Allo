import type { DocumentPickerAsset } from 'expo-document-picker';
import type { Encoding } from './quality';
import { safeName } from './safe';
import { videoDimensions } from './video';

export function multipart(
  form: FormData,
  filename: string,
  data: Uint8Array<ArrayBuffer>,
  url: string,
  token: string,
) {
  form.append('file', new Blob([data], { type: 'application/octet-stream' }), filename);
  return fetch(url, {
    method: 'POST',
    body: form,
    headers: { authorization: 'Bearer ' + token },
    credentials: 'omit',
    redirect: 'error',
  });
}
export async function readLocal(uri: string, asset?: DocumentPickerAsset) {
  if (asset?.file) return new Uint8Array(await asset.file.arrayBuffer());
  if (!uri.startsWith('blob:') && !uri.startsWith('data:')) throw new Error('invalid_local_url');
  const bytes = await (await fetch(uri)).arrayBuffer();
  return new Uint8Array(bytes);
}
export function releaseLocal(uri: string) {
  if (uri.startsWith('blob:')) URL.revokeObjectURL(uri);
}
export async function saveLocal(data: Uint8Array<ArrayBuffer>, name: string) {
  const url = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
  try {
    const anchor = document.createElement('a');
    anchor.download = safeName(name);
    anchor.href = url;
    anchor.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}

export async function video(asset: DocumentPickerAsset, level: Encoding | null) {
  if (!asset.file || !level) return;
  const { Input, BlobSource, ALL_FORMATS, Output, Mp4OutputFormat, BufferTarget, Conversion } =
    await import('mediabunny');
  const input = new Input({ source: new BlobSource(asset.file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) return;
    const duration = await input.computeDuration();
    const dimensions = videoDimensions(
      await track.getDisplayWidth(),
      await track.getDisplayHeight(),
      asset.file.size,
      duration,
      level,
    );
    if (!dimensions) return;
    const target = new BufferTarget();
    const output = new Output({ format: new Mp4OutputFormat(), target });
    const conversion = await Conversion.init({
      input,
      output,
      video: { ...dimensions, codec: 'avc', bitrate: level.bitrate },
    });
    if (!conversion.isValid || conversion.discardedTracks.length) return;
    await conversion.execute();
    if (!target.buffer) return;
    return { ...dimensions, duration, mime: 'video/mp4', bytes: new Uint8Array(target.buffer) };
  } finally {
    input.dispose();
  }
}
