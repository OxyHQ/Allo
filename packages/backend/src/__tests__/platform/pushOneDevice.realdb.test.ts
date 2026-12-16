/**
 * One notification per phone: Allo and Mention on one phone share an Oxy device session (ADR 0029), whose id Oxy's
 * session validation names. A device records it when it gives its push token, and a chat message or a channel post
 * then rings the phone once, through Allo when it is there. A phone with only Mention still rings, and a device with
 * no Oxy device id is never de-duplicated: nothing is lost.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import type { Request } from 'express';
import { eq } from 'drizzle-orm';
import { ALLO_APPLICATION_ID } from '../../config/oxyApplication';
import * as schema from '../../db/schema';
import { insertDeliveries } from '../../db/platform/deliveryRepository';
import type { ChannelAuthority } from '../../services/channels/channelAuthority';
import { createPost } from '../../services/channels/channelService';
import { runChannelPushTick } from '../../services/channels/channelPush';
import type { PushDevice, PushNotification } from '../../services/push/delivery';
import { runDeliveryTick } from '../../workers/deliveryWorker';
import { safetyFixture } from './oxySafetyFixture';
import request from 'supertest';
import {
  accountId,
  base64,
  createPlatformHarness,
  dmBetween,
  TestInstance,
  USER_HEADER,
  type PlatformHarness,
} from './harness';

const MENTION_APP = 'app-mention-like';
const callerOf = (req: Request) => String(Reflect.get(req, 'userId'));
const authority: ChannelAuthority = {
  async isOperator(req, owner) {
    return callerOf(req) === owner;
  },
  async mayDelete(req, owner) {
    return callerOf(req) === owner;
  },
};

let h: PlatformHarness;

beforeAll(async () => {
  h = await createPlatformHarness({ channels: { authority } });
}, 180_000);

afterAll(async () => {
  await h?.drop();
});

beforeEach(() => {
  h.realtime.reset();
  safetyFixture.oxyDevices.clear();
});

function fakePush() {
  const calls: { devices: PushDevice[]; notification: PushNotification }[] = [];
  return {
    calls,
    tokens: () => calls.flatMap((call) => call.devices.map((device) => device.token)).sort(),
    send: async (devices: readonly PushDevice[], notification: PushNotification) => {
      calls.push({ devices: [...devices], notification });
      return { rejected: [] as string[], hasTransientFailure: false, failed: [] as string[] };
    },
  };
}

let keyCounter = 0;
const key = () => `od-${process.pid}-${++keyCounter}`;

/** The device is the given Oxy application, and gives its token while its session is on `phone` (or none). */
async function asApp(device: TestInstance, app: string, phone: string | null) {
  await h.db
    .update(schema.clientInstances)
    .set({ clientApplicationId: app })
    .where(eq(schema.clientInstances.id, device.id));
  if (phone) safetyFixture.oxyDevices.set(device.accountId, phone);
  else safetyFixture.oxyDevices.delete(device.accountId);
  await device
    .signed('put', '/v1/devices/me/push', { provider: 'fcm', token: `tok-${device.id}` })
    .expect(204);
}

async function oxyDeviceOf(id: string) {
  const [row] = await h.db
    .select({ oxyDeviceId: schema.clientInstances.oxyDeviceId })
    .from(schema.clientInstances)
    .where(eq(schema.clientInstances.id, id));
  return row.oxyDeviceId;
}

/** A message from a to b, delivered to every listed device of b; the tick's pushes. */
async function messageTo(dm: Awaited<ReturnType<typeof dmBetween>>, extra: TestInstance[]) {
  await runDeliveryTick({
    db: h.db,
    realtime: h.realtime,
    push: fakePush().send,
    leaseOwner: 'drain',
  });
  const sent = await dm.a.signed('post', `/v1/conversations/${dm.conversationId}/events`, {
    idempotencyKey: key(),
    kind: 'app_message',
    epoch: 1,
    payload: base64('hello'),
  });
  expect(sent.status).toBe(200);
  // b's other devices are members as the engine would make them; the server writes their deliveries with the event.
  await h.db.transaction((tx) =>
    insertDeliveries(
      {
        eventId: sent.body.event.id,
        conversationId: dm.conversationId,
        instanceIds: extra.map((device) => device.id),
      },
      tx,
    ),
  );
  const push = fakePush();
  await runDeliveryTick({ db: h.db, realtime: h.realtime, push: push.send, leaseOwner: key() });
  return push;
}

