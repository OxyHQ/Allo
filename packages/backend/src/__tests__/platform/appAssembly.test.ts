/**
 * Properties of the ASSEMBLY, not of any function: readiness before and after
 * migrations, the error envelope, and the raw blob route sitting ahead of the
 * JSON parser so an oversized upload is refused before a byte is buffered.
 *
 * No database: `createApp` is pure, and every dependency here is a fake.
 */

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mocked } from '../testDoubles';
import { errorResponseSchema } from '@allo/shared-types';
import { createApp, type CreateAppDependencies } from '../../app';
import {
  markMigrationsComplete,
  markRuntimeReady,
  markRuntimeShuttingDown,
  resetRuntimeHealthState,
} from '../../runtime/health';
import { ALLO_SERVICE_AUDIENCE } from '../../config/oxyApplication';
import { createMessagingAuth } from '../../middleware/messagingAuth';
import { AlloHttpError } from '../../utils/httpErrors';
import { logger } from '../../utils/logger';
import { fakeOxyAuth, USER_HEADER } from './harness';
import { fixtureOxy, registerFixtureActor, safetyFixture } from './oxySafetyFixture';

const pass: express.RequestHandler = (_req, _res, next) => next();

function appWith(overrides: Partial<CreateAppDependencies> = {}, postgres = true) {
  let parsedJson = 0;
  const instanceAuth: express.RequestHandler = (req, _res, next) => {
    Reflect.set(req, 'instance', {
      id: 'inst-00000001',
      accountId: req.get(USER_HEADER),
      appId: 'allo',
      status: 'active',
    });
    next();
  };
  const app = createApp({
    auth: fakeOxyAuth,
    serviceAuth: fixtureOxy.middleware.service(),
    instanceAuth,
    rateLimit: pass,
    writeLimits: { devices: pass, pendingChats: pass },
    cors: pass,
    webhooks: express.Router(),
    api: { profile: express.Router(), reports: express.Router(), directory: express.Router() },
    checkPostgres: async () => postgres,
    blobMaxBytes: 1024,
    ...overrides,
  });
  // A probe mounted AFTER everything: reached only if the JSON parser ran and
  // the request fell through every earlier handler.
  app.use((req, _res, next) => {
    if (req.body !== undefined) parsedJson += 1;
    next();
  });
  return { app, parsedJson: () => parsedJson };
}

beforeEach(() => {
  resetRuntimeHealthState();
});

afterEach(() => {
  resetRuntimeHealthState();
});

describe('health', () => {
  it('/health/live is always 200; /health/ready and /api/health are 503 before migrations complete and 200 after', async () => {
    const { app } = appWith();
    expect((await request(app).get('/health/live')).status).toBe(200);
    let ready = await request(app).get('/health/ready');
    expect(ready.status).toBe(503);
    expect(ready.body.dependencies.migrations).toBe('pending');

    expect(() => markRuntimeReady()).toThrow(/migrations/);
    markMigrationsComplete();
    ready = await request(app).get('/health/ready');
    expect(ready.status).toBe(503);
    expect(ready.body.phase).toBe('starting');

    markRuntimeReady();
    ready = await request(app).get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.headers['cache-control']).toBe('no-store');
    expect((await request(app).get('/api/health')).status).toBe(200);

    markRuntimeShuttingDown();
    expect((await request(app).get('/health/ready')).status).toBe(503);
    expect((await request(app).get('/health/live')).status).toBe(200);
  });

  it('readiness needs Postgres to answer select 1', async () => {
    const { app } = appWith({}, false);
    markMigrationsComplete();
    markRuntimeReady();
    const ready = await request(app).get('/health/ready');
    expect(ready.status).toBe(503);
    expect(ready.body.dependencies.postgres).toBe('unavailable');
  });
});

