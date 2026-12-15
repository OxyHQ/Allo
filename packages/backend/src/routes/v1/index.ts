/**
 * `/v1` — the messaging platform's HTTP surface, `docs/platform/api-v1.md`.
 *
 * Mounted behind Oxy auth in `app.ts`. Which routes additionally need the
 * instance signature is decided route by route with `instanceAuth`, so the
 * Oxy-only routes (register, list own instances, another account's public
 * instances) sit in the same router as the signed ones and the reader sees the
 * auth of every route beside its handler.
 *
 * `POST /v1/blobs` is NOT here: its body is raw bytes and it must be mounted
 * ahead of the JSON parser, so `app.ts` mounts it itself.
 */

import { createManagedTeamRoutes } from './managedTeams';
import { Router, type RequestHandler } from 'express';
import { createInstanceRoutes } from './instances';
import { createDeviceRoutes } from './devices';
import { createDevicePushRoutes } from './devicePush';
import { createKtRoutes } from './kt';
import { createPendingChatRoutes } from './pendingChats';
import type { DeviceServiceDeps } from '../../services/platform/deviceService';
import { createKeyPackageRoutes } from './keyPackages';
import { createConversationRoutes } from './conversations';
import { createEventRoutes } from './events';
import { createSyncRoutes } from './sync';
import { createBlobReadRoutes } from './blobs';
import { createHistoryRoutes } from './history';
import { createBackupRoutes } from './backups';
import { createPresenceRoutes } from './presence';
import { createStatusRoutes } from './statuses';
import { createCallRoutes } from './calls';
import { createChannelRoutes, type ChannelRouteDeps } from '../channels';
import { createChannelReadRoutes } from '../channelReads';
import { sessionOnly } from '../../middleware/firstPartyDelegation';

export interface V1RouterDeps {
  /** `requireInstance()` from `middleware/instanceAuth.ts`, or a test double. */
  instanceAuth: RequestHandler;
  /** The device registration's verifier and first-party list (tests inject them). */
  devices?: DeviceServiceDeps;
  /** Channels' account authority (ADR 0004); Oxy when absent. */
  channels?: ChannelRouteDeps;
  /** The per-account bounds of the writes anyone with a session can repeat (`WriteLimits`). */
  writeLimits: WriteLimits;
}

/**
 * Per-account bounds on the `/v1` writes a session alone can repeat at will, beside the app-wide limit: registering a
 * device (each one is a Key Transparency entry and a notice on the account's other devices) and opening a pending chat
 * (each one lands among the recipient's message requests the day they join). `runtimeApp.ts` builds them with Oxy's rate
 * limit; a test hands its own.
 */
export interface WriteLimits {
  devices: RequestHandler;
  pendingChats: RequestHandler;
}

export function createV1Router(deps: V1RouterDeps): Router {
  const router = Router();
  // Channels first: three of their routes also take an Oxy service acting for a person (ADR 0066,
  // `middleware/firstPartyDelegation.ts`), and every route after `sessionOnly` takes a session alone.
  router.use(createChannelRoutes(deps.channels));
  router.use(sessionOnly);
  router.use(createChannelReadRoutes(deps.channels));
  router.use(createManagedTeamRoutes(deps));
  router.use(createInstanceRoutes(deps));
  router.use(createDeviceRoutes(deps.devices ?? {}, deps.writeLimits.devices));
  router.use(createDevicePushRoutes(deps));
  router.use(createKtRoutes());
  router.use(
    createPendingChatRoutes({
      instanceAuth: deps.instanceAuth,
      limit: deps.writeLimits.pendingChats,
    }),
  );
  router.use(createKeyPackageRoutes(deps));
  router.use(createConversationRoutes(deps));
  router.use(createEventRoutes(deps));
  router.use(createSyncRoutes(deps));
  router.use(createBlobReadRoutes(deps));
  router.use(createHistoryRoutes(deps));
  router.use(createBackupRoutes(deps));
  router.use(createPresenceRoutes(deps));
  router.use(createStatusRoutes(deps));
  router.use(createCallRoutes(deps));
  return router;
}
