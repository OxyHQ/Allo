/**
 * A reader's channels as rows of their chats (ADR 0004 §6): `GET /v1/channels` and `GET /v1/channels/admin` give each
 * channel its newest live post and, for a follower, how many posts came since they last opened it;
 * `PUT /v1/channels/:id/read` marks it read. Posts from before a follow are never unread, a deleted post is never
 * counted, and an admin's own channel has nothing unread.
 */

import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Request } from 'express';
import { channelSchema } from '@allo/shared-types';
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

const listResponse = z.object({ items: z.array(channelSchema), nextCursor: z.string().nullable() });
let counter = 0;

async function channel(owner: string) {
  const created = await request(h.app)
    .post('/v1/channels')
    .set(USER_HEADER, owner)
    .send({
      ownerAccountId: owner,
      handle: `inbox_${process.pid % 10_000}_${++counter}`,
      name: 'Inbox',
    });
  expect(created.status).toBe(201);
  return created.body.channel as { id: string; handle: string };
}

async function publish(owner: string, channelId: string, text: string, media: unknown[] = []) {
  const posted = await request(h.app)
    .post(`/v1/channels/${channelId}/posts`)
    .set(USER_HEADER, owner)
    .send({ text, media });
  expect(posted.status).toBe(201);
  return posted.body.post.id as string;
}

async function followed(reader: string, channelId: string) {
  const listed = await request(h.app).get('/v1/channels').set(USER_HEADER, reader);
  expect(listed.status).toBe(200);
  const { items } = expectParses(listResponse, listed.body);
  return items.find((item) => item.id === channelId);
}

describe('a followed channel as a row of the reader’s chats', () => {
  it('counts the posts since the follow, keeps the newest live post, and reads to zero', async () => {
    const owner = accountId('owner');
    const reader = accountId('reader');
    const { id } = await channel(owner);
    await publish(owner, id, 'Before the follow');
    await request(h.app).post(`/v1/channels/${id}/follow`).set(USER_HEADER, reader).expect(200);

    let row = await followed(reader, id);
    expect(row?.viewer?.unread).toBe(0);
    expect(row?.lastPost).toMatchObject({ text: 'Before the follow', media: null });

    await publish(owner, id, 'One');
    const gone = await publish(owner, id, 'Two');
    await publish(owner, id, '', [
      { kind: 'image', url: 'https://cloud.oxy.so/assets/pic', mime: 'image/jpeg' },
    ]);
    await request(h.app)
      .delete(`/v1/channels/${id}/posts/${gone}`)
      .set(USER_HEADER, owner)
      .expect(204);

    row = await followed(reader, id);
    expect(row?.viewer?.unread).toBe(2);
    expect(row?.lastPost).toMatchObject({ text: '', media: 'image' });
    expect(row?.viewer?.muted).toBe(false);

    const read = await request(h.app).put(`/v1/channels/${id}/read`).set(USER_HEADER, reader);
    expect(read.status).toBe(204);
    row = await followed(reader, id);
    expect(row?.viewer?.unread).toBe(0);

    await publish(owner, id, 'Three');
    await request(h.app)
      .put(`/v1/channels/${id}/mute`)
      .set(USER_HEADER, reader)
      .send({ muted: true })
      .expect(200);
    row = await followed(reader, id);
    expect(row?.viewer).toMatchObject({ unread: 1, muted: true });
    expect(row?.lastPost?.text).toBe('Three');
  });

  it('reads by handle too, and an open by someone who does not follow changes nothing', async () => {
    const owner = accountId('owner');
    const stranger = accountId('stranger');
    const { id, handle } = await channel(owner);
    await publish(owner, id, 'Hello');
    expect(
      (await request(h.app).put(`/v1/channels/${handle}/read`).set(USER_HEADER, stranger)).status,
    ).toBe(204);
    expect(await followed(stranger, id)).toBeUndefined();
    expect(
      (await request(h.app).put('/v1/channels/nope_missing/read').set(USER_HEADER, stranger))
        .status,
    ).toBe(404);
    expect((await request(h.app).put(`/v1/channels/${id}/read`)).status).toBe(401);
  });

  it('gives an admin’s own channel its newest post and nothing unread', async () => {
    const owner = accountId('owner');
    const { id } = await channel(owner);
    const empty = await request(h.app)
      .get(`/v1/channels/admin?accounts=${owner}`)
      .set(USER_HEADER, owner);
    expect(
      expectParses(listResponse, empty.body).items.find((item) => item.id === id)?.lastPost,
    ).toBeNull();
    await publish(owner, id, 'Mine');
    const listed = await request(h.app)
      .get(`/v1/channels/admin?accounts=${owner}`)
      .set(USER_HEADER, owner);
    expect(listed.status).toBe(200);
    const row = expectParses(listResponse, listed.body).items.find((item) => item.id === id);
    expect(row?.viewer).toMatchObject({ admin: true, unread: 0 });
    expect(row?.lastPost?.text).toBe('Mine');
  });
});
