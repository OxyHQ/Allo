import { describe, expect, it } from 'bun:test';
import { clientInstanceSchema, setPushTokenRequestSchema, type ClientInstance } from '../instances';
import { CHALLENGE, ISO, OBJECT_ID, PUBKEY, SIGNATURE, UUID_V7, XPUBKEY } from './fixtures';

const instance: ClientInstance = {
  id: UUID_V7,
  accountId: OBJECT_ID,
  appId: 'allo',
  platform: 'ios',
  displayName: "Nate's phone",
  signingPublicKey: PUBKEY,
  transferPublicKey: XPUBKEY,
  status: 'active',
  enrolledAt: ISO,
  revokedAt: null,
  lastSeenAt: null,
  approvedByInstanceId: null,
  approvalSignature: null,
  enrollmentChallenge: null,
  createdAt: ISO,
};

describe('clientInstanceSchema', () => {
  it('accepts a bootstrap instance and one approved by another', () => {
    expect(clientInstanceSchema.safeParse(instance).success).toBe(true);
    expect(
      clientInstanceSchema.safeParse({
        ...instance,
        approvedByInstanceId: UUID_V7,
        approvalSignature: SIGNATURE,
        enrollmentChallenge: 'Q'.repeat(43),
      }).success,
    ).toBe(true);
  });
  it('takes a retired-flow challenge only as base64url', () => {
    expect(
      clientInstanceSchema.safeParse({ ...instance, enrollmentChallenge: 'not base64url!' })
        .success,
    ).toBe(false);
  });
  it('rejects a missing nullable field, a bad status and a short key', () => {
    const { revokedAt: _omit, ...missing } = instance;
    expect(clientInstanceSchema.safeParse(missing).success).toBe(false);
    expect(clientInstanceSchema.safeParse({ ...instance, status: 'enabled' }).success).toBe(false);
    expect(clientInstanceSchema.safeParse({ ...instance, signingPublicKey: 'AAAA' }).success).toBe(
      false,
    );
  });
  it('transferPublicKey is nullable (a Phase 2 row) but never absent, and is 44 base64 chars', () => {
    expect(clientInstanceSchema.safeParse({ ...instance, transferPublicKey: null }).success).toBe(
      true,
    );
    const { transferPublicKey: _omit, ...missing } = instance;
    expect(clientInstanceSchema.safeParse(missing).success).toBe(false);
    expect(clientInstanceSchema.safeParse({ ...instance, transferPublicKey: 'AAAA' }).success).toBe(
      false,
    );
    expect(
      clientInstanceSchema.safeParse({ ...instance, transferPublicKey: SIGNATURE }).success,
    ).toBe(false);
  });
});

describe('push', () => {
  it('push token takes fcm|apns and 1..1024 chars', () => {
    expect(setPushTokenRequestSchema.safeParse({ provider: 'fcm', token: 't' }).success).toBe(true);
    expect(
      setPushTokenRequestSchema.safeParse({ provider: 'apns', token: 't'.repeat(1024) }).success,
    ).toBe(true);
    expect(setPushTokenRequestSchema.safeParse({ provider: 'expo', token: 't' }).success).toBe(
      false,
    );
    expect(setPushTokenRequestSchema.safeParse({ provider: 'fcm', token: '' }).success).toBe(false);
    expect(
      setPushTokenRequestSchema.safeParse({ provider: 'fcm', token: 't'.repeat(1025) }).success,
    ).toBe(false);
  });
});
