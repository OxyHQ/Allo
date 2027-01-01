import type { Encoding } from './quality';

export function videoDimensions(
  width: number,
  height: number,
  size: number,
  duration: number,
  level: Encoding,
) {
  if (!(width > 0 && height > 0)) return;
  const scale = Math.min(1, level.video / Math.min(width, height));
  if (scale === 1 && duration > 0 && size > 0 && (size * 8) / duration <= level.bitrate * 1.2)
    return;
  const even = (n: number) => Math.max(2, Math.round((n * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
}
