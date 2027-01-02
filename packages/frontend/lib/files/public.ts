import { getDocumentAsync, type DocumentPickerAsset } from 'expo-document-picker';
import type { ChannelMedia } from '@allo/shared-types';
import { type AccountClient, assertCurrent } from '../requests';
import { releaseLocal } from './transfer';

// Only the standard channel publisher uses public media. The conversation
// composer has no path to this uploader.
export async function pickPublic(avatar = false) {
  const answer = await getDocumentAsync({
    type: avatar ? 'image/*' : ['image/*', 'video/*'],
    base64: false,
    copyToCacheDirectory: true,
    multiple: !avatar,
  });
  if (answer.canceled) return [];
  return answer.assets;
}
export async function uploadPublic(
  account: AccountClient,
  asset: DocumentPickerAsset,
): Promise<ChannelMedia> {
  assertCurrent(account);
  const mime = asset.mimeType ?? '';
  const photo = mime.startsWith('image/');
  if (!photo && !mime.startsWith('video/')) throw new Error('unsupported_media');
  const source = asset.file ?? { uri: asset.uri, name: asset.name, type: mime, size: asset.size };
  const { file } = await account.oxyServices.assets.upload(source, { visibility: 'public' });
  assertCurrent(account);
  releaseLocal(asset.uri);
  const url = photo
    ? account.oxyServices.assets.renderUrl(file.id, 'w1280')
    : 'https://cloud.oxy.so/' + encodeURIComponent(file.id);
  return { kind: photo ? 'image' : 'video', mime: file.mime, url };
}
