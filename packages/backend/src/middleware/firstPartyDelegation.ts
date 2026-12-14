/**
 * Oxy services acting for a person on Allo's session routes (Oxy ADR 0066).
 *
 * `oxy.middleware.auth()` admits an Oxy service token that names an account
 * (`X-Oxy-User-Id`, and `X-Oxy-Requester-Id` when a person acts through an
 * account they operate) only after Oxy's own live check (`verifyActingAs`): the
 * calling application declares Allo as a receiver for this effect in Oxy's
 * first-party registry, the person is an active personal account, and they hold
 * `account:act_as` over the account they act through, now. That verification is
 * Oxy's, shared by every receiver, and is never repeated or copied here.
 *
 * What Allo decides is WHERE such a caller may go. Every route takes an Oxy
 * session alone ({@link sessionOnly}) except the few that say otherwise with
 * {@link firstPartyDelegationOf}; today those are the Mention channel move's
 * (ADR 0004 §8): `GET /v1/channels/:id`, `POST /v1/channels`,
 * `POST /v1/channels/:id/posts`, and `POST /v1/channels/:id/follow` for the
 * person themselves (a service acting through an account they operate is
 * refused there). A third party's delegation (`external`) and a
 * service acting as itself are refused everywhere.
 */

import type { Request, RequestHandler } from 'express';
import type { OxyAuthRequest } from '@oxy.so/core/server';
import { forbidden } from '../utils/httpErrors';

/** A verified first-party delegation: the account acted on, and the person behind it. */
export interface FirstPartyDelegation {
  /** The Oxy account the service acts for (a channel account, an organization, the person). */
  accountId: string;
  /** The person, as Oxy verified them: `accountId` itself unless they operate it. */
  personId: string;
}

/** Whether the request came with an Oxy service token rather than a person's session. */
export function isServiceCaller(req: Request): boolean {
  return (req as OxyAuthRequest).serviceApp !== undefined;
}

/** The first-party delegation Oxy verified for this request, or null (a session, or any other service caller). */
export function firstPartyDelegationOf(req: Request): FirstPartyDelegation | null {
  const { serviceApp, serviceActingAs } = req as OxyAuthRequest;
  if (serviceApp?.authority !== 'first_party') return null;
  if (serviceActingAs?.authority !== 'first_party') return null;
  return {
    accountId: serviceActingAs.userId,
    personId: serviceActingAs.requesterId ?? serviceActingAs.userId,
  };
}

/** Refuses any service caller: the routes behind it take an Oxy session alone. */
export const sessionOnly: RequestHandler = (req, _res, next) => {
  next(isServiceCaller(req) ? forbidden('This route takes an Oxy session.') : undefined);
};
