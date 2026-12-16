import { transcriptParticipants } from '../../db/platform/transcriptPolicyRepository';
/**
 * Conversations (`docs/platform/api-v1.md`, Conversations).
 */

import { managedTeams } from '../../db/schema';
import { findTeamByHash, findManagedTeam } from '../../db/platform/managedTeamRepository';
import type { ManagedTeamAuthorization } from './managedTeamService';
import { isUniqueViolation } from '@oxy.so/db';
import {
  dmKeyFor,
  type ConversationSummary,
  type CreateConversationRequest,
  type MemberInbox,
} from '@allo/shared-types';
import {
  getDb,
  type AlloDatabase,
  type AlloDatabaseOrTransaction,
  type AlloTransaction,
} from '../../db';
import {
  findConversationByDmKey,
  findConversationById,
  findConversationByMlsGroupId,
  findMember,
  insertConversation,
  listConversationIdsForAccount,
  listConversationsByIds,
  listLeaves,
  listLeavesForConversations,
  listMembers,
  listMembersForConversations,
  lockConversation,
  rejoinLeftMember,
  markLeafRemoved,
  setMemberInbox,
  setMemberState,
  upsertJoinedMember,
  upsertLeaf,
} from '../../db/platform/conversationRepository';
import { appendClientEvent, appendControlEvent } from '../../db/platform/eventRepository';
import { findGroupInfo } from '../../db/platform/groupInfoRepository';
import { assertContactAllowed } from '../../db/social/blockRepository';
import { getRealtime } from '../../runtime/realtime';
import { AlloHttpError, forbidden, notFound, validationFailed } from '../../utils/httpErrors';
import { toConversationSummary } from './wire';
import { requireChatAcceptance, type ChatAcceptanceReads } from './chatAcceptance';
import {
  conversationParticipants,
  transcriptDecisions,
  requireMessageAccess,
  requireUnchangedParticipants,
} from './messagingPolicy';

export interface Caller {
  accessToken: string;
  instanceId: string;
  accountId: string;
  appId: string;
}

async function summariesFor(
  ids: readonly string[],
  viewerInstanceId: string,
  db: AlloDatabaseOrTransaction,
): Promise<ConversationSummary[]> {
  const [rows, members, leaves] = await Promise.all([
    listConversationsByIds(ids, db),
    listMembersForConversations(ids, db),
    listLeavesForConversations(ids, db),
  ]);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids
    .map((id) => byId.get(id))
    .filter((row): row is NonNullable<typeof row> => row !== undefined)
    .map((row) =>
      toConversationSummary(
        row,
        members.filter((member) => member.conversationId === row.id),
        leaves.filter((leaf) => leaf.conversationId === row.id),
        viewerInstanceId,
      ),
    );
}

