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
 * registry (no attestation: the session, Key Transparency, the devices list in Settings and Remove are the
 * protection). Whether that app is one of Oxy's own is Oxy's word, never a list here: the assertion's signed
 * `authority`, or the client's application's trust fields (`isTrustedApplication`), both from Oxy's code registry
 * (oxy ADR 0066). A third-party app, a bad assertion, or neither is refused; Oxy unreachable is `unavailable` (503,
 * retried), never a refusal.
 */
import { isTrustedApplication } from '@oxy.so/contracts';
import { OxyApiError } from '@oxy.so/core';
import {
  verifyAppAssertion,
  type OxyAppAssertionSession,
  type VerifyAppAssertionOptions,
  type VerifiedAppAssertion,
} from '@oxy.so/core/server';
import type { Device, RegisterDeviceRequest, RegisterDeviceResponse } from '@allo/shared-types';
import { getDb, type AlloDatabase } from '../../db';
import {
  appendDeviceDirectoryUpdate,
  findDeviceAddedUpdate,
} from '../../db/platform/deviceDirectoryRepository';
import {
  findInstanceBySigningKey,
  insertInstance,
  listInstancesByAccount,
  type InstanceRow,
} from '../../db/platform/instanceRepository';
import { oxy } from '../../oxy';
import { getRealtime } from '../../runtime/realtime';
import { announceEpoch, schedulePublish } from '../kt/ktDirectory';
import { AlloHttpError, forbidden, notFound, unauthorized } from '../../utils/httpErrors';
import { logger } from '../../utils/logger';
import { nudgeConversationsAwaitingAccount } from './instanceService';
import { announceRevoked, revokeWithin, type Revocation } from './deviceRevocation';
import { toClientInstance } from './wire';

/** Every first-party device is a device of the same conversations (B5). */
export const FIRST_PARTY_APP_SPACE = 'allo';

/** What Oxy's registry says of a public client id's application: its id and its staff-controlled trust fields. */
export interface ClientApplication {
  id: string;
  type?: string | null;
  isOfficial?: boolean | null;
  isInternal?: boolean | null;
}

export interface DeviceServiceDeps {
  db?: AlloDatabase;
  /** Replaces Oxy's verification (tests); defaults to `verifyAppAssertion` with Oxy's JWKS. */
  verifyAssertion?: (
    token: string | null,
    options: VerifyAppAssertionOptions,
  ) => Promise<VerifiedAppAssertion | null>;
  /**
   * The application of a public Oxy client id, none when Oxy knows none; throws when Oxy cannot answer (tests replace
   * it); defaults to Oxy's registry.
   */
  resolveClient?: (clientId: string) => Promise<ClientApplication | null>;
}

/** The application Oxy's registry gives a public client id (`GET /auth/oauth/client/:clientId`), none when unknown. */
async function resolveClientWithOxy(clientId: string): Promise<ClientApplication | null> {
  try {
    return await oxy.apps.getPublic(clientId);
  } catch (error) {
    if (error instanceof OxyApiError && error.status === 404) return null;
    throw error;
  }
}

/**
 * The device's application, once Oxy says it is one of its own: the verified assertion's (its signed `authority`), or
 * an Android device's declared client id's (its application's trust fields, B6).
 */
