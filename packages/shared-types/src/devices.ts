/**
 * Devices of the new system (ADR 0003, 3.1): every installation of a first-party app registers itself with the
 * account's Oxy session and an Oxy app assertion and is active at once. A device is a client instance (its keys, its
 * MLS leaves, its signed requests) whose application Oxy vouched for; every other device of the account hears
 * `device.added` and may remove it (`DELETE /v1/instances/:id`, which re-keys every conversation).
 */
import { z } from 'zod';
import {
  ed25519PublicKeySchema,
  idSchema,
  instanceIdSchema,
  platformSchema,
  x25519PublicKeySchema,
} from './common';
import { clientInstanceSchema, displayNameSchema } from './instances';

/** The header that carries the Oxy app assertion (`OXY-APP+JWT`, oxy ADR 0045). */
export const APP_ASSERTION_HEADER = 'x-oxy-app-assertion';

/** An Oxy application id, as an app assertion names it. */
export const applicationIdSchema = z.string().min(1).max(200);

/** `POST /v1/devices`: no `appId` (every first-party device is in the `allo` space) and no approval. */
export const registerDeviceRequestSchema = z.object({
  platform: platformSchema,
  displayName: displayNameSchema,
  signingPublicKey: ed25519PublicKeySchema,
  transferPublicKey: x25519PublicKeySchema,
});
export type RegisterDeviceRequest = z.infer<typeof registerDeviceRequestSchema>;

export const registerDeviceResponseSchema = z.object({
  device: clientInstanceSchema,
  /** The application Oxy's assertion named: what the device list says this device is. */
  applicationId: applicationIdSchema,
  /** The device's entry in the account's directory, published in the next Key Transparency epoch. */
  directoryUpdateId: idSchema,
});
export type RegisterDeviceResponse = z.infer<typeof registerDeviceResponseSchema>;

/** Server → client, to every socket of the account: a device was added ("Mention en Pixel empezó a usar tus chats"). */
export const deviceAddedEventSchema = z.object({
  instanceId: instanceIdSchema,
  applicationId: applicationIdSchema,
  platform: platformSchema,
  displayName: displayNameSchema,
});
export type DeviceAddedEvent = z.infer<typeof deviceAddedEventSchema>;
