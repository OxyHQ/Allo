import { expect, it } from 'bun:test';
import { fileDetails, matchesMedia, mediaTime, medium, publicVideo } from '../lib/files/media';
import { createPreview } from '../lib/files/preview.web';
import { randomBytes } from '../lib/chat/random';

it('checks the actual media before decoding and rejects scripts and playlists', () => {
  for (const type of [
    'image/svg+xml',
    'video/x-mpegurl',
    'text/html',
    'application/pdf',
    '__proto__',
    'toString',
  ]) {
    expect(medium(type)).toBeNull();
  }
  for (const type of ['video/mp4', 'audio/mpeg', 'image/jpeg', 'image/avif']) {
    const format = medium(type);
    if (!format) throw new Error('missing_format');
    expect(
      matchesMedia(format, new TextEncoder().encode('#EXTM3U\nhttps://example.invalid/fetch')),
    ).toBe(false);
  }
  expect(medium('audio/webm;codecs=opus')?.kind).toBe('audio');
  expect(medium('audio/x-m4a')?.extension).toBe('m4a');
  expect(medium('image/PNG')?.extension).toBe('png');
  expect(publicVideo('https://cloud.oxy.so/media')).toBe(true);
  for (const url of [
    'https://cloud.oxy.so.attacker.invalid/file',
    'https://cloud.oxy.so@else.invalid',
    'http://cloud.oxy.so/media',
    'data:video/mp4,xx',
  ]) {
    expect(publicVideo(url)).toBe(false);
  }
});
it('builds a disposable local preview and releases its URL', async () => {
  const audio = medium('audio/wav');
  if (!audio) throw new Error('missing_format');
  const bytes = new Uint8Array(new TextEncoder().encode('RIFF0000WAVE'));
  const result = await createPreview(audio, bytes);
  try {
    expect(result.uri.startsWith('blob:')).toBe(true);
    expect((await fetch(result.uri)).headers.get('content-type')).toBe(audio.mime);
  } finally {
    result.dispose();
  }
  expect(await fetch(result.uri).catch(() => null)).toBeNull();
  await expect(createPreview(audio, new Uint8Array(12))).rejects.toThrow('unsupported_media');
  expect(mediaTime(179.9)).toBe('2:59');
  expect(mediaTime(Number.NaN)).toBe('0:00');
});
it('uses the host random API for app identifiers', () => {
  expect(randomBytes(12)).toHaveLength(12);
  expect(randomBytes(32)).toHaveLength(32);
});

it('uses the plain file size, actual video duration and bounded frame dimensions', () => {
  const movie = { plain: 317, size: 333, duration: 59.8, width: 720, height: 1280 };
  expect(fileDetails(movie, true)).toEqual({ sizeBytes: 317, clock: '1:00', aspectRatio: 9 / 16 });
  expect(fileDetails(movie, false).clock).toBeUndefined();
  expect(fileDetails({ ...movie, width: 2 }, true).aspectRatio).toBe(0.5);
  expect(fileDetails({ ...movie, height: 2 }, true).aspectRatio).toBe(2.4);
  for (const value of [0, -3, Infinity, NaN]) {
    expect(fileDetails({ plain: value, duration: value, width: value, height: 10 }, true)).toEqual({
      sizeBytes: undefined,
      clock: undefined,
      aspectRatio: undefined,
    });
  }
});
