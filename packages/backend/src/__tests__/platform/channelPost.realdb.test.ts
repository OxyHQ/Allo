/**
 * One standard post for a signed-in reader (`GET /v1/channels/:id/posts/:postId`, the app's post page and where a push
 * opens): its reactions and the reader's own, never who wrote it; a deleted post is 410, a post of another channel 404.
 */

import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Request } from 'express';
import { channelPostSchema } from '@allo/shared-types';
import { z } from 'zod';
import type { ChannelAuthority } from '../../services/channels/channelAuthority';
import {
  accountId,
  createPlatformHarness,
  expectParses,
  USER_HEADER,
  type PlatformHarness,
} from './harness';

const callerOf = (req: Request) => String(Reflect.get(req, 'userId'));
const fakeAuthority: ChannelAuthority = {
  async isOperator(req, owner) {
    return callerOf(req) === owner;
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

const postResponse = z.object({ post: channelPostSchema });
let counter = 0;

async function channelWithPost() {
  const owner = accountId('owner');
  const created = await request(h.app)
    .post('/v1/channels')
    .set(USER_HEADER, owner)
    .send({
      ownerAccountId: owner,
      handle: `one_${process.pid % 10_000}_${++counter}`,
      name: 'One',
    });
  expect(created.status).toBe(201);
  const channel = created.body.channel as { id: string; handle: string };
  const posted = await request(h.app)
    .post(`/v1/channels/${channel.id}/posts`)
    .set(USER_HEADER, owner)
    .send({ text: 'The one post' });
  expect(posted.status).toBe(201);
  return { owner, channel, postId: posted.body.post.id as string };
}

describe('one post for a signed-in reader', () => {
  it('answers the post with its reactions and the reader’s own, by id or handle', async () => {
    const { channel, postId } = await channelWithPost();
    const reader = accountId('reader');
    await request(h.app)
      .put(`/v1/channels/${channel.id}/posts/${postId}/reaction`)
      .set(USER_HEADER, reader)
      .send({ emoji: '👍' })
      .expect(200);
    const read = await request(h.app)
      .get(`/v1/channels/${channel.handle}/posts/${postId}`)
      .set(USER_HEADER, reader);
    expect(read.status).toBe(200);
    const { post } = expectParses(postResponse, read.body);
    expect(post).toMatchObject({
      id: postId,
      text: 'The one post',
      reactions: [{ emoji: '👍', count: 1 }],
      myReaction: '👍',
      url: `https://allo.you/ch/${channel.handle}/${postId}`,
    });
    expect(JSON.stringify(read.body)).not.toContain('writtenBy');
  });

  it('a deleted post is 410 and a post of another channel 404', async () => {
    const { owner, channel, postId } = await channelWithPost();
    const other = await channelWithPost();
    expect(
      (
        await request(h.app)
          .get(`/v1/channels/${other.channel.id}/posts/${postId}`)
          .set(USER_HEADER, owner)
      ).status,
    ).toBe(404);
    await request(h.app)
      .delete(`/v1/channels/${channel.id}/posts/${postId}`)
      .set(USER_HEADER, owner)
      .expect(204);
    expect(
      (
        await request(h.app)
          .get(`/v1/channels/${channel.id}/posts/${postId}`)
          .set(USER_HEADER, owner)
      ).status,
    ).toBe(410);
  });
});
