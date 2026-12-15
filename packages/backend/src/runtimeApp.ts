/**
 * The only place concrete dependencies are constructed: the Oxy client, its
 * CORS, rate limit and auth middlewares, the instance signature check, the
 * kept `/api` routers and the CrowdSource webhook. `createApp` is handed the
 * result; `server.ts` listens.
 */

import type { RequestHandler } from 'express';
import { createOxyAuthMiddleware, createOxyCors, createOxyRateLimit } from '@oxy.so/core/server';
import { APP_CORS_HEADERS, APP_ORIGINS, createApp } from './app';
import type { WriteLimits } from './routes/v1';
import { setIceConfig } from './config/iceRuntime';
import { readLiveKitConfig } from './config/livekit';
import { setLiveKitConfig } from './config/sfuRuntime';
import { readIceConfig } from './config/turn';
import { checkPostgresHealth } from './db';
import { requireInstance } from './middleware/instanceAuth';
import { createMessagingAuth } from './middleware/messagingAuth';
import { oxy } from './oxy';
import { createCrowdSourceWebhookRoutes } from './routes/crowdSourceWebhook';
import { createDirectoryRoutes } from './routes/directory';
import { createChatPrivacyRoutes } from './routes/chatPrivacy';
import { createPlusRoutes } from './routes/plus';
import profileSettingsRoutes from './routes/profileSettings';
import reportsRoutes from './routes/reports';
import { createOxyDirectoryService } from './services/oxy/OxyDirectoryService';
import { blobMaxBytes } from './services/platform/blobService';

const HOUR_MS = 60 * 60 * 1000;

/**
 * The per-account write bounds (`WriteLimits`), each its own window and store: 20 device registrations an hour (an
 * installation registers once, and again only in place of itself) and 120 new pending chats an hour (beside the 50 open at
 * once). Keyed per account by Oxy's limiter; the `/v1` routes have no anonymous caller.
 */
export function createWriteLimits(oxy: Parameters<typeof createOxyRateLimit>[0]): WriteLimits {
  return {
    devices: createOxyRateLimit(oxy, {
      authenticatedMax: 20,
      anonymousMax: 20,
      windowMs: HOUR_MS,
      message: 'Too many device registrations for this account; try again later',
    }),
    pendingChats: createOxyRateLimit(oxy, {
      authenticatedMax: 120,
      anonymousMax: 120,
      windowMs: HOUR_MS,
      message: 'Too many pending chats for this account; try again later',
    }),
  };
}

export function createRuntimeApp(deps: { ecosystemActivity?: RequestHandler } = {}) {
  /**
   * The media configuration is read HERE, once, so a half-configured relay or
   * SFU fails the boot rather than the first call — which is what both config
   * modules promised and neither got, because nothing called them. Left
   * unread, `getIceConfig()` fell back to parsing an empty environment: every
   * deployment served STUN alone, `TURN_URLS` was dead, and a call that hid an
   * address was told `relayOnly` with nowhere to relay, so it could not
   * connect at all.
   */
  setIceConfig(readIceConfig());
  setLiveKitConfig(readLiveKitConfig());
  const app = createApp({
    auth: createOxyAuthMiddleware(oxy),
    v1Auth: [createMessagingAuth(oxy)],
    serviceAuth: oxy.middleware.service(),
    instanceAuth: requireInstance(),
    rateLimit: createOxyRateLimit(oxy),
    writeLimits: createWriteLimits(oxy),
    cors: createOxyCors({ appOrigins: APP_ORIGINS, allowedHeaders: APP_CORS_HEADERS }),
    ecosystemActivity: deps.ecosystemActivity,
    webhooks: createCrowdSourceWebhookRoutes(),
    api: {
      profile: profileSettingsRoutes,
      reports: reportsRoutes,
      directory: createDirectoryRoutes({ service: createOxyDirectoryService(oxy) }),
      plus: createPlusRoutes({ reader: oxy }),
      chatPrivacy: createChatPrivacyRoutes(),
    },
    checkPostgres: checkPostgresHealth,
    blobMaxBytes: blobMaxBytes(),
  });
  return { app, oxy };
}
