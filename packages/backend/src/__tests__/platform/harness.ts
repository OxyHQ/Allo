import { registerFixtureActor } from './oxySafetyFixture';
/**
 * The platform suites' shared fixture: a throwaway migrated database, the
 * REAL `createApp` assembly with a fake Oxy auth, a recording `Realtime`, and
 * instances that hold real Ed25519 keys and sign real requests.
 *
 * Nothing about the signature path is mocked. `requireInstance` runs against
 * the database, `signedRequestMessage` comes from `@allo/shared-types`, and the
 * bytes hashed here are the bytes supertest sends — the request body is
 * serialised ONCE, by the helper, and handed to supertest as a string.
 */

import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import express, { type RequestHandler } from 'express';
import request, { type Test } from 'supertest';
import type { ZodType } from 'zod';
import {
  APP_ASSERTION_HEADER,
  BLOB_SHA256_HEADER,
  INSTANCE_HEADER,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  registerDeviceResponseSchema,
  signedRequestMessage,
  type Platform,
  type RegisterDeviceResponse,
  type SyncNudgeEvent,
  type DeviceAddedEvent,
} from '@allo/shared-types';
import type { DeviceServiceDeps } from '../../services/platform/deviceService';
import { createApp, type CreateAppDependencies } from '../../app';
import { oxy } from '../../oxy';
import { createMessagingAuth } from '../../middleware/messagingAuth';
import {
  checkPostgresHealth,
  closePostgres,
  connectPostgres,
  getDb,
  type AlloDatabase,
} from '../../db';
import { setUpTestDatabase, type TestDatabaseHandle } from '../../db/testDatabase';
import { requireInstance, sha256Hex } from '../../middleware/instanceAuth';
import { insertInstance } from '../../db/platform/instanceRepository';
import { clearRealtime, setRealtime, type Realtime } from '../../runtime/realtime';

export const USER_HEADER = 'x-test-user';

/** Oxy auth stand-in: the account is whatever `x-test-user` says; none is 401. */
export const fakeOxyAuth: RequestHandler = (req, res, next) => {
  const userId = req.get(USER_HEADER);
  if (!userId) {
    res.status(401).json({ error: { code: 'unauthorized', message: 'no session' } });
    return;
  }
  req.headers.authorization ??= `Bearer ${registerFixtureActor(userId)}`;
  Reflect.set(req, 'userId', userId);
  Reflect.set(req, 'user', { id: userId });
  next();
};

const passThrough: RequestHandler = (_req, _res, next) => next();

export interface RecordedRealtime extends Realtime {
  nudges: { instanceIds: string[]; event: SyncNudgeEvent }[];
  approved: string[];
  revoked: { accountId: string; instanceId: string }[];
  devicesAdded: { accountId: string; event: DeviceAddedEvent }[];
  ktEpochs: { accountIds: string[]; epoch: number }[];
  pendingReadies: { accountIds: string[]; recipient: string }[];
  channelPosts: { accountIds: string[]; channelId: string; postId: string }[];
  low: { instanceId: string; available: number }[];
  historyOffers: { instanceId: string; offerId: string }[];
  statusPosts: { instanceId: string; statusId: string }[];
  callRings: { instanceId: string; callId: string }[];
  callUpdates: { instanceId: string; callId: string; state: string; endReason: string | null }[];
  typings: { instanceIds: string[]; conversationId: string }[];
  disconnected: string[];
  /** Instances `isInstanceConnected` answers true for. */
  connected: Set<string>;
  reset(): void;
}

