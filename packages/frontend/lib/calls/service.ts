// Expo client for the existing Allo call protocol (ADR 0002, decision 5).
// The server authorizes each seat. SDP, including its required DTLS
// fingerprint, candidate batches and room keys travel only in MLS messages.
import {
  callResponseSchema,
  callTokenResponseSchema,
  iceServersResponseSchema,
  SERVER_TO_CLIENT_EVENTS,
  type CallEndReason,
  type CallMode,
} from '@allo/shared-types';
import type { Context } from './context';
import { InvalidStateError, NotFoundError } from './diagnostics';
import { base64Decode, base64Encode, randomBytes } from './bytes';
import { uuidV7 } from './ids';
import { describeError } from './diagnostics';
import type { CallMediaAdapter, SessionDescription } from './media';

export type CallPhase = 'ringing' | 'connecting' | 'active' | 'ended';

export interface CallView {
  id: string;
  conversationId: string;
  mode: CallMode;
  phase: CallPhase;
  /** True when this device started it. An incoming call is the other case, and the one that rings. */
  outgoing: boolean;
  group?: boolean;
  /** Instance IDs bind media tiles to authenticated accounts. */
  participants?: Array<{ instanceId: string; accountId: string }>;
  /** Who is being called, or who is calling. */
  withAccountIds: string[];
  /** Set once the call ends, and the reason the log records. */
  endReason: CallEndReason | null;
  endNotice?: 'membership_changed';
  muted: boolean;
  cameraOn: boolean;
  startedAt: string;
  answeredAt: string | null;
}

interface Live {
  closing?: Promise<void>;
  recoveryTimer?: ReturnType<typeof setTimeout>;
  restartPending?: boolean;
  recovering?: Promise<void>;
  sendKeyGeneration?: number;
  epoch: number | null;
  mediaConnected?: boolean;
  stopConnection?: () => void;
  roomJoining?: Promise<void>;
  roomJoined?: boolean;
  keys: Map<string, { generation: number; key: Uint8Array }>;
  view: CallView;
  /**
   * Whether the media has been given the other side's description yet.
   *
   * This is what gates the candidates — WebRTC refuses one before the remote
   * description — so it is set where the adapter actually accepts a
   * description and nowhere else. It used to be inferred from "we have seen a
   * fingerprint", which was true from the moment the offer ARRIVED rather
   * than from the moment it was accepted, and so let candidates through a
   * window early.
   */
  remoteDescriptionSet: boolean;
  stopCandidates: (() => void) | null;
}

/** Signalling for a call, waiting for the thing that will use it. */
interface Pending {
  callId: string;
  /** The caller's offer, held until this device answers. */
  offer: string | null;
  /** Candidates that arrived before the description they belong to. */
  candidates: string[];
}

export class CallsService {
  private live: Live | null = null;
  /** A dial is in flight. Set before the first await, so a second one is refused rather than placed. */
  private starting = false;
  private stopped = false;
  // The sealed offer may precede the ring. Candidates can precede SDP.
  // Keep just this call's pending inputs in memory, then discard on hangup.
  private pending: Pending | null = null;
  private readonly unwatchConversations: () => void;

  constructor(
    private readonly ctx: Context,
    private readonly media: CallMediaAdapter | undefined,
  ) {
    this.unwatchConversations = ctx.emitter.subscribe('conversations', () => {
      const live = this.live;
      if (
        live?.view.group &&
        live.view.phase !== 'ended' &&
        live.epoch !== this.epoch(live.view.conversationId)
      ) {
        // Fail closed on every MLS epoch transition, including self updates.
        // A fresh call is required; old room credentials never reopen media.
        this.set({ endNotice: 'membership_changed' });
        void this.finish('failed', false);
        void ctx.http
          .request({
            method: 'POST',
            path: `/v1/calls/${live.view.id}/end`,
            body: { reason: 'failed' },
            schema: callResponseSchema,
            signer: ctx.signer,
          })
          .catch(() => undefined);
      }
    });
  }

  /** The call this device is in, or `null`. One at a time, which is what a phone does. */
  current(): CallView | null {
    return this.live?.view ?? null;
  }

  suspendAccess(): void {
    if (this.ctx.options.requireLiveConversationAccess && this.live?.view.phase !== 'ended')
      void this.finish('failed', false);
  }

  // ---- starting, answering, ending -----------------------------------------

