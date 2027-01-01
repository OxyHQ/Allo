import { File, Paths, Directory } from 'expo-file-system';
import { randomUUID } from 'expo-crypto';
import { shareAsync } from 'expo-sharing';
import { Video, getVideoMetaData } from 'react-native-compressor';
import type { DocumentPickerAsset } from 'expo-document-picker';
import type { Encoding } from './quality';
import { safeName } from './safe';
import { videoDimensions } from './video';

export async function multipart(
  form: FormData,
  filename: string,
  data: Uint8Array<ArrayBuffer>,
  url: string,
  token: string,
) {
  const dir = new Directory(Paths.cache, randomUUID());
  dir.create();
  try {
    const file = new File(dir, filename);
    await file.write(data);
    // React Native sends the local URI as a multipart file part.
    const native = form as FormData & {
      append(name: string, value: { uri: string; type: string; name: string }): void;
    };
    native.append('file', { uri: file.uri, name: filename, type: 'application/octet-stream' });
    return await fetch(url, {
      method: 'POST',
      body: form,
      headers: { authorization: 'Bearer ' + token },
      credentials: 'omit',
      redirect: 'error',
    });
  } finally {
    dir.delete();
  }
}
export function readLocal(uri: string, _asset?: DocumentPickerAsset) {
  return new File(uri).bytes();
}
export function releaseLocal(uri: string) {
  if (uri.startsWith(Paths.cache.uri)) {
    const file = new File(uri);
    if (file.exists) file.delete();
  }
}
export async function saveLocal(data: Uint8Array<ArrayBuffer>, name: string) {
  const dir = new Directory(Paths.cache, randomUUID());
  dir.create();
  try {
    const file = new File(dir, safeName(name));
    await file.write(data);
    await shareAsync(file.uri, { mimeType: 'application/octet-stream' });
  } finally {
    dir.delete();
  }
}
export async function video(asset: DocumentPickerAsset, level: Encoding | null) {
  if (!level) return;
  const { width, height, size, duration } = await getVideoMetaData(asset.uri);
  const dimensions = videoDimensions(width, height, size, duration, level);
  if (!dimensions) return;
  const uri = await Video.compress(asset.uri, {
    compressionMethod: 'manual',
    bitrate: level.bitrate,
    maxSize: Math.max(dimensions.width, dimensions.height),
    minimumFileSizeForCompress: 0,
  });
  if (uri === asset.uri) return;
  try {
    return { ...dimensions, duration, mime: 'video/mp4', bytes: await readLocal(uri) };
  } finally {
    releaseLocal(uri);
  }
}
