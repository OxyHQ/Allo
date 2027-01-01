// The device's existing sealed appData (ADR 0003). Preserve unknown fields
// and the wire format read by earlier versions on web and Android.
import type { CallLog } from '../calls/events';
import type { SyncDelivery, ConversationSummary } from '@allo/shared-types';
export interface Conversation {
  id: string;
  groupId: string;
  peer: string;
  lastAt: number;
  unread: number;
  channelId: string;
  request: boolean;
  peerLeft: boolean;
  group: boolean;
  name: string;
  members: string[];
  admins: string[];
}
export interface Attachment {
  id: string;
  key: string;
  chunk: number;
  size: number;
  plain: number;
  kind: string;
  mime: string;
  name: string;
  thumb?: string;
  blurhash?: string;
  width?: number;
  height?: number;
  duration?: number;
}
export interface Message {
  id: string;
  conversationId: string;
  sender: string;
  text: string;
  at: number;
  pending: boolean;
  attachment?: Attachment | null;
  call?: CallLog;
}
export interface Reaction {
  conversationId: string;
  messageId: string;
  account: string;
  key: string;
}
interface Waiting {
  conversationId: string;
  deliveries: SyncDelivery[];
}
export interface ChatRecord {
  cursor: string;
  conversations: Conversation[];
  messages: Message[];
  reactions: Reaction[];
  waiting: Waiting[];
}
export const pendingId = (peer: string) => 'pending:' + peer;
export function conversation(
  id: string,
  groupId: string,
  peer = '',
  group = false,
  request = false,
): Conversation {
  return {
    id,
    groupId,
    peer,
    group,
    request,
    lastAt: 0,
    unread: 0,
    channelId: '',
    peerLeft: false,
    name: '',
    members: [],
    admins: [],
  };
}

export function fromSummary(summary: ConversationSummary, account: string) {
  const direct = summary.kind === 'dm';
  const peer = direct
    ? (summary.members.find((member) => member.accountId !== account)?.accountId ?? account)
    : '';
  const request =
    summary.members.find((member) => member.accountId === account)?.inbox === 'request';
  return conversation(summary.id, summary.mlsGroupId, peer, summary.kind === 'group', request);
}

export function readRecord(text: string): ChatRecord {
  const initial: ChatRecord = {
    cursor: 'MA',
    conversations: [],
    messages: [],
    reactions: [],
    waiting: [],
  };
  if (!text) return initial;
  const data = JSON.parse(text) as Omit<ChatRecord, 'waiting'> & {
    waiting?: { conversationId: string; deliveries: string[] }[];
  };
  if (
    !data ||
    typeof data.cursor !== 'string' ||
    !Array.isArray(data.conversations) ||
    !Array.isArray(data.messages)
  )
    throw new Error('invalid_record');
  return {
    ...initial,
    ...data,
    conversations: data.conversations.map((row) => ({
      ...conversation(row.id, row.groupId),
      ...row,
    })),
    messages: data.messages.filter((row) => !row.id.startsWith('sending:')),
    waiting: (data.waiting ?? []).map((queue) => ({
      ...queue,
      deliveries: queue.deliveries.map((entry) => JSON.parse(entry) as SyncDelivery),
    })),
  };
}
export function serializeRecord(record: ChatRecord) {
  return JSON.stringify({
    ...record,
    waiting: record.waiting.map((queue) => ({
      ...queue,
      deliveries: queue.deliveries.map((entry) => JSON.stringify(entry)),
    })),
  });
}

export function remember(record: ChatRecord, message: Message, unread: boolean) {
  if (record.messages.some((existing) => existing.id === message.id)) return;
  const row = record.conversations.find((entry) => entry.id === message.conversationId);
  if (!row) return;
  record.messages.push(message);
  row.lastAt = Math.max(row.lastAt, message.at);
  if (unread) row.unread++;
  const held = record.messages.filter((entry) => entry.conversationId === row.id && !entry.pending);
  if (held.length > 200) {
    const removed = new Set(
      held
        .sort((a, b) => a.at - b.at)
        .slice(0, -200)
        .map((entry) => entry.id),
    );
    record.messages = record.messages.filter((entry) => !removed.has(entry.id));
    record.reactions = record.reactions.filter((mark) => !removed.has(mark.messageId));
  }
}
export function rememberReaction(
  record: ChatRecord,
  conversationId: string,
  body: Record<string, unknown>,
  account: string,
) {
  const target = body.target as { kind?: string; id?: string } | undefined;
  if (target?.kind !== 'event' || !target.id || typeof body.key !== 'string') return;
  record.reactions = record.reactions.filter(
    (mark) =>
      mark.conversationId !== conversationId ||
      mark.messageId !== target.id ||
      mark.account !== account,
  );
  if (body.op === 'add')
    record.reactions.push({ conversationId, messageId: target.id, account, key: body.key });
}
