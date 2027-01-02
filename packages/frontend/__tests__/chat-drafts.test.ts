import { expect, it } from 'bun:test';
import { Drafts, attachmentLimit, type PendingAttachment } from '../lib/chat/drafts';
import { rememberEmoji } from '../lib/chat/emoji';
import { conversation } from '../lib/chat/record';
import {
  groupTitle,
  editFolders,
  inboxSections,
  previewRoom,
  readFolders,
} from '../lib/chat/mailbox';

const asset = (id: string): PendingAttachment => ({
  id,
  name: id,
  asset: { uri: `blob:${id}`, name: id, lastModified: 0 },
});

it('preserves words, a reply and local picks across chats but never another account', () => {
  const released: string[] = [];
  const first = new Drafts((uri) => released.push(uri)),
    second = new Drafts((uri) => released.push(uri));
  const draft = first.for('team');
  draft.edit({ text: 'unfinished', quote: 'excerpt' });
  draft.add([asset('one'), asset('two')]);
  first.for('other').start('another chat');
  draft.start('from a link');
  draft.start('from a link');
  expect(draft.append('forwarded')).toBe(true);
  expect(first.for('team').snapshot()).toMatchObject({
    text: 'unfinished\nfrom a link\n\nforwarded',
    quote: 'excerpt',
  });
  expect(second.for('team').composing).toBe(false);
  draft.remove('one');
  expect(released).toEqual(['blob:one']);
  first.delete('team');
  expect(first.composing('team')).toBe(false);
  expect(released).toEqual(['blob:one', 'blob:two']);
  expect(first.for('other').snapshot().text).toBe('another chat');
  draft.edit({ text: 'stale' });
  expect(draft.add([asset('late')])).toBe(false);
  expect(released).toEqual(['blob:one', 'blob:two', 'blob:late']);
  expect(draft.snapshot().text).toBe('');
});

it('clears the caption after the first acknowledgement, and retries only remaining files', async () => {
  const released: string[] = [];
  const draft = new Drafts((uri) => released.push(uri)).for('room');
  draft.edit({ text: 'caption', quote: 'question' });
  draft.add([asset('one'), asset('two')]);
  const delivered: string[][] = [];
  const text = async () => {
    throw new Error('unexpected text-only delivery');
  };
  await expect(
    draft.send(text, async (item, caption) => {
      expect(draft.snapshot().sending).toBe(true);
      expect(draft.snapshot().batchSize).toBe(2);
      expect(draft.snapshot().items[0].id).toBe(item.id);
      if (item.id === 'two') throw new Error('offline');
      delivered.push([item.id, caption]);
    }),
  ).rejects.toThrow('offline');
  expect(draft.snapshot().batchSize).toBeUndefined();
  expect(draft.snapshot()).toEqual({ text: '', quote: '', items: [asset('two')], sending: false });
  expect(released).toEqual(['blob:one']);
  expect(
    await draft.send(text, async (item, caption) => {
      delivered.push([item.id, caption]);
    }),
  ).toBe(true);
  expect(delivered).toEqual([
    ['one', '> question\n\ncaption'],
    ['two', ''],
  ]);
  expect(released).toEqual(['blob:one', 'blob:two']);
  expect(draft.composing).toBe(false);
});

it('guards double submission, cancelled pickers and stale completion after logout', async () => {
  const released: string[] = [];
  const store = new Drafts((uri) => released.push(uri));
  const draft = store.for('room');
  draft.edit({ text: 'private' });
  draft.add([asset('a'), asset('b')]);
  let complete!: () => void;
  const pending = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const uploaded: string[] = [];
  const attempt = () =>
    draft.send(
      async () => {},
      async (file) => {
        uploaded.push(file.id);
        await pending;
      },
    );
  const first = attempt();
  expect(await attempt()).toBe(false);
  expect(draft.add([asset('late')])).toBe(false);
  expect(draft.append('another selection')).toBe(false);
  store.clear();
  complete();
  expect(await first).toBe(false);
  expect(uploaded).toEqual(['a']);
  expect(released).toEqual(['blob:late', 'blob:a', 'blob:b']);
  expect(store.for('room').composing).toBe(false);
});