  /** Rings every other member's devices. Resolves once the server has the call, not once somebody answers. */
  async start(conversationId: string, mode: CallMode = 'voice'): Promise<CallView> {
    const { ctx } = this;
    ctx.instance.assertActive();
    if (this.stopped) throw new InvalidStateError('call service stopped');
    if (this.live && this.live.view.phase !== 'ended')
      throw new InvalidStateError('already in a call');
    const conversation = ctx.conversations.get(conversationId);
    if (!conversation) throw new NotFoundError(`conversation ${conversationId}`);

    /**
     * Set after the checks that cannot fail asynchronously, and before the
     * first await — which is the whole point. `this.live` is not set until the
     * server answers, so two dials a few milliseconds apart both passed the
     * check above and both placed a call; one then rang out while the other
     * was being answered.
     */
    if (this.starting) throw new InvalidStateError('already placing a call');
    this.starting = true;
    try {
      const res = await ctx.http.request({
        method: 'POST',
        path: '/v1/calls',
        body: { idempotencyKey: uuidV7(ctx.now()), conversationId, mode },
        schema: callResponseSchema,
        signer: ctx.signer,
      });
      const call = res.call;
      if (
        call.state === 'ended' ||
        call.conversationId !== conversationId ||
        call.mode !== mode ||
        call.initiatorAccountId !== ctx.accountId ||
        call.initiatorInstanceId !== ctx.instanceId
      )
        throw new InvalidStateError('unexpected call');
      if (this.stopped) {
        void ctx.http
          .request({
            method: 'POST',
            path: `/v1/calls/${call.id}/end`,
            body: { reason: 'cancelled' },
            schema: callResponseSchema,
            signer: ctx.signer,
          })
          .catch(() => undefined);
        throw new InvalidStateError('call service stopped');
      }
      this.live = {
        epoch: this.epoch(conversationId),
        keys: new Map(),
        view: {
          id: call.id,
          conversationId,
          mode,
          phase: 'ringing',
          outgoing: true,
          group: call.group,
          participants: call.participants.map(({ instanceId, accountId }) => ({
            instanceId,
            accountId,
          })),
          withAccountIds: conversation.memberAccountIds.filter((id) => id !== ctx.accountId),
          endReason: null,
          muted: false,
          cameraOn: mode === 'video',
          startedAt: call.startedAt,
          answeredAt: null,
        },
        remoteDescriptionSet: false,
        stopCandidates: null,
      };
      this.pendingFor(call.id);
      this.invalidate();

      // The offer goes out now, so the callee's device has it the moment it answers.
      if (call.group) {
        // Only active calls issue an SFU ticket. The initiator waits for the
        // first answered seat before opening any camera or microphone.
        if (call.state === 'active') await this.joinGroup();
        return this.requireLive().view;
      }
      await this.withMedia(call.id, async (media) => {
        this.streamCandidates(conversationId, media);
        await this.prepare(media, call.id);
        const offer = await media.createOffer();
        await this.signal(conversationId, { kind: 'offer', sdp: offer.sdp }, call.id);
        this.streamCandidates(conversationId, media);
      });
      return this.requireLive().view;
    } catch (error) {
      const live = this.live;
      if (live) this.mediaFailure(live);
      throw error;
    } finally {
      this.starting = false;
    }
  }

  /** This device takes the call. The server decides whether it won the race. */
  async answer(): Promise<void> {
    const { ctx } = this;
    const live = this.requireLive();
    if (live.view.outgoing) throw new InvalidStateError('this device started the call');
    const { call } = await ctx.http.request({
      method: 'POST',
      path: `/v1/calls/${live.view.id}/answer`,
      schema: callResponseSchema,
      signer: ctx.signer,
    });
    if (
      call.id !== live.view.id ||
      call.conversationId !== live.view.conversationId ||
      call.state !== 'active' ||
      !call.participants.some(
        (p) =>
          p.accountId === ctx.accountId && p.instanceId === ctx.instanceId && p.state === 'joined',
      )
    )
      throw new InvalidStateError('this device did not answer');
    if (this.live !== live || live.closing || live.view.phase === 'ended') return;
    this.set({
      phase: this.media ? 'connecting' : 'active',
      answeredAt: new Date(ctx.now()).toISOString(),
    });
    if (live.view.group) {
      await this.joinGroup();
      return;
    }
    // The answer itself waits for the offer; `onCallMessage` sends it when the
    // offer arrives, which may already have happened.
    await this.answerOfferIfReady();
  }

