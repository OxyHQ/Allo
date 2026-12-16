/**
 * `createApp(deps)` — pure HTTP assembly. No I/O: it never listens, never
 * opens Postgres, never creates a Socket.IO server, never starts a timer.
 * `runtimeApp.ts` builds the concrete deps; tests build fakes.
 *
 * The ORDER below is the contract:
 *
 *   0. `trust proxy` = `oxyTrustProxy`, so `req.ip` is the real client behind
 *      the ALB and, once the hostname is proxied, Cloudflare in front of it
 *   1. request observability (request id + route template log)
 *   2. ecosystem activity observer (absent from a test app; boot supplies it)
 *   3. security headers (`createOxySecurityHeaders`), then CORS
 *      (`createOxyCors`, plus `APP_ORIGINS`; the socket shares the list)
 *   4. `/health/live`, `/health/ready`, `/api/health` (alias of ready)
 *   5. RAW-BODY routes, ahead of the JSON parser:
 *        `/webhooks` (CrowdSource verifies the bytes that arrived)
 *        `POST /v1/blobs` (octet-stream, size-capped, signature over the bytes)
 *   6. `express.json({ verify })` capturing `req.rawBody` for the signature
 *   7. no-store headers
 *   8. per-user rate limit
 *   9. `/api/*` behind Oxy auth (profile, reports, chat-privacy, plus)
 *      `/v1/team-access/*` behind an Oxy service token, plus the team capability
 *      `/v1/*` behind Oxy auth, instance signature per route
 *  10. JSON 404
 *  11. the one error handler: zod → 400 `validation_failed`, `AlloHttpError`
 *      → its code, body-parser's 413 → `payload_too_large`, its 400s →
 *      `validation_failed`, everything else → 500 `internal` with NO message.
 */

import { generateTeamOpenApi } from '@oxy.so/allo-contracts/dist/openapi';
import { createOxySecurityHeaders, oxyTrustProxy } from '@oxy.so/core/server';
import express, {
  type ErrorRequestHandler,
  type Express,
  type RequestHandler,
  type Router,
} from 'express';
import { ZodError } from 'zod';
import { errorResponseSchema, type AlloErrorCode } from '@allo/shared-types';
import { requestObservability } from './middleware/requestObservability';
import { getRuntimeHealthState } from './runtime/health';
import { createBlobBodyParser, createBlobUploadHandler } from './routes/v1/blobs';
import { createTeamAccessRoutes } from './routes/v1/managedTeams';
import { createV1Router, type WriteLimits } from './routes/v1';
import { sessionOnly } from './middleware/firstPartyDelegation';
import { createWebDocumentRoutes } from './routes/webDocuments';
import { BLOOM_DOCUMENT_HEADER } from './services/web/edgeDocuments';
import { apiRobotsTxt } from './services/web/robots';
import { createPublicChannelRoutes, type ChannelRouteDeps } from './routes/channels';
import { createPublicKtRoutes } from './routes/v1/kt';
import type { DeviceServiceDeps } from './services/platform/deviceService';
import { deviceWebOrigins } from './config/firstPartyDevices';
import { AlloHttpError, STATUS_BY_CODE } from './utils/httpErrors';
import { logger } from './utils/logger';

/**
 * Origins that are NOT covered by createOxyCors, which admits the Oxy apex
 * family (https://oxy.so and one-label *.oxy.so) automatically and nothing
 * else. The Socket.IO server admits the same list (`createOxySocketCors` in
 * `runtime/socket.ts`). `https://allo.you` is the
 * product's own domain and has to be listed. Dropping it fails in the browser,
 * not at boot.
 *
 * The list is the first-party apps' web origins (`deviceWebOrigins`, which adds
 * this machine's dev servers only outside production):
 * Mention's web is a device of the reader's chats in its own page (ADR 0003,
 * 5.3), so it registers (`POST /v1/devices`), reads Key Transparency, syncs and
 * listens from its own origin. Without it every `/v1` call from Mention's page
 * failed its preflight and Chat said "Chats aren't available yet".
 */
export const APP_ORIGINS: string[] = deviceWebOrigins();

/**
 * The request headers a browser page may send cross-origin: Oxy's common set (`createOxyCors`' default, restated
 * because naming any header replaces it), and what a device sends Allo: Oxy's app assertion on `POST /v1/devices`
 * and the instance-signed headers on every signed call (`docs/platform/api-v1.md`), the blob's hash on an upload.
 * A header missing here fails the preflight, and the call never leaves the browser.
 */
