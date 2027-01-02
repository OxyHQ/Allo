import type { Conversation, Message } from '../chat/record';
import type { CallLog } from './events';

export type CallEntry = {
  message: Message;
  room: Conversation;
  log: CallLog;
  missed: boolean;
};

/** The same eligibility as the chat header. The runtime checks actual membership on start. */
export function supportsCall(room: Conversation | undefined, self: string): room is Conversation {
  return (
    !!room?.groupId &&
    !room.request &&
    !room.channelId &&
    !room.peerLeft &&
    (room.group || (!!room.peer && room.peer !== self))
  );
}

/** A call can have multiple local events. Its ID is scoped to its conversation. */
export function callHistory(
  rooms: readonly Conversation[],
  messages: readonly Message[],
  self: string,
) {
  const available = new Map(
    rooms.filter((row) => !row.request && !row.channelId).map((room) => [room.id, room]),
  );
  const latest = new Map<string, CallEntry>();
  for (const message of messages) {
    const log = message.call;
    const room = available.get(message.conversationId);
    if (!log || !room || message.pending) continue;
    const key = JSON.stringify([room.id, log.callId]);
    const current = latest.get(key);
    if (current && current.message.at >= message.at) continue;
    latest.set(key, {
      room,
      message,
      log,
      missed: log.outcome === 'not_answered' && message.sender !== self,
    });
  }
  return [...latest.values()].sort((a, b) => b.message.at - a.message.at);
}