  async decline(): Promise<void> {
    const live = this.requireLive();
    this.release(live);
    const { call } = await this.ctx.http.request({
      method: 'POST',
      path: `/v1/calls/${live.view.id}/decline`,
      schema: callResponseSchema,
      signer: this.ctx.signer,
    });
    if (this.live === live) await this.finish('declined', call.state === 'ended');
  }

  /** Hangs up, or cancels a ring this device started. */
  async end(reason: CallEndReason = 'hangup'): Promise<void> {
    const live = this.requireLive();
    this.release(live);
    const wire =
      live.view.phase === 'ringing' && live.view.outgoing
        ? 'cancelled'
        : reason === 'failed'
          ? 'failed'
          : reason === 'declined'
            ? 'declined'
            : 'hangup';
    await this.ctx.http.request({
      method: 'POST',
      path: `/v1/calls/${live.view.id}/end`,
      body: { reason: wire },
      schema: callResponseSchema,
      signer: this.ctx.signer,
    });
    await this.signal(live.view.conversationId, { kind: 'end', reason: wire }, live.view.id).catch(
      () => undefined,
    );
    if (this.live === live) await this.finish(wire);
  }

  async setMuted(muted: boolean): Promise<void> {
    const live = this.requireLive();
    await this.media?.setMuted(muted);
    live.view = { ...live.view, muted };
    this.invalidate();
  }

  async setCameraEnabled(on: boolean): Promise<void> {
    const live = this.requireLive();
    await this.media?.setCameraEnabled(on);
    live.view = { ...live.view, cameraOn: on };
    this.invalidate();
  }

  // ---- what the server says -------------------------------------------------

  /** `call.incoming`: somebody is calling this device. The offer arrives separately, encrypted. */
  onIncoming(payload: unknown): void {
    if (this.stopped) return;
    const parsed = SERVER_TO_CLIENT_EVENTS['call.incoming'].safeParse(payload);
    if (!parsed.success) return;
    const event = parsed.data;
    if (this.live?.view.id === event.callId && this.live.view.phase !== 'ended') return;
    if (this.live && this.live.view.phase !== 'ended') {
      // Busy. The server is told so the caller hears it rather than ringing out.
      void this.ctx.http
        .request({
          method: 'POST',
          path: `/v1/calls/${event.callId}/decline`,
          schema: callResponseSchema,
          signer: this.ctx.signer,
        })
        .catch(() => undefined);
      return;
    }
    this.live = {
      epoch: this.epoch(event.conversationId),
      keys: new Map(),
      view: {
        id: event.callId,
        conversationId: event.conversationId,
        mode: event.mode,
        phase: 'ringing',
        outgoing: false,
        group: event.group,
        withAccountIds: [event.initiatorAccountId],
        endReason: null,
        muted: false,
        cameraOn: event.mode === 'video',
        startedAt: new Date(this.ctx.now()).toISOString(),
        answeredAt: null,
      },
      remoteDescriptionSet: false,
      stopCandidates: null,
    };
    // Whatever arrived before the ring is already filed under this call id;
    // there is nothing to move.
    this.invalidate();
  }

  /**
   * `call.updated`: the server moved the call. It is the authority on who
   * answered, so a device that lost the race stops ringing here rather than
   * deciding for itself.
   */
  onUpdated(payload: unknown): void {
    const parsed = SERVER_TO_CLIENT_EVENTS['call.updated'].safeParse(payload);
    if (!parsed.success) return;
    const event = parsed.data;
    const live = this.live;
    if (!live || live.closing || live.view.id !== event.callId) return;
    if (event.state === 'ended') {
      // A ring nobody answered was ended by the SERVER, so the caller writes
      // it; anything else was ended by a device, and that device writes it.
      const expired = event.endReason === 'missed';
      void this.finish(event.endReason ?? 'hangup', expired && live.view.outgoing);
      return;
    }
    if (event.state === 'active' && live.view.group) {
      // An answer from a different account does not answer this device.
      // Only our own account losing its device race may dismiss this ring.
      void this.refreshGroupAuthority(live);
      return;
    }
    if (event.state === 'active' && live.view.phase === 'ringing') {
      const mine = event.answeredByInstanceId === this.ctx.instanceId;
      if (!mine && !live.view.outgoing) {
        // Another of this account's devices took it.
        void this.finish('answered_elsewhere', false);
        return;
      }
      this.set({
        phase: this.media ? 'connecting' : 'active',
        answeredAt: new Date(this.ctx.now()).toISOString(),
      });
    }
  }

