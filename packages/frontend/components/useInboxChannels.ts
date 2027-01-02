import { useEffect, useEffectEvent, useMemo, useState } from 'react';
import { Platform } from 'react-native';
import type { Channel } from '@allo/shared-types';
import type { AlloChat, Snapshot } from '@/lib/chat/chat';
import type { Message } from '@/lib/chat/record';
import { channelRows, type InboxChannel } from '@/lib/chat/channelRows';
import { markPublicChannelRead, useFollowed } from '@/lib/channels';

export function useInboxChannels(
  visible: boolean,
  chat: AlloChat | null,
  state: Snapshot,
  last: ReadonlyMap<string, Message>,
) {
  const followed = useFollowed(visible && Boolean(chat) && state.phase === 'ready');
  const { scope, value, reader } = followed;
  const current = scope && reader.account === chat?.accountId ? scope : null;
  const [previous, remember] = useState<{ scope: string; channels: Channel[] }>();
  // Keep rows in place during a refresh, never through a change of user,
  // session or accessible accounts. Direct chats remain usable on failure.
  useEffect(() => {
    if (!current || followed.failed) remember(undefined);
    else if (value) remember({ scope: current, channels: value });
  }, [current, value, followed.failed]);
  const refresh = useEffectEvent(() => {
    if (!followed.pending) followed.refresh();
  });
  useEffect(() => {
    if (!current) return;
    const timer = setInterval(refresh, 60000);
    return () => clearInterval(timer);
  }, [current]);

  const channels = current
    ? (value ?? (followed.pending && previous?.scope === current ? previous.channels : undefined))
    : undefined;
  const rows = useMemo(
    () => (channels ? channelRows(channels, state.conversations, last, Platform.OS !== 'web') : []),
    [channels, state.conversations, last],
  );

  async function read(items: readonly InboxChannel[]) {
    if (!chat || !current || !items.length) return;
    let reload = false;
    try {
      for (const row of items) {
        if (!row.unread) continue;
        if (row.privateRoom) {
          const room = chat.getSnapshot().conversations.find((item) => item.id === row.privateRoom);
          if (room?.channelId === row.channel.id && !room.request && !room.peerLeft)
            await chat.markRead(room.id);
        } else {
          await markPublicChannelRead(reader, row.channel);
          reload = true;
        }
      }
    } finally {
      if (reload) followed.refresh();
    }
  }
  return { rows, read };
}