export const APP_CORS_HEADERS = [
  'Content-Type',
  'Authorization',
  'X-Requested-With',
  'X-Oxy-User-Id',
  'X-Oxy-Internal',
  'X-Oxy-Activity-Id',
  'X-Oxy-Edge-Region',
  'X-Oxy-App-Assertion',
  'X-Allo-Instance',
  'X-Allo-Signature',
  'X-Allo-Timestamp',
  'X-Allo-Blob-Sha',
];

/** JSON bodies: an event payload is up to 1 MiB of base64 and a create may carry two. */
export const JSON_BODY_LIMIT = '4mb';

export interface CreateAppDependencies {
  /** allo.you's document origin (`routes/webDocuments.ts`); a test hands one over fake reads. */
  webDocuments?: RequestHandler;
  /** Oxy bearer auth for `/api`: sets `req.userId`, answers Oxy's own envelope. */
  auth: RequestHandler;
  /**
   * Oxy auth for `/v1`: the chain that ends in the contract's `unauthorized`
   * envelope (`createMessagingAuth`, the reviewed supervised messaging action).
   * Defaults to `[auth]`, which is what a test double wants.
   */
  v1Auth?: RequestHandler[];
  /**
   * Oxy service-token auth for `/v1/team-access` (`oxy.middleware.service()`):
   * the caller's transport identity. The team capability is still the
   * resource grant; neither replaces the other.
   */
  serviceAuth: RequestHandler;
  /** The per-route instance signature check. */
  instanceAuth: RequestHandler;
  rateLimit: RequestHandler;
  cors: RequestHandler;
  /** Observes traffic for the Oxy ecosystem dashboard; `bootServer` passes the shared handle's `observeHttp`, which is inert where the process does not publish. */
  ecosystemActivity?: RequestHandler;
  /** `/webhooks/*` — mounted raw. */
  webhooks: Router;
  /** The kept `/api/*` routers, mounted behind Oxy auth. */
  api: {
    profile: Router;
    reports: Router;
    /** `GET /api/chat-privacy/*`: who takes a chat from the caller, their requests (`routes/chatPrivacy.ts`). */
    chatPrivacy?: Router;
    /** `GET /api/plus`: whether the person has Allo Plus (`routes/plus.ts`). */
    plus?: Router;
  };
  /** `select 1` against the pool; false when it cannot be reached. */
  checkPostgres: () => Promise<boolean>;
  blobMaxBytes: number;
  /** Per-account bounds on registering a device and opening a pending chat (`routes/v1/index.ts`). */
  writeLimits: WriteLimits;
  /** `POST /v1/devices`'s assertion check and first-party list; Oxy's JWKS and `ALLO_DEVICE_APPLICATION_IDS` when absent. */
  devices?: DeviceServiceDeps;
  /** Channels' account authority (ADR 0004); Oxy's `accountAccessFor` when absent. */
  channels?: ChannelRouteDeps;
}

function healthRoutes(checkPostgres: () => Promise<boolean>): Router {
  const router = express.Router();
  router.get('/health/live', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ status: 'alive' });
  });
  const ready: RequestHandler = (_req, res) => {
    void (async () => {
      const runtime = getRuntimeHealthState();
      const postgres = await checkPostgres().catch(() => false);
      const ok = runtime.phase === 'ready' && runtime.migrationsComplete && postgres;
      res.setHeader('Cache-Control', 'no-store');
      res.status(ok ? 200 : 503).json({
        status: ok ? 'ready' : 'not_ready',
        phase: runtime.phase,
        dependencies: {
          postgres: postgres ? 'ready' : 'unavailable',
          migrations: runtime.migrationsComplete ? 'ready' : 'pending',
        },
      });
    })();
  };
  router.get('/health/ready', ready);
  router.get('/api/health', ready);
  return router;
}

/** body-parser's errors carry `type`; these are the ones a client caused. */
function bodyParserCode(error: unknown): AlloErrorCode | null {
  if (typeof error !== 'object' || error === null) return null;
  const type = Reflect.get(error, 'type');
  if (type === 'entity.too.large') return 'payload_too_large';
  if (
    typeof type === 'string' &&
    (type.startsWith('entity.') ||
      type === 'encoding.unsupported' ||
      type === 'charset.unsupported')
  ) {
    return 'validation_failed';
  }
  return null;
}