  // ---- the encrypted signalling --------------------------------------------

  /**
   * A `call` message from the conversation. Every kind arrives this way.
   *
   * A description with no `a=fingerprint` ends the call, whichever direction
   * it came from — see the header for why that, and not a comparison, is the
   * check this file can honestly make.
   */
  async onCallMessage(
    conversationId: string,
    message: {
      callId: string;
      kind: string;
      sdp?: string;
      candidates?: string[];
      reason?: string;
      key?: string;
      generation?: number;
    },
    senderInstanceId?: string | null,
  ): Promise<void> {
    const live = this.live;
    if (!live || live.view.id !== message.callId || live.view.conversationId !== conversationId) {
      // Early, or for a call this device is not in. Keep the signalling a ring
      // will need; anything else is not ours to hold.
      if (message.kind === 'offer' && message.sdp)
        this.pendingFor(message.callId).offer = message.sdp;
      else if (message.kind === 'ice' && message.candidates)
        this.pendingFor(message.callId).candidates.push(...message.candidates);
      return;
    }
    if (live.closing || live.view.phase === 'ended') return;
    if (live.view.group) {
      if (
        message.kind === 'key' &&
        senderInstanceId &&
        senderInstanceId !== this.ctx.instanceId &&
        message.key &&
        message.generation !== undefined
      ) {
        const { call } = await this.ctx.http.request({
          method: 'GET',
          path: `/v1/calls/${live.view.id}`,
          schema: callResponseSchema,
          signer: this.ctx.signer,
        });
        if (this.live !== live || this.current()?.phase === 'ended' || call.state === 'ended')
          return;
        if (
          !call.participants.some((p) => p.instanceId === senderInstanceId && p.state === 'joined')
        )
          return;
        const previous = live.keys.get(senderInstanceId);
        if (previous && previous.generation >= message.generation) return;
        const key = base64Decode(message.key);
        if (key.length !== 32) return;
        live.keys.set(senderInstanceId, { key, generation: message.generation });
        if (live.roomJoined) await this.media?.setReceiveKey?.(senderInstanceId, key);
      }
      // SDP/ICE are never interpreted in an SFU session. The server, not an
      // arbitrary conversation member's end message, owns room termination.
      return;
    }
    switch (message.kind) {
      case 'restart':
        // Only the original caller creates offers, including when only the
        // callee changed networks. This avoids simultaneous-offer glare.
        if (
          live.view.outgoing &&
          live.remoteDescriptionSet &&
          (await this.authorizedRemoteSignal(live, senderInstanceId))
        )
          this.recoverConnection(live);
        break;
      case 'offer':
        if (!message.sdp) return;
        if (!fingerprintOf(message.sdp)) return this.refuseUnauthenticated('offer');
        if (live.remoteDescriptionSet) {
          if (live.view.outgoing || !(await this.authorizedRemoteSignal(live, senderInstanceId)))
            return;
          this.set({ phase: 'connecting' });
        }
        this.pendingFor(live.view.id).offer = message.sdp;
        if (live.view.phase === 'connecting') await this.answerOfferIfReady();
        break;
      case 'answer': {
        if (!message.sdp || !live.view.outgoing) return;
        if (!fingerprintOf(message.sdp)) return this.refuseUnauthenticated('answer');
        if (
          live.remoteDescriptionSet &&
          !(await this.authorizedRemoteSignal(live, senderInstanceId))
        )
          return;
        const answer: SessionDescription = { sdp: message.sdp };
        await this.withMedia(live.view.id, async (media) => {
          await media.acceptAnswer(answer);
          live.restartPending = false;
          live.remoteDescriptionSet = true;
          await this.drainCandidates(media);
        });
        this.set({
          phase: this.connectedPhase(live),
          answeredAt: live.view.answeredAt ?? new Date(this.ctx.now()).toISOString(),
        });
        break;
      }
      case 'ice': {
        const { candidates } = message;
        if (!candidates) return;
        await this.withMedia(live.view.id, async (media) => {
          if (live.remoteDescriptionSet) await media.addCandidates(candidates);
          else this.pendingFor(live.view.id).candidates.push(...candidates);
        });
        break;
      }
      case 'end':
        // They ended it, so the record is theirs to write.
        await this.finish((message.reason as CallEndReason) ?? 'hangup', false);
        break;
    }
  }

