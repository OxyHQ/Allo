/**
 * A new standard channel post, pushed (ADR 0004 §3, on by default) through the durable push outbox: the fan-out row is
 * written with the post, and the delivery worker's channel tick expands it page by page into one row per device. To
 * each follower's device that holds a token, but not a muted follower's, not the writer's own and not a device with a
 * live socket; an import never pushes; the words are the channel's name and the post's opening; a rejected token is
 * cleared; a transient failure retries that device alone; a post deleted before its push is not pushed. A private
 * channel a follower muted gives them no "New message" push.
 */

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import type { Request } from 'express';
import { eq } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import * as schema from '../../db/schema';
import { findChannelById } from '../../db/channels/channelRepository';
import { listPushesForPost } from '../../db/platform/pushOutboxRepository';
import type { ChannelAuthority } from '../../services/channels/channelAuthority';
import { createPost, deletePost } from '../../services/channels/channelService';
import {
  CHANNEL_PUSH_BATCH,
  CHANNEL_PUSH_BODY_MAX,
  channelPostNotification,
  runChannelPushTick,
} from '../../services/channels/channelPush';
import type { PushDevice, PushNotification } from '../../services/push/delivery';
import { listMutedChannelMembers } from '../../db/channels/channelRepository';
import { backoffMs } from '../../workers/outboxRetry';
import {
  accountId,
  createPlatformHarness,
  mlsGroupId,
  TestInstance,
  USER_HEADER,
  type PlatformHarness,
} from './harness';

const operators = new Map<string, Set<string>>();
const callerOf = (req: Request) => String(Reflect.get(req, 'userId'));
const fakeAuthority: ChannelAuthority = {
  async isOperator(req, owner) {
    return callerOf(req) === owner || (operators.get(owner)?.has(callerOf(req)) ?? false);
  },
  async mayDelete(req, owner) {
    return callerOf(req) === owner;
  },
};

let h: PlatformHarness;

beforeAll(async () => {
  h = await createPlatformHarness({ channels: { authority: fakeAuthority } });
}, 180_000);

afterAll(async () => {
  await h?.drop();
});

beforeEach(() => {
  h.realtime.reset();
});

interface FakePush {
  calls: { devices: PushDevice[]; notification: PushNotification }[];
  send: (
    devices: readonly PushDevice[],
    notification: PushNotification,
  ) => Promise<{ rejected: string[]; hasTransientFailure: boolean; failed: string[] }>;
}

function fakePush(rejected: string[] = [], failed: string[] = []): FakePush {
  const calls: FakePush['calls'] = [];
  return {
    calls,
    send: async (devices, notification) => {
      calls.push({ devices: [...devices], notification });
      const sent = new Set(devices.map((device) => device.token));
      const failing = failed.filter((token) => sent.has(token));
      return {
        rejected: rejected.filter((token) => sent.has(token)),
        hasTransientFailure: failing.length > 0,
        failed: failing,
      };
    },
  };
}

/** Runs the channel push tick until nothing is due (now, or at `at`), as the delivery worker does every second. */
async function drain(push: FakePush, at?: Date) {
  const totals = {
    ticks: 0,
    expanded: 0,
    pushed: 0,
    skipped: 0,
    rejected: 0,
    deferred: 0,
    dead: 0,
  };
  for (;;) {
    const tick = await runChannelPushTick({
      db: h.db,
      realtime: h.realtime,
      push: push.send,
      leaseOwner: `test-${uuidv7()}`,
      now: () => at ?? new Date(),
    });
    if (tick.claimed === 0) return totals;
    totals.ticks += 1;
    totals.expanded += tick.expanded;
    totals.pushed += tick.pushed;
    totals.skipped += tick.skipped;
    totals.rejected += tick.rejected;
    totals.deferred += tick.deferred;
    totals.dead += tick.dead;
  }
}

let handleCounter = 0;
const handle = () => `push_${process.pid % 10_000}_${++handleCounter}`;

