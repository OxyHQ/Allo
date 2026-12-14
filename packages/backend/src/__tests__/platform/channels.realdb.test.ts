/**
 * Channels (ADR 0004) against a real database, through the real app: creation by
 * an operator of the owning account (Oxy's answer stood in by a fake authority),
 * following and its count, posts by admins only, reactions one per person,
 * imports that keep their date and repeat as the same post, edits and
 * tombstones, the public reads the web pages use, and a private channel's
 * conversation where followers only join their own devices and react.
 */

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import type { Request } from 'express';
import {
  CHANNEL_FOLLOWER_MAX_PAYLOAD_BASE64,
  channelPageSchema,
  channelPostSchema,
  channelSchema,
  createConversationResponseSchema,
} from '@allo/shared-types';
import { z } from 'zod';
import type { ChannelAuthority } from '../../services/channels/channelAuthority';
import { AlloHttpError } from '../../utils/httpErrors';
import {
  accountId,
  base64,
  createPlatformHarness,
  expectParses,
  mlsGroupId,
  TestInstance,
  USER_HEADER,
  type PlatformHarness,
} from './harness';

/** owner account → the people Oxy says operate it; `deleters` may also delete. */
const operators = new Map<string, Set<string>>();
const deleters = new Map<string, Set<string>>();
let oxyDown = false;

const callerOf = (req: Request) => String(Reflect.get(req, 'userId'));
const fakeAuthority: ChannelAuthority = {
  async isOperator(req, owner) {
    if (oxyDown) throw new AlloHttpError('unavailable', 'Oxy is down');
    return callerOf(req) === owner || (operators.get(owner)?.has(callerOf(req)) ?? false);
  },
  async mayDelete(req, owner) {
    return callerOf(req) === owner || (deleters.get(owner)?.has(callerOf(req)) ?? false);
  },
};

const channelResponse = z.object({ channel: channelSchema });
const postResponse = z.object({ post: channelPostSchema });
const channelPage = channelPageSchema(channelSchema);
const postPage = channelPageSchema(channelPostSchema);

let h: PlatformHarness;

beforeAll(async () => {
  h = await createPlatformHarness({ channels: { authority: fakeAuthority } });
}, 180_000);

afterAll(async () => {
  await h?.drop();
});

beforeEach(() => {
  h.realtime.reset();
  oxyDown = false;
});

const as = (who: string) => ({
  get: (path: string) => request(h.app).get(path).set(USER_HEADER, who),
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
  patch: (path: string, body?: object) =>
    request(h.app)
      .patch(path)
      .set(USER_HEADER, who)
      .send(body ?? {}),
  delete: (path: string) => request(h.app).delete(path).set(USER_HEADER, who),
});

let handleCounter = 0;
const handle = () => `ch_${process.pid % 10_000}_${++handleCounter}`;

async function standardChannel() {
  const org = accountId('org');
  const editor = accountId('editor');
  operators.set(org, new Set([editor]));
  const created = await as(editor).post('/v1/channels', {
    ownerAccountId: org,
    handle: handle(),
    name: 'Oxy news',
    description: 'What we ship',
  });
  expect(created.status).toBe(201);
  const { channel } = expectParses(channelResponse, created.body);
  return { org, editor, channel };
}

describe('creating a channel', () => {
  it('an operator of the account creates a standard channel, public at allo.you/ch/<handle>', async () => {
    const { org, channel } = await standardChannel();
    expect(channel).toMatchObject({
      kind: 'standard',
      ownerAccountId: org,
      followerCount: 0,
      state: 'live',
      viewer: { following: false, requested: false, muted: false, admin: true },
    });
    expect(channel.url).toBe(`https://allo.you/ch/${channel.handle}`);
  });

  it('refuses someone who does not operate the account, a taken handle and an avatar outside Oxy', async () => {
    const { org, editor, channel } = await standardChannel();
    const stranger = accountId('stranger');
    const refused = await as(stranger).post('/v1/channels', {
      ownerAccountId: org,
      handle: handle(),
      name: 'Not mine',
    });
    expect(refused.status).toBe(403);

    const taken = await as(editor).post('/v1/channels', {
      ownerAccountId: org,
      handle: channel.handle.toUpperCase(),
      name: 'Again',
    });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('handle_taken');

    const avatar = await as(editor).post('/v1/channels', {
      ownerAccountId: org,
      handle: handle(),
      name: 'Avatar',
      avatarUrl: 'https://example.com/a.png',
    });
    expect(avatar.status).toBe(400);
  });

  it('a person may make a channel of their own personal account', async () => {
    const me = accountId('me');
    const created = await as(me).post('/v1/channels', {
      ownerAccountId: me,
      handle: handle(),
      name: 'Mine',
    });
    expect(created.status).toBe(201);
  });
});

