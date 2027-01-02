import { expect, it } from 'bun:test';
import type { Channel } from '@allo/shared-types';
import {
  channelRows,
  inboxOrder,
  matchingChannels,
  matchesChannelRoom,
} from '../lib/chat/channelRows';
import { conversation, type Message } from '../lib/chat/record';

function feed(id: string, changes: Partial<Channel> = {}): Channel {
  const publishedAt = new Date(10_000).toISOString();
  return {
    id,
    createdAt: publishedAt,
    name: 'Café',
    handle: id,
    kind: 'standard',
    description: '',
    ownerAccountId: 'owner',
    followerCount: 1,
    state: 'live',
    url: null,
    avatarUrl: null,
    viewer: { admin: false, muted: true, requested: false, following: true, unread: 2 },
    lastPostAt: null,
    lastPost: { text: ' Abierto hoy \nDetalles', publishedAt, media: null },
    ...changes,
  };
}

it('shows followed and managed channels once, without bringing requests or deleted channels into chats', () => {
  const standard = feed('coffee');
  const managed = feed('coffee', {
    viewer: { admin: true, following: false, requested: false, muted: false, unread: 4 },
  });
  const rows = channelRows(
    [
      standard,
      managed,
      feed('coffee'),
      feed('pending', {
        viewer: { admin: false, following: false, requested: true, muted: false },
      }),
      feed('deleted', { state: 'deleted' }),
      feed('guest', { viewer: undefined }),
    ],
    [],
    new Map(),
    false,
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    channel: managed,
    text: 'Abierto hoy',
    unread: 0,
    lastAt: 10_000,
  });
});

it('takes private content and unread exclusively from its matching native membership', () => {
  const channel = feed('coffee', { kind: 'private', conversationId: 'private-room' });
  const room = {
    ...conversation('private-room', 'group', '', true),
    channelId: channel.id,
    unread: 7,
    lastAt: 54321,
  };
  const message: Message = {
    id: 'post',
    conversationId: room.id,
    at: room.lastAt,
    pending: false,
    sender: 'member',
    text: 'Local only',
  };
  const messages = new Map([[room.id, message]]);
  expect(channelRows([channel], [room], messages, false)).toEqual([]);
  for (const unavailable of [
    [],
    [{ ...room, channelId: 'other' }],
    [{ ...room, request: true }],
    [{ ...room, peerLeft: true }],
  ]) {
    expect(channelRows([channel], unavailable, messages, true)).toEqual([]);
  }
  expect(channelRows([channel], [room], messages, true)[0]).toMatchObject({
    privateRoom: room.id,
    lastAt: room.lastAt,
    text: 'Local only',
    unread: room.unread,
  });
  expect(channelRows([channel], [room], new Map(), true)[0].text).toBe('');
  expect(
    channelRows(
      [channel],
      [room],
      new Map([[room.id, { ...message, conversationId: 'someone-else' }]]),
      true,
    )[0].text,
  ).toBe('');
});

it('requires both current channel access and the matching local room before a read or action', () => {
  const channel = feed('coffee', { kind: 'private', conversationId: 'private-room' });
  const room = { ...conversation('private-room', 'group'), channelId: channel.id };
  const admin = { admin: true, muted: false, requested: false, following: false };
  expect(matchesChannelRoom(channel, room)).toBe(true);
  expect(matchesChannelRoom({ ...channel, viewer: admin }, room)).toBe(true);
  for (const denied of [
    feed('coffee'),
    { ...channel, state: 'deleted' as const },
    { ...channel, viewer: undefined },
    { ...channel, viewer: { ...admin, admin: false, requested: true } },
    { ...channel, conversationId: 'other-room' },
  ])
    expect(matchesChannelRoom(denied, room)).toBe(false);
  for (const stale of [
    undefined,
    { ...room, channelId: 'unrelated' },
    { ...room, channelId: '' },
    { ...room, groupId: '' },
    { ...room, request: true },
    { ...room, peerLeft: true },
  ])
    expect(matchesChannelRoom(channel, stale)).toBe(false);
});

it('merges activity by time even when a channel and a group share a name and id', () => {
  const group = { ...conversation('coffee', 'group', '', true), name: 'Café', lastAt: 5000 };
  const video = feed('daily', {
    lastPost: { text: '  ', media: 'video', publishedAt: new Date(100).toISOString() },
    viewer: { following: true, admin: false, requested: false, muted: false },
  });
  const channels = channelRows([video, feed('coffee')], [], new Map(), true);
  expect(inboxOrder([group], channels).map((entry) => entry.kind)).toEqual([
    'channel',
    'room',
    'channel',
  ]);
  expect(channels[0]).toMatchObject({ medium: 'video', text: '' });
  expect(matchingChannels(channels, 'all', 'cafe')).toHaveLength(2);
  expect(matchingChannels(channels, 'all', '@coffee')).toEqual([channels[1]]);
  expect(matchingChannels(channels, 'unread', 'abierto')).toEqual([channels[1]]);
  for (const folder of ['groups', 'requests', 'archived'])
    expect(matchingChannels(channels, folder, '')).toEqual([]);
});
