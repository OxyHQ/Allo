/**
 * `GET /api/chat-privacy/*` (`@allo/shared-types`' `chatPrivacy.ts`): what an app asks, as the person's Oxy session and
 * without being a chat device, before it offers a chat or shows the Requests.
 *
 * - `accepts/:accountId`: whether the caller may start a chat with that account, and where it would land for them. The
 *   same decision a new conversation or a pending chat is made under (`chatAcceptance.ts`), so a Chat button that shows
 *   is a chat that can be made.
 * - `requests`: how many message requests wait for the caller: conversations in their Requests, and chats waiting for
 *   their first device from people they do not follow. The quiet signal of a request (no push is ever sent for one).
 */
import { Router, type Request, type Response } from 'express';
import { type OxyAuthRequest, getRequiredOxyUserId } from '@oxy.so/core/server';
import { isLiveEntityId } from '@oxy.so/db';
import { getDb } from '../db';
import { countRequests } from '../db/platform/conversationRepository';
import { oxy } from '../oxy';
import { chatAcceptance, type ChatAcceptanceReads } from '../services/platform/chatAcceptance';
import { verifiedBearer } from '../services/platform/messagingPolicy';
import { waitingSenders } from '../services/platform/pendingChatService';
import { sendErrorResponse, sendSuccessResponse } from '../utils/apiHelpers';
import { isAlloHttpError } from '../utils/httpErrors';
import { logger } from '../utils/logger';

export interface ChatPrivacyDeps {
  /** The decision's reads (`chatAcceptance.ts`), replaced in tests. */
  acceptance?: ChatAcceptanceReads;
  /** Which of `ids` the caller follows, read as the caller. */
  following?: (accessToken: string, ids: string[]) => Promise<Record<string, boolean>>;
  /** Open conversations in the caller's Requests. */
  requestCount?: (accountId: string) => Promise<number>;
  /** The senders waiting for the caller's first device. */
  waiting?: (accountId: string) => Promise<string[]>;
}

function failed(res: Response, error: unknown, what: string): Response {
  if (isAlloHttpError(error) && error.code === 'unavailable') {
    return sendErrorResponse(res, 503, 'Service Unavailable', error.message);
  }
  logger.error(`[ChatPrivacy] ${what} failed`, error);
  return sendErrorResponse(res, 500, 'Internal Server Error', `Failed to read ${what}`);
}

export function createChatPrivacyRoutes(deps: ChatPrivacyDeps = {}): Router {
  const router = Router();
  const following =
    deps.following ??
    ((accessToken: string, ids: string[]) =>
      oxy.withUser(accessToken, (user) => user.follows.statuses(ids)));
  const requestCount =
    deps.requestCount ?? ((accountId: string) => countRequests(accountId, getDb()));
  const waiting = deps.waiting ?? ((accountId: string) => waitingSenders(accountId));

  router.get('/accepts/:accountId', async (req: Request, res: Response) => {
    const recipient = String(req.params.accountId ?? '').trim();
    if (!isLiveEntityId(recipient)) {
      return sendErrorResponse(res, 400, 'Bad Request', 'accountId must be an Oxy account id');
    }
    try {
      const sender = {
        accountId: getRequiredOxyUserId(req as OxyAuthRequest),
        accessToken: verifiedBearer(req),
      };
      const decision = await chatAcceptance(sender, recipient, deps.acceptance);
      return sendSuccessResponse(
        res,
        200,
        'inbox' in decision
          ? { accepts: true, inbox: decision.inbox }
          : { accepts: false, reason: decision.reason },
      );
    } catch (error) {
      return failed(res, error, 'chat acceptance');
    }
  });

  router.get('/requests', async (req: Request, res: Response) => {
    try {
      const me = getRequiredOxyUserId(req as OxyAuthRequest);
      const [conversations, senders] = await Promise.all([requestCount(me), waiting(me)]);
      let pending = 0;
      if (senders.length > 0) {
        const followed = await following(verifiedBearer(req), senders);
        pending = senders.filter((sender) => followed[sender] !== true).length;
      }
      return sendSuccessResponse(res, 200, { count: conversations + pending });
    } catch (error) {
      return failed(res, error, 'message requests');
    }
  });

  return router;
}