it('rejects over-limit picks without dropping an existing file and keeps failed text', async () => {
  const released: string[] = [];
  const draft = new Drafts((uri) => released.push(uri)).for('room');
  draft.add([asset('one')]);
  expect(draft.add(Array.from({ length: attachmentLimit }, (_, n) => asset(String(n))))).toBe(
    false,
  );
  expect(draft.snapshot().items).toEqual([asset('one')]);
  expect(released).toHaveLength(attachmentLimit);
  draft.remove('one');
  draft.edit({ text: 'try again', quote: 'first' });
  await expect(
    draft.send(
      async () => {
        throw new Error('offline');
      },
      async () => {},
    ),
  ).rejects.toThrow();
  expect(draft.snapshot()).toMatchObject({ text: 'try again', quote: 'first', sending: false });
});

it('does not reveal unread, archived or requested chats on a wide root', () => {
  const rooms = ['request', 'channel', 'archived', 'unread', 'visible', 'other'].map((id) =>
    conversation(id, 'group', id),
  );
  rooms[0].request = true;
  rooms[1].channelId = 'channel';
  rooms[3].unread = 2;
  const folders = readFolders(
    JSON.stringify({ archived: ['archived'], pinned: ['other', 'visible'] }),
  );
  expect(previewRoom(rooms, folders, undefined, () => false)?.id).toBe('visible');
  const reordered = [rooms[5], ...rooms.slice(0, 5)];
  expect(previewRoom(reordered, folders, 'visible', () => false)?.id).toBe('visible');
  rooms[4].unread = 1;
  expect(previewRoom(reordered, folders, 'visible', () => false)).toBeUndefined();
  expect(previewRoom(reordered, folders, 'visible', (id) => id === 'visible')?.id).toBe('visible');
  expect(previewRoom(reordered, folders, 'request', () => true)).toBeUndefined();
  expect(previewRoom(reordered, folders, 'archived', () => true)).toBeUndefined();
  const visible = rooms.slice(3);
  expect(inboxSections(visible, folders, 'all', '')).toEqual({
    favorites: [rooms[5], rooms[4]],
    rows: [rooms[3]],
  });
  expect(inboxSections(visible, folders, 'all', 'x').rows).toEqual(visible);
  expect(inboxSections(visible, folders, 'unread', '').favorites).toEqual([]);
});

it('keeps a newer pin if an older confirmation completes after a same-account edit', () => {
  const folders = readFolders(JSON.stringify({ messagePins: { a: 'new' } }));
  expect(
    editFolders(folders, { type: 'message', id: 'a', event: 'another', expected: 'old' }),
  ).toBe(folders);
  expect(
    editFolders(folders, { type: 'message', id: 'a', event: 'new', expected: 'new' }).messagePins,
  ).toEqual({});
});

it('keeps the most recent 32 distinct picks first', () => {
  const recent: string[] = [];
  for (let index = 0; index < 36; index++) rememberEmoji(recent, String(index));
  rememberEmoji(recent, '11');
  expect(recent).toHaveLength(32);
  expect(recent.slice(0, 2)).toEqual(['11', '35']);
  expect(new Set(recent).size).toBe(32);
});

it('identifies unnamed groups by the first three other members', () => {
  const group = conversation('trip', 'mls', '', true);
  group.members = ['me'];
  const label = () => groupTitle(group, 'me', (id) => id.toUpperCase(), 'Group');
  expect(label()).toBe('Group');
  group.members = ['a', 'me', 'b', 'c', 'd', 'e'];
  expect(label()).toBe('A, B, C +2');
  group.name = 'París';
  expect(label()).toBe('París');
});

it('carries the pending draft to its direct room only, never over another draft', () => {
  const store = new Drafts(() => {});
  const waiting = store.direct('peer');
  waiting.append('shared link');
  expect(store.direct('other').snapshot().text).toBe('');
  expect(store.direct('peer', 'pending:peer')).toBe(waiting);
  expect(store.direct('peer', 'room')).toBe(waiting);
  expect(store.direct('peer', 'next').composing).toBe(false);
  store.direct('peer').edit({ text: 'second' });
  expect(store.direct('peer', 'room').snapshot().text).toBe('shared link');
  expect(store.direct('peer').snapshot().text).toBe('second');
  store.delete('room');
  expect(waiting.append('gone')).toBe(false);
});
