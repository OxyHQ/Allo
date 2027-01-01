import { accountRequest } from '../requests';
import { oxyServices } from '../oxy';

export type Quality = 'standard' | 'hd' | 'original';
export interface Encoding {
  side: number;
  size: number;
  compress: number;
  video: number;
  bitrate: number;
}
export function encoding(quality: Quality, plus: boolean): Encoding | null {
  if (quality === 'original' && plus) return null;
  return quality === 'standard'
    ? { side: 1280, size: 1048576, compress: 0.8, video: 720, bitrate: 2_000_000 }
    : { side: 2560, size: 4194304, compress: 0.88, video: 1080, bitrate: 6_000_000 };
}

export async function entitled(account: string) {
  const answer = await accountRequest<{ data: { accountId: string; hasPlus: boolean } }>(
    account,
    '/api/plus',
  );
  return answer.data?.accountId === account && answer.data.hasPlus === true;
}
export function assertCurrent(account: string) {
  if (!account || oxyServices.session.userId !== account || !oxyServices.session.accessToken)
    throw new Error('signed_out');
  return oxyServices.session.accessToken;
}
export async function readQuality(account: string) {
  assertCurrent(account);
  const quality = await oxyServices.appData.get<string>('allo', 'upload-quality');
  assertCurrent(account);
  return quality === 'standard' || quality === 'original' ? quality : 'hd';
}
export async function writeQuality(account: string, quality: Quality) {
  assertCurrent(account);
  await oxyServices.appData.set('allo', 'upload-quality', quality);
}