  /** Builds and sends the answer once BOTH the offer and this device's acceptance exist. */
  private async answerOfferIfReady(): Promise<void> {
    const live = this.live;
    if (!live || live.view.outgoing) return;
    const pending = this.pendingFor(live.view.id);
    const offerSdp = pending.offer;
    if (!offerSdp || live.view.phase !== 'connecting') return;
    pending.offer = null;
    await this.withMedia(live.view.id, async (media) => {
      this.streamCandidates(live.view.conversationId, media);
      if (live.remoteDescriptionSet) await this.refreshIce(media, live);
      else await this.prepare(media, live.view.id);
      const answer = await media.acceptOffer({ sdp: offerSdp });
      live.remoteDescriptionSet = true;
      await this.signal(
        live.view.conversationId,
        { kind: 'answer', sdp: answer.sdp },
        live.view.id,
      );
      this.streamCandidates(live.view.conversationId, media);
      await this.drainCandidates(media);
    });
    this.set({ phase: this.connectedPhase(live) });
  }

  /** A description with no DTLS fingerprint is an unauthenticated call. End it rather than connect it. */
  private async refuseUnauthenticated(what: 'offer' | 'answer'): Promise<void> {
    this.ctx.log.error?.(`the ${what} carries no DTLS fingerprint; ending the call`, {
      callId: this.live?.view.id,
    });
    await this.end('failed');
  }

  /** The buffer for a call, created on first use. Keyed by call id, so nothing is ever copied between two of them. */
  private pendingFor(callId: string): Pending {
    if (this.pending?.callId !== callId) this.pending = { callId, offer: null, candidates: [] };
    return this.pending;
  }

  // ---- the parts ------------------------------------------------------------

  /** Asks the server where the media may go, and hands it to the adapter without interpreting it. */
  private async prepare(media: CallMediaAdapter, callId: string): Promise<void> {
    const ice = await this.ctx.http.request({
      method: 'GET',
      path: `/v1/calls/${callId}/ice`,
      schema: iceServersResponseSchema,
      signer: this.ctx.signer,
    });
    if (
      this.current()?.id !== callId ||
      this.live?.closing ||
      this.current()?.phase === 'ended' ||
      Date.parse(ice.expiresAt) <= this.ctx.now()
    )
      throw new InvalidStateError('call ended');
    const live = this.requireLive();
    live.stopConnection?.();
    live.stopConnection = media.onConnectionState?.((state) => {
      if (this.live !== live || live.view.phase === 'ended') return;
      live.mediaConnected = state === 'connected';
      if (state === 'failed') {
        if (live.recovering) return;
        this.mediaFailure(live);
      } else if (live.view.phase !== 'ringing')
        this.set({ phase: state === 'connected' ? 'active' : 'connecting' });
      if (state === 'disconnected' && (live.remoteDescriptionSet || live.roomJoined))
        this.recoverConnection(live);
    });
    await media.prepare({
      group: this.live?.view.group,
      instanceId: this.ctx.instanceId,
      mode: this.live?.view.mode ?? 'voice',
      iceServers: ice.iceServers.map((s) => ({
        urls: [...s.urls],
        username: s.username,
        credential: s.credential,
      })),
      relayOnly: ice.relayOnly,
    });
    if (this.current()?.id !== callId || this.live?.closing || this.current()?.phase === 'ended')
      throw new InvalidStateError('call ended');
    await media.setMuted(live.view.muted);
    await media.setCameraEnabled(live.view.cameraOn);
  }

  private streamCandidates(conversationId: string, media: CallMediaAdapter): void {
    const live = this.live;
    if (!live || live.stopCandidates) return;
    live.stopCandidates = media.onCandidates((candidates) => {
      void this.signal(
        conversationId,
        { kind: 'ice', candidates: [...candidates] },
        live.view.id,
      ).catch((error) =>
        this.ctx.log.debug?.('sending candidates failed', { error: describeError(error) }),
      );
    });
  }

