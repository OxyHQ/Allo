// Adapter for Allo's existing calls service. It can only reach the current
// authenticated chat device and that device's published call routes.
import { callResponseSchema, type Call } from '@allo/shared-types';
import type { AlloChat } from '../chat/chat';
import type { CallLog, CallMessage, Signal } from './events';
import { logger, InvalidStateError } from './diagnostics';

type Request<T> = {
  method: 'POST' | 'GET';
  path: string;
  body?: unknown;
  schema: { parse(input: unknown): T };
  signer: AlloChat;
};

// The server's participants are the *rung* seats. The originating device
// lives on the call row. Project it into the media roster only while active.
export function mediaRoster(call: Call) {
  if (
    !call.group ||
    call.state !== 'active' ||
    call.participants.some((row) => row.instanceId === call.initiatorInstanceId)
  )
    return call;
  const origin = {
    accountId: call.initiatorAccountId,
    instanceId: call.initiatorInstanceId,
    state: 'joined' as const,
    joinedAt: call.answeredAt,
    leftAt: null,
  };
  return { ...call, participants: [origin, ...call.participants] };
}

export class Context {
  private watching?: { id: string; epoch: number };
  private signals: Signal[] = [];
  private readonly changes = new Set<() => void>();
  private readonly listeners = new Set<() => void>();
  readonly log = logger;
  readonly now = Date.now;
  readonly options = { requireLiveConversationAccess: true };

  constructor(readonly signer: AlloChat) {}
  get accountId() {
    return this.signer.accountId;
  }
  get instanceId() {
    return this.signer.getSnapshot().deviceId;
  }
  readonly instance = {
    assertActive: () => {
      if (this.signer.getSnapshot().phase !== 'ready' || !this.instanceId)
        throw new InvalidStateError('call device unavailable');
    },
  };
  readonly emitter = {
    subscribe: (_name: 'conversations', fn: () => void) => {
      this.changes.add(fn);
      return () => {
        this.changes.delete(fn);
      };
    },
    emit: (_name: 'call') => {
      for (const fn of this.listeners) fn();
    },
  };
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  changed = () => {
    for (const fn of this.changes) fn();
  };
  readonly conversations = {
    list: () =>
      this.signer
        .getSnapshot()
        .conversations.filter(
          (row) => row.groupId && !row.request && !row.channelId && !row.peerLeft,
        )
        .map((row) => ({
          id: row.id,
          memberAccountIds: row.group ? row.members : [row.peer, this.accountId],
        })),
    get: (id: string) => this.conversations.list().find((row) => row.id === id),
  };
  readonly model = {
    eventsOf: (id: string) =>
      this.signals
        .filter((item) => item.conversationId === id)
        .map((item) => ({
          senderInstanceId: item.sender.instanceId,
          message: item.message,
        })),
  };
  readonly outbox = {
    enqueueMessage: (id: string, message: CallMessage | CallLog) =>
      this.signer.postCall(id, message),
  };
  readonly groups = { get: (id: string) => (this.watching?.id === id ? this.watching : null) };
  readonly engine = { epochOf: (state: { epoch: number }) => state.epoch };
  readonly http = {
    request: async <T>({ method, path, body, schema, signer }: Request<T>): Promise<T> => {
      this.instance.assertActive();
      if (signer !== this.signer) throw new InvalidStateError('call device changed');
      const device = this.instanceId;
      const result = schema.parse(await this.signer.callEndpoint(method, path, body));
      this.instance.assertActive();
      if (device !== this.instanceId) throw new InvalidStateError('call device changed');
      if (Object.is(schema, callResponseSchema)) {
        const { call } = callResponseSchema.parse(result);
        return { call: mediaRoster(call) } as T;
      }
      return result;
    },
  };
  async watch(id: string) {
    this.watching = { id, epoch: await this.signer.watchConversation(id) };
  }
  remember(signal: Signal) {
    // Only the most recent delivery per device is needed for room startup.
    // No credential or SDP is ever put into an app preference or chat log.
    if (signal.message.kind !== 'key') return;
    this.signals = this.signals.filter(
      (item) => item.sender.instanceId !== signal.sender.instanceId,
    );
    this.signals.push(signal);
  }
  clear() {
    this.watching = undefined;
    this.signals = [];
    this.signer.unwatchConversation();
  }
}
