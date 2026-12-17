import { transcriptParticipants } from '../../db/platform/transcriptPolicyRepository';
/**
 * Event submission and reads (`docs/platform/api-v1.md`, Events and Sync).
 *
 * The transaction is `appendClientEvent`'s; this layer opens it, and once it
 * has COMMITTED nudges the recipients over the socket. The nudge is the fast
 * path and may be lost; the delivery rows the transaction wrote are the durable
 * one, and the delivery worker walks them.
 */

import {
  decodeCursor,
  encodeCursor,
  INITIAL_CURSOR,
  type ConversationEvent,
  type SubmitEventRequest,
  type SubmitEventResponse,
  type SyncResponse,
} from '@allo/shared-types';
import { getDb, type AlloDatabase } from '../../db';
import { findMember, lockConversation } from '../../db/platform/conversationRepository';
import {
  ackDeliveries,
  conversationsWithHeld,
  heldConversations,
  holdDeliveries,
  readSyncStream,
  releaseHeldDeliveries,
} from '../../db/platform/deliveryRepository';
import { appendClientEvent, listEvents } from '../../db/platform/eventRepository';
import { getRealtime } from '../../runtime/realtime';
import { forbidden, notFound, validationFailed } from '../../utils/httpErrors';
import { toConversationEvent } from './wire';
import type { Caller } from './conversationService';
import {
  conversationParticipants,
  transcriptDecisions,
  requireMessageAccess,
  requireUnchangedParticipants,
} from './messagingPolicy';

export async function submitEvent(
  caller: Caller,
  conversationId: string,
  request: SubmitEventRequest,
  deps: { db?: AlloDatabase } = {},
): Promise<SubmitEventResponse> {
  const db = deps.db ?? getDb();
  const participants =
    (await conversationParticipants([conversationId], db)).get(conversationId) ?? [];
  await requireMessageAccess(caller, conversationId, [
    ...participants,
    ...(request.commit?.addedLeaves.map((leaf) => leaf.accountId) ?? []),
  ]);
  const appended = await db.transaction(async (tx) => {
    if (!(await lockConversation(conversationId, tx))) throw notFound('Conversation not found');
    await requireUnchangedParticipants(conversationId, participants, tx);
    return appendClientEvent(
      {
        conversationId,
        sender: { instanceId: caller.instanceId, accountId: caller.accountId },
        request,
      },
      tx,
    );
  });
  if (appended.recipients.length > 0) getRealtime().nudge(appended.recipients, { conversationId });
  return {
    event: {
      id: appended.event.id,
      seq: appended.event.seq,
      createdAt: appended.event.createdAt.toISOString(),
    },
  };
}

export async function listConversationEvents(
  caller: Caller,
  conversationId: string,
  query: { after: number; limit: number },
  deps: { db?: AlloDatabase } = {},
): Promise<{ events: ConversationEvent[]; hasMore: boolean }> {
  const db = deps.db ?? getDb();
  const { participants, page } = await db.transaction(
    async (tx) => {
      // Only a joined member reads the log: an account that left or was removed
      // (a private channel's follower who unfollowed) reads nothing more.
      const member = await findMember(conversationId, caller.accountId, tx);
      if (member?.state !== 'joined') throw notFound('Conversation not found');
      const participants = await transcriptParticipants([conversationId], tx);
      const page = await listEvents(
        conversationId,
        query.after,
        query.limit,
        tx,
        caller.instanceId,
      );
      return { participants, page };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
  const decisions = await transcriptDecisions(caller, participants);
  if (!decisions.get(conversationId)?.allowed)
    throw forbidden('This conversation is not available.');
  return { events: page.events.map(toConversationEvent), hasMore: page.hasMore };
}

/** A cursor is an opaque base64url integer; anything else is a 400, not a 500. */
function positionOf(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  try {
    const n = decodeCursor(cursor);
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('cursor out of range');
    return Number(n);
  } catch {
    throw validationFailed('malformed cursor', { path: ['cursor'] });
  }
}

/** The most conversations one sync asks the policy about again for held deliveries. */
const RELEASE_CONVERSATIONS = 50;

/**
 * Puts back into this instance's stream what the policy held and now allows (`instance_held_deliveries`). A release
 * enters the stream as new rows, after the cursor the client holds, so nothing is skipped and nothing is read twice.
 */
async function releaseAllowed(caller: Caller, afterId: number, db: AlloDatabase): Promise<void> {
  const conversations = await heldConversations(caller.instanceId, RELEASE_CONVERSATIONS, db);
  if (conversations.length === 0) return;
  const participants = await transcriptParticipants(conversations, db);
  const decisions = await transcriptDecisions(caller, participants);
  const allowed = conversations.filter((id) => decisions.get(id)?.allowed);
  if (allowed.length === 0) return;
  await db.transaction((tx) => releaseHeldDeliveries(caller.instanceId, allowed, afterId, tx));
}

/**
 * The instance's stream after `cursor`. Every delivery the cursor passes is either returned or HELD: one the policy
 * refuses (`transcriptDecisions`, for a supervised account) leaves the stream for `instance_held_deliveries` before the
 * answer names a cursor past it, and comes back as a new delivery when the policy allows it (`releaseAllowed`, on each
 * sync). So the client follows `nextCursor` and acks it without losing a message, and one held conversation never stalls
 * the others.
 */
export async function readSync(
  caller: Caller,
  query: { cursor?: string; limit: number },
  deps: { db?: AlloDatabase } = {},
): Promise<SyncResponse> {
  const db = deps.db ?? getDb();
  const after = positionOf(query.cursor);
  await releaseAllowed(caller, after, db);
  const { page, participants, stillHeld } = await db.transaction(
    async (tx) => {
      const page = await readSyncStream(caller.instanceId, after, query.limit, tx);
      const conversations = [...new Set(page.entries.map((entry) => entry.conversationId))];
      const participants = await transcriptParticipants(conversations, tx);
      // A conversation with deliveries still held (not released above) holds what follows them too: its order is whole.
      const stillHeld = await conversationsWithHeld(caller.instanceId, conversations, tx);
      return { page, participants, stillHeld };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
  const decisions = await transcriptDecisions(caller, participants);
  const passes = (conversationId: string) =>
    !stillHeld.has(conversationId) && decisions.get(conversationId)?.allowed === true;
  const refused = page.entries.filter((entry) => !passes(entry.conversationId));
  if (refused.length > 0) {
    await db.transaction((tx) =>
      holdDeliveries(
        caller.instanceId,
        refused.map((entry) => ({
          deliveryId: entry.deliveryId,
          reason: stillHeld.has(entry.conversationId)
            ? 'behind_held'
            : (decisions.get(entry.conversationId)?.reason ?? 'unavailable'),
        })),
        tx,
      ),
    );
  }
  const deliveries = page.entries
    .filter((entry) => passes(entry.conversationId))
    .map((entry) => ({
      cursor: encodeCursor(entry.deliveryId),
      conversationId: entry.conversationId,
      event: toConversationEvent(entry.event),
    }));
  const last = page.entries[page.entries.length - 1];
  return {
    deliveries,
    nextCursor: last ? encodeCursor(last.deliveryId) : (query.cursor ?? INITIAL_CURSOR),
    hasMore: page.hasMore,
  };
}

export async function ackSync(
  caller: Caller,
  cursor: string,
  deps: { db?: AlloDatabase } = {},
): Promise<void> {
  await ackDeliveries(caller.instanceId, positionOf(cursor), deps.db ?? getDb());
}