  private async authorizedRemoteSignal(
    live: Live,
    senderInstanceId?: string | null,
  ): Promise<boolean> {
    if (!senderInstanceId) return false;
    const { call } = await this.ctx.http.request({
      method: 'GET',
      path: `/v1/calls/${live.view.id}`,
      schema: callResponseSchema,
      signer: this.ctx.signer,
    });
    if (this.live !== live || live.view.phase === 'ended' || call.state !== 'active') return false;
    return live.view.outgoing
      ? call.participants.some(
          (participant) =>
            participant.instanceId === senderInstanceId &&
            participant.accountId !== this.ctx.accountId &&
            participant.state === 'joined',
        )
      : senderInstanceId === call.initiatorInstanceId;
  }

  private async refreshIce(media: CallMediaAdapter, live: Live): Promise<void> {
    if (!media.updateIce)
      throw new InvalidStateError('media adapter cannot recover its connection');
    const ice = await this.ctx.http.request({
      method: 'GET',
      path: `/v1/calls/${live.view.id}/ice`,
      schema: iceServersResponseSchema,
      signer: this.ctx.signer,
    });
    if (
      this.live !== live ||
      live.view.phase === 'ended' ||
      Date.parse(ice.expiresAt) <= this.ctx.now()
    )
      throw new InvalidStateError('call or relay grant expired');
    await media.updateIce({
      iceServers: ice.iceServers.map((server) => ({ ...server, urls: [...server.urls] })),
      relayOnly: ice.relayOnly,
    });
    if (this.live !== live || this.current()?.phase === 'ended')
      throw new InvalidStateError('call ended');
  }

  private recoverConnection(live: Live): void {
    const media = this.media;
    if (
      live.recovering ||
      live.restartPending ||
      this.live !== live ||
      live.view.phase === 'ended' ||
      !media
    )
      return;
    // Older injected adapters keep their previous failure behavior. The app's
    // adapter supports updateIce; no prepare fallback may discard P2P tracks.
    if (!live.view.group && !media.updateIce) return;
    if (!live.view.group && live.view.outgoing) live.restartPending = true;
    live.recoveryTimer = setTimeout(() => {
      if (this.live === live && live.view.phase !== 'ended') void this.failRecovery(live);
    }, 20_000);
    live.recovering = (async () => {
      try {
        if (live.view.group) {
          live.roomJoined = false;
          live.roomJoining = undefined;
          await this.joinGroup();
        } else {
          await this.refreshIce(media, live);
          if (live.view.outgoing) {
            const offer = await media.createOffer({ iceRestart: true });
            if (this.live !== live || live.view.phase === 'ended') return;
            if (!fingerprintOf(offer.sdp)) return this.refuseUnauthenticated('offer');
            await this.signal(
              live.view.conversationId,
              { kind: 'offer', sdp: offer.sdp },
              live.view.id,
            );
          } else {
            await this.signal(live.view.conversationId, { kind: 'restart' }, live.view.id);
          }
        }
      } catch (error) {
        if (this.live === live && live.view.phase !== 'ended') {
          this.ctx.log.warn?.('call network recovery failed', { error: describeError(error) });
          await this.failRecovery(live);
        }
      } finally {
        live.recovering = undefined;
        if (live.recoveryTimer) clearTimeout(live.recoveryTimer);
        live.recoveryTimer = undefined;
      }
    })();
  }

  private async failRecovery(live: Live): Promise<void> {
    try {
      await this.end('failed');
    } catch {
      // A broken network may also prevent reporting the end. It must never
      // leave capture alive or reject an unobserved recovery callback.
      if (this.live === live) await this.finish('failed', false);
    }
  }

  private async drainCandidates(media: CallMediaAdapter): Promise<void> {
    const live = this.live;
    if (!live) return;
    const pending = this.pendingFor(live.view.id);
    if (pending.candidates.length === 0) return;
    const waiting = pending.candidates.splice(0, pending.candidates.length);
    await media.addCandidates(waiting);
  }

  private async signal(
    conversationId: string,
    body: {
      kind: 'offer' | 'answer' | 'ice' | 'key' | 'restart' | 'end';
      sdp?: string;
      candidates?: string[];
      reason?: string;
      key?: string;
      generation?: number;
    },
    expectedCallId: string,
  ): Promise<void> {
    const live = this.live;
    if (
      !live ||
      live.view.id !== expectedCallId ||
      live.view.conversationId !== conversationId ||
      live.view.phase === 'ended'
    )
      return;
    await this.ctx.outbox.enqueueMessage(conversationId, {
      v: 1,
      t: 'call',
      ctl: true,
      callId: live.view.id,
      kind: body.kind,
      ...(body.sdp ? { sdp: body.sdp } : {}),
      ...(body.candidates ? { candidates: body.candidates } : {}),
      ...(body.reason ? { reason: body.reason } : {}),
      ...(body.key ? { key: body.key, generation: body.generation } : {}),
    });
  }

