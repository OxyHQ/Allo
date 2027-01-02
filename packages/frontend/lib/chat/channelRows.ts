import type { Channel } from '@allo/shared-types';
import { folded } from './mailbox';
import type { Conversation, Message } from './record';

export type InboxChannel = {
  channel: Channel;
  lastAt: number;
  unread: number;
  text: string;
  medium?: 'image' | 'video' | 'file';
  privateRoom?: string;
};

// Public posts come from the authenticated channel list. For a private channel
// only the account's authorized, matching device room can supply a preview.
export function channelRows(
  channels: readonly Channel[],
  conversations: readonly Conversation[],
  last: ReadonlyMap<string, Message>,
  native: boolean,
) {
  const rooms = new Map(
    conversations.filter((room) => room.channelId).map((room) => [room.id, room]),
  );
  const unique = new Map<string, InboxChannel>();
  for (const channel of channels) {
    const { viewer } = channel;
    if (channel.state !== 'live' || !(viewer?.admin || viewer?.following)) continue;
    if (unique.get(channel.id)?.channel.viewer?.admin) continue;
    if (channel.kind === 'private') {
      if (!native || !channel.conversationId) continue;
      const room = rooms.get(channel.conversationId);
      if (!room || room.channelId !== channel.id || room.request || room.peerLeft) continue;
      const post = last.get(room.id);
      unique.set(channel.id, {
        channel,
        privateRoom: room.id,
        lastAt: room.lastAt,
        unread: viewer.admin ? 0 : room.unread,
        text: !post || post.pending || post.conversationId !== room.id ? '' : firstLine(post.text),
      });
      continue;
    }
    const post = channel.lastPost;
    const lastAt = post?.publishedAt ?? channel.lastPostAt;
    const text = firstLine(post?.text ?? '');
    unique.set(channel.id, {
      channel,
      lastAt: lastAt ? Date.parse(lastAt) || 0 : 0,
      unread: viewer.admin ? 0 : (viewer.unread ?? 0),
      text,
      medium: text ? undefined : (post?.media ?? undefined),
    });
  }
  return Array.from(unique.values());
}

function firstLine(text: string) {
  return text
    .trim()
    .split(/[\n\r]/, 1)[0]
    .trimEnd();
}

export function matchingChannels(channels: readonly InboxChannel[], folder: string, query: string) {
  if (folder !== 'all' && folder !== 'unread') return [];
  const search = folded(query);
  return channels.filter(
    ({ channel, text, unread }) =>
      (folder !== 'unread' || unread > 0) &&
      (!search ||
        folded(channel.name).includes(search) ||
        folded(`@${channel.handle}`).includes(search) ||
        folded(text).includes(search)),
  );
}

export function inboxOrder(rooms: readonly Conversation[], channels: readonly InboxChannel[]) {
  return [
    ...rooms.map((room) => ({ kind: 'room' as const, room, at: room.lastAt })),
    ...channels.map((row) => ({ kind: 'channel' as const, row, at: row.lastAt })),
  ].sort((a, b) => b.at - a.at);
}
