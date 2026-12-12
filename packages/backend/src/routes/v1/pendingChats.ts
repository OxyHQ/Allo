/**
 * Deferred delivery (ADR 0003, 2026-12-11; `@allo/shared-types`' `pendingChats.ts`): a sender's device records that it
 * waits for someone's first device, asks which of those waits can be delivered now, and closes one once delivered. Only
 * the two accounts are here, never what was written. Signed by the sender's device (`instanceAuth`).
 */
import { Router, type RequestHandler } from 'express';
import { accountIdSchema, openPendingChatRequestSchema } from '@allo/shared-types';
import {
  closePendingChat,
  openPendingChat,
  readyRecipients,
} from '../../services/platform/pendingChatService';
import { requireChatAcceptance } from '../../services/platform/chatAcceptance';
import { AlloHttpError } from '../../utils/httpErrors';
import { asyncRoute } from './asyncRoute';
import { callerOf } from './conversations';
import { parseBody, parseParam } from './validate';

export function createPendingChatRoutes(deps: { instanceAuth: RequestHandler }): Router {
  const router = Router();

  router.post(
    '/pending-chats',
    deps.instanceAuth,
    asyncRoute(async (req, res) => {
      const me = callerOf(req);
      const { recipient } = parseBody(openPendingChatRequestSchema, req);
      if (recipient === me.accountId) {
        throw new AlloHttpError('validation_failed', 'A person does not wait for their own device');
      }
      // The recipient's chat settings rule a pending chat as they rule a new conversation: refused, or where it lands.
      const inbox = await requireChatAcceptance(me, recipient);
      res.status(201).json({ ...(await openPendingChat(me.accountId, recipient)), inbox });
    }),
  );

  router.get(
    '/pending-chats/ready',
    deps.instanceAuth,
    asyncRoute(async (req, res) => {
      res.json({ ready: await readyRecipients(callerOf(req).accountId) });
    }),
  );

  router.delete(
    '/pending-chats/:account',
    deps.instanceAuth,
    asyncRoute(async (req, res) => {
      const recipient = parseParam(accountIdSchema, req.params.account, 'account');
      await closePendingChat(callerOf(req).accountId, recipient);
      res.status(204).end();
    }),
  );

  return router;
}
