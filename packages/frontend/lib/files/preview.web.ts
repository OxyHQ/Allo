import { matchesMedia, type Medium, type Preview } from './media';

export async function createPreview(
  format: Medium,
  data: Uint8Array<ArrayBuffer>,
): Promise<Preview> {
  if (!matchesMedia(format, data)) throw new Error('unsupported_media');
  const uri = URL.createObjectURL(new Blob([data], { type: format.mime }));
  return { uri, dispose: () => URL.revokeObjectURL(uri) };
}