describe('robots.txt', () => {
  it('is served to anyone as text, never rate limited, with this host’s policy and not allo.you’s', async () => {
    const { app } = appWith({ rateLimit: (_req, res) => void res.status(429).end() });
    const response = await request(app).get('/robots.txt');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toStartWith('text/plain');
    expect(response.headers['cache-control']).toBe('public, max-age=3600');
    expect(response.headers.vary).toContain('X-Bloom-Document');
    expect(response.text).toStartWith('# As a condition of accessing this website');
    expect(response.text).toContain(
      'User-agent: *\nContent-Signal: search=yes,ai-train=no,use=reference\nAllow: /\n\n',
    );
    expect(response.text).toContain('User-agent: Google-Extended\nAllow: /\n');
    expect(response.text).toContain('User-agent: GPTBot\nDisallow: /\n');
    expect(response.text).not.toMatch(/Baiduspider|PetalBot|Sitemap|Allow: \/ch\//);
    expect((await request(app).head('/robots.txt')).status).toBe(200);
  });

  it('still answers allo.you’s Worker with allo.you’s file', async () => {
    const { app } = appWith();
    const response = await request(app).get('/robots.txt').set('X-Bloom-Document', 'parts');
    expect(response.status).toBe(200);
    expect(response.headers.vary).toContain('X-Bloom-Document');
    expect(response.text).toContain('Allow: /ch/');
    expect(response.text).toContain('Sitemap: https://allo.you/sitemap.xml');
  });
});

describe('the blob route sits ahead of the JSON parser', () => {
  it('refuses a 30 MB octet-stream with 413 payload_too_large without parsing or buffering it', async () => {
    const { app, parsedJson } = appWith();
    const response = await request(app)
      .post('/v1/blobs')
      .set(USER_HEADER, 'acct-00000001')
      .set('content-type', 'application/octet-stream')
      // body-parser compares Content-Length with the limit before reading,
      // answers 413 at once and drains the rest; nothing is buffered.
      .send(Buffer.alloc(30 * 1024 * 1024));
    expect(response.status).toBe(413);
    expect(expectError(response.body).code).toBe('payload_too_large');
    expect(parsedJson()).toBe(0);
  });

  it('a JSON body over the JSON limit is also payload_too_large, and a broken one validation_failed', async () => {
    const { app } = appWith();
    const big = await request(app)
      .post('/v1/instances')
      .set(USER_HEADER, 'acct-00000001')
      .set('content-type', 'application/json')
      .send(`{"pad":"${'x'.repeat(5 * 1024 * 1024)}"}`);
    expect(big.status).toBe(413);
    const broken = await request(app)
      .post('/v1/instances')
      .set(USER_HEADER, 'acct-00000001')
      .set('content-type', 'application/json')
      .send('{not json');
    expect(broken.status).toBe(400);
    expect(expectError(broken.body).code).toBe('validation_failed');
  });
});

describe('the error envelope', () => {
  it('maps AlloHttpError to its status, an unknown route to not_found, and a bug to 500 internal with no message leak', async () => {
    const boom = express.Router();
    boom.get('/boom', () => {
      throw new Error('secret internals: token=abc');
    });
    boom.get('/teapot', (_req, _res, next) => next(new AlloHttpError('rate_limited', 'slow down')));
    const { app } = appWith({
      api: { profile: boom, reports: express.Router(), directory: express.Router() },
    });

    const crashed = await request(app).get('/api/profile/boom').set(USER_HEADER, 'acct-00000001');
    expect(crashed.status).toBe(500);
    expect(expectError(crashed.body)).toEqual({ code: 'internal', message: 'Internal error' });
    expect(JSON.stringify(crashed.body)).not.toContain('secret');

    mocked(logger.info).mockClear();
    const limited = await request(app).get('/api/profile/teapot').set(USER_HEADER, 'acct-00000001');
    expect(limited.status).toBe(429);
    expect(expectError(limited.body).code).toBe('rate_limited');
    // The request line names the MOUNTED template even on the error path, where
    // every router has unwound (and restored `req.baseUrl`) before the handler
    // answers; it never names the URL.
    const line = mocked(logger.info).mock.calls.find(
      ([message]) => message === 'HTTP request completed',
    );
    expect(line?.[1]).toMatchObject({ method: 'GET', route: '/api/profile/teapot', status: 429 });
    expect(JSON.stringify(line?.[1])).not.toContain('acct-00000001');

    const missing = await request(app).get('/v1/nowhere').set(USER_HEADER, 'acct-00000001');
    expect(missing.status).toBe(404);
    expect(expectError(missing.body).code).toBe('not_found');

    const noSession = await request(app).get('/v1/instances');
    expect(noSession.status).toBe(401);
  });

  it("answers a missing or bad Oxy session on /v1 with the contract's unauthorized envelope", async () => {
    // The production chain: `createMessagingAuth` (built once) over the real
    // SDK, against the external Oxy fixture.
    safetyFixture.reset();
    const { app } = appWith({ v1Auth: [createMessagingAuth(fixtureOxy)] });
    const anonymous = await request(app).get('/v1/instances');
    expect(anonymous.status).toBe(401);
    expect(expectError(anonymous.body)).toEqual({
      code: 'unauthorized',
      message: 'An Oxy session is required',
    });
    const forged = await request(app)
      .get('/v1/instances')
      .set('Authorization', 'Bearer not-a-token');
    expect(forged.status).toBe(401);
    expect(expectError(forged.body).code).toBe('unauthorized');
    const blob = await request(app)
      .post('/v1/blobs')
      .set('content-type', 'application/octet-stream')
      .send(Buffer.alloc(4));
    expect(blob.status).toBe(401);
    expect(expectError(blob.body).code).toBe('unauthorized');
    // With a session the gate admits the request: it reaches the router and
    // falls through to the JSON 404 (this suite has no database to answer with).
    const bearer = registerFixtureActor('acct-00000001');
    const admitted = await request(app)
      .get('/v1/nowhere')
      .set('Authorization', `Bearer ${bearer}`)
      .set(USER_HEADER, 'acct-00000001');
    expect(admitted.status).toBe(404);
    expect(expectError(admitted.body).code).toBe('not_found');
    // An authority outage is 503 `unavailable`, never a refusal of the session.
    safetyFixture.unavailable = true;
    const outage = await request(app).get('/v1/nowhere').set('Authorization', `Bearer ${bearer}`);
    expect(outage.status).toBe(503);
    expect(expectError(outage.body).code).toBe('unavailable');
    safetyFixture.reset();
  });

  it('sends the shared security headers on every answer', async () => {
    const { app } = appWith();
    for (const path of ['/health/live', '/v1/nowhere', '/']) {
      const response = await request(app).get(path);
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['x-frame-options']).toBe('DENY');
      expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    }
  });

  it('sets no-store on API answers and echoes a request id', async () => {
    const { app } = appWith();
    const response = await request(app)
      .get('/v1/instances')
      .set(USER_HEADER, 'acct-00000001')
      .set('x-request-id', 'req-12345678');
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.headers['x-request-id']).toBe('req-12345678');
    const minted = await request(app)
      .get('/v1/instances')
      .set(USER_HEADER, 'acct-00000001')
      .set('x-request-id', 'bad id!');
    expect(minted.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('the team snapshot read needs an Oxy service token AND the team capability', () => {
  const snapshot = (app: express.Express) => request(app).post('/v1/team-access/snapshot');

  it('refuses a caller without a service token before the capability is read', async () => {
    safetyFixture.reset();
    const { app } = appWith();
    const anonymous = await snapshot(app).set('x-allo-team-capability', 'A'.repeat(43));
    expect(anonymous.status).toBe(401);
    const forged = await snapshot(app)
      .set('Authorization', 'Bearer not-a-token')
      .set('x-allo-team-capability', 'A'.repeat(43));
    expect(forged.status).toBe(401);
    // A person's session is not a service identity.
    const person = await snapshot(app)
      .set('Authorization', `Bearer ${registerFixtureActor('acct-00000001')}`)
      .set('x-allo-team-capability', 'A'.repeat(43));
    expect(person.status).toBe(403);
    // A genuine service token minted for another receiver is not Allo's.
    const elsewhere = await snapshot(app)
      .set('Authorization', `Bearer ${await fixtureOxy.serviceTokenFor('oxy-api')}`)
      .set('x-allo-team-capability', 'A'.repeat(43));
    expect(elsewhere.status).toBe(401);
  });

  it('answers a service caller without a usable capability exactly as before: 404', async () => {
    safetyFixture.reset();
    const { app } = appWith();
    const token = await fixtureOxy.serviceTokenFor(ALLO_SERVICE_AUDIENCE);
    for (const capability of [undefined, 'too-short']) {
      const call = snapshot(app).set('Authorization', `Bearer ${token}`);
      const response = await (capability ? call.set('x-allo-team-capability', capability) : call);
      expect(response.status).toBe(404);
      expect(expectError(response.body)).toEqual({
        code: 'not_found',
        message: 'Team chat not found',
      });
    }
  });
});

describe('req.ip is the client behind the ALB and Cloudflare', () => {
  /**
   * The rate limit keys an anonymous caller by `req.ip`, so this records what
   * it would see. supertest connects from loopback, which stands in for the
   * ALB's private address; the ALB appends the peer it saw to X-Forwarded-For.
   */
  async function ipFor(forwardedFor?: string): Promise<string | undefined> {
    let seen: string | undefined;
    const { app } = appWith({
      rateLimit: (req, _res, next) => {
        seen = req.ip;
        next();
      },
    });
    const call = request(app).get('/');
    if (forwardedFor !== undefined) call.set('X-Forwarded-For', forwardedFor);
    expect((await call).status).toBe(200);
    return seen;
  }

  it('grey (DNS only): the address the ALB saw', async () => {
    expect(await ipFor('203.0.113.7')).toBe('203.0.113.7');
  });

  it('orange (proxied): the client Cloudflare saw, not its edge', async () => {
    expect(await ipFor('203.0.113.7, 172.70.1.2')).toBe('203.0.113.7');
  });

  it('a forged entry left of the real client is never believed', async () => {
    expect(await ipFor('198.51.100.9, 203.0.113.7')).toBe('203.0.113.7');
    expect(await ipFor('198.51.100.9, 203.0.113.7, 172.70.1.2')).toBe('203.0.113.7');
  });
});

function expectError(body: unknown) {
  return errorResponseSchema.parse(body).error;
}