const as = (who: string) => ({
  post: (path: string, body?: object) =>
    request(h.app)
      .post(path)
      .set(USER_HEADER, who)
      .send(body ?? {}),
  put: (path: string, body?: object) =>
    request(h.app)
      .put(path)
      .set(USER_HEADER, who)
      .send(body ?? {}),
});

/** A follower's one device, with a push token. */
async function followerWithDevice(channelId: string, provider: 'fcm' | 'apns' = 'fcm') {
  const account = accountId('follower');
  const device = await TestInstance.register(h.app, account, { platform: 'android' });
  await device
    .signed('put', '/v1/instances/me/push', { provider, token: `tok-${device.id}` })
    .expect(204);
  expect((await as(account).post(`/v1/channels/${channelId}/follow`)).status).toBe(200);
  return { account, device };
}

async function standardChannel() {
  const org = accountId('org');
  const editor = accountId('editor');
  operators.set(org, new Set([editor]));
  const created = await as(editor).post('/v1/channels', {
    ownerAccountId: org,
    handle: handle(),
    name: 'Oxy news',
  });
  expect(created.status).toBe(201);
  return {
    editor,
    channelId: created.body.channel.id as string,
    handle: created.body.channel.handle as string,
  };
}

const callerFor = (account: string) => ({
  accountId: account,
  req: { userId: account } as unknown as Request,
});

