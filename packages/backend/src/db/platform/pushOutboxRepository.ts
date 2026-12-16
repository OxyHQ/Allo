/**
 * `push_outbox` — channel post push, written with the post and claimed by the delivery worker (`schema/pushOutbox.ts`).
 *
 * The claim is `instance_deliveries`' shape: the id subselect carries `FOR UPDATE SKIP LOCKED`, a row stays `pending`
 * while leased, and an expired lease is due again, so a worker that died mid-batch strands nothing. Every transition out
 * of a lease is owner-checked.
 */

import { and, asc, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import { getDb, type AlloDatabaseOrTransaction } from '../index';
import { requireTransaction } from '../moderation/transactionGuard';
import type { ChannelPostRow, ChannelRow } from '../channels/channelRepository';
import { channelFollows, channelPosts, channels } from '../schema/channels';
import { pushOutbox, type PushOutboxStatus } from '../schema/pushOutbox';

/** How long a push may wait before `db/expiry.ts` drops it: a week-old "new post" is noise. */
export const PUSH_OUTBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

export type PushOutboxRow = typeof pushOutbox.$inferSelect;

/** The fan-out row of a new post, in the transaction that writes the post. A retried write adds nothing. */
export async function insertPostFanout(
  postId: string,
  db: AlloDatabaseOrTransaction,
): Promise<void> {
  const tx = requireTransaction(db, `insertPostFanout(${postId})`);
  await tx
    .insert(pushOutbox)
    .values({
      id: uuidv7(),
      postId,
      instanceId: null,
      expiresAt: new Date(Date.now() + PUSH_OUTBOX_RETENTION_MS),
    })
    .onConflictDoNothing();
}

/** Claim up to `limit` due rows under a lease, oldest first. */
export async function claimDuePushes(
  options: { leaseOwner: string; leaseMs: number; limit: number; now?: Date },
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<PushOutboxRow[]> {
  const now = options.now ?? new Date();
  const due = db
    .select({ id: pushOutbox.id })
    .from(pushOutbox)
    .where(
      and(
        eq(pushOutbox.status, 'pending'),
        lte(pushOutbox.availableAt, now),
        or(isNull(pushOutbox.leaseUntil), lte(pushOutbox.leaseUntil, now)),
      ),
    )
    .orderBy(asc(pushOutbox.availableAt), asc(pushOutbox.id))
    .limit(options.limit)
    .for('update', { skipLocked: true });

  return db
    .update(pushOutbox)
    .set({
      leaseOwner: options.leaseOwner,
      leaseUntil: new Date(now.getTime() + options.leaseMs),
      attempts: sql`${pushOutbox.attempts} + 1`,
      lastError: null,
    })
    .where(inArray(pushOutbox.id, due))
    .returning();
}

/** The posts the claimed rows push, each with its channel, by post id. */
export async function findPostsWithChannels(
  postIds: readonly string[],
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<Map<string, { post: ChannelPostRow; channel: ChannelRow }>> {
  if (postIds.length === 0) return new Map();
  const rows = await db
    .select({ post: channelPosts, channel: channels })
    .from(channelPosts)
    .innerJoin(channels, eq(channels.id, channelPosts.channelId))
    .where(inArray(channelPosts.id, [...postIds]));
  return new Map(rows.map((row) => [row.post.id, row]));
}

/** The next page of a channel's followers who take its pushes, after `after` (an account id), in account order. */
export async function listUnmutedFollowersPage(
  channelId: string,
  after: string | null,
  limit: number,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<string[]> {
  const rows = await db
    .select({ accountId: channelFollows.accountId })
    .from(channelFollows)
    .where(
      and(
        eq(channelFollows.channelId, channelId),
        eq(channelFollows.state, 'following'),
        eq(channelFollows.muted, false),
        after === null ? undefined : gt(channelFollows.accountId, after),
      ),
    )
    .orderBy(asc(channelFollows.accountId))
    .limit(limit);
  return rows.map((row) => row.accountId);
}

/**
 * One page of a fan-out, in one transaction: the device rows for the page, and the cursor moved past it (or the fan-out
 * `done` when `last` is null). False, writing nothing, when this worker no longer holds the lease.
 */
export async function expandFanoutPage(
  input: {
    fanout: PushOutboxRow;
    leaseOwner: string;
    instanceIds: readonly string[];
    /** The last follower account of the page; null when the page was the last one. */
    last: string | null;
  },
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<boolean> {
  const { fanout, leaseOwner, instanceIds, last } = input;
  return db.transaction(async (tx) => {
    const moved = await tx
      .update(pushOutbox)
      .set(
        last === null
          ? { status: 'done', doneAt: new Date(), leaseOwner: null, leaseUntil: null }
          : // Due again at once for the next page, with its attempts back to zero: a long fan-out is not a failing one.
            {
              cursor: last,
              attempts: 0,
              availableAt: new Date(),
              leaseOwner: null,
              leaseUntil: null,
            },
      )
      .where(
        and(
          eq(pushOutbox.id, fanout.id),
          eq(pushOutbox.status, 'pending'),
          eq(pushOutbox.leaseOwner, leaseOwner),
        ),
      )
      .returning({ id: pushOutbox.id });
    if (moved.length !== 1) return false;
    if (instanceIds.length > 0) {
      await tx
        .insert(pushOutbox)
        .values(
          instanceIds.map((instanceId) => ({
            id: uuidv7(),
            postId: fanout.postId,
            instanceId,
            expiresAt: fanout.expiresAt,
          })),
        )
        .onConflictDoNothing();
    }
    return true;
  });
}

/** Owner-checked transition out of `pending`. True iff this worker still held the lease. */
export async function settlePush(
  id: string,
  leaseOwner: string,
  status: Exclude<PushOutboxStatus, 'pending'>,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<boolean> {
  const rows = await db
    .update(pushOutbox)
    .set({
      status,
      doneAt: status === 'done' ? new Date() : undefined,
      leaseOwner: null,
      leaseUntil: null,
    })
    .where(
      and(
        eq(pushOutbox.id, id),
        eq(pushOutbox.status, 'pending'),
        eq(pushOutbox.leaseOwner, leaseOwner),
      ),
    )
    .returning({ id: pushOutbox.id });
  return rows.length === 1;
}

/** Owner-checked retry: release the lease and schedule the next attempt. */
export async function deferPush(
  id: string,
  leaseOwner: string,
  input: { availableAt: Date; error: string },
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<boolean> {
  const rows = await db
    .update(pushOutbox)
    .set({
      availableAt: input.availableAt,
      lastError: input.error.slice(0, 2_000),
      leaseOwner: null,
      leaseUntil: null,
    })
    .where(
      and(
        eq(pushOutbox.id, id),
        eq(pushOutbox.status, 'pending'),
        eq(pushOutbox.leaseOwner, leaseOwner),
      ),
    )
    .returning({ id: pushOutbox.id });
  return rows.length === 1;
}

/** A post's rows, fan-out first (tests and support). */
export async function listPushesForPost(
  postId: string,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<PushOutboxRow[]> {
  return db
    .select()
    .from(pushOutbox)
    .where(eq(pushOutbox.postId, postId))
    .orderBy(sql`${pushOutbox.instanceId} is not null`, asc(pushOutbox.id));
}
