/**
 * Key Transparency (ADR 0003, 3.2): the latest signed epoch with the keys to verify it, an account's current device
 * list with its lookup proof, every version of it with its history proof, and the append-only proof between two
 * epochs with the signed roots it chains. Clients verify everything in `allo-engine` (`ktVerify*`); the server's word
 * proves nothing.
 */
import { Router } from 'express';
import { z } from 'zod';
import { accountIdSchema, KT_AUDIT_MAX_EPOCHS } from '@allo/shared-types';
import { requireKtDirectory } from '../../services/kt/ktDirectory';
import { AlloHttpError } from '../../utils/httpErrors';
import { asyncRoute } from './asyncRoute';
import { parseParam } from './validate';

const epochSchema = z.coerce.number().int().positive();

export function createKtRoutes(): Router {
  const router = Router();
  router.get(
    '/kt/epoch',
    asyncRoute(async (_req, res) => {
      const directory = requireKtDirectory();
      const [head, keys] = await Promise.all([directory.head(), directory.keys()]);
      res.json({ ...head, ...keys });
    }),
  );
  router.get(
    '/kt/lookup/:accountId',
    asyncRoute(async (req, res) => {
      const accountId = parseParam(accountIdSchema, req.params.accountId, 'accountId');
      res.json(await requireKtDirectory().lookup(accountId));
    }),
  );
  router.get(
    '/kt/history/:accountId',
    asyncRoute(async (req, res) => {
      const accountId = parseParam(accountIdSchema, req.params.accountId, 'accountId');
      res.json(await requireKtDirectory().history(accountId));
    }),
  );
  router.get(
    '/kt/audit',
    asyncRoute(async (req, res) => {
      const from = epochSchema.safeParse(req.query.from);
      const to = epochSchema.safeParse(req.query.to);
      if (!from.success || !to.success || to.data <= from.data) {
        throw new AlloHttpError('validation_failed', '`from` and `to` are epochs, from < to');
      }
      if (to.data - from.data > KT_AUDIT_MAX_EPOCHS) {
        throw new AlloHttpError(
          'validation_failed',
          `\`from\` and \`to\` are at most ${KT_AUDIT_MAX_EPOCHS} epochs apart`,
        );
      }
      res.json(await requireKtDirectory().audit(from.data, to.data));
    }),
  );
  return router;
}

/**
 * `GET /public/kt/epoch`, no session (ADR 0003, 3.2: the signed roots are published in public): the latest signed epoch
 * and the log's two public keys, the same answer as `GET /v1/kt/epoch`. Anyone can audit that the log only grows, and
 * the `kt-public-keys` workflow checks that production serves the keys compiled into the engine.
 */
export function createPublicKtRoutes(): Router {
  const router = Router();
  router.get(
    '/epoch',
    asyncRoute(async (_req, res) => {
      const directory = requireKtDirectory();
      const [head, keys] = await Promise.all([directory.head(), directory.keys()]);
      res.json({ ...head, ...keys });
    }),
  );
  return router;
}
