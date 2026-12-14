/**
 * A new standard channel post, pushed (ADR 0004 §3, on by default): to each follower's device that holds a token, but
 * not a muted follower's, not the writer's own and not a device with a live socket; an import never pushes; the words
 * are the channel's name and the post's opening; a rejected token is cleared. A private channel a follower muted
 * gives them no "New message" push.
 */

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import type { Request } from 'express';
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema';
import { findChannelById } from '../../db/channels/channelRepository';
import type { ChannelAuthority } from '../../services/channels/channelAuthority';
import { createPost } from '../../services/channels/channelService';
import {
  announceChannelPost,
  CHANNEL_PUSH_BODY_MAX,
  channelPostNotification,
  settleChannelAnnouncements,
} from '../../services/channels/channelPush';
import type { PushDevice, PushNotification } from '../../services/push/delivery';
import { listMutedChannelMembers } from '../../db/channels/channelRepository';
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
  ) => Promise<{ rejected: string[]; hasTransientFailure: boolean }>;
}

function fakePush(rejected: string[] = []): FakePush {
  const calls: FakePush['calls'] = [];
  return {
    calls,
    send: async (devices, notification) => {
      calls.push({ devices: [...devices], notification });
      return { rejected, hasTransientFailure: false };
    },
  };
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
      { db: h.db, authority: fakeAuthority, push: push.send },
    );
    await settleChannelAnnouncements();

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
  });

  it('an import (an old date with its sourceRef) and a repeated publish push nothing', async () => {
    const { editor, channelId } = await standardChannel();
    await followerWithDevice(channelId);
    const push = fakePush();
    const deps = { db: h.db, authority: fakeAuthority, push: push.send };
    await createPost(
      callerFor(editor),
      channelId,
      {
        text: 'From Mention',
        media: [],
        sourceRef: 'mention:1',
        publishedAt: '2026-01-02T03:04:05.000Z',
      },
      deps,
    );
    const first = await createPost(
      callerFor(editor),
      channelId,
      { text: 'Once', media: [], sourceRef: 'client:1' },
      deps,
    );
    const again = await createPost(
      callerFor(editor),
      channelId,
      { text: 'Once', media: [], sourceRef: 'client:1' },
      deps,
    );
    await settleChannelAnnouncements();
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(push.calls).toHaveLength(1);
    expect(push.calls[0].notification.body).toBe('Once');
  });

  it('a rejected token is cleared, and a post with no follower devices sends nothing', async () => {
    const { editor, channelId } = await standardChannel();
    const lone = await followerWithDevice(channelId);
    const push = fakePush([`tok-${lone.device.id}`]);
    const { post } = await createPost(
      callerFor(editor),
      channelId,
      { text: 'Hello', media: [] },
      { db: h.db, authority: fakeAuthority, push: push.send },
    );
    await settleChannelAnnouncements();
    expect(push.calls).toHaveLength(1);
    const [row] = await h.db
      .select({ pushToken: schema.clientInstances.pushToken })
      .from(schema.clientInstances)
      .where(eq(schema.clientInstances.id, lone.device.id));
    expect(row.pushToken).toBeNull();

    const channel = await findChannelById(channelId, h.db);
    const [stored] = await h.db
      .select()
      .from(schema.channelPosts)
      .where(eq(schema.channelPosts.id, post.id));
    const silent = fakePush();
    const result = await announceChannelPost(channel!, stored, { db: h.db, push: silent.send });
    expect(result.devices).toBe(0);
    expect(silent.calls).toEqual([]);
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
    const conversation = await owner.signed('post', '/v1/conversations', {
      kind: 'channel',
      mlsGroupId: mlsGroupId(),
      memberAccountIds: [],
      idempotencyKey: `create-${Date.now()}-${Math.random()}`,
    });
    expect(conversation.status).toBe(201);
    const conversationId = conversation.body.conversation.id as string;
    const created = await as(owner.accountId).post('/v1/channels', {
      ownerAccountId: owner.accountId,
      handle: handle(),
      name: 'Inner circle',
      kind: 'private',
      conversationId,
    });
    expect(created.status).toBe(201);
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
