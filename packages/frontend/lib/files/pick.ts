import { Image } from 'react-native';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import type { DocumentPickerAsset } from 'expo-document-picker';
import type { FileSource } from '../chat/files';
import { readLocal, releaseLocal, video } from './transfer';
import type { Encoding } from './quality';

async function encode(asset: DocumentPickerAsset, mime: string, level: Encoding | null) {
  if (mime.startsWith('video/')) return video(asset, level);
  if (!level || !/^image\/(jpeg|jpg|png|webp|heic|heif|avif)$/.test(mime)) return;
  const { width, height } = await Image.getSize(asset.uri);
  const scale = Math.min(1, level.side / Math.max(width, height));
  if (scale === 1 && asset.size && asset.size <= level.size) return;
  const context = ImageManipulator.manipulate(asset.uri);
  try {
    if (scale < 1)
      context.resize({ width: Math.round(scale * width), height: Math.round(scale * height) });
    const image = await context.renderAsync();
    try {
      const png = mime === 'image/png';
      const result = await image.saveAsync({
        format: png ? SaveFormat.PNG : SaveFormat.JPEG,
        compress: level.compress,
      });
      try {
        const bytes = await readLocal(result.uri);
        if (scale === 1 && asset.size && bytes.length >= asset.size) return;
        return {
          width: result.width,
          height: result.height,
          mime: png ? mime : 'image/jpeg',
          bytes,
        };
      } finally {
        releaseLocal(result.uri);
      }
    } finally {
      image.release();
    }
  } finally {
    context.release();
  }
}

export async function prepare(
  asset: DocumentPickerAsset,
  level: Encoding | null,
): Promise<FileSource> {
  const mime = asset.mimeType?.toLowerCase() ?? 'application/octet-stream';
  const name = asset.name;
  // Match the prior app's fallback when the OS lacks a codec for this media.
  const result = await encode(asset, mime, level).catch(() => undefined);
  if (result) {
    const extension =
      result.mime === 'image/jpeg' ? 'jpg' : result.mime === 'image/png' ? 'png' : 'mp4';
    return { ...result, name: name.replace(/\.[^.]+$/, '') + '.' + extension };
  }
  if ((asset.size ?? 0) > 104857600) throw new Error('file_too_large');
  return { name, mime, bytes: await readLocal(asset.uri, asset) };
}