describe('following', () => {
  it('anyone follows a standard channel at once; the count moves; mute and unfollow', async () => {
    const { channel } = await standardChannel();
    const reader = accountId('reader');
    const followed = expectParses(
      channelResponse,
      (await as(reader).post(`/v1/channels/${channel.id}/follow`)).body,
    );
    expect(followed.channel.followerCount).toBe(1);
    expect(followed.channel.viewer).toMatchObject({ following: true, admin: false });

    // Following twice is still one follower.
    const again = expectParses(
      channelResponse,
      (await as(reader).post(`/v1/channels/${channel.handle}/follow`)).body,
    );
    expect(again.channel.followerCount).toBe(1);

    const list = expectParses(channelPage, (await as(reader).get('/v1/channels')).body);
    expect(list.items.map((c) => c.id)).toEqual([channel.id]);

    const muted = expectParses(
      channelResponse,
      (await as(reader).put(`/v1/channels/${channel.id}/mute`, { muted: true })).body,
    );
    expect(muted.channel.viewer?.muted).toBe(true);

    const left = expectParses(
      channelResponse,
      (await as(reader).delete(`/v1/channels/${channel.id}/follow`)).body,
    );
    expect(left.channel.followerCount).toBe(0);
    expect(left.channel.viewer?.following).toBe(false);
    expect((await as(reader).put(`/v1/channels/${channel.id}/mute`, { muted: true })).status).toBe(
      400,
    );
  });
});

