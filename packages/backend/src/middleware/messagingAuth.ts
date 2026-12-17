/**
 * Oxy authentication for `/v1`, built ONCE per mount and answering in the
 * contract's `{ error: { code, message } }` envelope.
 *
 * `oxy.middleware.auth()` returns whatever its `onError` returns instead of
 * answering the request itself, so each refusal comes back here as an
 * `AlloHttpError` and goes to the one error handler. The outcome mapping is the
 * SDK's: 401 means the session is gone, 403 is a definitive "no", and anything
 * else — an authority outage — is 503 `unavailable`, never a "no".
 *
 * Every `/v1` route is a reviewed messaging route, so the gate names the
 * supervised action it is (`messaging`).
 */
import type { RequestHandler } from 'express';
import type { OxyServer } from '@oxy.so/core/server';
import { AlloHttpError, forbidden, unauthorized } from '../utils/httpErrors';

const FORBIDDEN_MESSAGE = 'Messaging is not available for this account.';

function refusal(status: number | undefined): AlloHttpError {
  if (status === 401) return unauthorized('An Oxy session is required');
  if (status === 403) return forbidden(FORBIDDEN_MESSAGE);
  return new AlloHttpError('unavailable', 'Oxy authorization is temporarily unavailable.');
}

/** The `/v1` session gate: the reviewed supervised messaging action. */
export function createMessagingAuth(oxy: OxyServer): RequestHandler {
  const auth = oxy.middleware.auth({
    supervisedAction: 'messaging',
    onError: (error) => refusal(error.status),
  });
  return (req, res, next) => {
    auth(req, res, next).then((outcome) => {
      if (outcome instanceof AlloHttpError) next(outcome);
    }, next);
  };
}
