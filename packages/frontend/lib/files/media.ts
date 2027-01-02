import type { Attachment } from '../chat/record';

/** The attachment metadata comes from another device. Accept a short list of
 * raster, audio and video formats and check the opened bytes before playback.
 * No SVG, HTML or network playlist is handed to a decoder. */
const formats = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
} as const;

type Mime = keyof typeof formats;
export type Medium = { mime: Mime; kind: 'image' | 'audio' | 'video'; extension: string };
export interface Preview {
  uri: string;
  dispose(): void;
}

export function medium(type: string): Medium | null {
  const raw = type.split(';', 1)[0].trim().toLowerCase();
  const mime = raw === 'audio/x-m4a' ? 'audio/mp4' : raw === 'audio/x-wav' ? 'audio/wav' : raw;
  if (!Object.hasOwn(formats, mime)) return null;
  const kind = mime.startsWith('audio/') ? 'audio' : mime.startsWith('image/') ? 'image' : 'video';
  return { mime: mime as Mime, extension: formats[mime as Mime], kind };
}

export function matchesMedia(file: Medium, data: Uint8Array) {
  const tag = (offset: number, text: string) =>
    Array.from(text).every((ch, index) => data[offset + index] === ch.charCodeAt(0));
  switch (file.mime) {
    case 'image/jpeg':
      return tag(0, '\xff\xd8\xff');
    case 'image/png':
      return tag(0, '\x89PNG\r\n\x1a\n');
    case 'image/webp':
      return tag(0, 'RIFF') && tag(8, 'WEBP');
    case 'image/gif':
      return tag(0, 'GIF87a') || tag(0, 'GIF89a');
    case 'image/avif':
      return tag(4, 'ftypavif') || tag(4, 'ftypavis');
    case 'audio/ogg':
      return tag(0, 'OggS');
    case 'audio/wav':
      return tag(0, 'RIFF') && tag(8, 'WAVE');
    case 'audio/mpeg':
      return tag(0, 'ID3') || (data[0] === 0xff && (data[1] & 0xe0) === 0xe0);
    case 'video/webm':
    case 'audio/webm':
      return tag(0, '\x1a\x45\xdf\xa3');
    case 'audio/mp4':
    case 'video/mp4':
    case 'video/quicktime':
      return tag(4, 'ftyp') && data.length >= 12;
  }
}

// Metadata is authored by another device. Use the original plaintext length,
// never the transport envelope. Keep malformed dimensions out of the layout.
export function fileDetails(
  file: Pick<Attachment, 'plain' | 'duration' | 'width' | 'height'>,
  playable: boolean,
) {
  const { plain, duration, width, height } = file;
  const ratio = width && height && width > 0 && height > 0 ? width / height : undefined;
  return {
    sizeBytes: Number.isSafeInteger(plain) && plain > 0 ? plain : undefined,
    clock:
      playable && duration && duration > 0 && Number.isSafeInteger(Math.round(duration))
        ? mediaTime(Math.round(duration))
        : undefined,
    aspectRatio: ratio && Number.isFinite(ratio) ? Math.max(0.5, Math.min(2.4, ratio)) : undefined,
  };
}

export function mediaTime(time: number) {
  const seconds = Number.isFinite(time) && time >= 0 ? Math.floor(time) : 0;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
export function publicVideo(url: string) {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port &&
      ['cloud.oxy.so', 'assets.oxy.so', 'api.oxy.so'].includes(parsed.hostname)
    );
  } catch {
    return false;
  }
}
