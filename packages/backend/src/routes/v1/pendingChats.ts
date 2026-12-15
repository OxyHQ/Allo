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
import { requireMessageAccess } from '../../services/platform/messagingPolicy';
import { AlloHttpError } from '../../utils/httpErrors';
import { asyncRoute } from './asyncRoute';
import { callerOf } from './conversations';
import { parseBody, parseParam } from './validate';

/** `limit` bounds new waits per account (`WriteLimits.pendingChats`), beside the cap on open ones (`PENDING_CHATS_OPEN_MAX`). */
export function createPendingChatRoutes(deps: {
  instanceAuth: RequestHandler;
  limit: RequestHandler;
}): Router {
  const router = Router();

  router.post(
    '/pending-chats',
    deps.limit,
    deps.instanceAuth,
    asyncRoute(async (req, res) => {
      const me = callerOf(req);
      const { recipient } = parseBody(openPendingChatRequestSchema, req);
      if (recipient === me.accountId) {
        throw new AlloHttpError('validation_failed', 'A person does not wait for their own device');
      }
      // Oxy's messaging safety rules a pending chat as it rules a conversation of the two (a block, a supervised account),
      // and the recipient's chat settings rule it as they rule a new conversation: refused, or where it lands.
      await requireMessageAccess(me, `allo:pending:${recipient}`, [me.accountId, recipient]);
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