  /** Runs `fn` when there is an adapter; without one the call still rings and ends, it just carries no audio. */
  private async withMedia(
    callId: string,
    fn: (media: CallMediaAdapter) => Promise<void>,
  ): Promise<void> {
    if (!this.media) {
      this.ctx.log.debug?.('no media adapter: signalling only', { callId });
      return;
    }
    if (this.current()?.id !== callId || this.live?.closing || this.current()?.phase === 'ended')
      throw new InvalidStateError('call ended');
    const live = this.live;
    try {
      await fn(this.media);
    } catch (error) {
      if (live && (live.view.outgoing || live.view.phase !== 'ringing')) this.mediaFailure(live);
      throw error;
    }
    if (this.current()?.id !== callId || this.live?.closing || this.current()?.phase === 'ended')
      throw new InvalidStateError('call ended');
  }

  private mediaFailure(live: Live) {
    if (this.live !== live || live.closing || live.view.phase === 'ended') return;
    void this.finish('failed', false);
    // A participant's missing camera must not hang up a running room for
    // everyone. Only the origin can report that the room could not start.
    if (live.view.group && !live.view.outgoing) return;
    void this.ctx.http
      .request({
        method: 'POST',
        path: `/v1/calls/${live.view.id}/end`,
        body: { reason: 'failed' },
        schema: callResponseSchema,
        signer: this.ctx.signer,
      })
      .catch(() => undefined);
  }

  // Release local tracks immediately, before waiting for the network or a
  // server acknowledgement. Late offers and pending permissions cannot restart them.
  private release(live: Live) {
    if (live.closing) return live.closing;
    if (live.recoveryTimer) clearTimeout(live.recoveryTimer);
    live.recoveryTimer = undefined;
    live.stopCandidates?.();
    live.stopCandidates = null;
    live.keys.clear();
    live.stopConnection?.();
    live.stopConnection = undefined;
    this.pending = null;
    live.closing =
      this.media
        ?.close()
        .catch((error) =>
          this.ctx.log.warn?.('closing the media failed', { error: describeError(error) }),
        ) ?? Promise.resolve();
    return live.closing;
  }

  private async finish(reason: CallEndReason, writeLog = true): Promise<void> {
    const live = this.live;
    if (!live || live.view.phase === 'ended') return;
    this.set({ phase: 'ended', endReason: reason });
    await this.release(live);
    const { answeredAt } = live.view;
    const answered = answeredAt !== null;
    const outcome = answered
      ? 'answered'
      : reason === 'declined' || reason === 'declined_elsewhere'
        ? 'declined'
        : reason === 'cancelled'
          ? 'cancelled'
          : reason === 'failed'
            ? 'failed'
            : 'not_answered';
    if (!writeLog || this.stopped) return;
    try {
      await this.ctx.outbox.enqueueMessage(live.view.conversationId, {
        v: 1,
        t: 'call_log',
        callId: live.view.id,
        mode: live.view.mode,
        outcome,
        ...(answered ? { durationMs: Math.max(0, this.ctx.now() - Date.parse(answeredAt)) } : {}),
      });
    } catch (error) {
      this.ctx.log.warn?.('the call log could not be written', { error: describeError(error) });
    }
  }

  private connectedPhase(live: Live): CallPhase {
    return !this.media?.onConnectionState || live.mediaConnected ? 'active' : 'connecting';
  }

  private epoch(conversationId: string): number | null {
    const state = this.ctx.groups.get(conversationId);
    return state ? this.ctx.engine.epochOf(state) : null;
  }