describe('posts', () => {
  it('only admins publish; readers read newest first and never see who wrote it; followers who did not mute hear of it', async () => {
    const { editor, channel } = await standardChannel();
    const loud = accountId('loud');
    const quiet = accountId('quiet');
    await as(loud).post(`/v1/channels/${channel.id}/follow`);
    await as(quiet).post(`/v1/channels/${channel.id}/follow`);
    await as(quiet).put(`/v1/channels/${channel.id}/mute`, { muted: true });

    expect(
      (await as(loud).post(`/v1/channels/${channel.id}/posts`, { text: 'mine now' })).status,
    ).toBe(403);

    const first = await as(editor).post(`/v1/channels/${channel.id}/posts`, {
      text: 'First https://oxy.so',
    });
    expect(first.status).toBe(201);
    await Bun.sleep(5);
    const second = await as(editor).post(`/v1/channels/${channel.id}/posts`, {
      text: 'Second',
      media: [
        {
          kind: 'image',
          url: 'https://cloud.oxy.so/f/abc',
          mime: 'image/jpeg',
          width: 800,
          height: 600,
        },
      ],
    });
    const post = expectParses(postResponse, second.body).post;
    expect(post.url).toBe(`https://allo.you/ch/${channel.handle}/${post.id}`);
    expect(JSON.stringify(second.body)).not.toContain(editor);

    expect(h.realtime.channelPosts.map((p) => p.accountIds)).toEqual([[loud], [loud]]);

    const page = expectParses(
      postPage,
      (await as(loud).get(`/v1/channels/${channel.id}/posts`)).body,
    );
    expect(page.items.map((p) => p.text)).toEqual(['Second', 'First https://oxy.so']);

    const outside = await as(editor).post(`/v1/channels/${channel.id}/posts`, {
      text: 'x',
      media: [{ kind: 'image', url: 'https://evil.example/f', mime: 'image/png' }],
    });
    expect(outside.status).toBe(400);
  });

  it('reactions: one per person, a new one replaces it, counts by emoji', async () => {
    const { editor, channel } = await standardChannel();
    const post = expectParses(
      postResponse,
      (await as(editor).post(`/v1/channels/${channel.id}/posts`, { text: 'React' })).body,
    ).post;
    const path = `/v1/channels/${channel.id}/posts/${post.id}/reaction`;
    const [a, b, c] = [accountId('ra'), accountId('rb'), accountId('rc')];
    await as(a).put(path, { emoji: '👍' });
    await as(b).put(path, { emoji: '👍' });
    await as(c).put(path, { emoji: '🔥' });
    const replaced = expectParses(postResponse, (await as(c).put(path, { emoji: '👍' })).body).post;
    expect(replaced.reactions).toEqual([{ emoji: '👍', count: 3 }]);
    expect(replaced.myReaction).toBe('👍');
    const removed = expectParses(postResponse, (await as(a).delete(path)).body).post;
    expect(removed.reactions).toEqual([{ emoji: '👍', count: 2 }]);
    expect(removed.myReaction).toBeNull();
  });

  it('an import keeps its original date, tells nobody, and repeats as the same post', async () => {
    const { editor, channel } = await standardChannel();
    const follower = accountId('f');
    await as(follower).post(`/v1/channels/${channel.id}/follow`);
    const body = {
      text: 'From Mention',
      sourceRef: 'mention:123',
      publishedAt: '2025-03-04T05:06:07.000Z',
    };
    const first = await as(editor).post(`/v1/channels/${channel.id}/posts`, body);
    expect(first.status).toBe(201);
    const again = await as(editor).post(`/v1/channels/${channel.id}/posts`, body);
    expect(again.status).toBe(200);
    expect(again.body.post.id).toBe(first.body.post.id);
    expect(first.body.post.publishedAt).toBe('2025-03-04T05:06:07.000Z');
    expect(h.realtime.channelPosts).toEqual([]);

    const undated = await as(editor).post(`/v1/channels/${channel.id}/posts`, {
      text: 'x',
      publishedAt: '2025-03-04T05:06:07.000Z',
    });
    expect(undated.status).toBe(400);
  });

  it('admins edit and delete; a deleted post leaves the feed and its public page answers 410', async () => {
    const { editor, channel } = await standardChannel();
    const post = expectParses(
      postResponse,
      (await as(editor).post(`/v1/channels/${channel.id}/posts`, { text: 'Typo' })).body,
    ).post;
    const edited = expectParses(
      postResponse,
      (await as(editor).patch(`/v1/channels/${channel.id}/posts/${post.id}`, { text: 'Fixed' }))
        .body,
    ).post;
    expect(edited.text).toBe('Fixed');
    expect(edited.editedAt).not.toBeNull();
    expect(
      (await as(accountId('x')).delete(`/v1/channels/${channel.id}/posts/${post.id}`)).status,
    ).toBe(403);
    expect((await as(editor).delete(`/v1/channels/${channel.id}/posts/${post.id}`)).status).toBe(
      204,
    );
    const page = expectParses(
      postPage,
      (await as(editor).get(`/v1/channels/${channel.id}/posts`)).body,
    );
    expect(page.items).toEqual([]);
    const gone = await request(h.app).get(`/public/channels/${channel.handle}/posts/${post.id}`);
    expect(gone.status).toBe(410);
  });

  it('pages by cursor without repeating a post', async () => {
    const { editor, channel } = await standardChannel();
    for (let i = 0; i < 5; i++) {
      await as(editor).post(`/v1/channels/${channel.id}/posts`, { text: `p${i}` });
      await Bun.sleep(3);
    }
    const one = expectParses(
      postPage,
      (await as(editor).get(`/v1/channels/${channel.id}/posts?limit=3`)).body,
    );
    expect(one.items.map((p) => p.text)).toEqual(['p4', 'p3', 'p2']);
    const two = expectParses(
      postPage,
      (await as(editor).get(`/v1/channels/${channel.id}/posts?limit=3&cursor=${one.nextCursor}`))
        .body,
    );
    expect(two.items.map((p) => p.text)).toEqual(['p1', 'p0']);
    expect(two.nextCursor).toBeNull();
  });

  it('an Oxy that cannot answer refuses with 503, never allows', async () => {
    const { editor, channel } = await standardChannel();
    oxyDown = true;
    const refused = await as(editor).post(`/v1/channels/${channel.id}/posts`, { text: 'x' });
    expect(refused.status).toBe(503);
  });
});

