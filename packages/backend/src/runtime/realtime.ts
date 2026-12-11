/**
 * The seam between domain code and Socket.IO.
 *
 * Presence is deliberately NOT here. Everything below is a room emit a route
 * or a worker asks for; presence is per SOCKET, decided by what that socket
 * said it was showing, and it belongs to `presenceHub.ts`.
 *
 * Routes and workers emit through {@link getRealtime}; without a server set
 * (tests, one-shot scripts) every call is a no-op. Importing this module never
 * creates a server. `src/runtime/socket.ts` builds the real implementation.
 */

import type {
  ChannelPostEvent,
  DeviceAddedEvent,
  KtEpochEvent,
  PendingReadyEvent,
  CallIncomingEvent,
  CallUpdatedEvent,
  HistoryOfferEvent,
  InstanceApprovedEvent,
  InstanceRevokedEvent,
  KeyPackagesLowEvent,
  StatusPostedEvent,
  SyncNudgeEvent,
  TypingEvent,
} from '@allo/shared-types';

export interface Realtime {
  /** `sync.nudge` to each instance's room: something is waiting in its stream. */
  nudge(instanceIds: readonly string[], event: SyncNudgeEvent): void;
  instanceApproved(instanceId: string, event: InstanceApprovedEvent): void;
  instanceRevoked(accountId: string, event: InstanceRevokedEvent): void;
  /** `device.added` to every socket of the account: a device registered itself (ADR 0003, 3.3). */
  deviceAdded(accountId: string, event: DeviceAddedEvent): void;
  /** `kt.epoch` to every socket of each account an epoch changed: its devices check their own list (ADR 0003, 3.2). */
  ktEpoch(accountIds: readonly string[], event: KtEpochEvent): void;
  /**
   * `pending.ready` to every socket of each sender account waiting for `recipient`'s first device: it is in the log now,
   * and their devices deliver what they queued (deferred delivery, ADR 0003).
   */
  pendingReady(accountIds: readonly string[], event: PendingReadyEvent): void;
  /** `channel.post` to every socket of each follower account that has not muted the channel (ADR 0004). */
  channelPosted(accountIds: readonly string[], event: ChannelPostEvent): void;
  keyPackagesLow(instanceId: string, event: KeyPackagesLowEvent): void;
  /** `history.offer` to the recipient instance's room: another instance of its account offered it history. */
  historyOffer(instanceId: string, event: HistoryOfferEvent): void;
  /** `status.posted` to a recipient instance's room: something it holds a key for was posted. */
  statusPosted(instanceId: string, event: StatusPostedEvent): void;
  /** `call.incoming` to a rung device's room: somebody is calling. */
  callIncoming(instanceId: string, event: CallIncomingEvent): void;
  /** `call.updated` to a device that was rung or did the ringing: the call moved. */
  callUpdated(instanceId: string, event: CallUpdatedEvent): void;
  typing(instanceIds: readonly string[], event: TypingEvent): void;
  /** Whether at least one socket of the instance is connected — across every task when the Redis adapter is attached. */
  isInstanceConnected(instanceId: string): Promise<boolean>;
  /** Disconnect every socket of the instance; the next handshake is refused by the signature check. */
  disconnectInstance(instanceId: string): Promise<void>;
}

/** The implementation every emit falls back to: silence. */
export const NOOP_REALTIME: Realtime = {
  nudge: () => undefined,
  instanceApproved: () => undefined,
  instanceRevoked: () => undefined,
  deviceAdded: () => undefined,
  ktEpoch: () => undefined,
  pendingReady: () => undefined,
  channelPosted: () => undefined,
  keyPackagesLow: () => undefined,
  historyOffer: () => undefined,
  statusPosted: () => undefined,
  callIncoming: () => undefined,
  callUpdated: () => undefined,
  typing: () => undefined,
  isInstanceConnected: async () => false,
  disconnectInstance: async () => undefined,
};

let current: Realtime = NOOP_REALTIME;

export function setRealtime(realtime: Realtime): void {
  current = realtime;
}

export function getRealtime(): Realtime {
  return current;
}

export function clearRealtime(realtime?: Realtime): void {
  if (!realtime || current === realtime) current = NOOP_REALTIME;
}