export async function listConversations(
  caller: Caller,
  deps: { db?: AlloDatabase } = {},
): Promise<ConversationSummary[]> {
  const db = deps.db ?? getDb();
  const { summaries, evidence } = await db.transaction(
    async (tx) => {
      const ids = await listConversationIdsForAccount(caller.accountId, tx);
      return {
        summaries: await summariesFor(ids, caller.instanceId, tx),
        evidence: await transcriptParticipants(ids, tx),
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
  const decisions = await transcriptDecisions(caller, evidence);
  return summaries.filter((row) => decisions.get(row.id)?.allowed);
}

export async function getConversation(
  caller: Caller,
  conversationId: string,
  deps: { db?: AlloDatabase } = {},
): Promise<ConversationSummary> {
  const db = deps.db ?? getDb();
  const { summary, evidence } = await db.transaction(
    async (tx) => {
      const member = await findMember(conversationId, caller.accountId, tx);
      if (!member) throw notFound('Conversation not found');
      const [summary] = await summariesFor([conversationId], caller.instanceId, tx);
      if (!summary) throw notFound('Conversation not found');
      return { summary, evidence: await transcriptParticipants([conversationId], tx) };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
  const decisions = await transcriptDecisions(caller, evidence);
  if (!decisions.get(conversationId)?.allowed)
    throw forbidden('This conversation is not available.');
  return summary;
}

export interface CreateConversationResult {
  conversation: ConversationSummary;
  created: boolean;
  /** Recipients of the initial commit's deliveries, to nudge after commit. */
  nudges: string[];
}

/**
 * Create, or converge. A DM is unique on its `dm_key`; a group on its
 * `mls_group_id`. A retry of the same create by the same instance converges on
 * the existing row; a different instance's collision on `mls_group_id` is a
 * genuine `idempotency_conflict`.
 */
export async function createConversation(
  caller: Caller,
  request: CreateConversationRequest,
  deps: {
    db?: AlloDatabase;
    managed?: ManagedTeamAuthorization;
    /** The chat-settings reads (`chatAcceptance.ts`), replaced in tests. */
    acceptance?: ChatAcceptanceReads;
    /**
     * More of the same write, run in the creating transaction once the conversation exists (a private channel's row,
     * ADR 0004, 5): a throw undoes the conversation too. Not run when an existing conversation is answered.
     */
    within?: (tx: AlloTransaction, conversationId: string) => Promise<void>;
  } = {},
): Promise<CreateConversationResult> {
  const db = deps.db ?? getDb();
  if (request.memberAccountIds.includes(caller.accountId)) {
    throw validationFailed('the creator is implied and must not be listed', {
      path: ['memberAccountIds'],
    });
  }
  await requireMessageAccess(caller, `allo:create:${request.mlsGroupId}`, [
    caller.accountId,
    ...request.memberAccountIds,
    ...(request.initialCommit?.commit?.addedLeaves.map((leaf) => leaf.accountId) ?? []),
  ]);
  if (request.teamOperationId && !deps.managed)
    throw validationFailed('Managed creation requires authorization');
  if (deps.managed) {
    const { operation, capabilityHash } = deps.managed;
    if (
      request.kind !== 'group' ||
      request.teamOperationId !== operation.id ||
      operation.ownerAccountId !== caller.accountId ||
      JSON.stringify([...request.memberAccountIds, caller.accountId].sort()) !==
        JSON.stringify([...operation.targetAccountIds].sort())
    )
      throw validationFailed('Managed group must match the Homiio operation');
    const bound = await findTeamByHash(capabilityHash, db);
    if (bound) {
      const [conversation] = await summariesFor([bound.id], caller.instanceId, db);
      if (
        conversation.createdByAccountId !== caller.accountId ||
        bound.sourceReference !== operation.caseId
      )
        throw notFound('Team chat not found');
      return { conversation, created: false, nudges: [] };
    }
    if (operation.finalized) throw validationFailed('A finalized operation cannot create a group');
  }
  const dmKey =
    request.kind === 'dm' ? dmKeyFor(caller.accountId, request.memberAccountIds[0]) : null;

  const existingByGroup = await findConversationByMlsGroupId(request.mlsGroupId, db);
  if (existingByGroup) {
    if (existingByGroup.createdByInstanceId !== caller.instanceId) {
      throw new AlloHttpError(
        'idempotency_conflict',
        'This mlsGroupId belongs to another conversation',
      );
    }
    const conversation = await getConversation(caller, existingByGroup.id, { db });
    return { conversation, created: false, nudges: [] };
  }

  // A direct conversation's recipient decides whether it is made and where it lands (their chat settings, message
  // requests). One that exists already is only converged on: the setting rules new chats, never an existing one.
  let recipientInbox: MemberInbox = 'accepted';
  if (dmKey !== null) {
    const existingDm = await findConversationByDmKey(dmKey, db);
    if (existingDm) {
      return convergeDm(caller, existingDm.id, request.memberAccountIds[0], db, deps.acceptance);
    }
    recipientInbox = await requireChatAcceptance(
      caller,
      request.memberAccountIds[0],
      deps.acceptance,
    );
  }

  let nudges: string[] = [];
  let createdId: string | null = null;
  try {
    createdId = await db.transaction(async (tx) => {
      const row = await insertConversation(
        {
          kind: request.kind,
          appId: caller.appId,
          dmKey,
          mlsGroupId: request.mlsGroupId,
          createdByAccountId: caller.accountId,
          createdByInstanceId: caller.instanceId,
        },
        tx,
      );
      if (deps.managed)
        await tx.insert(managedTeams).values({
          id: row.id,
          source: deps.managed.source,
          sourceReference: deps.managed.operation.caseId,
          readCapabilityHash: deps.managed.capabilityHash,
          operationId: deps.managed.operation.id,
          frozen: true,
          targetAccountIds: deps.managed.operation.targetAccountIds,
        });
      await assertContactAllowed(tx, caller.accountId, [
        ...request.memberAccountIds,
        ...(request.initialCommit?.commit?.addedLeaves.map((leaf) => leaf.accountId) ?? []),
      ]);
      await upsertJoinedMember(
        {
          conversationId: row.id,
          accountId: caller.accountId,
          role: 'owner',
          addedByAccountId: null,
        },
        tx,
      );
      // A channel's creation names nobody else (the schema refuses it): its other admins take their seats when Oxy says
      // they operate the owner account, and followers come approved (ADR 0004, 5).
      for (const accountId of request.memberAccountIds) {
        await upsertJoinedMember(
          {
            conversationId: row.id,
            accountId,
            role: 'member',
            addedByAccountId: caller.accountId,
            inbox: request.kind === 'dm' ? recipientInbox : 'accepted',
          },
          tx,
        );
      }
      await upsertLeaf(
        {
          conversationId: row.id,
          instanceId: caller.instanceId,
          accountId: caller.accountId,
          state: 'active',
          addedEpoch: 0,
        },
        tx,
      );
      if (request.initialCommit) {
        const appended = await appendClientEvent(
          {
            conversationId: row.id,
            sender: { instanceId: caller.instanceId, accountId: caller.accountId },
            request: request.initialCommit,
          },
          tx,
        );
        nudges = appended.recipients;
      }
      if (deps.within) await deps.within(tx, row.id);
      return row.id;
    });
  } catch (error: unknown) {
    if (deps.managed && isUniqueViolation(error, 'managed_teams_capability_key')) {
      const bound = await findTeamByHash(deps.managed.capabilityHash, db);
      if (!bound) throw error;
      const [conversation] = await summariesFor([bound.id], caller.instanceId, db);
      if (conversation.createdByAccountId !== caller.accountId)
        throw notFound('Team chat not found');
      return { conversation, created: false, nudges: [] };
    }

    if (dmKey !== null && isUniqueViolation(error, 'conversations_dm_key_key')) {
      const existing = await findConversationByDmKey(dmKey, db);
      if (!existing) throw error;
      return convergeDm(caller, existing.id, request.memberAccountIds[0], db, deps.acceptance);
    }
    if (isUniqueViolation(error, 'conversations_mls_group_id_key')) {
      throw new AlloHttpError(
        'idempotency_conflict',
        'This mlsGroupId belongs to another conversation',
      );
    }
    throw error;
  }

  const [conversation] = await summariesFor([createdId], caller.instanceId, db);
  return { conversation, created: true, nudges };
}

/**
 * A DM that exists already, as the pair's one conversation (never a second). Whoever of the two left it (a request
 * deleted, a chat deleted) is a member again: the caller in their chats, the other person where their chat settings put
 * a new chat (their Requests, or refused as `not_accepted`). The caller's device then joins by external commit, which
 * its `joined` row admits.
 */
async function convergeDm(
  caller: Caller,
  conversationId: string,
  peer: string,
  db: AlloDatabase,
  acceptance: ChatAcceptanceReads | undefined,
): Promise<CreateConversationResult> {
  const members = await listMembers(conversationId, db);
  const mineLeft = members.some((m) => m.accountId === caller.accountId && m.state === 'left');
  const theirsLeft = members.some((m) => m.accountId === peer && m.state === 'left');
  if (mineLeft || theirsLeft) {
    const peerInbox = theirsLeft ? await requireChatAcceptance(caller, peer, acceptance) : null;
    await db.transaction(async (tx) => {
      if (mineLeft) await rejoinLeftMember(conversationId, caller.accountId, 'accepted', tx);
      if (peerInbox) {
        await assertContactAllowed(tx, caller.accountId, [peer]);
        await rejoinLeftMember(conversationId, peer, peerInbox, tx);
      }
    });
  }
  const [conversation] = await summariesFor([conversationId], caller.instanceId, db);
  return { conversation, created: false, nudges: [] };
}

/**
 * Server-side leave: the account's member row becomes `left`, its leaves
 * `removed` pending a commit, and a `member_left` control event tells the
 * others. Deletes nothing.
 */
export async function leaveConversation(
  caller: Caller,
  conversationId: string,
  deps: { db?: AlloDatabase } = {},
): Promise<void> {
  const db = deps.db ?? getDb();
  if (await findManagedTeam(conversationId, db))
    throw new AlloHttpError('forbidden', 'Manage this team in Homiio');

  const member = await findMember(conversationId, caller.accountId, db);
  if (!member) throw notFound('Conversation not found');
  if (member.state !== 'joined') return;

  const recipients = await db.transaction(async (tx) => {
    const conversation = await lockConversation(conversationId, tx);
    if (!conversation) throw notFound('Conversation not found');
    const leaves = await listLeaves(conversationId, tx);
    const mine = leaves.filter(
      (leaf) => leaf.accountId === caller.accountId && leaf.state !== 'removed',
    );
    for (const leaf of mine) await markLeafRemoved(conversationId, leaf.instanceId, null, tx);
    await setMemberState(conversationId, caller.accountId, 'left', tx);
    const appended = await appendControlEvent(
      {
        conversationId,
        control: { t: 'member_left', accountId: caller.accountId },
        excludeInstanceIds: mine.map((l) => l.instanceId),
      },
      tx,
    );
    return appended.recipients;
  });
  getRealtime().nudge(recipients, { conversationId });
}

/**
 * Accepts a message request: the conversation moves from the caller's Requests to their chats. Only the caller's own
 * membership changes; a conversation already accepted answers as it is.
 */
export async function acceptConversation(
  caller: Caller,
  conversationId: string,
  deps: { db?: AlloDatabase } = {},
): Promise<ConversationSummary> {
  const db = deps.db ?? getDb();
  if (!(await setMemberInbox(conversationId, caller.accountId, 'accepted', db))) {
    throw notFound('Conversation not found');
  }
  return getConversation(caller, conversationId, { db });
}

export { findConversationById };
