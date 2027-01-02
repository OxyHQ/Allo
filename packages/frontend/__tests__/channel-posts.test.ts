import { describe, expect, it } from 'bun:test';
import type { Channel, ChannelMedia, ChannelPost } from '@allo/shared-types';
import {
  channelAddress,
  channelMedia,
  channelReaction,
  channelPostLookup,
  channelTurns,
} from '../lib/channelPosts';
import { threadClock } from '../lib/chat/timeline';

const clock = threadClock('en-US', 'Today', 'Yesterday');
const start = new Date(2026, 2, 1, 12).getTime();
const channel: Channel = {
  id: 'channel-fixture',
  kind: 'standard',
  state: 'live',
  name: 'Test',
  description: '',
  ownerAccountId: 'author-fixture',
  avatarUrl: null,
  createdAt: new Date(start).toISOString(),
  lastPostAt: null,
  url: null,
  handle: 'sample',
  followerCount: 5,
};
const post = (minute: number, props: Partial<ChannelPost> = {}): ChannelPost => ({
  id: `channel-post-${minute}`,
  channelId: channel.id,
  state: 'live',
  text: `Post ${minute}`,
  media: [],
  publishedAt: new Date(start + 60_000 * minute).toISOString(),
  editedAt: null,
  reactions: [],
  myReaction: null,
  url: null,
  ...props,
});
const turns = (
  pages: ChannelPost[],
  focus?: ChannelPost,
  updates = new Map<string, ChannelPost | null>(),
) => channelTurns(channel.id, pages, focus, updates, clock);

describe('The channel transcript', () => {
  it('joins an out-of-page notification and renders each live post once in chat order', () => {
    const focused = post(1);
    const feed = [post(70), post(3), post(2)];
    const result = turns(feed, focused);
    expect(result.map((entry) => entry.post)).toEqual([...feed, focused]);
    expect(result.map(({ position }) => position)).toEqual(['single', 'last', 'middle', 'first']);
    expect(result.filter(({ stamp }) => stamp).map(({ post }) => post.id)).toEqual([
      post(70).id,
      focused.id,
    ]);
    const updated = post(1, { text: 'Updated' });
    expect(turns([...feed, post(2), updated], focused).map((entry) => entry.post)).toEqual([
      ...feed,
      updated,
    ]);
  });
  it('never imports a foreign channel, a retired post or a path into the transcript', () => {
    expect(
      turns(
        [
          post(1, { channelId: 'different' }),
          post(2, { state: 'deleted' }),
          post(3, { id: '../escape' }),
        ],
        post(4, { channelId: 'another' }),
      ),
    ).toEqual([]);
    expect(turns([], post(3, { state: 'deleted' }))).toEqual([]);
  });
  it('keeps the response to a change on an older page and does not resurrect deleted posts', () => {
    const old = post(0);
    const edit = post(1, { text: 'Changed' });
    const publish = post(4);
    const revisions = new Map<string, ChannelPost | null>([
      [edit.id, edit],
      [old.id, null],
      [publish.id, publish],
    ]);
    expect(turns([post(3), post(1), old], old, revisions).map(({ post }) => post)).toEqual([
      publish,
      post(3),
      edit,
    ]);
  });
  it('adds, replaces and removes the current account’s reaction without posting a second one', () => {
    expect(channelReaction(post(0), '❤️')).toEqual({ method: 'PUT', body: { emoji: '❤️' } });
    const voted = post(0, {
      myReaction: '❤️',
      reactions: [
        { emoji: '❤️', count: 2 },
        { emoji: '👍', count: 5 },
        { emoji: '😂', count: 0 },
      ],
    });
    expect(channelReaction(voted, '👍')).toEqual({ method: 'PUT', body: { emoji: '👍' } });
    expect(channelReaction(voted, '❤️')).toEqual({ method: 'DELETE', body: undefined });
    expect(turns([voted])[0].reactions).toEqual([
      { emoji: '👍', count: 5, mine: false },
      { emoji: '❤️', count: 2, mine: true },
    ]);
    expect(voted.reactions[0].emoji).toBe('❤️');
  });
});

describe('Public channel links and albums', () => {
  const photo: ChannelMedia = {
    kind: 'image',
    url: 'https://example.test/image.jpg',
    mime: 'image/jpeg',
    alt: 'First',
    width: 400,
    height: 600,
  };
  const clip: ChannelMedia = {
    kind: 'video',
    url: 'https://example.test/video.mp4',
    mime: 'video/mp4',
  };
  const album = post(1, {
    media: [clip, photo, clip, { ...photo, alt: 'Second', width: undefined }],
  });
  it('uses canonical routes for the whole channel and an individual post', () => {
    expect(channelAddress(channel)).toBe('https://allo.you/ch/sample');
    expect(channelAddress(channel, { ...album, url: 'https://example.test/other' })).toBe(
      'https://allo.you/ch/sample/channel-post-1',
    );
    expect(channelAddress(channel, post(1, { id: '../invalid' }))).toBeNull();
    expect(channelAddress(channel, post(1, { channelId: 'other' }))).toBeNull();
    expect(channelAddress(channel, post(1, { state: 'deleted' }))).toBeNull();
  });
  it('opens the tapped image in a mixed post with repeated files and alt text', () => {
    const { photos, entries } = channelMedia(channel, album);
    expect(new Set(entries.map(({ key }) => key)).size).toBe(4);
    expect(entries[1].photoIndex).toBe(0);
    expect(entries[3].photoIndex).toBe(1);
    expect(photos.map(({ alt }) => alt)).toEqual(['First', 'Second']);
    expect(photos.map(({ aspectRatio }) => aspectRatio)).toEqual([2 / 3, 1]);
    expect(photos.every(({ shareUrl }) => shareUrl === channelAddress(channel, album))).toBe(true);
  });
  it('never resolves a private or retired channel into a share or remote media', () => {
    for (const inaccessible of [
      { ...channel, kind: 'private' as const },
      { ...channel, state: 'deleted' as const },
    ]) {
      expect(channelAddress(inaccessible)).toBeNull();
      expect(channelAddress(inaccessible, album)).toBeNull();
      expect(channelMedia(inaccessible, album)).toEqual({ entries: [], photos: [] });
    }
  });
  it('fetches an individual post only for an unresolved public link', () => {
    const target = post(8);
    const id = target.id;
    const pending = new Map<string, ChannelPost | null>();
    expect(channelPostLookup(channel, id, [post(12)], pending)).toBe(id);
    expect(channelPostLookup(channel, id, [target], pending)).toBeUndefined();
    expect(channelPostLookup(channel, undefined, [], pending)).toBeUndefined();
    expect(channelPostLookup(channel, '../wrong', [], pending)).toBeUndefined();
    expect(channelPostLookup(channel, id, [], new Map([[id, null]]))).toBeUndefined();
    expect(channelPostLookup(channel, id, [], new Map([[id, target]]))).toBeUndefined();
    expect(channelPostLookup({ ...channel, kind: 'private' }, id, [], pending)).toBeUndefined();
    expect(channelPostLookup({ ...channel, state: 'deleted' }, id, [], pending)).toBeUndefined();
  });
});
