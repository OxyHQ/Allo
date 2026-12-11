/**
 * The device directory's changes (ADR 0003, 3.2): one row per device added to or removed from an account, in the
 * order they happened, waiting to be published in a Key Transparency epoch. The auditable directory (`akd`) reads
 * them in order and sets `published_epoch` once the change is in a signed root; until then a client sees the device
 * in the listing but cannot yet verify it, and refuses to trust it. Append-only: a row is never updated except to
 * record its epoch, and never deleted (the history proof of an account is built from them).
 *
 * `account_id` is an Oxy account id and `instance_id` a device, kept even after the instance is gone (no foreign
 * key): the directory remembers every device an account ever had.
 */
import { index, integer, pgTable, text } from 'drizzle-orm/pg-core';
import { createdAt } from '@oxy.so/db';
import { checkOneOf } from './columns';

export const DEVICE_DIRECTORY_ACTIONS = ['added', 'revoked'] as const;
export type DeviceDirectoryAction = (typeof DEVICE_DIRECTORY_ACTIONS)[number];

export const deviceDirectoryUpdates = pgTable(
  'device_directory_updates',
  {
    id: text().primaryKey(),
    accountId: text().notNull(),
    instanceId: text().notNull(),
    action: text({ enum: DEVICE_DIRECTORY_ACTIONS }).notNull(),
    applicationId: text().notNull(),
    platform: text().notNull(),
    signingPublicKey: text().notNull(),
    transferPublicKey: text().notNull(),
    /** The Key Transparency epoch that published this change; null while it waits. */
    publishedEpoch: integer(),
    createdAt: createdAt(),
  },
  (t) => [
    index('device_directory_updates_account_id_created_at_idx').on(t.accountId, t.createdAt),
    index('device_directory_updates_published_epoch_idx').on(t.publishedEpoch),
    checkOneOf('device_directory_updates_action_check', t.action, DEVICE_DIRECTORY_ACTIONS),
  ],
);

/**
 * The published epochs of the Key Transparency directory: each epoch's root hash and Allo's log signature over it
 * (`allo-kt`'s `epoch_message`). `epoch` is the directory's own counter (1, 2, 3…), the natural key: the directory
 * rebuilds itself at start by publishing every epoch again in this order and checks each root hash against this table.
 * Never updated, never deleted.
 */
export const ktEpochs = pgTable('kt_epochs', {
  epoch: integer().primaryKey(),
  rootHash: text().notNull(),
  signature: text().notNull(),
  createdAt: createdAt(),
});
