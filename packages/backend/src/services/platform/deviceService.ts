/**
 * Devices of the new system (ADR 0003, 3.1–3.3): an app installation registers itself with the account's Oxy session
 * and an Oxy app assertion of a listed first-party app, and is ACTIVE at once (B1): no `pending`, no challenge, no
 * approval. The same transaction appends the device to the account's directory (published in the next Key
 * Transparency epoch, B2), and every other socket of the account hears `device.added`, the alert after the fact
 * ("Mention en Pixel empezó a usar tus chats"). Removal is `revokeInstance`, which also records the change.
 *
 * The application is read from the verified assertion and nothing else; an app outside the first-party list, an
 * assertion of another person or session, or none at all is refused (B6).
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
import { insertInstance, type InstanceRow } from '../../db/platform/instanceRepository';
import { readFirstPartyDeviceApps } from '../../config/firstPartyDevices';
import { getRealtime } from '../../runtime/realtime';
import { announceEpoch, schedulePublish } from '../kt/ktDirectory';
import { AlloHttpError, forbidden, unauthorized } from '../../utils/httpErrors';
import { nudgeConversationsAwaitingAccount } from './instanceService';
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
}

export async function registerDevice(
  session: OxyAppAssertionSession | null,
  assertion: string | null,
  request: RegisterDeviceRequest,
  deps: DeviceServiceDeps = {},
): Promise<RegisterDeviceResponse> {
  if (!session) throw unauthorized('A device registers with an Oxy session');
  if (!assertion)
    throw forbidden('A device registers with an Oxy app assertion (X-Oxy-App-Assertion)');
  const verify = deps.verifyAssertion ?? verifyAppAssertion;
  const app = await verify(assertion, { session });
  if (!app) throw forbidden('The app assertion is not valid for this session');
  const listed = deps.firstPartyApps ?? readFirstPartyDeviceApps();
  if (!listed.has(app.applicationId)) {
    throw forbidden('This app is not a first-party Allo device');
  }
  const db = deps.db ?? getDb();
  const { row, updateId } = await db.transaction(async (tx) => {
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
    return { row: inserted, updateId: update.id };
  });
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
  };
}
