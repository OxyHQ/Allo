/**
 * `client_instances` — every query that touches an installation's row.
 *
 * Routes never build SQL; they call these. Every function takes the handle
 * last, defaulting to the pool, so a caller inside a transaction passes its
 * own and one outside it passes nothing.
 *
 * `pushToken` is a protected column (`db/protectedColumns.ts`): the only
 * reader that returns it is {@link findPushTarget}, for the delivery worker.
 */

import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { publicColumns } from '@oxy.so/db/assert';
import { uuidv7 } from '@oxy.so/db';
import { getDb, type AlloDatabaseOrTransaction } from '../index';
import { PROTECTED_COLUMNS } from '../protectedColumns';
import {
  clientInstances,
  type InstancePlatform,
  type InstancePushProvider,
  type InstanceStatus,
} from '../schema/instances';

/** Every column but the push token. What a route may read. */
export const INSTANCE_COLUMNS = publicColumns(clientInstances, PROTECTED_COLUMNS);
export type InstanceRow = {
  [K in keyof typeof INSTANCE_COLUMNS]: (typeof clientInstances.$inferSelect)[K];
};

export interface InsertInstanceInput {
  accountId: string;
  appId: string;
  platform: InstancePlatform;
  displayName: string;
  signingPublicKey: string;
  /** Raw 32-byte X25519 public key, base64. Required at registration since Phase 3. */
  transferPublicKey: string;
  status: InstanceStatus;
  enrollmentChallenge: string | null;
  /** The verified Oxy application of a device (`POST /v1/devices`); absent for the retired flow. */
  clientApplicationId?: string | null;
}

