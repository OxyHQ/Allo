/**
 * A device's push token under `/v1/devices/me/push` against a real database: given and taken back by the device itself
 * (signed), taken back on sign-out so the delivery worker pushes nothing to that phone, and held by ONE device at a time
 * (a phone's token is the installation's: the account the person switched from stops getting pushes there).
 */

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema';
import type { PushDevice, PushNotification } from '../../services/push/delivery';
import { runDeliveryTick } from '../../workers/deliveryWorker';
import {
  accountId,
  base64,
  createPlatformHarness,
  dmBetween,
  TestInstance,
  USER_HEADER,
  type PlatformHarness,
} from './harness';
import { registerFixtureActor } from './oxySafetyFixture';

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

async function tokenOf(instanceId: string) {
  const [row] = await h.db
    .select({
      provider: schema.clientInstances.pushProvider,
      token: schema.clientInstances.pushToken,
    })
    .from(schema.clientInstances)
    .where(eq(schema.clientInstances.id, instanceId));
  return row;
}

function recordingPush() {
  const calls: { devices: PushDevice[]; notification: PushNotification }[] = [];
  return {
    calls,
    send: async (devices: readonly PushDevice[], notification: PushNotification) => {
      calls.push({ devices: [...devices], notification });
      return { rejected: [], hasTransientFailure: false, failed: [] };
    },
  };
}

let keyCounter = 0;
const key = () => `push-${process.pid}-${++keyCounter}`;

describe('/v1/devices/me/push', () => {
  it('stores the token the device gives and clears it when the device takes it back', async () => {
    const me = await TestInstance.register(h.app, accountId());
    await me.signed('put', '/v1/devices/me/push', { provider: 'fcm', token: 'tok-1' }).expect(204);
    expect(await tokenOf(me.id)).toEqual({ provider: 'fcm', token: 'tok-1' });
    await me.signed('delete', '/v1/devices/me/push').expect(204);
    expect(await tokenOf(me.id)).toEqual({ provider: null, token: null });
  });

  it('is signed by the device: no signature, no change', async () => {
    const me = await TestInstance.register(h.app, accountId());
    await me.signed('put', '/v1/devices/me/push', { provider: 'fcm', token: 'tok-2' }).expect(204);
    // The Oxy session alone, with no device signature: refused.
    const refused = await request(h.app)
      .delete('/v1/devices/me/push')
      .set(USER_HEADER, me.accountId)
      .set('Authorization', `Bearer ${registerFixtureActor(me.accountId)}`);
    expect(refused.status).toBe(401);
    expect(await tokenOf(me.id)).toEqual({ provider: 'fcm', token: 'tok-2' });
  });

  it('refuses a provider Allo does not deliver through', async () => {
    const me = await TestInstance.register(h.app, accountId());
    const bad = await me.signed('put', '/v1/devices/me/push', { provider: 'sms', token: 'tok' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('validation_failed');
  });

  it('gives a token to one device: the device of the account the phone switched from loses it', async () => {
    const before = await TestInstance.register(h.app, accountId('before'));
    const after = await TestInstance.register(h.app, accountId('after'));
    await before
      .signed('put', '/v1/devices/me/push', { provider: 'fcm', token: 'one-phone' })
      .expect(204);
    await after
      .signed('put', '/v1/devices/me/push', { provider: 'fcm', token: 'one-phone' })
      .expect(204);
    expect(await tokenOf(before.id)).toEqual({ provider: null, token: null });
    expect(await tokenOf(after.id)).toEqual({ provider: 'fcm', token: 'one-phone' });
  });

  it('after sign-out the phone rings for nobody: a new message pushes nothing to it', async () => {
    const dm = await dmBetween(h.app);
    await dm.b
      .signed('put', '/v1/devices/me/push', { provider: 'fcm', token: `tok-${dm.b.id}` })
      .expect(204);
    // Drain b's welcome delivery so only the message is due.
    await runDeliveryTick({
      db: h.db,
      realtime: h.realtime,
      push: recordingPush().send,
      leaseOwner: 'drain',
    });
    // b signs out: its device takes the token back first.
    await dm.b.signed('delete', '/v1/devices/me/push').expect(204);
    const sent = await dm.a.signed('post', `/v1/conversations/${dm.conversationId}/events`, {
      idempotencyKey: key(),
      kind: 'app_message',
      epoch: 1,
      payload: base64('hello'),
    });
    expect(sent.status).toBe(200);
    const push = recordingPush();
    const result = await runDeliveryTick({
      db: h.db,
      realtime: h.realtime,
      push: push.send,
      leaseOwner: 'after-sign-out',
    });
    expect(result.claimed).toBeGreaterThanOrEqual(1);
    expect(push.calls).toEqual([]);
  });
});
