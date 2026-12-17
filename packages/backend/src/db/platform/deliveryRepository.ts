/**
 * `instance_deliveries` — written with the event, read as the sync stream,
 * claimed by the delivery worker.
 *
 * The claim is Mention's outbox shape (`EngagementOutboxService`): the id
 * subselect carries `FOR UPDATE SKIP LOCKED`, so N workers never hand each
 * other the same row and never wait on one another. A row stays `pending`
 * while leased — the closed status set has no `processing` — and a lease that
 * expired is due again, so a worker that died mid-batch strands nothing.
 */

import { and, asc, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import { getDb, type AlloDatabaseOrTransaction } from '../index';
import { requireTransaction } from '../moderation/transactionGuard';
import {
  instanceDeliveries,
  instanceHeldDeliveries,
  type DeliveryStatus,
} from '../schema/deliveries';
import { conversationEvents } from '../schema/events';
import { EVENT_COLUMNS, type EventReadRow } from './eventRepository';

/** How long a delivery stays in the stream unacked before `db/expiry.ts` drops it. */
export const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

export type DeliveryRow = typeof instanceDeliveries.$inferSelect;

export async function insertDeliveries(
  input: { eventId: string; conversationId: string; instanceIds: readonly string[] },
  db: AlloDatabaseOrTransaction,
): Promise<void> {
  const tx = requireTransaction(db, `insertDeliveries(${input.eventId})`);
  if (input.instanceIds.length === 0) return;
  const expiresAt = new Date(Date.now() + DELIVERY_RETENTION_MS);
  await tx
    .insert(instanceDeliveries)
    .values(
      input.instanceIds.map((instanceId) => ({
        eventId: input.eventId,
        conversationId: input.conversationId,
        instanceId,
        expiresAt,
      })),
    )
    .onConflictDoNothing({ target: [instanceDeliveries.eventId, instanceDeliveries.instanceId] });
}

export interface StreamEntry {
  deliveryId: number;
  conversationId: string;
  event: EventReadRow;
}

/** The instance's stream after `afterId`, `limit + 1` rows so the caller can say `hasMore`. */
export async function readSyncStream(
  instanceId: string,
  afterId: number,
  limit: number,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<{ entries: StreamEntry[]; hasMore: boolean }> {
  const rows = await db
    .select({ deliveryId: instanceDeliveries.id, ...EVENT_COLUMNS })
    .from(instanceDeliveries)
    .innerJoin(conversationEvents, eq(conversationEvents.id, instanceDeliveries.eventId))
    .where(and(eq(instanceDeliveries.instanceId, instanceId), gt(instanceDeliveries.id, afterId)))
    .orderBy(asc(instanceDeliveries.id))
    .limit(limit + 1);
  const entries = rows.slice(0, limit).map(({ deliveryId, ...event }) => ({
    deliveryId,
    conversationId: event.conversationId,
    event,
  }));
  return { entries, hasMore: rows.length > limit };
}

/**
 * Takes refused deliveries out of an instance's stream (`instance_held_deliveries`, see its schema): each row of
 * `deliveryIds` that is this instance's moves there with `reason`, keeping its event, order and deadline. A row already
 * gone (acked and swept, or moved by a concurrent read) is skipped. Returns how many moved.
 */
export async function holdDeliveries(
  instanceId: string,
  held: readonly { deliveryId: number; reason: string }[],
  db: AlloDatabaseOrTransaction,
): Promise<number> {
  const tx = requireTransaction(db, `holdDeliveries(${instanceId})`);
  if (held.length === 0) return 0;
  const reasons = new Map(held.map((h) => [h.deliveryId, h.reason]));
  const removed = await tx
    .delete(instanceDeliveries)
    .where(
      and(
        eq(instanceDeliveries.instanceId, instanceId),
        inArray(instanceDeliveries.id, [...reasons.keys()]),
      ),
    )
    .returning({
      id: instanceDeliveries.id,
      eventId: instanceDeliveries.eventId,
      conversationId: instanceDeliveries.conversationId,
      expiresAt: instanceDeliveries.expiresAt,
    });
  if (removed.length === 0) return 0;
  await tx
    .insert(instanceHeldDeliveries)
    .values(
      removed.map((row) => ({
        id: uuidv7(),
        eventId: row.eventId,
        conversationId: row.conversationId,
        instanceId,
        originalDeliveryId: row.id,
        reason: reasons.get(row.id) ?? 'unavailable',
        expiresAt: row.expiresAt,
      })),
    )
    .onConflictDoNothing({
      target: [instanceHeldDeliveries.eventId, instanceHeldDeliveries.instanceId],
    });
  return removed.length;
}

/** The conversations an instance has held deliveries in (at most `limit`), oldest hold first. */
export async function heldConversations(
  instanceId: string,
  limit: number,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<string[]> {
  const rows = await db
    .select({
      conversationId: instanceHeldDeliveries.conversationId,
      first: sql<number>`min(${instanceHeldDeliveries.originalDeliveryId})`,
    })
    .from(instanceHeldDeliveries)
    .where(eq(instanceHeldDeliveries.instanceId, instanceId))
    .groupBy(instanceHeldDeliveries.conversationId)
    .orderBy(sql`min(${instanceHeldDeliveries.originalDeliveryId})`)
    .limit(limit);
  return rows.map((row) => row.conversationId);
}

/** Which of `conversationIds` this instance still has held deliveries in: what follows them there must wait behind them. */
export async function conversationsWithHeld(
  instanceId: string,
  conversationIds: readonly string[],
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<Set<string>> {
  if (conversationIds.length === 0) return new Set();
  const rows = await db
    .selectDistinct({ conversationId: instanceHeldDeliveries.conversationId })
    .from(instanceHeldDeliveries)
    .where(
      and(
        eq(instanceHeldDeliveries.instanceId, instanceId),
        inArray(instanceHeldDeliveries.conversationId, [...conversationIds]),
      ),
    );
  return new Set(rows.map((row) => row.conversationId));
}

/**
 * Puts an instance's held deliveries in `conversationIds` back into its stream, as NEW `instance_deliveries` rows: a new
 * `id`, past `afterId` (the cursor the client reads from), so each is delivered once. A conversation's order is kept
 * whole: what entered its stream after the hold and is still unread (past `afterId`) is moved behind the released rows
 * too, so a message sent while the conversation was held never overtakes one held before it (MLS reads a conversation
 * in order). Each row keeps its deadline. Returns how many held rows went back.
 */
export async function releaseHeldDeliveries(
  instanceId: string,
  conversationIds: readonly string[],
  afterId: number,
  db: AlloDatabaseOrTransaction,
): Promise<number> {
  const tx = requireTransaction(db, `releaseHeldDeliveries(${instanceId})`);
  if (conversationIds.length === 0) return 0;
  const held = await tx
    .delete(instanceHeldDeliveries)
    .where(
      and(
        eq(instanceHeldDeliveries.instanceId, instanceId),
        inArray(instanceHeldDeliveries.conversationId, [...conversationIds]),
      ),
    )
    .returning({
      eventId: instanceHeldDeliveries.eventId,
      conversationId: instanceHeldDeliveries.conversationId,
      order: instanceHeldDeliveries.originalDeliveryId,
      expiresAt: instanceHeldDeliveries.expiresAt,
    });
  if (held.length === 0) return 0;
  const released = new Set(held.map((row) => row.conversationId));
  const unread = await tx
    .delete(instanceDeliveries)
    .where(
      and(
        eq(instanceDeliveries.instanceId, instanceId),
        inArray(instanceDeliveries.conversationId, [...released]),
        gt(instanceDeliveries.id, afterId),
      ),
    )
    .returning({
      eventId: instanceDeliveries.eventId,
      conversationId: instanceDeliveries.conversationId,
      order: instanceDeliveries.id,
      expiresAt: instanceDeliveries.expiresAt,
    });
  const rows = [...held, ...unread].sort((a, b) => a.order - b.order);
  // One row at a time, in order: a multi-row insert does not promise its bigserial ids follow the VALUES order.
  for (const row of rows) {
    await tx
      .insert(instanceDeliveries)
      .values({
        eventId: row.eventId,
        conversationId: row.conversationId,
        instanceId,
        expiresAt: row.expiresAt,
      })
      .onConflictDoNothing({ target: [instanceDeliveries.eventId, instanceDeliveries.instanceId] });
  }
  return held.length;
}

/** Everything up to and including `upToId` for this instance becomes `acked`. Returns how many changed. */
export async function ackDeliveries(
  instanceId: string,
  upToId: number,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<number> {
  const rows = await db
    .update(instanceDeliveries)
    .set({ status: 'acked', ackedAt: new Date(), leaseOwner: null, leaseUntil: null })
    .where(
      and(
        eq(instanceDeliveries.instanceId, instanceId),
        lte(instanceDeliveries.id, upToId),
        sql`${instanceDeliveries.status} <> 'acked'`,
      ),
    )
    .returning({ id: instanceDeliveries.id });
  return rows.length;
}

/**
 * Claim up to `limit` due deliveries under a lease. Due: `pending`, available,
 * and not leased by a live worker. Ordered by id so the oldest goes first.
 */
export async function claimDueDeliveries(
  options: { leaseOwner: string; leaseMs: number; limit: number; now?: Date },
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<DeliveryRow[]> {
  const now = options.now ?? new Date();
  const due = db
    .select({ id: instanceDeliveries.id })
    .from(instanceDeliveries)
    .where(
      and(
        eq(instanceDeliveries.status, 'pending'),
        lte(instanceDeliveries.availableAt, now),
        or(isNull(instanceDeliveries.leaseUntil), lte(instanceDeliveries.leaseUntil, now)),
      ),
    )
    .orderBy(asc(instanceDeliveries.id))
    .limit(options.limit)
    .for('update', { skipLocked: true });

  return db
    .update(instanceDeliveries)
    .set({
      leaseOwner: options.leaseOwner,
      leaseUntil: new Date(now.getTime() + options.leaseMs),
      attempts: sql`${instanceDeliveries.attempts} + 1`,
      lastError: null,
    })
    .where(inArray(instanceDeliveries.id, due))
    .returning();
}

/** Owner-checked transition out of `pending`. True iff this worker still held the lease. */
export async function settleDelivery(
  id: number,
  leaseOwner: string,
  status: Extract<DeliveryStatus, 'notified' | 'dead'>,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<boolean> {
  const rows = await db
    .update(instanceDeliveries)
    .set({
      status,
      notifiedAt: status === 'notified' ? new Date() : undefined,
      leaseOwner: null,
      leaseUntil: null,
    })
    .where(
      and(
        eq(instanceDeliveries.id, id),
        eq(instanceDeliveries.status, 'pending'),
        eq(instanceDeliveries.leaseOwner, leaseOwner),
        gt(instanceDeliveries.leaseUntil, new Date()),
      ),
    )
    .returning({ id: instanceDeliveries.id });
  return rows.length === 1;
}

/** Owner-checked retry: release the lease and schedule the next attempt. */
export async function deferDelivery(
  id: number,
  leaseOwner: string,
  input: { availableAt: Date; error: string },
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<boolean> {
  const rows = await db
    .update(instanceDeliveries)
    .set({
      availableAt: input.availableAt,
      lastError: input.error.slice(0, 2_000),
      leaseOwner: null,
      leaseUntil: null,
    })
    .where(
      and(
        eq(instanceDeliveries.id, id),
        eq(instanceDeliveries.status, 'pending'),
        eq(instanceDeliveries.leaseOwner, leaseOwner),
      ),
    )
    .returning({ id: instanceDeliveries.id });
  return rows.length === 1;
}

export async function findDeliveryById(
  id: number,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<DeliveryRow | null> {
  const [row] = await db
    .select()
    .from(instanceDeliveries)
    .where(eq(instanceDeliveries.id, id))
    .limit(1);
  return row ?? null;
}

export async function listDeliveriesForEvent(
  eventId: string,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<DeliveryRow[]> {
  return db
    .select()
    .from(instanceDeliveries)
    .where(eq(instanceDeliveries.eventId, eventId))
    .orderBy(asc(instanceDeliveries.id));
}