export function recordedRealtime(): RecordedRealtime {
  const r: RecordedRealtime = {
    nudges: [],
    approved: [],
    revoked: [],
    devicesAdded: [],
    ktEpochs: [],
    pendingReadies: [],
    channelPosts: [],
    low: [],
    historyOffers: [],
    statusPosts: [],
    callRings: [],
    callUpdates: [],
    typings: [],
    disconnected: [],
    connected: new Set(),
    nudge(instanceIds, event) {
      r.nudges.push({ instanceIds: [...instanceIds], event });
    },
    instanceApproved(instanceId) {
      r.approved.push(instanceId);
    },
    instanceRevoked(accountId, event) {
      r.revoked.push({ accountId, instanceId: event.instanceId });
    },
    deviceAdded(accountId, event) {
      r.devicesAdded.push({ accountId, event });
    },
    channelPosted(accountIds, event) {
      r.channelPosts.push({
        accountIds: [...accountIds],
        channelId: event.channelId,
        postId: event.postId,
      });
    },
    ktEpoch(accountIds, event) {
      r.ktEpochs.push({ accountIds: [...accountIds], epoch: event.epoch });
    },
    pendingReady(accountIds, event) {
      r.pendingReadies.push({ accountIds: [...accountIds], recipient: event.recipient });
    },
    keyPackagesLow(instanceId, event) {
      r.low.push({ instanceId, available: event.available });
    },
    statusPosted(instanceId, event) {
      r.statusPosts.push({ instanceId, statusId: event.statusId });
    },
    callIncoming(instanceId, event) {
      r.callRings.push({ instanceId, callId: event.callId });
    },
    callUpdated(instanceId, event) {
      r.callUpdates.push({
        instanceId,
        callId: event.callId,
        state: event.state,
        endReason: event.endReason,
      });
    },
    historyOffer(instanceId, event) {
      r.historyOffers.push({ instanceId, offerId: event.offerId });
    },
    typing(instanceIds, event) {
      r.typings.push({ instanceIds: [...instanceIds], conversationId: event.conversationId });
    },
    async isInstanceConnected(instanceId) {
      return r.connected.has(instanceId);
    },
    async disconnectInstance(instanceId) {
      r.disconnected.push(instanceId);
    },
    reset() {
      r.nudges = [];
      r.devicesAdded = [];
      r.ktEpochs = [];
      r.pendingReadies = [];
      r.channelPosts = [];
      r.approved = [];
      r.revoked = [];
      r.low = [];
      r.historyOffers = [];
      r.statusPosts = [];
      r.callRings = [];
      r.callUpdates = [];
      r.typings = [];
      r.disconnected = [];
      r.connected.clear();
    },
  };
  return r;
}

export interface PlatformHarness {
  app: express.Express;
  db: AlloDatabase;
  realtime: RecordedRealtime;
  handle: TestDatabaseHandle;
  drop(): Promise<void>;
}

export const TEST_BLOB_MAX_BYTES = 64 * 1024;

/** The first-party application every test device registers as (`POST /v1/devices`), by the harness's own assertion. */
export const HARNESS_APP = 'app-harness';
const HARNESS_ASSERTION = 'harness-assertion:';

/** The harness's app assertion for `accountId`'s session (`X-Oxy-App-Assertion`): what a test device registers with. */
export function harnessAssertion(accountId: string): string {
  return `${HARNESS_ASSERTION}${accountId}`;
}

/**
 * The harness's registration path: an assertion `harness-assertion:<account>` is this session's own Allo app, the way a
 * test or a script registers (ADR 0003, B6: "tests and scripts get a test assertion path"). A suite that brings its own
 * verifier (`devices.realdb.test.ts`) keeps it for every other assertion.
 */
export function harnessDevices(own: DeviceServiceDeps = {}): DeviceServiceDeps {
  return {
    ...own,
    verifyAssertion: async (token, options) => {
      if (token?.startsWith(HARNESS_ASSERTION)) {
        return token === `${HARNESS_ASSERTION}${options.session.userId}`
          ? { applicationId: HARNESS_APP, platform: 'web', authority: 'first_party' }
          : null;
      }
      return own.verifyAssertion ? own.verifyAssertion(token, options) : null;
    },
  };
}

export async function createPlatformHarness(
  overrides: Partial<CreateAppDependencies> = {},
): Promise<PlatformHarness> {
  const handle = await setUpTestDatabase();
  const db = connectPostgres(handle.databaseUrl);
  const realtime = recordedRealtime();
  setRealtime(realtime);
  const app = createApp({
    auth: fakeOxyAuth,
    v1Auth: [fakeOxyAuth, createMessagingAuth(oxy)],
    serviceAuth: oxy.middleware.service(),
    instanceAuth: requireInstance({ getDb }),
    rateLimit: passThrough,
    writeLimits: { devices: passThrough, pendingChats: passThrough },
    cors: passThrough,
    webhooks: express.Router(),
    api: { profile: express.Router(), reports: express.Router() },
    checkPostgres: checkPostgresHealth,
    blobMaxBytes: TEST_BLOB_MAX_BYTES,
    ...overrides,
    devices: harnessDevices(overrides.devices),
  });
  return {
    app,
    db,
    realtime,
    handle,
    async drop() {
      clearRealtime(realtime);
      await closePostgres();
      await handle.drop();
    },
  };
}

// --- instances with real keys --------------------------------------------------

export interface Ed25519Key {
  privateKey: KeyObject;
  /** Raw 32 bytes, base64: the wire form. */
  publicKeyBase64: string;
}

export function generateEd25519(): Ed25519Key {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  return { privateKey, publicKeyBase64: Buffer.from(raw).toString('base64') };
}

export function signMessage(key: Ed25519Key, message: string): string {
  return sign(null, Buffer.from(message, 'utf8'), key.privateKey).toString('base64');
}

