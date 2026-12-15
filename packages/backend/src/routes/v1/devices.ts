/**
 * The one device registry (ADR 0003, 3.1–3.3), all with the Oxy session:
 *
 * - `POST /v1/devices`: an app installation registers itself with an Oxy app assertion (`X-Oxy-App-Assertion`), or on
 *   Android with its public client id (`clientId`, B6), and is active at once (201). A retry of the same registration
 *   (same account, signing key, transfer key and app) is answered with that device (200), never a conflict.
 * - `GET /v1/devices`: the account's active devices, for Settings → Devices.
 * - `DELETE /v1/devices/:id`: revokes one, atomically, which re-keys every conversation it was in and records the change
 *   in the directory.
 */
import { Router, type RequestHandler } from 'express';
import { getRequiredOxyUserId } from '@oxy.so/core/server';
import {
  APP_ASSERTION_HEADER,
  instanceIdSchema,
  registerDeviceRequestSchema,
} from '@allo/shared-types';
import {
  listDevices,
  registerDevice,
  revokeDevice,
  type DeviceServiceDeps,
} from '../../services/platform/deviceService';
import { asyncRoute } from './asyncRoute';
import { parseBody, parseParam } from './validate';

/** `limit` bounds registrations per account (`WriteLimits.devices`): an installation registers once, and again only in place of itself. */
export function createDeviceRoutes(deps: DeviceServiceDeps, limit: RequestHandler): Router {
  const router = Router();
  router.post(
    '/devices',
    limit,
    asyncRoute(async (req, res) => {
      const body = parseBody(registerDeviceRequestSchema, req);
      const userId = getRequiredOxyUserId(req);
      const sessionId = Reflect.get(req, 'sessionId');
      const session = typeof sessionId === 'string' && sessionId ? { userId, sessionId } : null;
      const { created, response } = await registerDevice(
        session,
        req.get(APP_ASSERTION_HEADER) ?? null,
        body,
        deps,
      );
      res.status(created ? 201 : 200).json(response);
    }),
  );
  router.get(
    '/devices',
    asyncRoute(async (req, res) => {
      res.json({ devices: await listDevices(getRequiredOxyUserId(req), deps) });
    }),
  );
  router.delete(
    '/devices/:id',
    asyncRoute(async (req, res) => {
      const id = parseParam(instanceIdSchema, req.params.id, 'id');
      res.json({ device: await revokeDevice(getRequiredOxyUserId(req), id, deps) });
    }),
  );
  return router;
}
