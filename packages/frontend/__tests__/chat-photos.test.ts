import { expect, it } from 'bun:test';
import type { Attachment } from '../lib/chat/record';
import { PhotoPool, photoPolicy, isPhoto, photoAspect, canPreviewPhoto } from '../lib/files/photos';

const file = (id: string): Attachment => ({
  id,
  key: '',
  chunk: 1024,
  size: 528,
  plain: 512,
  kind: 'image',
  mime: 'image/png',
  name: `${id}.png`,
  width: 1200,
  height: 800,
});

it('prefetches only small published raster photos and validates optional dimensions', () => {
  const item = file('a');
  expect(isPhoto({ ...item, mime: 'image/svg+xml' })).toBe(false);
  expect(isPhoto({ ...item, kind: 'file' })).toBe(false);
  expect(canPreviewPhoto({ ...item, plain: 0 })).toBe(false);
  expect(canPreviewPhoto({ ...item, plain: 9 * 1024 * 1024 })).toBe(false);
  expect(canPreviewPhoto({ ...item, id: '' })).toBe(false);
  expect(canPreviewPhoto(item)).toBe(true);
  expect(photoAspect(item)).toBe(1.5);
  expect(photoAspect({ ...item, height: 0 })).toBeUndefined();
  expect(photoAspect({ ...item, width: Infinity })).toBeUndefined();
});

it('joins in-flight loading, skips missing frames and releases each image on the last close', async () => {
  const opened: string[] = [],
    released: string[] = [];
  const pool = new PhotoPool(async (item) => {
    opened.push(item.id);
    return item.id === 'broken'
      ? undefined
      : { uri: item.id, dispose: () => released.push(item.id) };
  });
  const one = file('one'),
    two = file('two'),
    broken = file('broken');
  const first = pool.acquire(one),
    again = pool.acquire(one),
    second = pool.acquire(two),
    missing = pool.acquire(broken);
  await Promise.all([first.ready, again.ready, second.ready, missing.ready]);
  expect(opened).toEqual(['one', 'two', 'broken']);
  expect(pool.album(broken, [one, broken])).toBeUndefined();
  const viewer = pool.album(two, [one, broken, two]);
  expect(viewer?.index).toBe(1);
  expect(viewer?.images.map((row) => row.uri)).toEqual(['one', 'two']);
  first.release();
  first.release();
  again.release();
  second.release();
  missing.release();
  expect(released).toEqual([]);
  viewer?.release();
  expect(released).toEqual(['one', 'two']);
  pool.clear();
  expect(released).toHaveLength(2);
});

it('keeps equally named attachments in different messages isolated', async () => {
  let serial = 0;
  const pool = new PhotoPool(async () => ({ uri: String(++serial), dispose: () => {} }));
  const first = file('same');
  const second = { ...first, key: 'different' };
  const a = pool.acquire(first),
    b = pool.acquire(second);
  expect((await a.ready)?.uri).toBe('1');
  expect((await b.ready)?.uri).toBe('2');
  pool.clear();
});

it('limits parallel decryptions and disposes late openings after a session ends', async () => {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const released: string[] = [],
    loads: string[] = [],
    stillLive: boolean[] = [];
  const pool = new PhotoPool(async (item, live) => {
    loads.push(item.id);
    await gate;
    stillLive.push(live());
    return { uri: item.id, dispose: () => released.push(item.id) };
  });
  const a = pool.acquire(file('a')),
    b = pool.acquire(file('b')),
    c = pool.acquire(file('c'));
  expect(loads).toEqual(['a', 'b']);
  pool.clear();
  finish();
  expect(await Promise.all([a.ready, b.ready, c.ready])).toEqual([undefined, undefined, undefined]);
  expect(loads).toEqual(['a', 'b']);
  expect(released).toEqual(['a', 'b']);
  expect(stillLive).toEqual([false, false]);
});

it('does not keep a failed download in the next view', async () => {
  let attempts = 0;
  const pool = new PhotoPool(async () => {
    if (++attempts === 1) throw new Error('temporary failure');
    return { uri: 'private', dispose: () => {} };
  });
  const entry = file('one');
  const first = pool.acquire(entry);
  expect(await first.ready).toBeUndefined();
  // Another tile can still display its failure while the inspector retries.
  const retry = pool.acquire(entry);
  first.release();
  expect((await retry.ready)?.uri).toBe('private');
  retry.release();
});

it('reserves row size during visibility checks without opening a request or large image', () => {
  const source = file('photo');
  expect(photoPolicy(source)).toEqual({ reserve: false, automatic: false });
  expect(photoPolicy(source, false)).toEqual({ reserve: true, automatic: false });
  expect(photoPolicy(source, true)).toEqual({ reserve: true, automatic: true });
  expect(photoPolicy(source, undefined, true)).toEqual({ reserve: true, automatic: true });
  expect(photoPolicy({ ...source, plain: 9 * 1024 * 1024 }, true)).toEqual({
    reserve: false,
    automatic: false,
  });
});
