/**
 * A device's lifecycle beside its registration (`deviceService.ts`): the nudge when an account's device becomes active,
 * revocation, and the push tokens.
 */

import type { ClientInstance, SetPushTokenRequest } from '@allo/shared-types';
import { getDb, type AlloDatabase } from '../../db';
import { listConversationsAwaitingAccountLeaf } from '../../db/platform/conversationRepository';
import {
  clearCallPushToken,
  clearPushToken,
  setCallPushToken,
  setPushToken,
} from '../../db/platform/instanceRepository';
import { announceRevoked, revokeWithin } from './deviceRevocation';
import { getRealtime } from '../../runtime/realtime';
import { notFound } from '../../utils/httpErrors';
import { toClientInstance } from './wire';
import { logger } from '../../utils/logger';

export interface InstanceServiceDeps {
  db?: AlloDatabase;
}

/**
 * An instance just became `active`. A conversation may already count its
 * account as a `joined` member with NO active leaf — created while the account
 * had no instance to add — and its electors would otherwise notice the new
 * leaf only on their sync interval. Nudge every active leaf of each such
 * conversation so an elector adds it now. Called after the activating
 * transaction has committed, so a nudged client that syncs at once sees the
 * instance in the account's listing.
 */
export async function nudgeConversationsAwaitingAccount(
  accountId: string,
  db: AlloDatabase,
): Promise<void> {
  // Best effort: the activating write has committed, and a failed nudge must
  // not turn a successful registration into a 500. The members still find the
  // new device on their next sync.
  try {
    const awaiting = await listConversationsAwaitingAccountLeaf(accountId, db);
    const realtime = getRealtime();
    for (const { conversationId, activeLeafInstanceIds } of awaiting) {
      realtime.nudge(activeLeafInstanceIds, { conversationId });
    }
  } catch (error) {
    logger.warn('nudging conversations awaiting an account failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Revoke: status `revoked`; every conversation where the instance holds a live
 * leaf gets the leaf marked `removed` (with no epoch — no commit has removed it
 * from the MLS group yet) and a `control` event to every other active leaf;
 * then the instance's sockets are cut. The revoked instance hears
 * `instance.revoked` on the account room before the disconnect.
 *
 * The caller is an ACCOUNT, not an instance: the target must belong to it,
 * which `revokeWithin` enforces.
 */
export async function revokeInstance(
  accountId: string,
  targetId: string,
  deps: InstanceServiceDeps = {},
): Promise<ClientInstance> {
  const db = deps.db ?? getDb();
  const revocation = await db.transaction((tx) => revokeWithin(targetId, tx, { accountId }));
  if (!revocation) throw notFound('Instance not found');
  await announceRevoked(revocation);
  return toClientInstance(revocation.row);
}

export async function setInstancePushToken(
  instanceId: string,
  request: SetPushTokenRequest,
  deps: InstanceServiceDeps = {},
): Promise<void> {
  await (deps.db ?? getDb()).transaction((tx) =>
    setPushToken(instanceId, request.provider, request.token, tx),
  );
}

export async function clearInstancePushToken(
  instanceId: string,
  deps: InstanceServiceDeps = {},
): Promise<void> {
  await clearPushToken(instanceId, deps.db ?? getDb());
}

/** The device's VoIP token for incoming calls (`PUT /v1/devices/me/call-push`), apart from its chat token. */
export async function setInstanceCallPushToken(
  id: string,
  body: { provider: 'fcm' | 'apns'; token: string },
): Promise<void> {
  await getDb().transaction((tx) => setCallPushToken(id, body.provider, body.token, tx));
}

export async function clearInstanceCallPushToken(id: string): Promise<void> {
  await clearCallPushToken(id, getDb());
}
