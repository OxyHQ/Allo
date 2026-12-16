/**
 * `push_outbox` — the durable outbox of channel post push (ADR 0004 §3).
 *
 * A chat's push already rides a durable outbox: `instance_deliveries`, written with the event and claimed by the
 * delivery worker. A standard channel's post is not an event (it is a public feed row, not an MLS message), so its push
 * had none: it went out from the publishing request's memory, and a deploy or a crash between the write and the send
 * lost it. This table is that outbox, claimed by the same worker with the same lease, backoff and dead letter.
 *
 * Two kinds of row, one table:
 *
 * - The **fan-out** row (`instance_id` null), written in the publish transaction: "push this post to its followers".
 *   The worker expands it a page of followers at a time (`cursor` is the last follower account it expanded), writing
 *   the device rows and moving the cursor in one transaction, so a crash never expands a page twice or skips one.
 * - A **device** row (`instance_id` set): one push to one device, retried on its own (a transient failure backs off,
 *   a rejected token is cleared, a revoked device is dropped), never repeated to a device that took it.
 *
 * One row per (post, device) and one fan-out row per post: the unique constraint treats the fan-out's null
 * `instance_id` as a value (`NULLS NOT DISTINCT`).
 *
 * `expires_at` is set at insert to 7 days out and swept by `db/expiry.ts`: a push a week late is noise.
 */

import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, text, unique } from 'drizzle-orm/pg-core';
import { createdAt, timestamptz } from '@oxy.so/db';
import { channelPosts } from './channels';
import { checkOneOf } from './columns';
import { clientInstances } from './instances';

export const PUSH_OUTBOX_STATUSES = ['pending', 'done', 'dead'] as const;
export type PushOutboxStatus = (typeof PUSH_OUTBOX_STATUSES)[number];

export const pushOutbox = pgTable(
  'push_outbox',
  {
    id: text().primaryKey(),
    postId: text()
      .notNull()
      .references(() => channelPosts.id, { onDelete: 'cascade' }),
    /** Null on the fan-out row; the device a device row pushes to. */
    instanceId: text().references(() => clientInstances.id, { onDelete: 'cascade' }),
    /** The fan-out row's progress: the last follower account it expanded (keyset), null before the first page. */
    cursor: text(),
    status: text({ enum: PUSH_OUTBOX_STATUSES }).notNull().default('pending'),
    attempts: integer().notNull().default(0),
    availableAt: timestamptz().notNull().defaultNow(),
    leaseOwner: text(),
    leaseUntil: timestamptz(),
    lastError: text(),
    doneAt: timestamptz(),
    expiresAt: timestamptz().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('push_outbox_post_id_instance_id_key').on(t.postId, t.instanceId).nullsNotDistinct(),
    /** Due work for the worker. */
    index('push_outbox_status_available_at_id_idx').on(t.status, t.availableAt, t.id),
    /** The expiry sweep's leading btree. */
    index('push_outbox_expires_at_idx').on(t.expiresAt),
    checkOneOf('push_outbox_status_check', t.status, PUSH_OUTBOX_STATUSES),
    check('push_outbox_attempts_check', sql`${t.attempts} >= 0`),
  ],
);
