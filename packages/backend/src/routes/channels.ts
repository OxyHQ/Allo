/**
 * Channels (ADR 0004).
 *
 * `/v1/channels` takes the Oxy session: a standard channel is public, so a
 * reader need not be a device. Four routes also take an Oxy service acting
 * for a person (ADR 0066), for Mention's one-shot channel move (ADR 0004 §8):
 * reading a channel, creating one, publishing a post, and following one for the
 * person themselves (`callerOf`). A private channel's posts travel through the signed conversation
 * routes; only its directory entry and its requests are here.
 *
 * `/public/channels` takes no session at all and serves only live standard
 * channels: a private channel is `not_found` there, a deleted channel or post
 * `gone` (410). It is what allo.you's server-rendered `/ch/…` pages read, so its
 * answers are cacheable for a minute.
 */

import { Router, type Request, type RequestHandler } from 'express';
import {
  channelAdminQuerySchema,
  channelDiscoverQuerySchema,
  channelMuteRequestSchema,
  channelPageQuerySchema,
  channelReactionRequestSchema,
  createChannelPostRequestSchema,
  createChannelRequestSchema,
  idSchema,
  updateChannelPostRequestSchema,
  updateChannelRequestSchema,
} from '@allo/shared-types';
import { z } from 'zod';
import type { ChannelAuthority } from '../services/channels/channelAuthority';
import * as channels from '../services/channels/channelService';
import * as publicChannels from '../services/channels/publicChannelService';
import { firstPartyDelegationOf, isServiceCaller } from '../middleware/firstPartyDelegation';
import { forbidden, unauthorized } from '../utils/httpErrors';
import { asyncRoute } from './v1/asyncRoute';
import { parseBody, parseParam, parseQuery } from './v1/validate';

const idOrHandleSchema = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

export interface ChannelRouteDeps {
  /** Who operates an Oxy account; Oxy itself when absent (tests inject one). */
  authority?: ChannelAuthority;
}

/**
 * Who is asking. A route takes an Oxy session alone unless it passes
 * `'delegable'` or `'self'`: then an Oxy service acting for a person (ADR 0066,
 * verified by Oxy in `oxy.middleware.auth()`, see
 * `middleware/firstPartyDelegation.ts`) is the person it acts for, and
 * `channelAuthority` admits it as an admin only of the account it acts through.
 * `'self'` takes only a service acting for the person themselves, never through
 * an account they operate. Today that is the Mention channel move (ADR 0004 §8):
 * its three routes, and following the moved channel for the people who followed
 * it on Mention. Any other service caller is refused on every route.
 */
function callerOf(
  req: Request,
  accepts: 'session' | 'delegable' | 'self' = 'session',
): channels.ChannelCaller {
  if (isServiceCaller(req)) {
    const delegation = accepts === 'session' ? null : firstPartyDelegationOf(req);
    if (!delegation) throw forbidden('This route takes an Oxy session.');
    if (accepts === 'self' && delegation.accountId !== delegation.personId) {
      throw forbidden('This route takes an Oxy session.');
    }
    return { accountId: delegation.personId, req };
  }
  const accountId = Reflect.get(req, 'userId');
  if (typeof accountId !== 'string' || accountId.length === 0) throw unauthorized();
  return { accountId, req };
}

