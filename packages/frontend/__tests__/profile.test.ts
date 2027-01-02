import { describe, expect, it } from 'bun:test';
import { conversation, type Message, type Attachment } from '../lib/chat/record';
import {
  profileFor,
  directRoom,
  groupsInCommon,
  otherMembers,
  profileHistory,
  visitProfile,
  sharedLinks,
  visibleTrail,
} from '../lib/chat/profile';

const sam = conversation('sam-chat', 'one', 'sam');
const club = { ...conversation('club', 'two', '', true), members: ['me', 'sam', 'lee'] };
const trip = { ...conversation('trip', 'three', '', true), members: ['me', 'sam'] };
const closed = { ...club, id: 'closed', request: true };
const feed = { ...club, id: 'news', channelId: 'world' };
const rooms = [club, closed, sam, feed, trip];
const image: Attachment = {
  id: 'photo',
  key: 'test',
  chunk: 1,
  size: 12,
  plain: 12,
  name: 'summer.png',
  mime: 'image/png',
  kind: 'image',
};
function message(id: string, at: number): Message {
  return { id, at, conversationId: sam.id, sender: 'sam', pending: false, text: '' };
}

describe('contact inspector', () => {
  it('follows group membership without inventing a direct conversation', () => {
    expect(otherMembers(club, 'me')).toEqual(['sam', 'lee']);
    expect(directRoom(rooms, 'sam')).toBe(sam);
    expect(directRoom(rooms, 'lee')).toBeUndefined();
    expect(groupsInCommon(rooms, 'sam')).toEqual([club, trip]);
    expect(groupsInCommon(rooms, 'lee')).toEqual([club]);
  });
  it('unwinds a cycle and stops at the last valid relation when a roster changes', () => {
    const path = [profileFor(club), profileFor(sam), profileFor(trip)];
    expect(visibleTrail(rooms, club, path)).toBe(path);
    expect(visitProfile(path, profileFor(sam))).toEqual(path.slice(0, 2));
    expect(visitProfile(path, profileFor(club))).toEqual(path.slice(0, 1));
    expect(visitProfile([profileFor(club)], { kind: 'person', id: club.id })).toHaveLength(2);
    expect(visibleTrail([club, sam], club, path)).toEqual(path.slice(0, 2));
    expect(visibleTrail([{ ...club, members: ['me'] }, sam, trip], club, path)).toEqual(
      path.slice(0, 1),
    );
    expect(visibleTrail(rooms, { ...club, request: true }, path)).toEqual(path.slice(0, 1));
    expect(visibleTrail([], club, path)).toEqual(path.slice(0, 1));
  });
  it('scopes files and links to delivered events in the selected conversation', () => {
    const file = { ...image, id: 'file', kind: 'file', name: 'table.pdf', mime: 'application/pdf' };
    const blocked = {
      ...message('private', 8),
      text: 'https://private.invalid/',
      attachment: image,
    };
    const data: Message[] = [
      { ...message('old', 1), attachment: image, text: 'https://list.invalid/older' },
      {
        ...message('copy', 2),
        attachment: file,
        text: '> https://quote.invalid/\n\nhttps://list.invalid/new',
      },
      {
        ...message('new', 3),
        attachment: { ...image, id: 'cover' },
        text: 'https://list.invalid/new',
      },
      {
        ...message('unsupported', 4),
        attachment: { ...image, id: 'other', mime: 'image/svg+xml' },
      },
      { ...blocked, pending: true },
      { ...blocked, id: 'sending:42' },
      { ...blocked, conversationId: club.id },
    ];
    const result = profileHistory(sam, data);
    expect(result.photos.map((p) => p.event)).toEqual(['new', 'old']);
    expect(result.files.map((p) => p.event)).toEqual(['unsupported', 'copy']);
    expect(result.links.map(({ url, event }) => [url.href, event])).toEqual([
      ['https://list.invalid/new', 'new'],
      ['https://list.invalid/older', 'old'],
    ]);
    for (const unavailable of [
      undefined,
      { ...sam, request: true },
      { ...sam, channelId: 'feed' },
    ]) {
      expect(profileHistory(unavailable, data)).toEqual({ photos: [], files: [], links: [] });
    }
    expect(data[0].id).toBe('old');
  });
  it('extracts only explicit web destinations with matching hosts and no credentials', () => {
    const links = sharedLinks([
      {
        event: 'first',
        text: [
          'https://EXAMPLE.invalid/doc_(first)?p=1#top,',
          '(http://guide.invalid/start).',
          'mailto:x@example.invalid ftp://bad.invalid https://user:pass@hidden.invalid',
          'javascript:alert(1) https://bad.invalid\\@spoof.invalid https:////bad.invalid https://',
          'https://example.invalid/doc_(first)?p=1#top',
        ].join(' '),
      },
    ]);
    expect(links.map((x) => x.url.href)).toEqual([
      'https://example.invalid/doc_(first)?p=1#top',
      'http://guide.invalid/start',
    ]);
  });
});
