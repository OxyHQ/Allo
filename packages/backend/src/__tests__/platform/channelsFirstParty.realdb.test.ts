/**
 * An Oxy service acting for a person on channels (Oxy ADR 0066; ADR 0004 §8, the Mention channel move),
 * against a real database through the real app.
 *
 * Oxy's own verification (`oxy.middleware.auth()` → `verifyActingAs`) is stood in by an auth that sets what
 * that middleware sets on success: `req.serviceApp` and `req.serviceActingAs`. Everything after it is Allo's
 * real code, the channel authority included: a first-party service acting through an account operates exactly
 * that account, only on the three routes that accept it; it follows a channel only for the person themselves; and
 * every other route refuses any service caller.
 */

import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Request, RequestHandler } from 'express';
import { channelPostSchema, channelSchema } from '@allo/shared-types';
import { z } from 'zod';
import { isServiceCaller } from '../../middleware/firstPartyDelegation';
import {
  oxyChannelAuthority,
  type ChannelAuthority,
} from '../../services/channels/channelAuthority';
import {
  accountId,
  createPlatformHarness,
  expectParses,
  fakeOxyAuth,
  type PlatformHarness,
} from './harness';

const SERVICE_FOR = 'x-test-service-for';
const SERVICE_PERSON = 'x-test-service-person';
const SERVICE_AUTHORITY = 'x-test-service-authority';

/** What `oxy.middleware.auth()` sets once Oxy verified a service token naming an account; else a session. */
const fakeVerifiedAuth: RequestHandler = (req, res, next) => {
  const actingFor = req.get(SERVICE_FOR);
  if (!actingFor) return fakeOxyAuth(req, res, next);
  const authority = req.get(SERVICE_AUTHORITY) === 'external' ? 'external' : 'first_party';
  const person = req.get(SERVICE_PERSON);
  Reflect.set(req, 'userId', actingFor);
  Reflect.set(req, 'user', { id: actingFor });
  Reflect.set(req, 'serviceApp', {
    appId: 'mention-app',
    appName: 'Mention',
    credentialId: 'cred',
    ownerAccountId: 'mention-owner',
    environment: 'production',
    ...(authority === 'first_party' ? { authority } : { authority, scopes: [] }),
  });
  Reflect.set(
    req,
    'serviceActingAs',
    authority === 'first_party'
      ? { userId: actingFor, authority, ...(person ? { requesterId: person } : {}) }
      : { userId: actingFor, authority, scopes: [] },
  );
  next();
};

/** Sessions: the person is an operator of what `operators` says. Services: Allo's real authority. */
const operators = new Map<string, Set<string>>();
const authority: ChannelAuthority = {
  async isOperator(req: Request, owner: string) {
    if (isServiceCaller(req)) return oxyChannelAuthority.isOperator(req, owner);
    const caller = String(Reflect.get(req, 'userId'));
    return caller === owner || (operators.get(owner)?.has(caller) ?? false);
  },
  async mayDelete(req: Request, owner: string) {
    if (isServiceCaller(req)) return oxyChannelAuthority.mayDelete(req, owner);
    return String(Reflect.get(req, 'userId')) === owner;
  },
};

const channelResponse = z.object({ channel: channelSchema });
const postResponse = z.object({ post: channelPostSchema });

let h: PlatformHarness;

beforeAll(async () => {
  h = await createPlatformHarness({
    auth: fakeVerifiedAuth,
    v1Auth: [fakeVerifiedAuth],
    channels: { authority },
  });
}, 180_000);

afterAll(async () => {
  await h?.drop();
});

let counter = 0;
const handle = () => `mv_${process.pid % 10_000}_${++counter}`;

/** An Oxy service acting for `account`, with `person` as the one who operates it. */
const service = (
  account: string,
  person?: string,
  kind: 'first_party' | 'external' = 'first_party',
) => {
  const headers: Record<string, string> = { [SERVICE_FOR]: account, [SERVICE_AUTHORITY]: kind };
  if (person) headers[SERVICE_PERSON] = person;
  return {
    get: (path: string) => request(h.app).get(path).set(headers),
    post: (path: string, body?: object) =>
      request(h.app)
        .post(path)
        .set(headers)
        .send(body ?? {}),
    patch: (path: string, body?: object) =>
      request(h.app)
        .patch(path)
        .set(headers)
        .send(body ?? {}),
    delete: (path: string) => request(h.app).delete(path).set(headers),
  };
};