export interface X25519Key {
  privateKey: KeyObject;
  /** Raw 32 bytes, base64: the wire form of `transferPublicKey`. */
  publicKeyBase64: string;
}

/** A real X25519 pair: the transfer key an instance registers. The SPKI prefix is 12 bytes, as for Ed25519. */
export function generateX25519(): X25519Key {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  return { privateKey, publicKeyBase64: Buffer.from(raw).toString('base64') };
}

type Method = 'get' | 'post' | 'put' | 'delete';

/** A device with real keys. `R` is what registering it answered (`POST /v1/devices` unless a suite registers otherwise). */
export class TestInstance<R = RegisterDeviceResponse> {
  constructor(
    readonly app: express.Express,
    readonly accountId: string,
    readonly key: Ed25519Key,
    readonly transferKey: X25519Key,
    public id: string,
    public registration: R,
  ) {}

  /**
   * `POST /v1/devices` with fresh keys, as an app installation registers (active at once, ADR 0003 B1), by the harness's
   * assertion; the response is parsed with the contract schema.
   */
  static async register(
    app: express.Express,
    accountId: string,
    options: {
      platform?: Platform;
      displayName?: string;
      key?: Ed25519Key;
      transferKey?: X25519Key;
    } = {},
  ): Promise<TestInstance> {
    const key = options.key ?? generateEd25519();
    const transferKey = options.transferKey ?? generateX25519();
    const response = await request(app)
      .post('/v1/devices')
      .set(USER_HEADER, accountId)
      .set(APP_ASSERTION_HEADER, harnessAssertion(accountId))
      .send({
        platform: options.platform ?? 'web',
        displayName: options.displayName ?? 'test device',
        signingPublicKey: key.publicKeyBase64,
        transferPublicKey: transferKey.publicKeyBase64,
      });
    if (response.status !== 201) {
      throw new Error(`register failed: ${response.status} ${JSON.stringify(response.body)}`);
    }
    const parsed = registerDeviceResponseSchema.parse(response.body);
    return new TestInstance(app, accountId, key, transferKey, parsed.device.id, parsed);
  }

  /** The three headers for `method path` with `body` (already serialised). */
  headers(
    method: string,
    pathWithQuery: string,
    body: Buffer | string = '',
    timestampMs = Date.now(),
  ): Record<string, string> {
    const message = signedRequestMessage({
      method,
      pathWithQuery,
      timestampMs,
      bodySha256Hex: sha256Hex(body),
    });
    return {
      [USER_HEADER]: this.accountId,
      Authorization: `Bearer ${registerFixtureActor(this.accountId)}`,
      [INSTANCE_HEADER]: this.id,
      [TIMESTAMP_HEADER]: String(timestampMs),
      [SIGNATURE_HEADER]: signMessage(this.key, message),
    };
  }

  /** A signed JSON request. `body` is serialised here so the hash covers exactly the bytes sent. */
  signed(
    method: Method,
    pathWithQuery: string,
    body?: unknown,
    options: { timestampMs?: number; headers?: Record<string, string> } = {},
  ): Test {
    const raw = body === undefined ? '' : JSON.stringify(body);
    let test = request(this.app)
      [method](pathWithQuery)
      .set(this.headers(method.toUpperCase(), pathWithQuery, raw, options.timestampMs));
    if (options.headers) test = test.set(options.headers);
    if (body !== undefined) test = test.set('content-type', 'application/json').send(raw);
    return test;
  }

  /** `DELETE /v1/devices/:id` with the account's Oxy session (Settings → Devices): the device is revoked. */
  remove(): Test {
    return request(this.app).delete(`/v1/devices/${this.id}`).set(USER_HEADER, this.accountId);
  }

  /** A signed blob upload. */
  uploadBlob(bytes: Buffer, declaredSha256 = sha256Hex(bytes)): Test {
    return request(this.app)
      .post('/v1/blobs')
      .set(this.headers('POST', '/v1/blobs', bytes))
      .set(BLOB_SHA256_HEADER, declaredSha256)
      .set('content-type', 'application/octet-stream')
      .send(bytes);
  }

  /**
   * A row as the retired enrollment flow (the deleted `POST /v1/instances`) left one: in the `allo` space, with no verified app
   * (`client_application_id` null). What production still holds from before the switch, for suites that check such a row
   * is refused or ignored. `status` `pending` is that flow's device awaiting approval.
   */
  static async retired(
    app: express.Express,
    db: AlloDatabase,
    accountId: string,
    status: 'active' | 'pending' = 'active',
  ): Promise<TestInstance<null>> {
    const key = generateEd25519();
    const transferKey = generateX25519();
    const row = await insertInstance(
      {
        accountId,
        appId: 'allo',
        platform: 'web',
        displayName: 'retired device',
        signingPublicKey: key.publicKeyBase64,
        transferPublicKey: transferKey.publicKeyBase64,
        status,
        enrollmentChallenge: null,
      },
      db,
    );
    return new TestInstance(app, accountId, key, transferKey, row.id, null);
  }

