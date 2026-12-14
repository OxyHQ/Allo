/**
 * Who may publish in a channel: the operators of the Oxy account that owns it,
 * as Oxy answers them NOW (ADR 0004, 1). Allo stores no admin list.
 *
 * The rule is Mention's `publishAsAccount.ts`, for the same reasons:
 *
 *  - Your own personal account: you (`relationship === 'self'`).
 *  - An account that can never be acted as (a `channel`, a `community`):
 *    membership (`account:read`) IS writing for it; there is no seat to switch
 *    into, so no stronger right exists.
 *  - Any other account (an organization, a project, a bot): `account:act_as`.
 *    Publishing under its name is the same claim as becoming it; a `viewer`
 *    or `billing` member may not.
 *
 * Deleting a channel asks `account:delete` (the owner role), as deleting the
 * account itself does.
 *
 * It asks with the caller's OWN bearer (`oxy.accountAccessFor`), fresh every
 * time, and it fails closed: Oxy's refusal is "not an admin", an outage is
 * `unavailable` (503) — never "allowed", and never a cached "no".
 *
 * An Oxy service acting for a person (ADR 0066, on the routes that accept one)
 * has no bearer of the person's to ask with. Oxy has already answered for it:
 * `oxy.middleware.auth()` admitted the request only after Oxy verified, live,
 * that the person holds `account:act_as` over the account the service acts
 * for (or is that account). So such a caller operates exactly that account,
 * and nothing else; it never deletes a channel.
 */

import type { Request } from 'express';
import { accessErrorStatus, OxyAccessError, type OxyAuthRequest } from '@oxy.so/core/server';
import { firstPartyDelegationOf, isServiceCaller } from '../../middleware/firstPartyDelegation';
import { oxy } from '../../oxy';
import { AlloHttpError, unauthorized } from '../../utils/httpErrors';

export interface ChannelAuthority {
  /** May the person behind `req` publish as `ownerAccountId`? */
  isOperator(req: Request, ownerAccountId: string): Promise<boolean>;
  /** May they delete a channel of `ownerAccountId`? */
  mayDelete(req: Request, ownerAccountId: string): Promise<boolean>;
}

const NEVER_ACTED_AS = new Set(['channel', 'community']);

async function access(req: Request, accountId: string) {
  try {
    return await oxy.accountAccessFor(req as OxyAuthRequest, accountId, { fresh: true });
  } catch (error) {
    if (error instanceof OxyAccessError) {
      const status = accessErrorStatus(error);
      if (status === 401) throw unauthorized('The Oxy session is gone');
      if (status === 403 || status === 404) return null;
    }
    throw new AlloHttpError('unavailable', 'Oxy could not say who operates this account');
  }
}

export const oxyChannelAuthority: ChannelAuthority = {
  async isOperator(req, ownerAccountId) {
    if (isServiceCaller(req)) return firstPartyDelegationOf(req)?.accountId === ownerAccountId;
    const answer = await access(req, ownerAccountId);
    if (!answer) return false;
    if (answer.relationship === 'self') return true;
    if (NEVER_ACTED_AS.has(answer.kind)) return answer.has('account:read');
    return answer.has('account:act_as');
  },
  async mayDelete(req, ownerAccountId) {
    if (isServiceCaller(req)) return false;
    const answer = await access(req, ownerAccountId);
    if (!answer) return false;
    return answer.relationship === 'self' || answer.has('account:delete');
  },
};