  private async refreshGroupAuthority(live: Live): Promise<void> {
    try {
      const { call } = await this.ctx.http.request({
        method: 'GET',
        path: `/v1/calls/${live.view.id}`,
        schema: callResponseSchema,
        signer: this.ctx.signer,
      });
      if (this.live !== live || live.view.phase === 'ended') return;
      const me = call.participants.find((p) => p.instanceId === this.ctx.instanceId);
      if (call.state === 'ended' || !me || ['left', 'declined', 'missed'].includes(me.state)) {
        await this.finish(call.endReason ?? 'answered_elsewhere', false);
        return;
      }
      this.set({
        participants: call.participants
          .filter((p) => p.state === 'joined')
          .map(({ instanceId, accountId }) => ({ instanceId, accountId })),
      });
      if (call.state === 'active' && live.view.outgoing && !live.roomJoining && !live.roomJoined) {
        this.set({ phase: 'connecting', answeredAt: call.answeredAt });
        await this.joinGroup();
      }
      if (live.roomJoined && call.state === 'active')
        this.set({ phase: this.connectedPhase(live), answeredAt: call.answeredAt });
    } catch (error) {
      this.ctx.log.warn?.('reading group call authority failed', { error: describeError(error) });
    }
  }

  private async joinGroup(): Promise<void> {
    const live = this.requireLive();
    if (live.roomJoining) return live.roomJoining;
    if (live.roomJoined) return;
    const media = this.media;
    if (!media?.joinRoom || !media.setReceiveKey)
      throw new InvalidStateError('encrypted group media is unavailable');
    const { joinRoom, setReceiveKey } = media;
    const assertCurrent = () => {
      if (
        this.live !== live ||
        live.closing ||
        live.view.phase === 'ended' ||
        this.epoch(live.view.conversationId) !== live.epoch
      )
        throw new InvalidStateError('call ended');
    };
    live.roomJoining = (async () => {
      try {
        const ticket = await this.ctx.http.request({
          method: 'GET',
          path: `/v1/calls/${live.view.id}/token`,
          schema: callTokenResponseSchema,
          signer: this.ctx.signer,
        });
        assertCurrent();
        if (Date.parse(ticket.expiresAt) <= this.ctx.now())
          throw new InvalidStateError('room ticket expired');
        await this.prepare(media, live.view.id);
        assertCurrent();
        const key = randomBytes(32);
        live.sendKeyGeneration = Math.max(this.ctx.now(), (live.sendKeyGeneration ?? 0) + 1);
        await this.signal(
          live.view.conversationId,
          {
            kind: 'key',
            key: base64Encode(key),
            generation: live.sendKeyGeneration,
          },
          live.view.id,
        );
        assertCurrent();
        // Keys can arrive before the ring/answer. Replay only authenticated
        // decrypted records of this call; onCallMessage checks live authority.
        for (const record of this.ctx.model.eventsOf(live.view.conversationId)) {
          if (
            record.message?.t === 'call' &&
            record.message.callId === live.view.id &&
            record.message.kind === 'key'
          )
            await this.onCallMessage(
              live.view.conversationId,
              record.message,
              record.senderInstanceId,
            );
        }
        assertCurrent();
        await joinRoom.call(media, ticket, key);
        assertCurrent();
        for (const [id, received] of live.keys) await setReceiveKey.call(media, id, received.key);
        assertCurrent();
        live.roomJoined = true;
        await this.refreshGroupAuthority(live);
      } catch (error) {
        this.mediaFailure(live);
        throw error;
      }
    })();
    return live.roomJoining;
  }

  private requireLive(): Live {
    if (!this.live || this.live.view.phase === 'ended')
      throw new InvalidStateError('no call in progress');
    return this.live;
  }

  private set(patch: Partial<CallView>): void {
    if (!this.live || (this.live.view.phase === 'ended' && patch.phase !== 'ended')) return;
    this.live.view = { ...this.live.view, ...patch };
    this.invalidate();
  }

  private invalidate(): void {
    this.ctx.emitter.emit('call');
  }

  /**
   * The client is going away: an account switch, a sign-out, a reset.
   *
   * This CLOSES the media. It used to drop only the candidate listener, which
   * left the peer connection and — the part that matters — the microphone and
   * camera running for the life of the process on any device that switched
   * account mid-call.
   */
  stop(): void {
    this.stopped = true;
    this.unwatchConversations();
    if (this.live) {
      this.set({ phase: 'ended', endReason: 'hangup' });
      void this.release(this.live);
    }
  }
}

/**
 * The `a=fingerprint` value of an SDP.
 *
 * Read here rather than taken on trust from the sender: the fingerprint that
 * matters is the one IN the description the media will use, and a sender that
 * claimed a different one would be claiming something the SDP itself refutes.
 */
export function fingerprintOf(sdp: string): string {
  return /^a=fingerprint:(.+)$/m.exec(sdp)?.[1].trim() ?? '';
}