  /** Upload `count` throwaway key packages. */
  async stockKeyPackages(count: number): Promise<void> {
    const response = await this.signed('put', '/v1/key-packages', {
      keyPackages: Array.from({ length: count }, () => keyPackageUpload()),
    });
    if (response.status !== 200)
      throw new Error(`upload failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
}

let refCounter = 0;
export function keyPackageUpload() {
  refCounter += 1;
  return {
    ciphersuite: 1,
    ref: Buffer.from(`ref-${process.pid}-${Date.now()}-${refCounter}`).toString('base64'),
    data: Buffer.from(`kp-${refCounter}`).toString('base64'),
  };
}

export function base64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

let groupCounter = 0;
export function mlsGroupId(): string {
  groupCounter += 1;
  return Buffer.from(`group-${process.pid}-${Date.now()}-${groupCounter}`).toString('base64');
}

let accountCounter = 0;
export function accountId(prefix = 'acct'): string {
  accountCounter += 1;
  // `idSchema` wants 8..64 chars of its alphabet; a short prefix is padded past that.
  return `${prefix}-${String(process.pid % 10_000).padStart(4, '0')}-${String(accountCounter).padStart(4, '0')}`;
}

/** Parse `body` with `schema`, failing with the issues rather than a generic mismatch. */
export function expectParses<S extends ZodType>(schema: S, body: unknown): ReturnType<S['parse']> {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new Error(
      `response does not satisfy its schema:\n${result.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n')}\n${JSON.stringify(body).slice(0, 500)}`,
    );
  }
  return result.data as ReturnType<S['parse']>;
}

/** Three accounts, one active instance each, and a group created by `a` adding `b` and `c`. */
export async function groupOfThree(app: express.Express) {
  const a = await TestInstance.register(app, accountId('ga'));
  const b = await TestInstance.register(app, accountId('gb'));
  const c = await TestInstance.register(app, accountId('gc'));
  await b.stockKeyPackages(3);
  await c.stockKeyPackages(3);
  const created = await a.signed('post', '/v1/conversations', {
    kind: 'group',
    mlsGroupId: mlsGroupId(),
    memberAccountIds: [b.accountId, c.accountId],
    idempotencyKey: `create-group-${Date.now()}-${Math.random()}`,
    initialCommit: {
      idempotencyKey: `commit0-group-${Date.now()}-${Math.random()}`,
      kind: 'mls_commit',
      epoch: 0,
      payload: base64('commit-0'),
      commit: {
        newEpoch: 1,
        groupInfo: base64('gi-1'),
        addedLeaves: [
          { instanceId: b.id, accountId: b.accountId },
          { instanceId: c.id, accountId: c.accountId },
        ],
        removedLeaves: [],
        welcome: { payload: base64('welcome-0'), recipients: [b.id, c.id] },
      },
    },
  });
  if (created.status !== 201)
    throw new Error(`group create failed: ${created.status} ${JSON.stringify(created.body)}`);
  return { a, b, c, conversationId: created.body.conversation.id as string };
}

/** Two accounts, one active instance each with key packages, and a DM created by `a` adding `b`. */
export async function dmBetween(app: express.Express, options: { stock?: number } = {}) {
  const a = await TestInstance.register(app, accountId('a'));
  const b = await TestInstance.register(app, accountId('b'));
  await b.stockKeyPackages(options.stock ?? 3);
  const created = await a.signed('post', '/v1/conversations', {
    kind: 'dm',
    mlsGroupId: mlsGroupId(),
    memberAccountIds: [b.accountId],
    idempotencyKey: `create-${Date.now()}-${Math.random()}`,
    initialCommit: {
      idempotencyKey: `commit0-${Date.now()}-${Math.random()}`,
      kind: 'mls_commit',
      epoch: 0,
      payload: base64('commit-0'),
      commit: {
        newEpoch: 1,
        groupInfo: base64('gi-1'),
        addedLeaves: [{ instanceId: b.id, accountId: b.accountId }],
        removedLeaves: [],
        welcome: { payload: base64('welcome-0'), recipients: [b.id] },
      },
    },
  });
  if (created.status !== 201)
    throw new Error(`dm create failed: ${created.status} ${JSON.stringify(created.body)}`);
  return { a, b, conversationId: created.body.conversation.id as string, created };
}
