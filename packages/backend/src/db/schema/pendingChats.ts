/**
 * Chats waiting for their recipient's first device (ADR 0003, deferred delivery): a person wrote to someone who has no
 * chat device yet. The message itself stays on the sender's devices, sealed with their state, and is never here: this
 * row says only who waits for whom, so the recipient can be told and the sender's devices can deliver the moment the
 * recipient's first device is in the log. One open row per sender and recipient; `delivered_at` closes it once a
 * sender's device delivered (a new request after that opens a new row).
 *
 * Both ids are Oxy account ids, a foreign service's keys: no foreign key (see CONVENTIONS.md).
 */
import { sql } from 'drizzle-orm';
import { index, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import { createdAt, timestamptz } from '@oxy.so/db';

export const pendingChatRequests = pgTable(
  'pending_chat_requests',
  {
    id: text().primaryKey(),
    senderAccountId: text().notNull(),
    recipientAccountId: text().notNull(),
    createdAt: createdAt(),
    deliveredAt: timestamptz(),
  },
  (t) => [
    uniqueIndex('pending_chat_requests_open_pair_idx')
      .on(t.senderAccountId, t.recipientAccountId)
      .where(sql`${t.deliveredAt} is null`),
    index('pending_chat_requests_open_recipient_idx')
      .on(t.recipientAccountId)
      .where(sql`${t.deliveredAt} is null`),
  ],
);
