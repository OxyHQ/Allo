/**
 * One revocation of a device (ADR 0003, 3.3), whatever asked for it: the person's Remove (`DELETE /v1/devices/:id`, and
 * the retired `DELETE /v1/instances/:id`), an installation that registers again in place of its lost state
 * (`POST /v1/devices` with `replaces`), and the one-time repair (`db/deviceRepair.ts`).
 *
 * Atomic: the row is read under `FOR UPDATE` in the same transaction that writes it, so two revocations of one device
 * run one after the other and only the first writes anything (one `revoked` entry in the directory, one
 * `instance_revoked` per conversation). The transaction also holds the Key Transparency publish lock, so the removal
 * lands in the first epoch published after it commits: `ktEpoch`, which every member's device reads as "not before"
 * when it checks its verified list and commits the MLS Remove (the [E2E] elector).
 */
import type { AlloTransaction } from '../../db';
import {
  listConversationIdsWithLiveLeaf,
  markLeafRemoved,
} from '../../db/platform/conversationRepository';
import { appendDeviceDirectoryUpdate } from '../../db/platform/deviceDirectoryRepository';
import { appendControlEvent } from '../../db/platform/eventRepository';
import {
  lockInstanceById,
  revokeInstance as revokeInstanceRow,
  type InstanceRow,
} from '../../db/platform/instanceRepository';
import { getRealtime } from '../../runtime/realtime';
import { announceEpoch, firstEpochAfterWithin, schedulePublish } from '../kt/ktDirectory';

/** What a revocation leaves to do once its transaction commits: the conversations to nudge, and who to nudge in each. */
export type RevocationNudges = Map<string, string[]>;

export interface Revocation {
  /** The row as it was, read under the lock. */
  readonly target: InstanceRow;
  /** The row as it is now (`revoked`). */
  readonly row: InstanceRow;
  /** False when it was revoked already: nothing was written, and nothing is announced. */
  readonly revokedNow: boolean;
  readonly nudges: RevocationNudges;
  /** For a device of the Key Transparency log, the first epoch whose list can lack it; null otherwise. */
  readonly ktEpoch: number | null;
}

/**
 * Revokes the instance `id` inside `tx`: the row, the account's directory (a device of the log), and every conversation
 * it holds a live leaf in (the leaf `removed` with no epoch, `instance_revoked` appended for the other leaves). None
 * when there is no such row, or it belongs to another account than `accountId` (when given). `announceRevoked` tells the
 * sockets after the commit.
 */
export async function revokeWithin(
  id: string,
  tx: AlloTransaction,
  options: { accountId?: string } = {},
): Promise<Revocation | null> {
  const target = await lockInstanceById(id, tx);
  if (!target || (options.accountId !== undefined && target.accountId !== options.accountId)) {
    return null;
  }
  if (target.status === 'revoked') {
    return { target, row: target, revokedNow: false, nudges: new Map(), ktEpoch: null };
  }
  const conversationIds = await listConversationIdsWithLiveLeaf(target.id, tx);
  const row = await revokeInstanceRow(target.id, tx);
  if (!row) throw new Error(`instance ${target.id} vanished under its lock`);
  let ktEpoch: number | null = null;
  if (target.clientApplicationId && target.transferPublicKey) {
    ktEpoch = await firstEpochAfterWithin(tx);
    await appendDeviceDirectoryUpdate(
      {
        accountId: target.accountId,
        instanceId: target.id,
        action: 'revoked',
        applicationId: target.clientApplicationId,
        platform: target.platform,
        signingPublicKey: target.signingPublicKey,
        transferPublicKey: target.transferPublicKey,
      },
      tx,
    );
  }
  const nudges: RevocationNudges = new Map();
  for (const conversationId of conversationIds) {
    await markLeafRemoved(conversationId, target.id, null, tx);
    const appended = await appendControlEvent(
      {
        conversationId,
        control: {
          t: 'instance_revoked',
          instanceId: target.id,
          accountId: target.accountId,
          ...(ktEpoch !== null ? { ktEpoch } : {}),
        },
        excludeInstanceIds: [target.id],
      },
      tx,
    );
    nudges.set(conversationId, appended.recipients);
  }
  return { target, row, revokedNow: true, nudges, ktEpoch };
}

/** After `revokeWithin`'s transaction: the account's sockets, the conversations' members, the device's own socket, the log. */
export async function announceRevoked(revocation: Revocation): Promise<void> {
  if (!revocation.revokedNow) return;
  const { target, nudges, ktEpoch } = revocation;
  const realtime = getRealtime();
  realtime.instanceRevoked(target.accountId, {
    instanceId: target.id,
    accountId: target.accountId,
    ...(ktEpoch !== null ? { ktEpoch } : {}),
  });
  for (const [conversationId, recipients] of nudges) realtime.nudge(recipients, { conversationId });
  await realtime.disconnectInstance(target.id);
  if (ktEpoch !== null) schedulePublish(announceEpoch);
}
