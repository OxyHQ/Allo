import {
  callIncomingEventSchema,
  callResponseSchema,
  callUpdatedEventSchema,
  type Call,
  type CallMode,
} from '@allo/shared-types';
import type { AlloChat } from '../chat/chat';
import { Context } from './context';
import { CallsService } from './service';
import type { CallMediaAdapter } from './media';
import type { CallDeviceEvent, Signal } from './events';
import { InvalidStateError } from './diagnostics';

export function admittedSignal(call: Call, signal: Signal, own: string) {
  const { sender, conversationId, message } = signal;
  if (
    call.state === 'ended' ||
    call.id !== message.callId ||
    call.conversationId !== conversationId ||
    sender.instanceId === own
  )
    return false;
  const origin =
    sender.instanceId === call.initiatorInstanceId && sender.accountId === call.initiatorAccountId;
  const remote = call.participants.some(
    (p) =>
      p.instanceId === sender.instanceId &&
      p.accountId === sender.accountId &&
      p.state === 'joined',
  );
  const mine = call.participants.find((p) => p.instanceId === own);
  if (own !== call.initiatorInstanceId && mine?.state !== 'joined' && mine?.state !== 'ringing')
    return false;
  if (call.group) return call.state === 'active' && message.kind === 'key' && (origin || remote);
  if (own === call.initiatorInstanceId) {
    return remote && ['answer', 'restart', 'ice', 'end'].includes(message.kind);
  }
  return origin && ['offer', 'ice', 'end'].includes(message.kind);
}

/** One runtime per signed-in installation. Device notifications and messages
 * are independent and may arrive in either order. */
