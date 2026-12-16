/**
 * The real client against the real backend: what every `integration/*.realdb` suite shares.
 *
 * `createApp` with the production `requireInstance`, the production Socket.IO server, the real Key Transparency
 * directory (`allo-kt`, `ALLO_KT_BIN`) and a throwaway, fully migrated Postgres; devices over the real engine
 * (`device.ts`, AlloSDK's `AlloChat` flows) on real HTTP and real sockets on an ephemeral port. Devices register through
 * `POST /v1/devices` with the platform harness's app assertion, as the apps do. Oxy is an external HTTP authority
 * fixture; the real shared SDK validates its responses on HTTP, sockets and every policy decision.
 *
 * Each suite boots its own harness (`beforeAll(() => h.boot())`), because `bun test --parallel` runs every file isolated,
 * in its own module registry, and the backend's Postgres handle is module-global.
 *
 * Needs the engine's test build (`packages/engine/scripts/build-wasm.sh --test-log`) and `ALLO_KT_BIN`
 * (`cargo build -p allo-kt --release` in `packages/engine`).
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type RequestHandler } from 'express';
import { eq, isNull } from 'drizzle-orm';
import { mocked } from '../testDoubles';
import { createApp } from '../../app';
import {
  checkPostgresHealth,
  closePostgres,
  connectPostgres,
  getDb,
  type AlloDatabase,
} from '../../db';
import * as schema from '../../db/schema';
import { setUpTestDatabase, type TestDatabaseHandle } from '../../db/testDatabase';
import { requireInstance } from '../../middleware/instanceAuth';
import { createMessagingAuth } from '../../middleware/messagingAuth';
import { announceEpoch, KtDirectory, setKtDirectory } from '../../services/kt/ktDirectory';
import { logger } from '../../utils/logger';
import { fixtureOxy } from '../platform/oxySafetyFixture';
import { harnessDevices } from '../platform/harness';
import { clearRealtime, setRealtime } from '../../runtime/realtime';
import { createSocketServer, type SocketRuntime } from '../../runtime/socket';
import { TestDevice, type DeviceOptions, type DeviceServer, type SavedDevice } from './device';

export const bearerAuth: RequestHandler = fixtureOxy.middleware.auth();

const KT_BIN = process.env.ALLO_KT_BIN;
/** The test log's seeds: any fixed bytes; the engine trusts this log only through `ktUseLog` (a test build). */
const KT_KEYS = {
  vrfKey: Buffer.alloc(32, 11).toString('base64'),
  signingKey: Buffer.alloc(32, 13).toString('base64'),
};

