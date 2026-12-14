/**
 * Devices of the new system (ADR 0003, 3.1–3.3): an app installation registers itself with the account's Oxy session
 * as a listed first-party app, and is ACTIVE at once (B1): no `pending`, no challenge, no approval. The same transaction
 * appends the device to the account's directory (published in the next Key Transparency epoch, B2), and every other
 * socket of the account hears `device.added` (its devices list in Settings changed; nothing is said in the chats).
 * Removal is `revokeInstance`, which also records the change.
 *
 * An installation whose stored state stopped opening registers again naming the device it was (`replaces`): that device
 * is revoked in the same transaction, so one installation is one device of the account and a lost state leaves no ghost.
 *
 * Which app it is (B6, Telegram's model): an Oxy app assertion when one is sent (the web's, by its origin), verified
 * for this session and person; else, for an Android device only, the public Oxy client id it declares, read in Oxy's
 * registry (no attestation: the session, Key Transparency, the alert on every other device and Remove are the
 * protection). An app outside the first-party list, a bad assertion, or neither is refused.
 */
import {
  verifyAppAssertion,
  type OxyAppAssertionSession,
  type VerifyAppAssertionOptions,
  type VerifiedAppAssertion,
} from '@oxy.so/core/server';
import type { RegisterDeviceRequest, RegisterDeviceResponse } from '@allo/shared-types';
import { getDb, type AlloDatabase } from '../../db';
import { appendDeviceDirectoryUpdate } from '../../db/platform/deviceDirectoryRepository';
import {
  findInstanceById,
  insertInstance,
  type InstanceRow,
} from '../../db/platform/instanceRepository';
import { readFirstPartyDeviceApps } from '../../config/firstPartyDevices';
import { oxy } from '../../oxy';
import { getRealtime } from '../../runtime/realtime';
import { announceEpoch, schedulePublish } from '../kt/ktDirectory';
import { AlloHttpError, forbidden, notFound, unauthorized } from '../../utils/httpErrors';
import { logger } from '../../utils/logger';
import {
  announceRevoked,
  nudgeConversationsAwaitingAccount,
  revokeWithin,
  type RevocationNudges,
} from './instanceService';
import { toClientInstance } from './wire';

/** Every first-party device is a device of the same conversations (B5). */
export const FIRST_PARTY_APP_SPACE = 'allo';

export interface DeviceServiceDeps {
  db?: AlloDatabase;
  /** The listed first-party applications; defaults to `ALLO_DEVICE_APPLICATION_IDS`. */
  firstPartyApps?: ReadonlySet<string>;
  /** Replaces Oxy's verification (tests); defaults to `verifyAppAssertion` with Oxy's JWKS. */
  verifyAssertion?: (
    token: string | null,
    options: VerifyAppAssertionOptions,
  ) => Promise<VerifiedAppAssertion | null>;
  /** The application of a public Oxy client id, none when Oxy knows none (tests); defaults to Oxy's registry. */
  resolveClient?: (clientId: string) => Promise<string | null>;
}

/** The application id Oxy's registry gives a public client id (`GET /auth/oauth/client/:clientId`), none when unknown. */
async function resolveClientWithOxy(clientId: string): Promise<string | null> {
  try {
    const application = await oxy.apps.getPublic(clientId);
    return application?.id ?? null;
  } catch {
    return null;
  }
}

/** The device's application: the verified assertion's, or an Android device's declared client id's (B6). */
async function deviceApplication(
  session: OxyAppAssertionSession,
  assertion: string | null,
  request: RegisterDeviceRequest,
  deps: DeviceServiceDeps,
): Promise<string> {
  if (assertion) {
    const verify = deps.verifyAssertion ?? verifyAppAssertion;
    const app = await verify(assertion, { session });
    if (!app) throw forbidden('The app assertion is not valid for this session');
    return app.applicationId;
  }
  if (request.platform === 'android' && request.clientId) {
    const resolve = deps.resolveClient ?? resolveClientWithOxy;
    const applicationId = await resolve(request.clientId);
    if (!applicationId) throw forbidden('Oxy knows no application for this client id');
    return applicationId;
  }
  throw forbidden(
    'A device registers with an Oxy app assertion (X-Oxy-App-Assertion), or on Android with its client id',
  );
}

export async function registerDevice(
  session: OxyAppAssertionSession | null,
  assertion: string | null,
  request: RegisterDeviceRequest,
  deps: DeviceServiceDeps = {},
): Promise<RegisterDeviceResponse> {
  if (!session) throw unauthorized('A device registers with an Oxy session');
  const app = { applicationId: await deviceApplication(session, assertion, request, deps) };
  const listed = deps.firstPartyApps ?? readFirstPartyDeviceApps();
  if (!listed.has(app.applicationId)) {
    throw forbidden('This app is not a first-party Allo device');
  }
  const db = deps.db ?? getDb();
  const { row, updateId, replaced } = await db.transaction(async (tx) => {
    // The device this installation was: the same account's, revoked here so it never stays beside the new one.
    let replaced: { target: InstanceRow; nudges: RevocationNudges } | null = null;
    if (request.replaces) {
      const target = await findInstanceById(request.replaces, tx);
      if (
        !target ||
        target.accountId !== session.userId ||
        target.appId !== FIRST_PARTY_APP_SPACE
      ) {
        throw notFound('The device to replace is not a device of this account');
      }
      if (target.status !== 'revoked') {
        const { nudges } = await revokeWithin(target, tx);
        replaced = { target, nudges };
      } else {
        replaced = { target, nudges: new Map() };
      }
    }
    let inserted: InstanceRow;
    try {
      inserted = await insertInstance(
        {
          accountId: session.userId,
          appId: FIRST_PARTY_APP_SPACE,
          platform: request.platform,
          displayName: request.displayName,
          signingPublicKey: request.signingPublicKey,
          transferPublicKey: request.transferPublicKey,
          status: 'active',
          enrollmentChallenge: null,
          clientApplicationId: app.applicationId,
        },
        tx,
      );
    } catch (error: unknown) {
      const { isUniqueViolation } = await import('@oxy.so/db');
      if (isUniqueViolation(error, 'client_instances_account_id_signing_public_key_key')) {
        throw new AlloHttpError(
          'idempotency_conflict',
          'This signing key is already a device of the account',
        );
      }
      throw error;
    }
    const update = await appendDeviceDirectoryUpdate(
      {
        accountId: session.userId,
        instanceId: inserted.id,
        action: 'added',
        applicationId: app.applicationId,
        platform: request.platform,
        signingPublicKey: request.signingPublicKey,
        transferPublicKey: request.transferPublicKey,
      },
      tx,
    );
    return { row: inserted, updateId: update.id, replaced };
  });
  if (replaced) {
    logger.warn('[devices] an installation registered again in place of its own device', {
      replaced: replaced.target.id,
      device: row.id,
      platform: request.platform,
    });
    if (replaced.target.status !== 'revoked') {
      await announceRevoked(replaced.target, replaced.nudges);
    }
  }
  getRealtime().deviceAdded(session.userId, {
    instanceId: row.id,
    applicationId: app.applicationId,
    platform: request.platform,
    displayName: request.displayName,
  });
  await nudgeConversationsAwaitingAccount(session.userId, db);
  schedulePublish(announceEpoch);
  return {
    device: toClientInstance(row),
    applicationId: app.applicationId,
    directoryUpdateId: updateId,
    ...(replaced ? { replaced: replaced.target.id } : {}),
  };
}
