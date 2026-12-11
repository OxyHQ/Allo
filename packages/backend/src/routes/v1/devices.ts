/**
 * `POST /v1/devices` (ADR 0003, 3.1): an app installation registers itself with the Oxy session and an Oxy app
 * assertion (`X-Oxy-App-Assertion`), or on Android with its public client id (`clientId`, B6), and is active at once. Removal stays `DELETE /v1/instances/:id` (the device
 * itself, another device of the account, or the Oxy session), which re-keys every conversation and records the
 * change in the directory.
 */
import { Router } from 'express';
import { getRequiredOxyUserId } from '@oxy.so/core/server';
import { APP_ASSERTION_HEADER, registerDeviceRequestSchema } from '@allo/shared-types';
import { registerDevice, type DeviceServiceDeps } from '../../services/platform/deviceService';
import { asyncRoute } from './asyncRoute';
import { parseBody } from './validate';

export function createDeviceRoutes(deps: DeviceServiceDeps): Router {
  const router = Router();
  router.post(
    '/devices',
    asyncRoute(async (req, res) => {
      const body = parseBody(registerDeviceRequestSchema, req);
      const userId = getRequiredOxyUserId(req);
      const sessionId = Reflect.get(req, 'sessionId');
      const session = typeof sessionId === 'string' && sessionId ? { userId, sessionId } : null;
      const response = await registerDevice(
        session,
        req.get(APP_ASSERTION_HEADER) ?? null,
        body,
        deps,
      );
      res.status(201).json(response);
    }),
  );
  return router;
}