export function createErrorHandler(): ErrorRequestHandler {
  return (error: unknown, _req, res, _next) => {
    let code: AlloErrorCode;
    let message: string;
    let details: unknown;
    if (error instanceof AlloHttpError) {
      ({ code, message, details } = error);
    } else if (error instanceof ZodError) {
      code = 'validation_failed';
      message = 'The request did not satisfy its schema';
      details = error.issues;
    } else if (bodyParserCode(error) !== null) {
      code = bodyParserCode(error) as AlloErrorCode;
      message =
        code === 'payload_too_large'
          ? 'The body is larger than allowed'
          : 'The body could not be parsed';
    } else {
      code = 'internal';
      message = 'Internal error';
      logger.error('Unhandled request error', error);
    }
    const body = errorResponseSchema.parse({
      error: { code, message, ...(details === undefined ? {} : { details }) },
    });
    if (res.headersSent) return;
    res.status(STATUS_BY_CODE[code]).json(body);
  };
}

export function createApp(deps: CreateAppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');
  // `req.ip` (and so the per-user rate limit's anonymous key) is the real
  // client: the socket peer is trusted only when private (the ALB), the next
  // hop only when it is a Cloudflare edge address, and nothing further out —
  // so a forged X-Forwarded-For is never believed. With no setting at all,
  // every anonymous caller shared the ALB node's private address as its key.
  app.set('trust proxy', oxyTrustProxy);

  app.use(requestObservability);
  if (deps.ecosystemActivity) app.use(deps.ecosystemActivity);
  // The shared Helmet + CSP baseline. This API frames nothing, so the legacy
  // header says the same as the baseline's `frame-ancestors 'none'`.
  app.use(createOxySecurityHeaders({ helmet: { frameguard: { action: 'deny' } } }));
  // allo.you's pages for its web app's Worker (Bloom ADR 0013): only a request with `X-Bloom-Document: parts`,
  // answered before the session, the limits and the health check at `/`, so nothing of the API is reachable through
  // allo.you. Every other request goes on.
  app.use(deps.webDocuments ?? createWebDocumentRoutes());
  // This host's crawler rules: public, and ahead of the limiter so a crawler is never refused them.
  app.get('/robots.txt', (_req, res) => {
    res.vary(BLOOM_DOCUMENT_HEADER);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('text/plain').send(apiRobotsTxt());
  });
  app.use(deps.cors);
  app.use(healthRoutes(deps.checkPostgres));

  // Raw-body routes, BEFORE the JSON parser.
  app.use('/webhooks', deps.webhooks);
  app.post(
    '/v1/blobs',
    deps.rateLimit,
    ...(deps.v1Auth ?? [deps.auth]),
    sessionOnly,
    createBlobBodyParser(deps.blobMaxBytes),
    deps.instanceAuth,
    createBlobUploadHandler({ maxBytes: deps.blobMaxBytes }),
  );

  app.use(
    express.json({
      limit: JSON_BODY_LIMIT,
      verify: (req, _res, buf) => {
        Reflect.set(req, 'rawBody', buf);
      },
    }),
  );

  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  });

  app.use(deps.rateLimit);

  const api = express.Router();
  api.use('/profile', deps.api.profile);
  api.use('/reports', deps.api.reports);
  if (deps.api.chatPrivacy) api.use('/chat-privacy', deps.api.chatPrivacy);
  if (deps.api.plus) api.use('/plus', deps.api.plus);
  app.use('/api', deps.auth, sessionOnly, api);

  // Standard channels to anyone, no session (ADR 0004): allo.you's `/ch/…` pages read these.
  app.use('/public/channels', createPublicChannelRoutes());
  // The log's latest signed root and public keys to anyone (ADR 0003, 3.2).
  app.use('/public/kt', createPublicKtRoutes());

  app.get('/v1/openapi.json', (_req, res) => res.json(generateTeamOpenApi()));
  app.use('/v1/team-access', deps.serviceAuth, createTeamAccessRoutes());
  app.use(
    '/v1',
    ...(deps.v1Auth ?? [deps.auth]),
    createV1Router({
      instanceAuth: deps.instanceAuth,
      devices: deps.devices,
      channels: deps.channels,
      writeLimits: deps.writeLimits,
    }),
  );

  app.get('/', (_req, res) => {
    res.json({ message: 'Welcome to Allo API', version: '1.0.0' });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: { code: 'not_found', message: 'No such route' } });
  });

  app.use(createErrorHandler());
  return app;
}