async function deviceApplication(
  session: OxyAppAssertionSession,
  assertion: string | null,
  request: RegisterDeviceRequest,
  deps: DeviceServiceDeps,
): Promise<string> {
  if (assertion) {
    const verify = deps.verifyAssertion ?? verifyAppAssertion;
    let app: VerifiedAppAssertion | null;
    try {
      app = await verify(assertion, { session });
    } catch (error) {
      // Oxy's keys cannot be read (`OxyJwksUnavailableError`, core 7.90.0): the assertion is neither valid nor not.
      logger.error('[devices] Oxy could not say whether an app assertion is valid', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new AlloHttpError('unavailable', 'Oxy cannot be reached; try again');
    }
    if (!app) throw forbidden('The app assertion is not valid for this session');
    if (app.authority !== 'first_party') {
      throw forbidden('This app is not a first-party Allo device');
    }
    return app.applicationId;
  }
  if (request.platform === 'android' && request.clientId) {
    const resolve = deps.resolveClient ?? resolveClientWithOxy;
    let application: ClientApplication | null;
    try {
      application = await resolve(request.clientId);
    } catch (error) {
      logger.error('[devices] Oxy could not say which app a client id is', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new AlloHttpError('unavailable', 'Oxy cannot be reached; try again');
    }
    if (!application) throw forbidden('Oxy knows no application for this client id');
    if (!isTrustedApplication(application)) {
      throw forbidden('This app is not a first-party Allo device');
    }
    return application.id;
  }
  throw forbidden(
    'A device registers with an Oxy app assertion (X-Oxy-App-Assertion), or on Android with its client id',
  );
}

/** A registration's answer, and whether it made the device (201) or found the one an earlier copy made (200). */
export interface RegisteredDevice {
  created: boolean;
  response: RegisterDeviceResponse;
}

export async function registerDevice(
  session: OxyAppAssertionSession | null,
  assertion: string | null,
  request: RegisterDeviceRequest,
  deps: DeviceServiceDeps = {},
): Promise<RegisteredDevice> {
  if (!session) throw unauthorized('A device registers with an Oxy session');
  const app = { applicationId: await deviceApplication(session, assertion, request, deps) };
  const db = deps.db ?? getDb();
  // A retry of a registration whose answer was lost (the same account, key and app) is that device, not a conflict.
  const known = await existingRegistration(session.userId, request, app.applicationId, db);
  if (known) return known;
  let outcome: { row: InstanceRow; updateId: string; replaced: Revocation | null };
  try {
    outcome = await db.transaction(async (tx) => {
      // The device this installation was: the same account's, revoked here so it never stays beside the new one.
      let replaced: Revocation | null = null;
      if (request.replaces) {
        replaced = await revokeWithin(request.replaces, tx, { accountId: session.userId });
        if (!replaced || replaced.target.appId !== FIRST_PARTY_APP_SPACE) {
          throw notFound('The device to replace is not a device of this account');
        }
      }
      const inserted = await insertInstance(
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
  } catch (error: unknown) {
    const { isUniqueViolation } = await import('@oxy.so/db');
    if (isUniqueViolation(error, 'client_instances_account_id_signing_public_key_key')) {
      // Two copies of one registration at once: the other committed first.
      const raced = await existingRegistration(session.userId, request, app.applicationId, db);
      if (raced) return raced;
      throw new AlloHttpError(
        'idempotency_conflict',
        'This signing key is already another device of the account',
      );
    }
    throw error;
  }
  const { row, updateId, replaced } = outcome;
  if (replaced) {
    logger.warn('[devices] an installation registered again in place of its own device', {
      replaced: replaced.target.id,
      device: row.id,
      platform: request.platform,
    });
    await announceRevoked(replaced);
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
    created: true,
    response: {
      device: toClientInstance(row),
      applicationId: app.applicationId,
      directoryUpdateId: updateId,
      ...(replaced ? { replaced: replaced.target.id } : {}),
    },
  };
}

/**
 * The device this registration already made: the account's installation with this signing key, active, of the same
 * app and with the same transfer key. Anything else holding the key (revoked, another app, another transfer key) is a
 * conflict, never this device.
 */
async function existingRegistration(
  accountId: string,
  request: RegisterDeviceRequest,
  applicationId: string,
  db: AlloDatabase,
): Promise<RegisteredDevice | null> {
  const row = await findInstanceBySigningKey(accountId, request.signingPublicKey, db);
  if (!row) return null;
  const same =
    row.status === 'active' &&
    row.appId === FIRST_PARTY_APP_SPACE &&
    row.clientApplicationId === applicationId &&
    row.transferPublicKey === request.transferPublicKey &&
    row.platform === request.platform;
  if (!same) {
    throw new AlloHttpError(
      'idempotency_conflict',
      'This signing key is already another device of the account',
    );
  }
  const added = await findDeviceAddedUpdate(row.id, db);
  if (!added) throw new Error(`device ${row.id} has no directory entry`);
  return {
    created: false,
    response: {
      device: toClientInstance(row),
      applicationId,
      directoryUpdateId: added.id,
      ...(request.replaces ? { replaced: request.replaces } : {}),
    },
  };
}

/** A device as Settings → Devices shows it; none for an instance of the retired flow (no verified app). */
function toDevice(row: InstanceRow): Device | null {
  if (row.appId !== FIRST_PARTY_APP_SPACE || !row.clientApplicationId) return null;
  if (row.status !== 'active' && row.status !== 'revoked') return null;
  return {
    id: row.id,
    applicationId: row.clientApplicationId,
    platform: row.platform,
    displayName: row.displayName,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt ? row.lastSeenAt.toISOString() : null,
  };
}

/** `GET /v1/devices`: the account's active devices, oldest first (the same table registration and revocation write). */
export async function listDevices(
  accountId: string,
  deps: DeviceServiceDeps = {},
): Promise<Device[]> {
  const rows = await listInstancesByAccount(accountId, deps.db ?? getDb());
  return rows
    .filter((row) => row.status === 'active')
    .map(toDevice)
    .filter((device): device is Device => device !== null);
}

/**
 * `DELETE /v1/devices/:id`: revokes one of the account's devices in one transaction (`revokeWithin`: the row under its
 * lock, the directory, its leaves, `instance_revoked` with `ktEpoch`), then tells the sockets. Idempotent.
 */
export async function revokeDevice(
  accountId: string,
  id: string,
  deps: DeviceServiceDeps = {},
): Promise<Device> {
  const db = deps.db ?? getDb();
  const revocation = await db.transaction(async (tx) => {
    const found = await revokeWithin(id, tx, { accountId });
    // Only a device of the registry: an instance of the retired flow is not one (and is left untouched).
    if (!found || !toDevice(found.target)) throw notFound('Device not found');
    return found;
  });
  await announceRevoked(revocation);
  const device = toDevice(revocation.row);
  if (!device) throw notFound('Device not found');
  return device;
}
