/**
 * Bootstrap only. Assembly is `src/app.ts` (pure) and `src/runtimeApp.ts`
 * (concrete deps); this file installs the process handlers, boots in the
 * order below, and registers the drain.
 *
 *   validate env → not ready → connect Postgres (and prove it) →
 *   (production) assert the migration ledger is current → migrations complete →
 *   (production) Key Transparency keys present and allo-kt rebuilt →
 *   Socket.IO (+ Redis adapter, optional) → workers → listen → READY.
 *
 * Anything failing before `listen` marks `boot_failed` and exits 1.
 *
 * Runs on Bun, which loads `.env` from the working directory before this file
 * is evaluated (never overriding a variable already set), so there is no
 * dotenv call here. The image ships no `.env`; ECS injects the environment.
 */

import { startEcosystemTraffic } from '@oxy.so/core/server';
import http from 'node:http';
import { join } from 'node:path';
import {
  checkPostgresHealth,
  closePostgres,
  connectPostgres,
  getDatabaseDriver,
  getDb,
  getPostgresClient,
} from './src/db';
import { startExpirySweep, stopExpirySweep } from './src/db/expiry';
import { registerGlobalErrorHandlers } from './src/runtime/globalErrorHandlers';
import { registerGracefulShutdown } from './src/runtime/gracefulShutdown';
import {
  markMigrationsComplete,
  markRuntimeNotReady,
  markRuntimeReady,
} from './src/runtime/health';
import { assertPreMigrationsCurrent } from './src/runtime/migrationGate';
import { setRealtime } from './src/runtime/realtime';
import { createSocketServer } from './src/runtime/socket';
import { attachSocketRedisAdapter } from './src/runtime/socketRedisAdapter';
import {
  closePresenceStore,
  createPresenceStore,
  setPresenceStore,
} from './src/runtime/presenceStore';
import { setIceConfig } from './src/config/iceRuntime';
import { reportPushAvailability } from './src/config/push';
import { readIceConfig } from './src/config/turn';
import { workloadCredentials } from './src/oxy';
import { createRuntimeApp } from './src/runtimeApp';
import {
  startModerationOutboxDispatcher,
  stopModerationOutboxDispatcher,
} from './src/services/moderation/ModerationOutboxDispatcher';
import { blobMaxBytes } from './src/services/platform/blobService';
import { logger } from './src/utils/logger';
import { startCallRingWorker, stopCallRingWorker } from './src/workers/callRingWorker';
import { startKtPublisher, stopKtPublisher } from './src/workers/ktPublisher';
import { assertKtReady } from './src/services/kt/ktDirectory';
import { startBlobGc, stopBlobGc } from './src/workers/blobGc';
import { startDeliveryWorker, stopDeliveryWorker } from './src/workers/deliveryWorker';
import { settleChannelAnnouncements } from './src/services/channels/channelPush';

registerGlobalErrorHandlers();

export { APP_ORIGINS } from './src/app';

/** Everything read from the environment at boot, validated before anything opens a socket. */
function validateEnvironment(): { databaseUrl: string; port: number } {
  const url = process.env.DATABASE_URL;
  if (!url || url.trim().length === 0) {
    throw new Error(
      'DATABASE_URL is not set. Every route in this service runs on Postgres and cannot answer without it.',
    );
  }
  blobMaxBytes();
  // Local dev default only — ECS injects PORT (8080). 4140 is Allo's slot in the per-app port map.
  const port = Number(process.env.PORT ?? 4140);
  if (!Number.isInteger(port) || port < 1) throw new Error('PORT must be a positive integer');
  return { databaseUrl: url, port };
}

/** `server.ts` is the entry point, never imported by a test: the publisher starts with the process. */
const traffic = startEcosystemTraffic({
  service: 'allo',
  ready: () => server.listening,
  workloadCredentials,
});
const { app, oxy } = createRuntimeApp({ ecosystemActivity: traffic.observeHttp });
const server = http.createServer(app);

let presenceHub: { stop(): void } | null = null;

async function stopWorkers(): Promise<void> {
  stopExpirySweep();
  stopModerationOutboxDispatcher();
  presenceHub?.stop();
  presenceHub = null;
  await Promise.allSettled([
    stopDeliveryWorker(),
    stopBlobGc(),
    stopCallRingWorker(),
    stopKtPublisher(),
    closePresenceStore(),
    // A channel post's push still going out (ADR 0004 §3) finishes before Postgres closes.
    settleChannelAnnouncements(),
  ]);
}

export async function bootServer(): Promise<void> {
  markRuntimeNotReady('booting');
  try {
    const env = validateEnvironment();
    const db = connectPostgres(env.databaseUrl);
    if (!(await checkPostgresHealth())) throw new Error('Postgres is unreachable');
    // Which client the pool runs on (DATABASE_DRIVER), so a flip of the flag
    // can be confirmed from the task's own log rather than assumed.
    logger.info('Postgres connected', { driver: getDatabaseDriver() });
    if (process.env.NODE_ENV === 'production') {
      // Pending `post` migrations are the expected mid-rollout state; only a
      // pending `pre` migration refuses the boot. See runtime/migrationGate.ts.
      await assertPreMigrationsCurrent(getPostgresClient(), join(__dirname, 'drizzle'), logger);
    }
    markMigrationsComplete();

    // Presence lives in Redis when there is one, because an account's devices
    // land on whichever task the load balancer chose; without it the store is
    // this process's memory and says so.
    // A half-configured relay fails the boot rather than every call.
    setIceConfig(readIceConfig());
    reportPushAvailability(logger, process.env.NODE_ENV === 'production');
    // Production refuses to boot without Key Transparency, or with an allo-kt that does not start and rebuild its roots.
    await assertKtReady(process.env.NODE_ENV === 'production');
    setPresenceStore(await createPresenceStore());

    const sockets = createSocketServer(server, { oxy });
    presenceHub = sockets.presence;
    setRealtime(sockets.realtime);
    await attachSocketRedisAdapter(sockets.io);

    startExpirySweep(getDb(), logger);
    startModerationOutboxDispatcher();
    startDeliveryWorker({ db });
    startBlobGc({ db });
    startCallRingWorker({ db });
    startKtPublisher();

    registerGracefulShutdown({
      server,
      io: sockets.io,
      stopWorkers,
      closePostgres,
      stopActivity: () => traffic.stop(),
    });

    await new Promise<void>((resolve) => server.listen(env.port, resolve));
    markRuntimeReady();
    logger.info('Allo backend listening', { port: env.port });
  } catch (error) {
    markRuntimeNotReady('boot_failed');
    logger.error('Failed to start server', error);
    process.exit(1);
  }
}

if (require.main === module) {
  void bootServer();
}

export { app };
export default server;