describe('a new standard post is pushed to followers', () => {
  const deps = () => ({ db: h.db, authority: fakeAuthority });

  it("reaches each unmuted follower's device with the channel's name, the opening words and where to go", async () => {
    const { editor, channelId, handle: channelHandle } = await standardChannel();
    const one = await followerWithDevice(channelId);
    const two = await followerWithDevice(channelId, 'apns');
    const muted = await followerWithDevice(channelId);
    expect(
      (await as(muted.account).put(`/v1/channels/${channelId}/mute`, { muted: true })).status,
    ).toBe(200);
    const online = await followerWithDevice(channelId);
    h.realtime.connected.add(online.device.id);
    // The writer follows their own channel too: they never hear of their own post.
    const writerDevice = await TestInstance.register(h.app, editor, { platform: 'android' });
    await writerDevice
      .signed('put', '/v1/instances/me/push', { provider: 'fcm', token: `tok-${writerDevice.id}` })
      .expect(204);
    await as(editor).post(`/v1/channels/${channelId}/follow`);

    const push = fakePush();
    const { post } = await createPost(
      callerFor(editor),
      channelId,
      { text: 'Allo channels are here', media: [] },
      deps(),
    );
    const totals = await drain(push);

    expect(push.calls).toHaveLength(1);
    const tokens = push.calls[0].devices.map((d) => d.token).sort();
    expect(tokens).toEqual([`tok-${one.device.id}`, `tok-${two.device.id}`].sort());
    expect(push.calls[0].devices).toContainEqual({
      platform: 'ios',
      token: `tok-${two.device.id}`,
    });
    expect(push.calls[0].notification).toEqual({
      title: 'Oxy news',
      body: 'Allo channels are here',
      data: {
        kind: 'channel_post',
        channelId,
        handle: channelHandle,
        postId: post.id,
        url: `https://allo.you/ch/${channelHandle}/${post.id}`,
      },
    });
    // The online device's row is done unpushed: the socket already told it.
    expect(totals).toMatchObject({ expanded: 1, pushed: 2, skipped: 1, deferred: 0, dead: 0 });
    expect((await listPushesForPost(post.id, h.db)).every((row) => row.status === 'done')).toBe(
      true,
    );
  });

  it('is written with the post, so it survives until a worker takes it: nothing waits in memory', async () => {
    const { editor, channelId } = await standardChannel();
    const follower = await followerWithDevice(channelId);
    const { post } = await createPost(
      callerFor(editor),
      channelId,
      { text: 'Before the deploy', media: [] },
      deps(),
    );
    // No worker ran yet (a deploy or a crash between the write and the send): the outbox holds the push.
    const [fanout] = await listPushesForPost(post.id, h.db);
    expect(fanout).toMatchObject({ instanceId: null, status: 'pending', cursor: null });

    const push = fakePush();
    await drain(push);
    expect(push.calls.map((call) => call.devices.map((d) => d.token))).toEqual([
      [`tok-${follower.device.id}`],
    ]);
  });

  it('an import (an old date with its sourceRef) and a repeated publish push nothing', async () => {
    const { editor, channelId } = await standardChannel();
    await followerWithDevice(channelId);
    const imported = await createPost(
      callerFor(editor),
      channelId,
      {
        text: 'From Mention',
        media: [],
        sourceRef: 'mention:1',
        publishedAt: '2026-01-02T03:04:05.000Z',
      },
      deps(),
    );
    const first = await createPost(
      callerFor(editor),
      channelId,
      { text: 'Once', media: [], sourceRef: 'client:1' },
      deps(),
    );
    const again = await createPost(
      callerFor(editor),
      channelId,
      { text: 'Once', media: [], sourceRef: 'client:1' },
      deps(),
    );
    const push = fakePush();
    await drain(push);
    expect(await listPushesForPost(imported.post.id, h.db)).toEqual([]);
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(push.calls).toHaveLength(1);
    expect(push.calls[0].notification.body).toBe('Once');
  });

  it('a rejected token is cleared, and a post with no follower devices sends nothing', async () => {
    const { editor, channelId } = await standardChannel();
    const lone = await followerWithDevice(channelId);
    const push = fakePush([`tok-${lone.device.id}`]);
    await createPost(callerFor(editor), channelId, { text: 'Hello', media: [] }, deps());
    expect(await drain(push)).toMatchObject({ rejected: 1, pushed: 0 });
    expect(push.calls).toHaveLength(1);
    const [row] = await h.db
      .select({ pushToken: schema.clientInstances.pushToken })
      .from(schema.clientInstances)
      .where(eq(schema.clientInstances.id, lone.device.id));
    expect(row.pushToken).toBeNull();

    const silent = fakePush();
    const { post } = await createPost(
      callerFor(editor),
      channelId,
      { text: 'Anyone?', media: [] },
      deps(),
    );
    await drain(silent);
    expect(silent.calls).toEqual([]);
    expect(await listPushesForPost(post.id, h.db)).toMatchObject([
      { instanceId: null, status: 'done' },
    ]);
  });

  it('a transient failure retries that device alone, after its backoff; the others are not pushed twice', async () => {
    const { editor, channelId } = await standardChannel();
    const flaky = await followerWithDevice(channelId);
    const fine = await followerWithDevice(channelId);
    const failing = fakePush([], [`tok-${flaky.device.id}`]);
    const { post } = await createPost(
      callerFor(editor),
      channelId,
      { text: 'Retry me', media: [] },
      deps(),
    );
    const before = Date.now();
    expect(await drain(failing)).toMatchObject({ pushed: 1, deferred: 1 });
    const waiting = (await listPushesForPost(post.id, h.db)).find(
      (row) => row.instanceId === flaky.device.id,
    );
    expect(waiting).toMatchObject({ status: 'pending', lastError: 'push transient failure' });
    expect(waiting!.availableAt.getTime()).toBeGreaterThanOrEqual(before + backoffMs(1) - 5);

    const recovered = fakePush();
    expect(await drain(recovered, new Date(waiting!.availableAt.getTime() + 1))).toMatchObject({
      pushed: 1,
    });
    expect(recovered.calls.map((call) => call.devices.map((d) => d.token))).toEqual([
      [`tok-${flaky.device.id}`],
    ]);
    expect(failing.calls.flatMap((call) => call.devices.map((d) => d.token)).sort()).toEqual(
      [`tok-${flaky.device.id}`, `tok-${fine.device.id}`].sort(),
    );
  });

  it('a post deleted before its push goes out is not pushed, and a removed device is dropped', async () => {
    const { editor, channelId } = await standardChannel();
    await followerWithDevice(channelId);
    const { post } = await createPost(
      callerFor(editor),
      channelId,
      { text: 'Oops', media: [] },
      deps(),
    );
    await deletePost(callerFor(editor), channelId, post.id, deps());
    const push = fakePush();
    await drain(push);
    expect(push.calls).toEqual([]);

    const gone = await followerWithDevice(channelId);
    const second = await createPost(
      callerFor(editor),
      channelId,
      { text: 'Again', media: [] },
      deps(),
    );
    // Expanded while the device was active, removed before its push went out.
    await runChannelPushTick({
      db: h.db,
      realtime: h.realtime,
      push: push.send,
      leaseOwner: 'expand',
    });
    await h.db
      .update(schema.clientInstances)
      .set({ status: 'revoked' })
      .where(eq(schema.clientInstances.id, gone.device.id));
    await drain(push);
    expect(push.calls.flatMap((call) => call.devices.map((d) => d.token))).not.toContain(
      `tok-${gone.device.id}`,
    );
    const row = (await listPushesForPost(second.post.id, h.db)).find(
      (one) => one.instanceId === gone.device.id,
    );
    expect(row?.status).toBe('dead');
  });

  it('a large channel fans out a page of followers at a time, the cursor moving past each page', async () => {
    const { editor, channelId } = await standardChannel();
    await h.db.insert(schema.channelFollows).values(
      Array.from({ length: CHANNEL_PUSH_BATCH + 1 }, () => ({
        id: uuidv7(),
        channelId,
        accountId: accountId('many'),
        state: 'following' as const,
      })),
    );
    const { post } = await createPost(
      callerFor(editor),
      channelId,
      { text: 'To everyone', media: [] },
      deps(),
    );
    const push = fakePush();
    expect(await drain(push)).toMatchObject({ expanded: 2, ticks: 2 });
    const [fanout] = await listPushesForPost(post.id, h.db);
    expect(fanout.status).toBe('done');
    expect(fanout.cursor).not.toBeNull();
  });

  it('the words: long text is cut with an ellipsis, a media-only post says what it is', async () => {
    const { channelId } = await standardChannel();
    const channel = (await findChannelById(channelId, h.db))!;
    const base = {
      id: 'p',
      channelId,
      writtenByAccountId: 'w',
      state: 'live' as const,
      publishedAt: new Date(),
      editedAt: null,
      sourceRef: null,
      createdAt: new Date(),
    };
    const long = channelPostNotification(channel, { ...base, text: 'x'.repeat(500), media: [] });
    expect(long.body.length).toBe(CHANNEL_PUSH_BODY_MAX);
    expect(long.body.endsWith('…')).toBe(true);
    const photo = channelPostNotification(channel, {
      ...base,
      text: '',
      media: [{ kind: 'image', url: 'https://cloud.oxy.so/a.jpg', mime: 'image/jpeg' }],
    });
    expect(photo.body).toBe('Photo');
  });
});