describe('a first-party service acting for a person (the Mention channel move)', () => {
  it('creates the account’s channel, reads it and publishes dated imports, written by the person', async () => {
    const channelAccount = accountId('channel');
    const person = accountId('person');
    const move = service(channelAccount, person);
    const created = await move.post('/v1/channels', {
      ownerAccountId: channelAccount,
      handle: handle(),
      name: 'Notas',
    });
    expect(created.status).toBe(201);
    const { channel } = expectParses(channelResponse, created.body);
    expect(channel).toMatchObject({ ownerAccountId: channelAccount, kind: 'standard' });

    const read = await move.get(`/v1/channels/${channel.handle}`);
    expect(read.status).toBe(200);
    expect(read.body.channel.viewer.admin).toBe(true);

    const body = {
      text: 'Desde Mention',
      sourceRef: 'mention:p1',
      publishedAt: '2026-01-02T03:04:05.000Z',
    };
    const first = await move.post(`/v1/channels/${channel.id}/posts`, body);
    expect(first.status).toBe(201);
    expect(expectParses(postResponse, first.body).post.publishedAt).toBe(body.publishedAt);
    const again = await move.post(`/v1/channels/${channel.id}/posts`, body);
    expect(again.status).toBe(200);
    expect(again.body.post.id).toBe(first.body.post.id);
  });

  it('operates only the account it acts through', async () => {
    const channelAccount = accountId('channel');
    const other = accountId('other');
    const person = accountId('person');
    const refused = await service(channelAccount, person).post('/v1/channels', {
      ownerAccountId: other,
      handle: handle(),
      name: 'Not this one',
    });
    expect(refused.status).toBe(403);

    operators.set(other, new Set([person]));
    const owned = await request(h.app)
      .post('/v1/channels')
      .set('x-test-user', person)
      .send({ ownerAccountId: other, handle: handle(), name: 'Theirs' });
    expect(owned.status).toBe(201);
    const posted = await service(channelAccount, person).post(
      `/v1/channels/${owned.body.channel.id}/posts`,
      { text: 'no' },
    );
    expect(posted.status).toBe(403);
  });

  it('is refused on every other channel route, and nothing lets it delete', async () => {
    const channelAccount = accountId('channel');
    const move = service(channelAccount, accountId('person'));
    const created = await move.post('/v1/channels', {
      ownerAccountId: channelAccount,
      handle: handle(),
      name: 'Notas',
    });
    const { channel } = expectParses(channelResponse, created.body);
    const post = (await move.post(`/v1/channels/${channel.id}/posts`, { text: 'x' })).body.post;

    for (const answer of [
      await move.patch(`/v1/channels/${channel.id}`, { name: 'Renamed' }),
      await move.delete(`/v1/channels/${channel.id}`),
      await move.patch(`/v1/channels/${channel.id}/posts/${post.id}`, { text: 'y' }),
      await move.delete(`/v1/channels/${channel.id}/posts/${post.id}`),
      await move.post(`/v1/channels/${channel.id}/follow`),
      await move.get('/v1/channels?followed=1'),
      await move.get(`/v1/channels/${channel.id}/posts`),
    ]) {
      expect(answer.status).toBe(403);
      expect(answer.body.error.code).toBe('forbidden');
    }
  });

  it('follows a channel for the person themselves, once, and never through an account they operate', async () => {
    const channelAccount = accountId('channel');
    const created = await service(channelAccount, accountId('person')).post('/v1/channels', {
      ownerAccountId: channelAccount,
      handle: handle(),
      name: 'Notas',
    });
    const { channel } = expectParses(channelResponse, created.body);
    const follower = service(accountId('follower'));

    const before = await follower.get(`/v1/channels/${channel.handle}`);
    expect(before.status).toBe(200);
    expect(before.body.channel.viewer).toMatchObject({ following: false, admin: false });

    const followed = await follower.post(`/v1/channels/${channel.handle}/follow`);
    expect(followed.status).toBe(200);
    const after = expectParses(channelResponse, followed.body).channel;
    expect(after.viewer).toMatchObject({ following: true, admin: false });
    expect(after.followerCount).toBe(1);

    const again = await follower.post(`/v1/channels/${channel.id}/follow`);
    expect(again.status).toBe(200);
    expect(again.body.channel.followerCount).toBe(1);

    // Through an account the person operates, by a third party, or to unfollow: refused.
    for (const answer of [
      await service(accountId('org'), accountId('person')).post(
        `/v1/channels/${channel.id}/follow`,
      ),
      await service(accountId('reader'), undefined, 'external').post(
        `/v1/channels/${channel.id}/follow`,
      ),
      await follower.delete(`/v1/channels/${channel.id}/follow`),
    ]) {
      expect(answer.status).toBe(403);
    }
    expect((await follower.get(`/v1/channels/${channel.id}`)).body.channel.followerCount).toBe(1);
  });

  it('is refused on every route outside channels, and a third party’s delegation on all of them', async () => {
    const account = accountId('person');
    for (const answer of [
      await service(account).get('/v1/conversations'),
      await service(account).get('/v1/instances'),
      await service(account).get('/api/profile'),
    ]) {
      expect(answer.status).toBe(403);
    }
    const external = service(account, undefined, 'external');
    const refused = await external.post('/v1/channels', {
      ownerAccountId: account,
      handle: handle(),
      name: 'Third party',
    });
    expect(refused.status).toBe(403);
  });
});
