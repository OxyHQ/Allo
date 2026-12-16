/**
 * A device's push token, under the one device registry (`/v1/devices`, ADR 0003 3.1), signed by the device itself
 * (`instanceAuth`):
 *
 * - `PUT /v1/devices/me/push` gives Allo this installation's token (FCM or APNs), so its chats' generic "New message" and
 *   its channels' posts reach it while the app is closed. The token is the installation's: a device of another account
 *   it was given to before stops getting pushes in the same step (`setPushToken`).
 * - `DELETE /v1/devices/me/push` takes it back: what a device does on sign-out, before its Oxy session ends, so a phone
 *   nobody is signed in on rings for nobody.
 * - `PUT` and `DELETE /v1/devices/me/call-push`: the same for the device's VoIP token, which rings it for an incoming call
 *   (ADR 0002; `workers/callPushWorker.ts`). They were `/v1/instances/me/call-push` before that registry was deleted.
 */
import { Router, type RequestHandler } from 'express';
import { setPushTokenRequestSchema } from '@allo/shared-types';
import { getRequiredInstance } from '../../middleware/instanceAuth';
import {
  clearInstanceCallPushToken,
  clearInstancePushToken,
  setInstanceCallPushToken,
  setInstancePushToken,
} from '../../services/platform/instanceService';
import { asyncRoute } from './asyncRoute';
import { parseBody } from './validate';

export function createDevicePushRoutes(deps: { instanceAuth: RequestHandler }): Router {
  const router = Router();
  router.put(
    '/devices/me/push',
    deps.instanceAuth,
    asyncRoute(async (req, res) => {
      await setInstancePushToken(
        getRequiredInstance(req).id,
        parseBody(setPushTokenRequestSchema, req),
      );
      res.status(204).end();
    }),
  );
  router.delete(
    '/devices/me/push',
    deps.instanceAuth,
    asyncRoute(async (req, res) => {
      await clearInstancePushToken(getRequiredInstance(req).id);
      res.status(204).end();
    }),
  );
  router.put(
    '/devices/me/call-push',
    deps.instanceAuth,
    asyncRoute(async (req, res) => {
      await setInstanceCallPushToken(
        getRequiredInstance(req).id,
        parseBody(setPushTokenRequestSchema, req),
      );
      res.status(204).end();
    }),
  );
  router.delete(
    '/devices/me/call-push',
    deps.instanceAuth,
    asyncRoute(async (req, res) => {
      await clearInstanceCallPushToken(getRequiredInstance(req).id);
      res.status(204).end();
    }),
  );
  return router;
}