describe('the public reads', () => {
  it('serve a standard channel and its posts with no session, cacheable; search finds it', async () => {
    const { editor, channel } = await standardChannel();
    await as(editor).post(`/v1/channels/${channel.id}/posts`, { text: 'Hello web' });
    const page = await request(h.app).get(`/public/channels/${channel.handle}`);
    expect(page.status).toBe(200);
    expect(page.headers['cache-control']).toContain('public');
    expect(page.body.channel.viewer).toBeUndefined();
    const posts = await request(h.app).get(`/public/channels/${channel.handle}/posts`);
    expect(posts.body.items.map((p: { text: string }) => p.text)).toEqual(['Hello web']);
    const found = await request(h.app).get(`/public/channels?q=${channel.handle}`);
    expect(found.body.items.map((c: { id: string }) => c.id)).toEqual([channel.id]);
    expect((await request(h.app).get('/public/channels/no_such_channel')).status).toBe(404);
  });

  it('a deleted channel is 410 everywhere; only the owner may delete it', async () => {
    const { org, editor, channel } = await standardChannel();
    expect((await as(editor).delete(`/v1/channels/${channel.id}`)).status).toBe(403);
    deleters.set(org, new Set([editor]));
    expect((await as(editor).delete(`/v1/channels/${channel.id}`)).status).toBe(204);
    expect((await request(h.app).get(`/public/channels/${channel.handle}`)).status).toBe(410);
    expect((await as(editor).get(`/v1/channels/${channel.id}`)).status).toBe(410);
  });
});

