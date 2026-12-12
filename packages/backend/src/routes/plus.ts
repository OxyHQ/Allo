/**
 * `GET /api/plus` — whether the signed-in person has Allo Plus, as Mention's
 * `GET /plus/features` answers Mention Plus: `{ data: { accountId, hasPlus } }`.
 * The app reads it to unlock Original upload quality (Settings → Chats) and
 * shows Settings → Plus either way; buying and managing Plus is Oxy's.
 *
 * Authentication is the `/api` mount's (`app.ts`), so the account is the
 * verified session's, and Allo acts for it (with the person operating it, when
 * one does) on Oxy's ledger. An outage answers 503, never "no Plus" or "Plus".
 */
import { Router, type Request, type Response } from 'express';
import { getOxyActor, getRequiredOxyUserId, type ActingFor } from '@oxy.so/core/server';
import { type AlloPlusReader, hasAlloPlus } from '../services/plus/alloPlusAccess';
import { sendErrorResponse, sendSuccessResponse } from '../utils/apiHelpers';

/** The account the session speaks as, and the person operating it when that is someone else. */
export function sessionActingFor(req: Request): ActingFor {
  const accountId = getRequiredOxyUserId(req);
  const actor = getOxyActor(req);
  return actor && actor.actorAccountId !== accountId
    ? { accountId, requesterAccountId: actor.actorAccountId }
    : { accountId };
}

export function createPlusRoutes(deps: { reader: AlloPlusReader }): Router {
  const router = Router();
  router.get('/', async (req: Request, res: Response) => {
    const subject = sessionActingFor(req);
    try {
      const hasPlus = await hasAlloPlus(subject, deps.reader);
      return sendSuccessResponse(res, 200, { accountId: subject.accountId, hasPlus });
    } catch (error) {
      console.error('[Plus] Could not read Allo Plus:', error);
      return sendErrorResponse(
        res,
        503,
        'Service Unavailable',
        'Could not verify Allo Plus. Try again shortly.',
      );
    }
  });
  return router;
}