describe('a chat message rings a phone once', () => {
  it("records the session's Oxy device with the token, from Oxy's session validation only", async () => {
    const device = await TestInstance.register(h.app, accountId('rec'));
    await asApp(device, ALLO_APPLICATION_ID, 'phone-rec');
    expect(await oxyDeviceOf(device.id)).toBe('phone-rec');
    await asApp(device, ALLO_APPLICATION_ID, null);
    expect(await oxyDeviceOf(device.id)).toBeNull();
  });

  it('Allo and Mention on one phone: only Allo is pushed', async () => {
    const dm = await dmBetween(h.app);
    const mention = await TestInstance.register(h.app, dm.b.accountId);
    await asApp(dm.b, ALLO_APPLICATION_ID, 'phone-1');
    await asApp(mention, MENTION_APP, 'phone-1');
    const push = await messageTo(dm, [mention]);
    expect(push.tokens()).toEqual([`tok-${dm.b.id}`]);
  });

  it('Mention alone on a phone, or on another phone, still rings', async () => {
    const dm = await dmBetween(h.app);
    const otherPhone = await TestInstance.register(h.app, dm.b.accountId);
    await asApp(dm.b, MENTION_APP, 'phone-a');
    await asApp(otherPhone, MENTION_APP, 'phone-b');
    const push = await messageTo(dm, [otherPhone]);
    expect(push.tokens()).toEqual([`tok-${dm.b.id}`, `tok-${otherPhone.id}`].sort());
  });

  it('devices with no Oxy device id are never de-duplicated', async () => {
    const dm = await dmBetween(h.app);
    const mention = await TestInstance.register(h.app, dm.b.accountId);
    await asApp(dm.b, ALLO_APPLICATION_ID, null);
    await asApp(mention, MENTION_APP, null);
    const push = await messageTo(dm, [mention]);
    expect(push.tokens()).toEqual([`tok-${dm.b.id}`, `tok-${mention.id}`].sort());
  });
});

describe('a channel post rings a phone once', () => {
  it('a follower with Allo and Mention on one phone gets one push, through Allo', async () => {
    const owner = accountId('chowner');
    const created = await request(h.app)
      .post('/v1/channels')
      .set(USER_HEADER, owner)
      .send({
        ownerAccountId: owner,
        handle: `od_${process.pid % 10_000}_${keyCounter}`,
        name: 'One phone',
      });
    expect(created.status).toBe(201);
    const channelId = created.body.channel.id as string;
    const follower = accountId('chfollower');
    const allo = await TestInstance.register(h.app, follower);
    const mention = await TestInstance.register(h.app, follower);
    await asApp(allo, ALLO_APPLICATION_ID, 'phone-ch');
    await asApp(mention, MENTION_APP, 'phone-ch');
    expect(
      (await request(h.app).post(`/v1/channels/${channelId}/follow`).set(USER_HEADER, follower))
        .status,
    ).toBe(200);
    await createPost(
      { accountId: owner, req: { userId: owner } as unknown as Request },
      channelId,
      { text: 'Hello phone', media: [] },
      { db: h.db, authority },
    );
    const push = fakePush();
    for (let i = 0; i < 4; i += 1)
      await runChannelPushTick({
        db: h.db,
        realtime: h.realtime,
        push: push.send,
        leaseOwner: key(),
      });
    expect(push.tokens()).toEqual([`tok-${allo.id}`]);
  });
});
