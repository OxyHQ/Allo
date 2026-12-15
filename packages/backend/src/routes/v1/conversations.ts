import { TEAM_CAPABILITY_HEADER } from '@oxy.so/allo-contracts';
import { HOMIIO_TEAM_OPERATION_HEADER } from '@oxy.so/homiio-contracts';
import { authorizeTeamOperation } from '../../services/platform/managedTeamService';
import { Router, type RequestHandler } from 'express';
import {
  conversationIdSchema,
  createConversationRequestSchema,
  putGroupInfoRequestSchema,
  resetConversationRequestSchema,
} from '@allo/shared-types';
import { getRequiredInstance } from '../../middleware/instanceAuth';
import { getRealtime } from '../../runtime/realtime';
import { createPrivateChannel } from '../../services/channels/channelService';
import type { ChannelRouteDeps } from '../channels';
import {
  acceptConversation,
  createConversation,
  getConversation,
  leaveConversation,
  listConversations,
  resetConversation,
  type Caller,
} from '../../services/platform/conversationService';
import { getGroupInfo, putGroupInfo } from '../../services/platform/groupInfoService';
import { asyncRoute } from './asyncRoute';
import { parseBody, parseParam } from './validate';
import { verifiedBearer } from '../../services/platform/messagingPolicy';

export function callerOf(req: Parameters<typeof getRequiredInstance>[0]): Caller {
  const me = getRequiredInstance(req);
  return {
    instanceId: me.id,
    accountId: me.accountId,
    appId: me.appId,
    accessToken: verifiedBearer(req),
  };
}

export function createConversationRoutes(deps: {
  instanceAuth: RequestHandler;
  /** Channels' account authority (ADR 0004): a `channel` conversation creates its private channel. */
  channels?: ChannelRouteDeps;
}): Router {
  const router = Router();
  router.use('/conversations', deps.instanceAuth);

  router.post(
    '/conversations',
    asyncRoute(async (req, res) => {
      const body = parseBody(createConversationRequestSchema, req);
      const caller = callerOf(req);
      const managed = body.teamOperationId
        ? await authorizeTeamOperation(
            caller,
            body.teamOperationId,
            req.get(HOMIIO_TEAM_OPERATION_HEADER) ?? '',
            req.get(TEAM_CAPABILITY_HEADER) ?? '',
          )
        : undefined;
      // A `channel` conversation and its private channel are one write (ADR 0004, 5).
      const made = body.channel
        ? await createPrivateChannel(req, caller, { ...body, channel: body.channel }, deps.channels)
        : { result: await createConversation(caller, body, { managed }), channel: undefined };
      const { result } = made;
      if (result.nudges.length > 0)
        getRealtime().nudge(result.nudges, { conversationId: result.conversation.id });
      res.status(result.created ? 201 : 200).json({
        conversation: result.conversation,
        created: result.created,
        ...(made.channel ? { channel: made.channel } : {}),
      });
    }),
  );

  router.get(
    '/conversations',
    asyncRoute(async (req, res) => {
      res.json({ conversations: await listConversations(callerOf(req)) });
    }),
  );

  router.get(
    '/conversations/:id',
    asyncRoute(async (req, res) => {
      const id = parseParam(conversationIdSchema, req.params.id, 'id');
      res.json({ conversation: await getConversation(callerOf(req), id) });
    }),
  );

  /**
   * Revive a conversation whose MLS group has no active leaf left. The rule —
   * that the group is provably dead — is enforced in the service, because it
   * is the only thing standing between this and a way to take over a live
   * conversation.
   */
  router.post(
    '/conversations/:id/reset',
    asyncRoute(async (req, res) => {
      const id = parseParam(conversationIdSchema, req.params.id, 'id');
      const body = parseBody(resetConversationRequestSchema, req);
      const result = await resetConversation(callerOf(req), id, body);
      if (result.nudges.length > 0)
        getRealtime().nudge(result.nudges, { conversationId: result.conversation.id });
      res.json({ conversation: result.conversation });
    }),
  );

  /** A message request accepted: the conversation moves to the caller's chats (deleting one is `leave`). */
  router.post(
    '/conversations/:id/accept',
    asyncRoute(async (req, res) => {
      const id = parseParam(conversationIdSchema, req.params.id, 'id');
      res.json({ conversation: await acceptConversation(callerOf(req), id) });
    }),
  );

  router.post(
    '/conversations/:id/leave',
    asyncRoute(async (req, res) => {
      const id = parseParam(conversationIdSchema, req.params.id, 'id');
      await leaveConversation(callerOf(req), id);
      res.status(204).end();
    }),
  );

  /**
   * The stored GroupInfo a leafless member joins from (`groupInfoService.ts`).
   * The body of the `PUT` is `{ epoch, data: base64 }`: opaque public MLS
   * material the server stores and never parses.
   */
  router.get(
    '/conversations/:id/group-info',
    asyncRoute(async (req, res) => {
      const id = parseParam(conversationIdSchema, req.params.id, 'id');
      res.json(await getGroupInfo(callerOf(req), id));
    }),
  );

  router.put(
    '/conversations/:id/group-info',
    asyncRoute(async (req, res) => {
      const id = parseParam(conversationIdSchema, req.params.id, 'id');
      const body = parseBody(putGroupInfoRequestSchema, req);
      res.json(await putGroupInfo(callerOf(req), id, body));
    }),
  );

  return router;
}