describe('a private channel a follower muted', () => {
  it("is quiet for that follower only, so the delivery worker sends them no 'New message' push", async () => {
    const owner = await TestInstance.register(h.app, accountId('powner'));
    // The channel and its conversation are one write (ADR 0004, 5).
    const created = await owner.signed('post', '/v1/conversations', {
      kind: 'channel',
      mlsGroupId: mlsGroupId(),
      memberAccountIds: [],
      idempotencyKey: `create-${Date.now()}-${Math.random()}`,
      channel: { ownerAccountId: owner.accountId, handle: handle(), name: 'Inner circle' },
    });
    expect(created.status).toBe(201);
    const conversationId = created.body.conversation.id as string;
    const channelId = created.body.channel.id as string;
    const quiet = accountId('pquiet');
    const loud = accountId('ploud');
    for (const who of [quiet, loud]) {
      await as(who).post(`/v1/channels/${channelId}/follow`);
      expect(
        (await as(owner.accountId).post(`/v1/channels/${channelId}/requests/${who}/approve`))
          .status,
      ).toBe(204);
    }
    expect((await as(quiet).put(`/v1/channels/${channelId}/mute`, { muted: true })).status).toBe(
      200,
    );

    expect(await listMutedChannelMembers([conversationId, 'no-such-conversation'], h.db)).toEqual([
      { conversationId, accountId: quiet },
    ]);
    expect(await listMutedChannelMembers([], h.db)).toEqual([]);
  });
});
