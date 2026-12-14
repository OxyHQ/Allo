/**
 * Where a reader is in a channel (ADR 0004 §6): the channels they follow are rows of their chats, with how many
 * posts came since they last opened one. `PUT /v1/channels/:id/read` marks it read up to now; the session alone
 * (mounted after `sessionOnly`, so no service acting for a person reaches it), 204 whether or not the reader
 * follows it (only a follower keeps a place).
 */

import { Router, type Request } from 'express';
import { z } from 'zod';
import * as channels from '../services/channels/channelService';
import { unauthorized } from '../utils/httpErrors';
import { asyncRoute } from './v1/asyncRoute';
import { parseParam } from './v1/validate';
import type { ChannelRouteDeps } from './channels';

const idOrHandleSchema = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

function readerOf(req: Request): channels.ChannelCaller {
  const accountId = Reflect.get(req, 'userId');
  if (typeof accountId !== 'string' || accountId.length === 0) throw unauthorized();
  return { accountId, req };
}

export function createChannelReadRoutes(deps: ChannelRouteDeps = {}): Router {
  const router = Router();
  router.put(
    '/channels/:id/read',
    asyncRoute(async (req, res) => {
      await channels.markRead(readerOf(req), parseParam(idOrHandleSchema, req.params.id, 'id'), {
        authority: deps.authority,
      });
      res.status(204).end();
    }),
  );
  return router;
}