/** Poll a sync or async predicate; throws with the name of what never came true. */
export async function waitFor(
  fn: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline)
      throw new Error(`condition not met within ${timeoutMs} ms: ${fn.toString().slice(0, 160)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Waits until `device` holds a message with `text` in `conversationId`, syncing as it goes. */
export async function waitForText(
  device: TestDevice,
  conversationId: string,
  text: string,
  timeoutMs = 15_000,
) {
  await waitFor(async () => {
    if (device.texts(conversationId).includes(text)) return true;
    await device.sync().catch(() => undefined);
    return device.texts(conversationId).includes(text);
  }, timeoutMs);
  return device.timeline(conversationId).find((m) => m.text === text)!;
}

/** Waits until `device` holds `conversationId` (joined by Welcome or external commit). */
export const waitHeld = (device: TestDevice, conversationId: string, timeoutMs = 20_000) =>
  waitFor(async () => {
    if (device.held(conversationId)) return true;
    await device.sync().catch(() => undefined);
    return device.held(conversationId) !== undefined;
  }, timeoutMs);

/** Waits until every device's group for `conversationId` is at the same epoch, syncing them. */
export async function waitSameEpoch(
  conversationId: string,
  devices: TestDevice[],
  timeoutMs = 20_000,
): Promise<number> {
  let epoch = -1;
  await waitFor(async () => {
    for (const d of devices) await d.sync().catch(() => undefined);
    const epochs = await Promise.all(devices.map((d) => d.epoch(conversationId)));
    epoch = epochs[0] ?? -1;
    return epochs.every((e) => e !== null && e === epochs[0]);
  }, timeoutMs);
  return epoch;
}

export async function stopAll(...devices: TestDevice[]): Promise<void> {
  for (const d of devices) await d.stop();
}

/** The backend's request log (method, route template, status) since `since`, from the mocked logger. */
export function requestLog(since = 0) {
  return mocked(logger.info)
    .mock.calls.slice(since)
    .filter(([message]) => message === 'HTTP request completed')
    .map(([, meta]) => meta as { method: string; route: string; status: number });
}
export const logMark = () => mocked(logger.info).mock.calls.length;

export class Harness implements DeviceServer {
  handle!: TestDatabaseHandle;
  db!: AlloDatabase;
  server!: http.Server;
  sockets!: SocketRuntime;
  directory!: KtDirectory;
  baseUrl = '';
  /** Every text sent through `unique()`, for the end-of-suite plaintext search. */
  readonly sent: string[] = [];
  private sequence = 0;
  private uniqueAccount = 0;
  private readonly devices: TestDevice[] = [];

  async boot(): Promise<void> {
    if (!KT_BIN)
      throw new Error(
        'the integration suites need ALLO_KT_BIN: cargo build -p allo-kt --release in packages/engine',
      );
    this.handle = await setUpTestDatabase();
    this.db = connectPostgres(this.handle.databaseUrl);
    this.directory = new KtDirectory(KT_KEYS, { db: this.db, binary: KT_BIN });
    setKtDirectory(this.directory);
    const pass: RequestHandler = (_req, _res, next) => next();
    const app = createApp({
      auth: bearerAuth,
      v1Auth: [createMessagingAuth(fixtureOxy)],
      serviceAuth: fixtureOxy.middleware.service(),
      instanceAuth: requireInstance({ getDb }),
      rateLimit: pass,
      writeLimits: { devices: pass, pendingChats: pass },
      cors: pass,
      webhooks: express.Router(),
      api: { profile: express.Router(), reports: express.Router() },
      checkPostgres: checkPostgresHealth,
      blobMaxBytes: 1024 * 1024,
      devices: harnessDevices(),
    });
    this.server = http.createServer(app);
    this.sockets = createSocketServer(this.server, {
      oxy: fixtureOxy,
      instanceAuth: { getDb },
    });
    setRealtime(this.sockets.realtime);
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async shutdown(): Promise<void> {
    for (const device of this.devices) await device.stop().catch(() => undefined);
    if (this.sockets) {
      clearRealtime(this.sockets.realtime);
      await new Promise<void>((resolve) => this.sockets.io.close(() => resolve()));
    }
    if (this.server) await new Promise<void>((resolve) => this.server.close(() => resolve()));
    setKtDirectory(null);
    await this.directory?.close();
    await closePostgres();
    await this.handle?.drop();
  }

  ktLog(): Promise<{ vrfPublicKey: string; signingPublicKey: string }> {
    return this.directory.keys();
  }

  /** Publishes every queued device change as an epoch (what the `ktPublisher` worker does every few seconds), announced. */
  async ktSettled(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const out = await this.directory.publishPending();
      if (out) announceEpoch(out.accounts, out.epoch);
      const waiting = await this.db
        .select({ id: schema.deviceDirectoryUpdates.id })
        .from(schema.deviceDirectoryUpdates)
        .where(isNull(schema.deviceDirectoryUpdates.publishedEpoch));
      if (waiting.length === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('the Key Transparency queue never drained');
  }

  /** A new app installation of `accountId`, registered and started. */
  async install(accountId: string, name: string, options: DeviceOptions = {}): Promise<TestDevice> {
    this.sequence += 1;
    const device = await TestDevice.install(this, accountId, {
      platform: 'web',
      ...options,
      name: `${name} #${this.sequence}`,
    });
    this.devices.push(device);
    return device;
  }

  /** The same installation started again from its sealed state. */
  async reopen(saved: SavedDevice, options?: DeviceOptions): Promise<TestDevice> {
    const device = await TestDevice.reopen(this, saved, options);
    this.devices.push(device);
    return device;
  }

  async keyPackagesOf(instanceId: string): Promise<number> {
    const rows = await this.db
      .select()
      .from(schema.keyPackages)
      .where(eq(schema.keyPackages.instanceId, instanceId));
    return rows.length;
  }

  /** Every stored event payload, decoded, so a plaintext search covers the whole log. */
  async allPayloads(): Promise<Buffer[]> {
    const rows = await this.db
      .select({ payload: schema.conversationEvents.payload })
      .from(schema.conversationEvents);
    return rows.map((row) => Buffer.from(row.payload));
  }

  /** Every stored blob's bytes, for the same search. */
  async allBlobBytes(): Promise<Buffer[]> {
    const rows = await this.db.select({ data: schema.blobBytes.data }).from(schema.blobBytes);
    return rows.map((row) => Buffer.from(row.data));
  }

  /** A message text no other test could have sent, remembered for the plaintext search. */
  unique(text: string): string {
    const t = `${text} [${Date.now().toString(36)}-${++this.sequence}]`;
    this.sent.push(t);
    return t;
  }

  account(name: string): string {
    return `acc-${name}-${String(++this.uniqueAccount).padStart(4, '0')}`;
  }

  // --- the server's view ----------------------------------------------------------------------------

  async conversationRow(conversationId: string) {
    const [row] = await this.db
      .select()
      .from(schema.conversations)
      .where(eq(schema.conversations.id, conversationId));
    return row;
  }

  async memberRows(conversationId: string) {
    return this.db
      .select()
      .from(schema.conversationMembers)
      .where(eq(schema.conversationMembers.conversationId, conversationId));
  }

  async leavesOf(conversationId: string) {
    return this.db
      .select()
      .from(schema.conversationLeaves)
      .where(eq(schema.conversationLeaves.conversationId, conversationId));
  }

  async eventsOf(conversationId: string) {
    const rows = await this.db
      .select()
      .from(schema.conversationEvents)
      .where(eq(schema.conversationEvents.conversationId, conversationId));
    return rows.sort((a, b) => a.seq - b.seq);
  }

  async recipientsOf(eventId: string): Promise<string[]> {
    const rows = await this.db
      .select()
      .from(schema.instanceDeliveries)
      .where(eq(schema.instanceDeliveries.eventId, eventId));
    return rows.map((row) => row.instanceId).sort();
  }

  async groupInfoRow(conversationId: string) {
    const [row] = await this.db
      .select()
      .from(schema.conversationGroupInfo)
      .where(eq(schema.conversationGroupInfo.conversationId, conversationId));
    return row ?? null;
  }
}