describe('a private channel', () => {
  async function privateChannel() {
    const owner = await TestInstance.register(h.app, accountId('powner'));
    const conversation = await owner.signed('post', '/v1/conversations', {
      kind: 'channel',
      mlsGroupId: mlsGroupId(),
      memberAccountIds: [],
      idempotencyKey: `create-${Date.now()}-${Math.random()}`,
    });
    expect(conversation.status).toBe(201);
    const conversationId = expectParses(createConversationResponseSchema, conversation.body)
      .conversation.id;
    const created = await as(owner.accountId).post('/v1/channels', {
      ownerAccountId: owner.accountId,
      handle: handle(),
      name: 'Inner circle',
      kind: 'private',
      conversationId,
    });
    expect(created.status).toBe(201);
    return { owner, conversationId, channel: expectParses(channelResponse, created.body).channel };
  }

  it('is never on the web nor in Discover; following is a request an admin approves', async () => {
    const { owner, conversationId, channel } = await privateChannel();
    expect(channel.url).toBeNull();
    expect((await request(h.app).get(`/public/channels/${channel.handle}`)).status).toBe(404);
    const found = expectParses(
      channelPage,
      (await as(owner.accountId).get(`/v1/channels/discover?q=${channel.handle}`)).body,
    );
    expect(found.items).toEqual([]);

    const reader = await TestInstance.register(h.app, accountId('preader'));
    const asked = expectParses(
      channelResponse,
      (await as(reader.accountId).post(`/v1/channels/${channel.id}/follow`)).body,
    );
    expect(asked.channel.viewer).toMatchObject({ following: false, requested: true });
    expect(asked.channel.followerCount).toBe(0);
    expect(asked.channel.conversationId).toBeUndefined();
    // The reader's chats list the request without the conversation: their devices have nothing to join yet.
    const waiting = expectParses(
      channelPage,
      (await as(reader.accountId).get('/v1/channels')).body,
    );
    expect(waiting.items.find((c) => c.id === channel.id)?.conversationId).toBeUndefined();

    expect((await as(reader.accountId).get(`/v1/channels/${channel.id}/requests`)).status).toBe(
      403,
    );
    const requests = await as(owner.accountId).get(`/v1/channels/${channel.id}/requests`);
    expect(requests.body.items.map((r: { accountId: string }) => r.accountId)).toEqual([
      reader.accountId,
    ]);

    const approved = await as(owner.accountId).post(
      `/v1/channels/${channel.id}/requests/${reader.accountId}/approve`,
    );
    expect(approved.status).toBe(204);
    // The reader's devices are woken to join by external commit.
    expect(
      h.realtime.nudges.some(
        (n) => n.instanceIds.includes(reader.id) && n.event.conversationId === conversationId,
      ),
    ).toBe(true);

    const now = expectParses(
      channelResponse,
      (await as(reader.accountId).get(`/v1/channels/${channel.id}`)).body,
    );
    expect(now.channel.viewer?.following).toBe(true);
    expect(now.channel.followerCount).toBe(1);
    expect(now.channel.conversationId).toBe(conversationId);
    // Its row in the reader's chats names the conversation their devices join and read it from; the server holds no post of
    // it, so its newest post and unread count are the device's (AlloSDK's private feed), never the API's.
    const chats = expectParses(channelPage, (await as(reader.accountId).get('/v1/channels')).body);
    const row = chats.items.find((c) => c.id === channel.id);
    expect(row?.conversationId).toBe(conversationId);
    expect(row?.lastPost).toBeNull();
    expect(row?.viewer?.unread).toBe(0);

    // Standard-only routes do not serve a private channel's posts.
    expect((await as(reader.accountId).get(`/v1/channels/${channel.id}/posts`)).status).toBe(404);
  });

  it('a follower may not commit changes nor send anything larger than a reaction', async () => {
    const { owner, channel, conversationId } = await privateChannel();
    const reader = await TestInstance.register(h.app, accountId('pfollower'));
    await as(reader.accountId).post(`/v1/channels/${channel.id}/follow`);
    await as(owner.accountId).post(
      `/v1/channels/${channel.id}/requests/${reader.accountId}/approve`,
    );

    const refusedCommit = await reader.signed(
      'post',
      `/v1/conversations/${conversationId}/events`,
      {
        idempotencyKey: `c-${Math.random()}`,
        kind: 'mls_commit',
        epoch: 0,
        payload: base64('commit'),
        commit: { newEpoch: 1, groupInfo: base64('gi'), addedLeaves: [], removedLeaves: [] },
      },
    );
    expect(refusedCommit.status).toBe(403);
    expect(refusedCommit.body.error.message).toContain('admins');

    const big = await reader.signed('post', `/v1/conversations/${conversationId}/events`, {
      idempotencyKey: `m-${Math.random()}`,
      kind: 'app_message',
      epoch: 0,
      payload: Buffer.alloc(CHANNEL_FOLLOWER_MAX_PAYLOAD_BASE64).toString('base64'),
    });
    expect(big.status).toBe(403);
    expect(big.body.error.message).toContain('admins');

    // A reaction-sized message passes the channel rule (it then needs the follower's leaf, which it has not joined yet).
    const small = await reader.signed('post', `/v1/conversations/${conversationId}/events`, {
      idempotencyKey: `s-${Math.random()}`,
      kind: 'app_message',
      epoch: 0,
      payload: base64('reaction'),
    });
    expect(small.body?.error?.message ?? '').not.toContain('admins');
  });

  it('only a channel conversation takes a GroupInfo past 256 KiB (its tree is far larger)', async () => {
    const { owner, conversationId } = await privateChannel();
    const big = Buffer.alloc(300 * 1024, 7).toString('base64');
    const commit = (id: string) =>
      owner.signed('post', `/v1/conversations/${id}/events`, {
        idempotencyKey: `big-${Math.random()}`,
        kind: 'mls_commit',
        epoch: 0,
        payload: base64('commit'),
        commit: { newEpoch: 1, groupInfo: big, addedLeaves: [], removedLeaves: [] },
      });
    expect((await commit(conversationId)).status).toBe(200);
    const group = await owner.signed('post', '/v1/conversations', {
      kind: 'group',
      mlsGroupId: mlsGroupId(),
      memberAccountIds: [],
      idempotencyKey: `g-${Math.random()}`,
    });
    expect((await commit(group.body.conversation.id)).status).toBe(413);
  });

  it('a private channel names a channel conversation its creator administers', async () => {
    const me = await TestInstance.register(h.app, accountId('pnot'));
    const group = await me.signed('post', '/v1/conversations', {
      kind: 'group',
      mlsGroupId: mlsGroupId(),
      memberAccountIds: [],
      idempotencyKey: `g-${Math.random()}`,
    });
    const refused = await as(me.accountId).post('/v1/channels', {
      ownerAccountId: me.accountId,
      handle: handle(),
      name: 'Nope',
      kind: 'private',
      conversationId: group.body.conversation.id,
    });
    expect(refused.status).toBe(400);
  });
});
