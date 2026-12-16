/**
 * The retry policy every push outbox shares: the chat's (`instance_deliveries`, `workers/deliveryWorker.ts`) and the
 * channels' (`push_outbox`, `services/channels/channelPush.ts`). One lease, one backoff, one dead letter.
 */

export const DELIVERY_LEASE_MS = 30_000;
export const MAX_DELIVERY_ATTEMPTS = 20;
const MAX_BACKOFF_MS = 60 * 60 * 1_000;

/** `min(2^attempts s, 1h)`. */
export function backoffMs(attempts: number): number {
  return Math.min(1_000 * 2 ** Math.min(attempts, 30), MAX_BACKOFF_MS);
}
