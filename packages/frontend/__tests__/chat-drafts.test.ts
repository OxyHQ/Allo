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
  expect(draft.snapshot()).toEqual({
    text: '',
    quote: '',
    items: [asset('two')],
    sending: false,
    failure: 'allo.attachment.notSent',
  });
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

function deferredDelivery() {
  let accept!: () => void;
  let fail!: () => void;
  const promise = new Promise<void>((resolve, reject) => {
    accept = resolve;
    fail = () => reject(new Error('offline'));
  });
  return { promise, accept, fail };
}

it('hands off the original text immediately and keeps the next message editable while awaiting delivery', async () => {
  const store = new Drafts(() => {});
  const draft = store.direct('peer');
  const delivery = deferredDelivery();
  const sent: string[] = [];
  draft.edit({ text: 'first', quote: 'source' });
  const attempt = () =>
    draft.send(
      async (value) => {
        sent.push(value);
        await delivery.promise;
      },
      async () => {},
    );
  const first = attempt();
  expect(draft.snapshot()).toMatchObject({ sending: true, text: '', quote: '' });
  draft.edit({ text: 'second', quote: 'new quote' });
  expect(await attempt()).toBe(false);
  expect(store.direct('peer', 'room')).toBe(draft);
  store.direct('other').edit({ text: 'in another chat' });
  delivery.accept();
  expect(await first).toBe(true);
  expect(sent).toEqual(['> source\n\nfirst']);
  expect(draft.snapshot()).toMatchObject({ sending: false, text: 'second', quote: 'new quote' });
  expect(store.direct('other').snapshot().text).toBe('in another chat');
  expect(await attempt()).toBe(true);
  expect(sent).toEqual(['> source\n\nfirst', '> new quote\n\nsecond']);
});

it('does not merge a failed message with a new draft or resend a stale retry', async () => {
  const draft = new Drafts(() => {}).for('room');
  const delivery = deferredDelivery();
  draft.edit({ text: 'first', quote: 'source' });
  const pending = draft.send(
    () => delivery.promise,
    async () => {},
  );
  draft.edit({ text: 'second', quote: 'new quote' });
  delivery.fail();
  await expect(pending).rejects.toThrow('offline');
  const failed = draft.snapshot().retry;
  expect(failed).toEqual({ text: 'first', quote: 'source', items: [] });
  expect(draft.snapshot()).toMatchObject({ text: 'second', quote: 'new quote', sending: false });
  const sent: string[] = [];
  const send = async (value: string) => {
    sent.push(value);
  };
  expect(await draft.send(send, async () => {})).toBe(false);
  expect(await draft.send(send, async () => {}, failed)).toBe(true);
  expect(await draft.send(send, async () => {}, failed)).toBe(false);
  expect(sent).toEqual(['> source\n\nfirst']);
  expect(draft.snapshot().text).toBe('second');
  expect(draft.snapshot().retry).toBeUndefined();
});

it('holds only the unacknowledged files apart from the next text, even across a re-open', async () => {
  const released: string[] = [];
  const store = new Drafts((uri) => released.push(uri));
  const draft = store.for('room');
  const delivery = deferredDelivery();
  const completed: string[][] = [];
  draft.add([asset('one'), asset('two'), asset('three')]);
  draft.edit({ text: 'caption', quote: 'source' });
  const pending = draft.send(
    async () => {},
    async (item, caption) => {
      if (item.id === 'two') await delivery.promise;
      completed.push([item.id, caption]);
    },
  );
  draft.edit({ text: 'not a caption', quote: 'later' });
  delivery.fail();
  await expect(pending).rejects.toThrow('offline');
  const back = store.for('room');
  const failed = back.snapshot().retry;
  expect(back.snapshot()).toMatchObject({
    text: 'not a caption',
    quote: 'later',
    items: [],
    sending: false,
  });
  expect(failed).toEqual({ text: '', quote: '', items: [asset('two'), asset('three')] });
  expect(released).toEqual(['blob:one']);
  const retry = back.send(
    async () => {},
    async (item, caption) => {
      completed.push([item.id, caption]);
    },
    failed,
  );
  back.edit({ text: 'still typing' });
  expect(await retry).toBe(true);
  expect(completed).toEqual([
    ['one', '> source\n\ncaption'],
    ['two', ''],
    ['three', ''],
  ]);
  expect(back.snapshot()).toMatchObject({ text: 'still typing', quote: 'later', items: [] });
  expect(released).toEqual(['blob:one', 'blob:two', 'blob:three']);
});

it('keeps the first failed attachment with its original caption and releases it once on dismissal or logout', async () => {
  for (const close of ['dismiss', 'logout']) {
    const released: string[] = [];
    const store = new Drafts((uri) => released.push(uri));
    const draft = store.for('room');
    draft.add([asset('one')]);
    draft.edit({ text: 'caption', quote: 'source' });
    const pending = draft.send(
      async () => {},
      async () => {
        throw new Error('offline');
      },
    );
    draft.edit({ text: 'next' });
    await expect(pending).rejects.toThrow('offline');
    const failed = draft.snapshot().retry;
    expect(failed).toEqual({ text: 'caption', quote: 'source', items: [asset('one')] });
    if (!failed) throw new Error('missing failed batch');
    expect(released).toEqual([]);
    if (close === 'dismiss') {
      draft.dismissRetry(failed);
      expect(draft.snapshot().text).toBe('next');
      expect(draft.snapshot().retry).toBeUndefined();
    }
    store.clear();
    draft.dismissRetry(failed);
    expect(released).toEqual(['blob:one']);
    expect(draft.composing).toBe(false);
  }
});

it('ignores a delayed discard or retry for an earlier failure, even with identical content', async () => {
  const released: string[] = [];
  const store = new Drafts((uri) => released.push(uri));
  const draft = store.for('room');
  draft.start('same');
  draft.add([asset('photo')]);
  const upload = async () => {
    throw new Error('offline');
  };
  const send = async () => {};
  const pending = draft.send(send, upload);
  draft.start('same');
  expect(draft.snapshot().text).toBe('');
  draft.edit({ text: 'same' });
  await expect(pending).rejects.toThrow('offline');
  const original = draft.snapshot().retry;
  if (!original) throw new Error('missing failed batch');
  await expect(draft.send(send, upload, original)).rejects.toThrow('offline');
  const latest = draft.snapshot().retry;
  expect(latest).toEqual(original);
  expect(latest).not.toBe(original);
  draft.dismissRetry(original);
  expect(await draft.send(send, upload, original)).toBe(false);
  expect(draft.snapshot().retry).toBe(latest);
  expect(released).toEqual([]);
  const delivery = deferredDelivery();
  const retry = draft.send(send, () => delivery.promise, latest);
  store.clear();
  delivery.fail();
  expect(await retry).toBe(false);
  expect(released).toEqual(['blob:photo']);
  expect(draft.composing).toBe(false);
  expect(store.for('room').composing).toBe(false);
});
