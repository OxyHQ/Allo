/**
 * Key Transparency (ADR 0003, 3.2): the latest signed epoch with the keys to verify it, an account's current device
 * list with its lookup proof, every version of it with its history proof, and the append-only proof between two
 * epochs. Clients verify everything in `allo-engine` (`ktVerify*`); the server's word proves nothing.
 */
import { Router } from 'express';
import { z } from 'zod';
import { accountIdSchema } from '@allo/shared-types';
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
      res.json(await requireKtDirectory().audit(from.data, to.data));
    }),
  );
  return router;
}
