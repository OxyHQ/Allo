/**
 * The instance signature, end to end against a real database with real Ed25519 keys: every signed route verifies the
 * device's signature over the method, the exact path and query, the timestamp and the body, against the key Allo
 * stores for that device. Devices register through `POST /v1/devices` (the harness); a removed one signs nothing.
 */

import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import {
  EMPTY_BODY_SHA256_HEX,
  INSTANCE_HEADER,
  MAX_CLOCK_SKEW_MS,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  signedRequestMessage,
} from '@allo/shared-types';
import * as schema from '../../db/schema';
import { registerFixtureActor } from './oxySafetyFixture';
import {
  accountId,
  createPlatformHarness,
  generateEd25519,
  mlsGroupId,
  signMessage,
  TestInstance,
  USER_HEADER,
  type PlatformHarness,
} from './harness';

let h: PlatformHarness;

beforeAll(async () => {
  h = await createPlatformHarness();
}, 180_000);

afterAll(async () => {
  await h?.drop();
});

beforeEach(() => {
  h.realtime.reset();
});

describe('the request signature', () => {
  it('accepts a valid signature and answers 401 unauthorized when the body was tampered with', async () => {
    const me = await TestInstance.register(h.app, accountId());
    await me.signed('put', '/v1/devices/me/push', { provider: 'apns', token: 't' }).expect(204);

    const headers = me.headers(
      'PUT',
      '/v1/devices/me/push',
      JSON.stringify({ provider: 'apns', token: 't' }),
    );
    const tampered = await request(h.app)
      .put('/v1/devices/me/push')
      .set(headers)
      .set('content-type', 'application/json')
      .send(JSON.stringify({ provider: 'apns', token: 'u' }));
    expect(tampered.status).toBe(401);
    expect(tampered.body.error.code).toBe('unauthorized');
  });

  it('covers the query string: the same path with a different query does not verify', async () => {
    const me = await TestInstance.register(h.app, accountId());
    const headers = me.headers('GET', '/v1/sync?limit=5');
    const response = await request(h.app).get('/v1/sync?limit=6').set(headers);
    expect(response.status).toBe(401);
    await request(h.app).get('/v1/sync?limit=5').set(headers).expect(200);
  });

  it('rejects a stale timestamp, a future one, and a missing header', async () => {
    const me = await TestInstance.register(h.app, accountId());
    const stale = await me.signed('get', '/v1/sync', undefined, {
      timestampMs: Date.now() - MAX_CLOCK_SKEW_MS - 1_000,
    });
    expect(stale.status).toBe(401);
    const future = await me.signed('get', '/v1/sync', undefined, {
      timestampMs: Date.now() + MAX_CLOCK_SKEW_MS + 1_000,
    });
    expect(future.status).toBe(401);
    const edge = await me.signed('get', '/v1/sync', undefined, {
      timestampMs: Date.now() - MAX_CLOCK_SKEW_MS + 5_000,
    });
    expect(edge.status).toBe(200);

    const headers = me.headers('GET', '/v1/sync');
    delete headers[SIGNATURE_HEADER];
    const missing = await request(h.app).get('/v1/sync').set(headers);
    expect(missing.status).toBe(401);
  });

  it('refuses an instance owned by another account with 403 forbidden', async () => {
    const me = await TestInstance.register(h.app, accountId());
    const headers = me.headers('GET', '/v1/sync');
    headers.Authorization = `Bearer ${registerFixtureActor(accountId('other'))}`;
    const response = await request(h.app).get('/v1/sync').set(headers);
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('forbidden');
  });

  it('refuses an unknown instance id and a revoked one with their own codes', async () => {
    const me = await TestInstance.register(h.app, accountId());
    const unknown = me.headers('GET', '/v1/sync');
    unknown[INSTANCE_HEADER] = 'no-such-instance-id';
    const missing = await request(h.app).get('/v1/sync').set(unknown);
    expect(missing.status).toBe(401);

    await request(h.app).delete(`/v1/devices/${me.id}`).set(USER_HEADER, me.accountId).expect(200);
    const revoked = await me.signed('get', '/v1/sync');
    expect(revoked.status).toBe(403);
    expect(revoked.body.error.code).toBe('instance_revoked');
  });

  it('verifies against the STORED key: a signature by another valid key is refused', async () => {
    const me = await TestInstance.register(h.app, accountId());
    const impostor = generateEd25519();
    const headers = me.headers('GET', '/v1/sync');
    const timestamp = headers[TIMESTAMP_HEADER];
    headers[SIGNATURE_HEADER] = signMessage(
      impostor,
      signedRequestMessage({
        method: 'GET',
        pathWithQuery: '/v1/sync',
        timestampMs: Number(timestamp),
        bodySha256Hex: EMPTY_BODY_SHA256_HEX,
      }),
    );
    const response = await request(h.app).get('/v1/sync').set(headers);
    expect(response.status).toBe(401);
  });
});

describe('a member whose first device arrives after the conversation', () => {
  /** Alice's DM with `bob`, created with no initial commit: Bob is `joined` with no leaf. */
  async function dmAwaiting(bob: string) {
    const alice = await TestInstance.register(h.app, accountId('a'));
    const created = await alice.signed('post', '/v1/conversations', {
      kind: 'dm',
      mlsGroupId: mlsGroupId(),
      memberAccountIds: [bob],
      idempotencyKey: `await-${bob}`,
    });
    expect(created.status).toBe(201);
    return { alice, conversationId: created.body.conversation.id as string };
  }

  it("the registration nudges the conversation's active leaves, and not the new device", async () => {
    const bob = accountId('b');
    const { alice, conversationId } = await dmAwaiting(bob);
    h.realtime.reset();

    const bobDevice = await TestInstance.register(h.app, bob);
    expect(h.realtime.nudges).toEqual([{ instanceIds: [alice.id], event: { conversationId } }]);
    expect(h.realtime.nudges[0].instanceIds).not.toContain(bobDevice.id);
  });

  it('an account that already holds a leaf, or has no conversation awaiting it, triggers nothing', async () => {
    const bob = accountId('b');
    const { conversationId } = await dmAwaiting(bob);
    const bobDevice = await TestInstance.register(h.app, bob);
    await h.db.insert(schema.conversationLeaves).values({
      id: randomUUID(),
      conversationId,
      instanceId: bobDevice.id,
      accountId: bob,
      state: 'active',
      addedEpoch: 1,
    });
    h.realtime.reset();

    await TestInstance.register(h.app, accountId('s'));
    await TestInstance.register(h.app, bob);
    expect(h.realtime.nudges).toEqual([]);
  });
});