export class CallRuntime {
  readonly context: Context;
  readonly service: CallsService;
  private queue = Promise.resolve();
  private closed = false;
  private readonly unsubscribe: () => void;
  private readonly stopChat: () => void;
  private readonly stopService: () => void;
  private checking = false;
  private interval?: ReturnType<typeof setInterval>;
  private busy = false;
  private finishing = false;
  private calling = '';
  constructor(
    private chat: AlloChat,
    media: CallMediaAdapter,
  ) {
    this.context = new Context(chat);
    this.service = new CallsService(this.context, media);
    this.stopChat = chat.subscribe(this.context.changed);
    this.stopService = this.context.subscribe(() => {
      const current = this.current();
      if (!current || current.phase === 'ended') {
        clearInterval(this.interval);
        this.interval = undefined;
        this.context.clear();
      } else if (!this.interval) {
        this.interval = setInterval(() => void this.refresh(), 10_000);
      }
    });
    this.unsubscribe = chat.subscribeCalls((event) => this.consume(event));
  }
  subscribe = (fn: () => void) => this.context.subscribe(fn);
  current = () => this.service.current();
  private active() {
    const current = this.current();
    return current && current.phase !== 'ended' ? current : null;
  }
  private async read(id: string) {
    const { call } = await this.context.http.request({
      method: 'GET',
      path: '/v1/calls/' + id,
      schema: callResponseSchema,
      signer: this.chat,
    });
    if (this.closed || call.id !== id) throw new InvalidStateError('call closed');
    return call;
  }
  private async refresh() {
    const view = this.active();
    if (!view || this.closed || this.checking || this.finishing) return;
    this.checking = true;
    try {
      const call = await this.read(view.id);
      if (this.active()?.id !== call.id) return;
      if (!view.outgoing) {
        const seat = call.participants.find(
          (p) => p.instanceId === this.context.instanceId && p.accountId === this.context.accountId,
        );
        if (
          !seat ||
          (seat.state !== 'joined' && seat.state !== 'ringing') ||
          (seat.state === 'joined' && view.phase === 'ringing' && !this.busy)
        ) {
          this.service.onUpdated({
            callId: call.id,
            state: 'ended',
            endReason: call.endReason ?? 'answered_elsewhere',
            answeredByInstanceId: null,
          });
          return;
        }
      }
      this.update({
        callId: call.id,
        state: call.state,
        endReason: call.endReason,
        answeredByInstanceId:
          call.participants.find((p) => p.state === 'joined')?.instanceId ?? null,
      });
    } catch {
      if (this.active()?.id === view.id) this.service.suspendAccess();
    } finally {
      this.checking = false;
    }
  }
  private update(event: ReturnType<typeof callUpdatedEventSchema.parse>) {
    const view = this.active();
    if (!view || view.id !== event.callId || this.finishing) return;
    // A different tab may share the same enrolled device. Its answer is
    // never permission for this tab to open the microphone or camera.
    if (event.state === 'active' && !view.outgoing && view.phase === 'ringing') {
      if (this.busy) return;
      if (!view.group || event.answeredByInstanceId === this.context.instanceId)
        this.service.onUpdated({ ...event, state: 'ended', endReason: 'answered_elsewhere' });
      return;
    }
    this.service.onUpdated(event);
  }
  private consume(event: CallDeviceEvent) {
    if (this.closed) return;
    if (event.kind === 'closed') {
      this.stop();
      return;
    }
    if (event.kind === 'membership') {
      this.context.clear();
      this.context.changed();
      if (this.active()) this.service.suspendAccess();
      return;
    }
    if (event.kind === 'updated') {
      const update = callUpdatedEventSchema.safeParse(event.payload);
      if (update.success) this.update(update.data);
      return;
    }
    this.queue = this.queue
      .then(async () => {
        if (this.closed) return;
        if (event.kind === 'incoming') {
          const incoming = callIncomingEventSchema.safeParse(event.payload);
          if (!incoming.success) return;
          const { callId, conversationId } = incoming.data;
          if (this.active()?.id === callId) return;
          const call = await this.read(callId);
          if (call.conversationId !== conversationId || call.state === 'ended') return;
          await this.ring(call);
        }
        if (event.kind === 'signal') {
          const { message } = event;
          const call = await this.read(message.callId);
          if (!admittedSignal(call, event, this.context.instanceId)) return;
          if (!this.active() && call.initiatorInstanceId !== this.context.instanceId)
            await this.ring(call);
          if (this.active()?.id !== call.id || this.closed) return;
          this.context.remember(event);
          await this.service.onCallMessage(
            event.conversationId,
            event.message,
            event.sender.instanceId,
          );
        }
      })
      .catch(() => {
        if (!this.closed) console.warn('Allo could not process a call update');
      })
      .finally(() => {
        if (!this.closed && !this.active() && !this.calling) this.context.clear();
      });
  }
  private async ring(call: Call) {
    if (this.current()?.id === call.id || this.calling || this.closed) return;
    if (
      call.state === 'ringing' &&
      (!call.ringExpiresAt || Date.parse(call.ringExpiresAt) <= Date.now())
    )
      return;
    const mine = call.participants.find(
      (p) => p.instanceId === this.context.instanceId && p.accountId === this.context.accountId,
    );
    // A reload never grants fresh permission to open the microphone.
    if (mine?.state !== 'ringing' || !this.context.conversations.get(call.conversationId)) return;
    if (this.active()) {
      await this.chat.callEndpoint('POST', '/v1/calls/' + call.id + '/decline');
      return;
    }
    await this.context.watch(call.conversationId);
    if (this.closed || this.calling || this.active()) return;
    this.service.onIncoming({
      callId: call.id,
      conversationId: call.conversationId,
      initiatorAccountId: call.initiatorAccountId,
      mode: call.mode,
      group: call.group,
    });
  }
  async start(id: string, mode: CallMode) {
    if (this.closed || this.calling || this.active())
      throw new InvalidStateError('already in a call');
    this.calling = id;
    try {
      await this.context.watch(id);
      if (this.closed) throw new InvalidStateError('call closed');
      return await this.service.start(id, mode);
    } finally {
      this.calling = '';
      if (!this.active()) this.context.clear();
    }
  }
  async answer() {
    if (
      this.busy ||
      this.finishing ||
      this.closed ||
      this.active()?.outgoing ||
      this.active()?.phase !== 'ringing'
    )
      return;
    this.busy = true;
    try {
      await this.service.answer();
    } catch (error) {
      this.service.suspendAccess();
      throw error;
    } finally {
      this.busy = false;
    }
  }
  async end() {
    if (this.finishing || this.closed) return;
    const view = this.active();
    if (!view) return;
    this.finishing = true;
    try {
      if (!view.outgoing && view.phase === 'ringing') await this.service.decline();
      else await this.service.end();
    } finally {
      if (this.active()?.id === view.id) this.service.suspendAccess();
      this.finishing = false;
    }
  }
  stop() {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.stopChat();
    this.stopService();
    clearInterval(this.interval);
    this.context.clear();
    this.service.stop();
  }
}
