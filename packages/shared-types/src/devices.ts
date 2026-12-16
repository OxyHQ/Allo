/**
 * Devices of the new system (ADR 0003, 3.1): every installation of a first-party app registers itself with the
 * account's Oxy session and is active at once: a web page with an Oxy app assertion (its origin), an Android app with
 * its public Oxy client id, read in Oxy's registry (B6, Telegram's model: no attestation). A device is a client
 * instance (its keys, its MLS leaves, its signed requests); the account's devices are listed in Settings → Devices, where any
 * one may be removed. One registry: `POST /v1/devices` registers, `GET /v1/devices` lists and `DELETE /v1/devices/:id`
 * revokes (every conversation it was in is re-keyed without it).
 */
import { z } from 'zod';
import {
  ed25519PublicKeySchema,
  idSchema,
  instanceIdSchema,
  isoDateSchema,
  platformSchema,
  x25519PublicKeySchema,
} from './common';
import { clientInstanceSchema, displayNameSchema } from './instances';

/** The header that carries the Oxy app assertion (`OXY-APP+JWT`, oxy ADR 0045). */
export const APP_ASSERTION_HEADER = 'x-oxy-app-assertion';

/** An Oxy application id, as an app assertion names it. */
export const applicationIdSchema = z.string().min(1).max(200);

/** A public Oxy client id (`oxy_dk_…`), as an app declares itself. */
export const oxyClientIdSchema = z.string().regex(/^oxy_dk_[0-9a-f]{16,64}$/);

/**
 * `POST /v1/devices`: no `appId` (every first-party device is in the `allo` space) and no approval. An Android device
 * without an app assertion names its app by `clientId` (B6).
 *
 * `replaces`: the device this installation was until its stored state stopped opening (its keys lost with the browser's
 * or the app's data). The server revokes it in the same transaction that registers this one, so an installation is one
 * device of the account, never a new one beside a ghost. It must be a device of the same account (404 otherwise); one
 * already revoked is accepted as it is.
 */
export const registerDeviceRequestSchema = z.object({
  platform: platformSchema,
  displayName: displayNameSchema,
  signingPublicKey: ed25519PublicKeySchema,
  transferPublicKey: x25519PublicKeySchema,
  clientId: oxyClientIdSchema.optional(),
  replaces: instanceIdSchema.optional(),
});
export type RegisterDeviceRequest = z.infer<typeof registerDeviceRequestSchema>;

export const registerDeviceResponseSchema = z.object({
  device: clientInstanceSchema,
  /** The application Oxy's assertion, or the registry for the client id, named: what the device list says this device is. */
  applicationId: applicationIdSchema,
  /** The device's entry in the account's directory, published in the next Key Transparency epoch. */
  directoryUpdateId: idSchema,
  /** The device `replaces` named, now revoked; absent when the request named none. */
  replaced: instanceIdSchema.optional(),
});
export type RegisterDeviceResponse = z.infer<typeof registerDeviceResponseSchema>;

/** Server → client, to every socket of the account: a device was added (its list in Settings → Devices changed; never a notice in the chats). */
export const deviceAddedEventSchema = z.object({
  instanceId: instanceIdSchema,
  applicationId: applicationIdSchema,
  platform: platformSchema,
  displayName: displayNameSchema,
});
export type DeviceAddedEvent = z.infer<typeof deviceAddedEventSchema>;

/** Server → client, to the sockets of the accounts whose device list an epoch changed: check your own list now. */
export const ktEpochEventSchema = z.object({
  epoch: z.number().int().positive(),
});
export type KtEpochEvent = z.infer<typeof ktEpochEventSchema>;

/** A Key Transparency epoch: its root hash and Allo's log signature over it (`allo-kt`'s `epoch_message`), base64. */
export const ktSignedEpochSchema = z.object({
  epoch: z.number().int().nonnegative(),
  rootHash: z.base64(),
  signature: z.base64(),
});
export type KtSignedEpoch = z.infer<typeof ktSignedEpochSchema>;

/** `GET /v1/kt/epoch`: the latest epoch and the keys a client verifies with. */
export const ktEpochResponseSchema = ktSignedEpochSchema.extend({
  vrfPublicKey: z.base64(),
  signingPublicKey: z.base64(),
});
export type KtEpochResponse = z.infer<typeof ktEpochResponseSchema>;

/**
 * `GET /v1/kt/audit?from&to`: the append-only proof (protobuf, base64) from epoch `from` to `to`, and every signed epoch
 * from `from` to `to` inclusive (oldest first), whose root hashes the proof chains. At most `KT_AUDIT_MAX_EPOCHS` apart:
 * a client further behind asks again from where the last answer ended.
 */
export const KT_AUDIT_MAX_EPOCHS = 1000;
export const ktAuditResponseSchema = z.object({
  proof: z.base64(),
  epochs: z.array(ktSignedEpochSchema),
});
export type KtAuditResponse = z.infer<typeof ktAuditResponseSchema>;

/** `GET /v1/kt/lookup/:accountId` and `/history/:accountId`: the proof (protobuf, base64) at a signed epoch. */
export const ktProofResponseSchema = ktSignedEpochSchema.extend({ proof: z.base64() });
export type KtProofResponse = z.infer<typeof ktProofResponseSchema>;

/** One device of the account, as Settings → Devices lists it: which app, on what, since when and last seen when. */
export const deviceSchema = z.object({
  id: instanceIdSchema,
  /** The Oxy application the device is (Allo, Mention…), as its registration verified it. */
  applicationId: applicationIdSchema,
  platform: platformSchema,
  displayName: displayNameSchema,
  status: z.enum(['active', 'revoked']),
  createdAt: isoDateSchema,
  lastSeenAt: isoDateSchema.nullable(),
});
export type Device = z.infer<typeof deviceSchema>;

/** `GET /v1/devices` (the Oxy session): the account's active devices, oldest first. */
export const listDevicesResponseSchema = z.object({
  devices: z.array(deviceSchema),
});
export type ListDevicesResponse = z.infer<typeof listDevicesResponseSchema>;

/**
 * `DELETE /v1/devices/:id` (the Oxy session): the device, revoked. Atomic and idempotent: a device revoked already is
 * answered as it is, and only the first revocation writes or announces anything. Another account's device, or an
 * instance of the retired flow, is 404.
 */
export const revokeDeviceResponseSchema = z.object({
  device: deviceSchema,
});
export type RevokeDeviceResponse = z.infer<typeof revokeDeviceResponseSchema>;
