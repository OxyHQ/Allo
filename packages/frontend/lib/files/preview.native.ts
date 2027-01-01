import { Directory, File, Paths } from 'expo-file-system';
import { randomUUID } from 'expo-crypto';
import { matchesMedia, type Medium, type Preview } from './media';

// Android decoders need a local URI. Keep temporary bytes only in the private,
// disposable cache. Clean up both on close and after a previous process crash.
const folder = new Directory(Paths.cache, 'allo-inline-media');
function remove(file: File | Directory) {
  try {
    if (file.exists) file.delete();
  } catch {
    console.warn('Allo could not remove a temporary preview');
  }
}
remove(folder);

export async function createPreview(
  format: Medium,
  data: Uint8Array<ArrayBuffer>,
): Promise<Preview> {
  if (!matchesMedia(format, data)) throw new Error('unsupported_media');
  if (!folder.exists) folder.create({ idempotent: true });
  const file = new File(folder, `${randomUUID()}.${format.extension}`);
  try {
    await file.write(data);
    return { uri: file.uri, dispose: () => remove(file) };
  } catch (error) {
    remove(file);
    throw error;
  }
}
