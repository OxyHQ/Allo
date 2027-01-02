import { it, expect } from 'bun:test';
import {
  readFolders,
  editFolders,
  inFolder,
  matchingRooms,
  groupMarks,
  mailboxAccounts,
} from '../lib/chat/mailbox';
import { conversation, type Message } from '../lib/chat/record';

it('resolves known conversations through their members and keeps new direct links addressable', () => {
  const direct = conversation('direct-room', 'direct-group', 'lee');
  const group = { ...conversation('group-room', 'trip', '', true), members: ['sam', 'me'] };
  const rooms = [direct, group];
  const accounts = ['lee', 'sam', 'me'];
  expect(mailboxAccounts(rooms)).toEqual(accounts);
  expect(mailboxAccounts(rooms, group.id)).toEqual(accounts);
  expect(mailboxAccounts(rooms, direct.id)).toEqual(accounts);
  expect(mailboxAccounts(rooms, direct.peer)).toEqual(accounts);
  expect(mailboxAccounts(rooms, 'new-person')).toEqual([...accounts, 'new-person']);
  expect(mailboxAccounts([], 'first-person')).toEqual(['first-person']);
});

it('reopens previous folders and keeps conversation and message pins independent', () => {
  const prior = readFolders(
    JSON.stringify({ pinned: ['room'], archived: ['other'], future: true }),
  );
  expect(prior.quiet).toEqual({});
  let next = editFolders(prior, { type: 'mark', id: 'room', index: 4 });
  next = editFolders(next, { type: 'message', id: 'room', event: 'first' });
  next = editFolders(next, { type: 'quiet', id: 'room' });
  expect(groupMarks[next.marks.room]).toBe('🎧');
  expect(next.pinned).toEqual(['room']);
  const archived = editFolders(next, { type: 'archive', id: 'room' });
  expect(archived.archived).toEqual(['other', 'room']);
  expect(archived.pinned).toEqual([]);
  const reopened = readFolders(JSON.stringify(archived));
  expect(reopened.messagePins.room).toBe('first');
  expect(reopened.quiet.room).toBe(true);
  expect(reopened).toHaveProperty('future', true);
  expect(editFolders(reopened, { type: 'remove', id: 'room' })).toEqual({ ...prior, pinned: [] });
  expect(prior.marks).toEqual({});
  expect(() => readFolders('bad record')).toThrow();
  expect(() => readFolders('{"quiet":{"room":"text"}}')).toThrow();
  expect(() => editFolders(prior, { type: 'pin', id: '__proto__' })).toThrow();
});

it('keeps requests, hidden and archived rooms out of other folders and their searches', () => {
  const direct = conversation('day', 'one', 'user');
  direct.unread = 2;
  const group = conversation('trip', 'two', '', true);
  group.members = ['first', 'second'];
  const archive = conversation('old', 'three', 'past');
  const request = conversation('request', 'four', 'other', false, true);
  const channel = { ...direct, id: 'channel', channelId: 'channel' };
  const rows = [direct, archive, request, group, channel];
  const folders = readFolders(JSON.stringify({ pinned: ['trip'], archived: ['old'] }));
  const visible = inFolder(rows, folders, 'all');
  expect(visible.map((row) => row.id)).toEqual(['trip', 'day']);
  expect(inFolder(rows, folders, 'unread')).toEqual([direct]);
  expect(inFolder(rows, folders, 'groups')).toEqual([group]);
  expect(inFolder(rows, folders, 'archived')).toEqual([archive]);
  expect(inFolder(rows, folders, 'requests')).toEqual([request]);
  const message: Message = {
    id: 'sent',
    conversationId: 'day',
    sender: 'user',
    text: 'Qué café',
    at: 1,
    pending: false,
  };
  const history = [
    message,
    { ...message, conversationId: 'request' },
    { ...message, conversationId: 'old' },
  ];
  const names = (id: string) => (id === 'first' ? 'Inés @LittleBoat' : '');
  expect([...matchingRooms(visible, history, '  @LITTLEboat', names)]).toEqual(['trip']);
  expect([...matchingRooms(visible, history, 'ines', names)]).toEqual(['trip']);
  expect([...matchingRooms(visible, history, 'cafe', names)]).toEqual(['day']);
});
