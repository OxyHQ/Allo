/**
 * The per-account write bounds (`WriteLimits`) stand in front of the writes a session alone can repeat: registering a
 * device and opening a pending chat. The limiters here refuse what carries `x-test-limited`, so the other routes, and these
 * routes' other methods, are shown to pass untouched.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { RequestHandler } from 'express';
import request from 'supertest';
import {
  accountId,
  createPlatformHarness,
  TestInstance,
  USER_HEADER,
  type PlatformHarness,
} from './harness';

const LIMITED = 'x-test-limited';
const hits: string[] = [];
const limiter =
  (name: string): RequestHandler =>
  (req, res, next) => {
    hits.push(name);
    if (req.get(LIMITED)) {
      res.status(429).json({ error: { code: 'rate_limited', message: name } });
      return;
    }
    next();
  };

let h: PlatformHarness;

beforeAll(async () => {
  h = await createPlatformHarness({
    writeLimits: { devices: limiter('devices'), pendingChats: limiter('pendingChats') },
  });
}, 180_000);

afterAll(async () => {
  await h?.drop();
});

describe('write limits', () => {
  it('bound POST /v1/devices and POST /v1/pending-chats, and nothing else', async () => {
    const alice = await TestInstance.register(h.app, accountId('alice'));
    hits.length = 0;

    const device = await request(h.app)
      .post('/v1/devices')
      .set(USER_HEADER, alice.accountId)
      .set(LIMITED, '1')
      .send({});
    expect(device.status).toBe(429);
    expect(device.body.error.message).toBe('devices');

    const bob = accountId('bob');
    const limited = await alice.signed(
      'post',
      '/v1/pending-chats',
      { recipient: bob },
      { headers: { [LIMITED]: '1' } },
    );
    expect(limited.status).toBe(429);
    expect(limited.body.error.message).toBe('pendingChats');
    expect(hits).toEqual(['devices', 'pendingChats']);

    // Under the bound the write goes; reading and closing waits are not bounded by it.
    hits.length = 0;
    expect((await alice.signed('post', '/v1/pending-chats', { recipient: bob })).status).toBe(201);
    expect((await alice.signed('get', '/v1/pending-chats/ready')).status).toBe(200);
    expect((await alice.signed('delete', `/v1/pending-chats/${bob}`)).status).toBe(204);
    expect((await alice.signed('get', '/v1/key-packages')).status).toBe(200);
    expect(hits).toEqual(['pendingChats']);
  });
});
