/**
 * Client instances: one per installation, each an independent Ed25519
 * signer and an independent MLS leaf. There is no primary device. A device
 * registers through `POST /v1/devices` (`devices.ts`) and is active at once;
 * `pending` and the enrollment fields are what rows of the retired enrollment
 * flow still carry.
 */
import { z } from 'zod';
import {
  accountIdSchema,
  appIdSchema,
  base64UrlSchema,
  ed25519PublicKeySchema,
  ed25519SignatureSchema,
  instanceIdSchema,
  isoDateSchema,
  platformSchema,
  x25519PublicKeySchema,
} from './common';

export const INSTANCE_STATUSES = ['pending', 'active', 'revoked'] as const;
export const instanceStatusSchema = z.enum(INSTANCE_STATUSES);
export type InstanceStatus = z.infer<typeof instanceStatusSchema>;

export const displayNameSchema = z.string().min(1).max(80);

/** The enrollment challenge: 32 random bytes, base64url (43 chars). */
export const enrollmentChallengeSchema = base64UrlSchema(64);

/**
 * An instance as its OWN account sees it. Nullable fields are always present
 * on the wire and `null` until set, mirroring the columns behind them.
 */
export const clientInstanceSchema = z.object({
  id: instanceIdSchema,
  accountId: accountIdSchema,
  appId: appIdSchema,
  platform: platformSchema,
  displayName: displayNameSchema,
  /** Raw 32-byte Ed25519 public key, base64. */
  signingPublicKey: ed25519PublicKeySchema,
  /**
   * Raw 32-byte X25519 public key, base64: what a donor instance seals an
   * archive key to when it offers this instance its history. `null` on an
   * instance registered before the field existed; an offer to such an
   * instance is refused with `transfer_key_missing`.
   */
  transferPublicKey: x25519PublicKeySchema.nullable(),
  status: instanceStatusSchema,
  enrolledAt: isoDateSchema.nullable(),
  revokedAt: isoDateSchema.nullable(),
  lastSeenAt: isoDateSchema.nullable(),
  /** `null` for the bootstrap instance, which nobody approved. */
  approvedByInstanceId: instanceIdSchema.nullable(),
  approvalSignature: ed25519SignatureSchema.nullable(),
  /**
   * The challenge a retired-flow approval was signed over, once signed; `null`
   * for every device registered through `POST /v1/devices`.
   */
  enrollmentChallenge: enrollmentChallengeSchema.nullable(),
  createdAt: isoDateSchema,
});
export type ClientInstance = z.infer<typeof clientInstanceSchema>;

export const PUSH_PROVIDERS = ['fcm', 'apns'] as const;
export const pushProviderSchema = z.enum(PUSH_PROVIDERS);
export type PushProvider = z.infer<typeof pushProviderSchema>;

/** `PUT /v1/devices/me/push` and `PUT /v1/devices/me/call-push` */
export const setPushTokenRequestSchema = z.object({
  provider: pushProviderSchema,
  token: z.string().min(1).max(1024),
});
export type SetPushTokenRequest = z.infer<typeof setPushTokenRequestSchema>;
