import { expect, it } from 'bun:test';
import {
  readRecord,
  serializeRecord,
  remember,
  rememberReaction,
  conversation,
} from '../lib/chat/record';
import { validFile } from '../lib/chat/files';
import { safeName } from '../lib/files/safe';
import { videoDimensions } from '../lib/files/video';
import { searchedUsersFrom } from '../lib/people/directorySearch';

it('reopens the deployed record with queued drafts, reactions and held encrypted deliveries', () => {
  const held = JSON.stringify({ conversationId: 'a', cursor: 'MQ', event: { id: 'one' } });
  const before = {
    cursor: 'MA',
    unrecognized: 'preserved',
    conversations: [{ id: 'a', groupId: 'a-group', peer: 'alice', lastAt: 123, unread: 1 }],
    messages: [
      {
        id: 'queued:abc',
        conversationId: 'a',
        sender: 'user',
        text: 'draft',
        at: 456,
        pending: true,
      },
    ],
    reactions: [{ messageId: 'one', conversationId: 'a', account: 'alice', key: '❤️' }],
    waiting: [{ conversationId: 'a', deliveries: [held] }],
  };
  const record = readRecord(JSON.stringify(before));
  expect(record.conversations[0]?.request).toBe(false);
  expect(record.messages[0]?.pending).toBe(true);
  expect(record.waiting[0]?.deliveries[0]?.cursor).toBe('MQ');
  const roundTrip = JSON.parse(serializeRecord(record));
  expect(roundTrip.waiting).toEqual(before.waiting);
  expect(roundTrip.reactions).toEqual(before.reactions);
  expect(roundTrip.unrecognized).toBe('preserved');
  expect(() => readRecord('{"messages":[]}')).toThrow();
  expect(() => readRecord('{')).toThrow();
});

it('retains 200 recent published messages independently in each conversation and keeps pending messages', () => {
  const record = readRecord('');
  record.conversations = [conversation('a', 'g', 'peer'), conversation('b', 'g2', 'peer2')];
  const message = { sender: 'me', text: 'test', conversationId: 'a', at: 0, pending: false };
  remember(record, { ...message, id: 'queued:1', pending: true }, false);
  remember(record, { ...message, id: 'other', conversationId: 'b' }, true);
  for (let i = 0; i < 230; i++) remember(record, { ...message, id: String(i), at: i }, false);
  remember(record, { ...message, id: '229', at: 229 }, true);
  expect(record.messages).toHaveLength(202);
  expect(record.messages.map((item) => item.id).slice(0, 3)).toEqual(['queued:1', 'other', '30']);
  expect(record.conversations.map((item) => item.unread)).toEqual([0, 1]);
  for (const key of ['👋', '❤️'])
    rememberReaction(record, 'a', { target: { kind: 'event', id: '229' }, op: 'add', key }, 'peer');
  expect(record.reactions).toEqual([
    { conversationId: 'a', messageId: '229', account: 'peer', key: '❤️' },
  ]);
});

it('rejects malformed file sizes and strips unsafe local file paths', () => {
  const file = {
    id: 'asset-id',
    key: 'x'.repeat(44),
    plain: 4,
    chunk: 1024,
    size: 20,
    mime: 'text/plain',
    name: 'File',
    kind: 'file',
  };
  expect(validFile(file)).toBe(true);
  for (const patch of [
    { size: 19 },
    { chunk: 0 },
    { id: '../url' },
    { key: '' },
    { kind: 'html' },
    { plain: -1 },
    { plain: 104857601 },
  ]) {
    expect(validFile({ ...file, ...patch })).toBe(false);
  }
  expect(safeName('../local/name')).not.toContain('/');
  expect(safeName('..')).toBe('attachment.bin');
});

it('limits the short side of high bitrate portrait and landscape videos', () => {
  const encoding = { video: 720, bitrate: 2_000_000, side: 1280, size: 1048576, compress: 0.8 };
  expect(videoDimensions(1080, 1920, 8000000, 8, encoding)).toEqual({ width: 720, height: 1280 });
  expect(videoDimensions(1920, 1080, 8000000, 8, encoding)).toEqual({ width: 1280, height: 720 });
  expect(videoDimensions(640, 360, 600000, 8, encoding)).toBeUndefined();
});

it('preserves Oxy ranking and offers only eligible local chat accounts', () => {
  const people = searchedUsersFrom([
    { id: 'two', username: 'Zoe' },
    { id: 'remote', type: 'federated' },
    { id: 'agent', type: 'agent' },
    { id: 'one', username: 'Ariadna' },
  ]);
  expect(people.map((item) => item.id)).toEqual(['two', 'one']);
});