export async function insertInstance(
  input: InsertInstanceInput,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<InstanceRow> {
  const now = new Date();
  const [row] = await db
    .insert(clientInstances)
    .values({
      id: uuidv7(),
      accountId: input.accountId,
      appId: input.appId,
      platform: input.platform,
      displayName: input.displayName,
      signingPublicKey: input.signingPublicKey,
      transferPublicKey: input.transferPublicKey,
      status: input.status,
      enrollmentChallenge: input.enrollmentChallenge,
      clientApplicationId: input.clientApplicationId ?? null,
      enrolledAt: input.status === 'active' ? now : null,
      lastSeenAt: now,
    })
    .returning(INSTANCE_COLUMNS);
  return row;
}

export async function findInstanceById(
  id: string,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<InstanceRow | null> {
  const [row] = await db
    .select(INSTANCE_COLUMNS)
    .from(clientInstances)
    .where(eq(clientInstances.id, id))
    .limit(1);
  return row ?? null;
}

/**
 * The row, locked for the rest of `tx` (`FOR UPDATE`): what a revocation reads before it writes, so two revocations of
 * one device run one after the other and the second sees the first's `revoked`.
 */
export async function lockInstanceById(
  id: string,
  tx: AlloDatabaseOrTransaction,
): Promise<InstanceRow | null> {
  const [row] = await tx
    .select(INSTANCE_COLUMNS)
    .from(clientInstances)
    .where(eq(clientInstances.id, id))
    .limit(1)
    .for('update');
  return row ?? null;
}

/** The account's installation holding this signing key (unique per account), none when there is none. */
export async function findInstanceBySigningKey(
  accountId: string,
  signingPublicKey: string,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<InstanceRow | null> {
  const [row] = await db
    .select(INSTANCE_COLUMNS)
    .from(clientInstances)
    .where(
      and(
        eq(clientInstances.accountId, accountId),
        eq(clientInstances.signingPublicKey, signingPublicKey),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function findInstancesByIds(
  ids: readonly string[],
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<InstanceRow[]> {
  if (ids.length === 0) return [];
  return db
    .select(INSTANCE_COLUMNS)
    .from(clientInstances)
    .where(inArray(clientInstances.id, [...ids]));
}

export async function listInstancesByAccount(
  accountId: string,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<InstanceRow[]> {
  return db
    .select(INSTANCE_COLUMNS)
    .from(clientInstances)
    .where(eq(clientInstances.accountId, accountId))
    .orderBy(asc(clientInstances.createdAt), asc(clientInstances.id));
}

/**
 * Every ACTIVE instance of these accounts, in one query.
 *
 * What a fan-out needs: a ring goes to every device of every callee, and doing
 * that as one lookup per account is how a group call becomes a dozen round
 * trips before it makes a sound.
 */
export async function listActiveInstancesForAccounts(
  accountIds: readonly string[],
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<InstanceRow[]> {
  if (accountIds.length === 0) return [];
  return db
    .select(INSTANCE_COLUMNS)
    .from(clientInstances)
    .where(
      and(
        inArray(clientInstances.accountId, [...accountIds]),
        eq(clientInstances.status, 'active'),
      ),
    )
    .orderBy(
      asc(clientInstances.accountId),
      asc(clientInstances.createdAt),
      asc(clientInstances.id),
    );
}

export async function listInstancesByAccountAndStatus(
  accountId: string,
  status: InstanceStatus,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<InstanceRow[]> {
  return db
    .select(INSTANCE_COLUMNS)
    .from(clientInstances)
    .where(and(eq(clientInstances.accountId, accountId), eq(clientInstances.status, status)))
    .orderBy(asc(clientInstances.createdAt), asc(clientInstances.id));
}

/**
 * How many active instances an account has, read under `FOR UPDATE` on the
 * matching rows when called inside a transaction, so two simultaneous first
 * registrations cannot both see zero and both become active. The lock is on
 * the existing rows; when there are none there is nothing to lock, and two
 * concurrent bootstraps on a brand-new account both succeed — accepted, and
 * stated here rather than hidden: it takes two installations racing to the
 * same never-seen account within one round trip, and the outcome is two
 * active instances, which the owner can revoke.
 */
export async function countActiveInstances(
  accountId: string,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<number> {
  const rows = await db
    .select({ id: clientInstances.id })
    .from(clientInstances)
    .where(and(eq(clientInstances.accountId, accountId), eq(clientInstances.status, 'active')))
    .for('update');
  return rows.length;
}

export interface ActivateInstanceInput {
  approvedByInstanceId: string;
  approvalSignature: string;
}

/**
 * `pending` → `active`. Returns null when the row was not pending (already
 * resolved). The challenge is KEPT: it is what the approval signature was made
 * over, and once signed it is published so any client can verify the chain
 * (`publishedChallenge` in `services/platform/wire.ts`).
 */
export async function activateInstance(
  id: string,
  input: ActivateInstanceInput,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<InstanceRow | null> {
  const now = new Date();
  const [row] = await db
    .update(clientInstances)
    .set({
      status: 'active',
      approvedByInstanceId: input.approvedByInstanceId,
      approvalSignature: input.approvalSignature,
      enrolledAt: now,
      updatedAt: now,
    })
    .where(and(eq(clientInstances.id, id), eq(clientInstances.status, 'pending')))
    .returning(INSTANCE_COLUMNS);
  return row ?? null;
}

/** Any status → `revoked`. Idempotent: returns the row either way, null when it does not exist. */
export async function revokeInstance(
  id: string,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<InstanceRow | null> {
  const now = new Date();
  const [row] = await db
    .update(clientInstances)
    .set({
      status: 'revoked',
      enrollmentChallenge: null,
      revokedAt: sql`coalesce(${clientInstances.revokedAt}, ${now.toISOString()}::timestamptz)`,
      pushProvider: null,
      pushToken: null,
      callPushToken: null,
      callPushProvider: null,
      updatedAt: now,
    })
    .where(eq(clientInstances.id, id))
    .returning(INSTANCE_COLUMNS);
  return row ?? null;
}

/**
 * Set the transfer key of an instance registered before the column existed
 * (or rotate it). Returns the row after, null when the instance does not exist.
 */
export async function setTransferPublicKey(
  id: string,
  transferPublicKey: string,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<InstanceRow | null> {
  const [row] = await db
    .update(clientInstances)
    .set({ transferPublicKey, updatedAt: new Date() })
    .where(eq(clientInstances.id, id))
    .returning(INSTANCE_COLUMNS);
  return row ?? null;
}

/**
 * Gives `token` to ONE device: the app installation that holds it now. A phone's token is the app's, not the account's,
 * so a device of another account it was given to before (the person switched accounts, or signed out without reaching
 * Allo) stops getting pushes on this phone in the same step. Run in a transaction (`setInstancePushToken`).
 */
export async function setPushToken(
  id: string,
  provider: InstancePushProvider,
  token: string,
  db: AlloDatabaseOrTransaction,
  /** The Oxy device of the session that gave the token (`getOxyDeviceId`), null when Oxy named none. */
  oxyDeviceId: string | null = null,
): Promise<void> {
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`push:${provider}:${token}`}, 0))`,
  );
  await db
    .update(clientInstances)
    .set({ pushProvider: null, pushToken: null, updatedAt: new Date() })
    .where(
      and(
        eq(clientInstances.pushProvider, provider),
        eq(clientInstances.pushToken, token),
        ne(clientInstances.id, id),
      ),
    );
  await db
    .update(clientInstances)
    .set({ pushProvider: provider, pushToken: token, oxyDeviceId, updatedAt: new Date() })
    .where(eq(clientInstances.id, id));
}

export async function clearPushToken(
  id: string,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<void> {
  await db
    .update(clientInstances)
    .set({ pushProvider: null, pushToken: null, updatedAt: new Date() })
    .where(eq(clientInstances.id, id));
}

/** Clear a token the provider rejected — but only if it is still the one that was rejected. */
export async function clearRejectedPushToken(
  id: string,
  token: string,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<void> {
  await db
    .update(clientInstances)
    .set({ pushProvider: null, pushToken: null, updatedAt: new Date() })
    .where(and(eq(clientInstances.id, id), eq(clientInstances.pushToken, token)));
}

export interface PushTarget {
  instanceId: string;
  accountId: string;
  status: InstanceStatus;
  platform: InstancePlatform;
  pushProvider: InstancePushProvider | null;
  /** The protected column, read on purpose: this is the worker's opt-in. */
  pushToken: string | null;
  /** The Oxy application the instance is (null for the retired enrollment flow's). */
  clientApplicationId: string | null;
  /** The Oxy device its session belonged to when it gave its token (`services/push/oneDevice.ts`). */
  oxyDeviceId: string | null;
}

/** The delivery worker's read. The ONE place `push_token` leaves the table. */
export async function findPushTargets(
  ids: readonly string[],
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<PushTarget[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({
      instanceId: clientInstances.id,
      accountId: clientInstances.accountId,
      status: clientInstances.status,
      platform: clientInstances.platform,
      pushProvider: clientInstances.pushProvider,
      pushToken: clientInstances.pushToken,
      clientApplicationId: clientInstances.clientApplicationId,
      oxyDeviceId: clientInstances.oxyDeviceId,
    })
    .from(clientInstances)
    .where(inArray(clientInstances.id, [...ids]));
  return rows;
}

export async function touchLastSeen(
  id: string,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<void> {
  await db
    .update(clientInstances)
    .set({ lastSeenAt: new Date() })
    .where(eq(clientInstances.id, id));
}

/** Claim the installation token for ONE enrolled instance, including account switches. */
export async function setCallPushToken(
  id: string,
  provider: 'apns' | 'fcm',
  token: string,
  db: AlloDatabaseOrTransaction,
): Promise<void> {
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`call-push:${provider}:${token}`}, 0))`,
  );
  await db
    .update(clientInstances)
    .set({ callPushProvider: null, callPushToken: null })
    .where(
      and(eq(clientInstances.callPushProvider, provider), eq(clientInstances.callPushToken, token)),
    );
  await db
    .update(clientInstances)
    .set({ callPushProvider: provider, callPushToken: token, updatedAt: new Date() })
    .where(and(eq(clientInstances.id, id), eq(clientInstances.status, 'active')));
}
export async function clearCallPushToken(
  id: string,
  db: AlloDatabaseOrTransaction,
  expectedToken?: string,
): Promise<void> {
  await db
    .update(clientInstances)
    .set({ callPushProvider: null, callPushToken: null })
    .where(
      and(
        eq(clientInstances.id, id),
        expectedToken === undefined ? undefined : eq(clientInstances.callPushToken, expectedToken),
      ),
    );
}