export function createChannelRoutes(deps: ChannelRouteDeps = {}): Router {
  const router = Router();
  const opts = { authority: deps.authority };
  const id = (req: Request) => parseParam(idOrHandleSchema, req.params.id, 'id');
  const postId = (req: Request) => parseParam(idSchema, req.params.postId, 'postId');

  router.post(
    '/channels',
    asyncRoute(async (req, res) => {
      const channel = await channels.createChannel(
        callerOf(req, 'delegable'),
        parseBody(createChannelRequestSchema, req),
        opts,
      );
      res.status(201).json({ channel });
    }),
  );

  router.get(
    '/channels',
    asyncRoute(async (req, res) => {
      res.json(
        await channels.listFollowed(callerOf(req), parseQuery(channelPageQuerySchema, req), opts),
      );
    }),
  );

  router.get(
    '/channels/discover',
    asyncRoute(async (req, res) => {
      res.json(
        await channels.discover(callerOf(req), parseQuery(channelDiscoverQuerySchema, req), opts),
      );
    }),
  );

  router.get(
    '/channels/admin',
    asyncRoute(async (req, res) => {
      const { accounts } = parseQuery(channelAdminQuerySchema, req);
      res.json(await channels.listAdministered(callerOf(req), accounts, opts));
    }),
  );

  router.get(
    '/channels/:id',
    asyncRoute(async (req, res) => {
      res.json({ channel: await channels.getChannel(callerOf(req, 'delegable'), id(req), opts) });
    }),
  );

  router.patch(
    '/channels/:id',
    asyncRoute(async (req, res) => {
      const channel = await channels.updateChannel(
        callerOf(req),
        id(req),
        parseBody(updateChannelRequestSchema, req),
        opts,
      );
      res.json({ channel });
    }),
  );

  router.delete(
    '/channels/:id',
    asyncRoute(async (req, res) => {
      await channels.deleteChannel(callerOf(req), id(req), opts);
      res.status(204).end();
    }),
  );

  router.post(
    '/channels/:id/follow',
    asyncRoute(async (req, res) => {
      res.json({ channel: await channels.follow(callerOf(req, 'self'), id(req), opts) });
    }),
  );

  router.delete(
    '/channels/:id/follow',
    asyncRoute(async (req, res) => {
      res.json({ channel: await channels.unfollow(callerOf(req), id(req), opts) });
    }),
  );

  router.put(
    '/channels/:id/mute',
    asyncRoute(async (req, res) => {
      const { muted } = parseBody(channelMuteRequestSchema, req);
      res.json({ channel: await channels.mute(callerOf(req), id(req), muted, opts) });
    }),
  );

  router.get(
    '/channels/:id/requests',
    asyncRoute(async (req, res) => {
      res.json(
        await channels.listRequests(
          callerOf(req),
          id(req),
          parseQuery(channelPageQuerySchema, req),
          opts,
        ),
      );
    }),
  );

  for (const [verb, approve] of [
    ['approve', true],
    ['decline', false],
  ] as const) {
    router.post(
      `/channels/:id/requests/:accountId/${verb}`,
      asyncRoute(async (req, res) => {
        const accountId = parseParam(idSchema, req.params.accountId, 'accountId');
        await channels.decideRequest(callerOf(req), id(req), accountId, approve, opts);
        res.status(204).end();
      }),
    );
  }

  // An operator of the owner account takes their admin seat in a private channel's conversation (ADR 0004 §1).
  router.post(
    '/channels/:id/seat',
    asyncRoute(async (req, res) => {
      await channels.takeAdminSeat(callerOf(req), id(req), opts);
      res.status(204).end();
    }),
  );

  router.get(
    '/channels/:id/posts',
    asyncRoute(async (req, res) => {
      res.json(
        await channels.listPosts(
          callerOf(req),
          id(req),
          parseQuery(channelPageQuerySchema, req),
          opts,
        ),
      );
    }),
  );

  router.post(
    '/channels/:id/posts',
    asyncRoute(async (req, res) => {
      const { post, created } = await channels.createPost(
        callerOf(req, 'delegable'),
        id(req),
        parseBody(createChannelPostRequestSchema, req),
        opts,
      );
      res.status(created ? 201 : 200).json({ post });
    }),
  );

  router.patch(
    '/channels/:id/posts/:postId',
    asyncRoute(async (req, res) => {
      const post = await channels.editPost(
        callerOf(req),
        id(req),
        postId(req),
        parseBody(updateChannelPostRequestSchema, req),
        opts,
      );
      res.json({ post });
    }),
  );

  router.delete(
    '/channels/:id/posts/:postId',
    asyncRoute(async (req, res) => {
      await channels.deletePost(callerOf(req), id(req), postId(req), opts);
      res.status(204).end();
    }),
  );

  router.put(
    '/channels/:id/posts/:postId/reaction',
    asyncRoute(async (req, res) => {
      const { emoji } = parseBody(channelReactionRequestSchema, req);
      res.json({ post: await channels.react(callerOf(req), id(req), postId(req), emoji, opts) });
    }),
  );

  router.delete(
    '/channels/:id/posts/:postId/reaction',
    asyncRoute(async (req, res) => {
      res.json({ post: await channels.react(callerOf(req), id(req), postId(req), null, opts) });
    }),
  );

  // ── One post, for a signed-in reader (its page in the app, where a push opens) ──────────────────────────────────

  router.get(
    '/channels/:id/posts/:postId',
    asyncRoute(async (req, res) => {
      res.json({ post: await channels.getPost(callerOf(req), id(req), postId(req), opts) });
    }),
  );

  return router;
}

/** Cacheable for a minute at the edge and in the browser; set after the global `no-store`. */
const publicCache: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
  res.removeHeader('Pragma');
  res.removeHeader('Expires');
  next();
};

export function createPublicChannelRoutes(): Router {
  const router = Router();
  router.use(publicCache);
  const handle = (req: Request) =>
    parseParam(idOrHandleSchema, req.params.handle, 'handle').toLowerCase();

  router.get(
    '/',
    asyncRoute(async (req, res) => {
      res.json(await channels.discover(null, parseQuery(channelDiscoverQuerySchema, req)));
    }),
  );

  router.get(
    '/:handle',
    asyncRoute(async (req, res) => {
      res.json({ channel: await publicChannels.publicChannel(handle(req)) });
    }),
  );

  router.get(
    '/:handle/posts',
    asyncRoute(async (req, res) => {
      res.json(
        await publicChannels.publicPosts(handle(req), parseQuery(channelPageQuerySchema, req)),
      );
    }),
  );

  router.get(
    '/:handle/posts/:postId',
    asyncRoute(async (req, res) => {
      const postId = parseParam(idSchema, req.params.postId, 'postId');
      res.json(await publicChannels.publicPost(handle(req), postId));
    }),
  );

  return router;
}
