/**
 * One notification per phone (the coordinator's decision, 2026-12-16): Allo and Mention on one phone are two devices of
 * the account (ADR 0003, 5), and each used to ring for the same message. They share one Oxy device session
 * (ADR 0029's DeviceSession), whose id Oxy's session validation names (`getOxyDeviceId`) and the device recorded when it
 * gave its push token (`client_instances.oxy_device_id`). So a chat or channel notification goes once per
 * (account, Oxy device), to the app preferred for chats: Allo when it is there, else the other app (a phone with only
 * Mention still rings).
 *
 * A device with no Oxy device id (Oxy named none: no shared host on Android, another browser origin) is its own phone:
 * it is always pushed, so nothing is ever lost. The rule picks among devices that can be pushed (active, holding a
 * token); between two of the same app, the oldest id wins, so the answer is stable.
 */

import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { ALLO_APPLICATION_ID } from '../../config/oxyApplication';
import type { AlloDatabaseOrTransaction } from '../../db';
import type { PushTarget } from '../../db/platform/instanceRepository';
import { clientInstances } from '../../db/schema/instances';

type Candidate = Pick<
  PushTarget,
  'instanceId' | 'accountId' | 'clientApplicationId' | 'oxyDeviceId'
>;

/** Allo first, then by id: the device of a phone that takes its notifications. */
function preferred(a: Candidate, b: Candidate): number {
  const rank = (c: Candidate) => (c.clientApplicationId === ALLO_APPLICATION_ID ? 0 : 1);
  return (
    rank(a) - rank(b) || (a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0)
  );
}

const phoneOf = (c: Candidate) => `${c.accountId}\u0000${c.oxyDeviceId}`;

/** Among pushable devices, the ones another app on the same phone takes the notification for. Pure. */
export function yieldingAmong(candidates: readonly Candidate[]): Set<string> {
  const winners = new Map<string, Candidate>();
  for (const candidate of candidates) {
    if (!candidate.oxyDeviceId) continue;
    const phone = phoneOf(candidate);
    const current = winners.get(phone);
    if (!current || preferred(candidate, current) < 0) winners.set(phone, candidate);
  }
  const yielding = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate.oxyDeviceId) continue;
    if (winners.get(phoneOf(candidate))?.instanceId !== candidate.instanceId)
      yielding.add(candidate.instanceId);
  }
  return yielding;
}

/**
 * The targets that do not take this notification because another app on the same phone does. Reads the phones'
 * other pushable devices, so a Mention device yields even when Allo's device is not among `targets`.
 */
export async function devicesThatYield(
  targets: readonly PushTarget[],
  db: AlloDatabaseOrTransaction,
): Promise<Set<string>> {
  const onPhones = targets.filter((target) => target.oxyDeviceId);
  if (onPhones.length === 0) return new Set();
  const siblings = await db
    .select({
      instanceId: clientInstances.id,
      accountId: clientInstances.accountId,
      clientApplicationId: clientInstances.clientApplicationId,
      oxyDeviceId: clientInstances.oxyDeviceId,
    })
    .from(clientInstances)
    .where(
      and(
        inArray(clientInstances.accountId, [
          ...new Set(onPhones.map((target) => target.accountId)),
        ]),
        inArray(clientInstances.oxyDeviceId, [
          ...new Set(onPhones.map((target) => target.oxyDeviceId as string)),
        ]),
        eq(clientInstances.status, 'active'),
        isNotNull(clientInstances.pushToken),
      ),
    );
  const yielding = yieldingAmong(siblings);
  return new Set(onPhones.map((target) => target.instanceId).filter((id) => yielding.has(id)));
}
