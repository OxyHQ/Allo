/**
 * Channels (ADR 0004): one Oxy account publishes, people follow and react.
 *
 * Four tables. `channels` is the directory entry of both kinds; a private
 * channel's posts are events of its `channel` conversation and never land in
 * `channel_posts`, which holds only standard (public) posts in the clear.
 *
 * Who may publish is NOT stored: the admins are the owner account's operators
 * as Oxy answers them at each request (`services/channels/channelAuthority.ts`).
 * `written_by_account_id` records which operator wrote a post, for audit; it is
 * never sent to readers (the channel is the author).
 *
 * A deleted post keeps its row with its text and media cleared, so its public
 * URL answers 410 rather than a recycled id.
 */

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { createdAt, timestamptz, updatedAt } from '@oxy.so/db';
import {
  CHANNEL_FOLLOW_STATES,
  CHANNEL_KINDS,
  CHANNEL_POST_STATES,
  CHANNEL_STATES,
  type ChannelMedia,
} from '@allo/shared-types';
import { checkOneOf } from './columns';

export const channels = pgTable(
  'channels',
  {
    id: text().primaryKey(),
    /** The Oxy account that publishes (personal, organization, or a channel account). */
    ownerAccountId: text().notNull(),
    handle: text().notNull(),
    name: text().notNull(),
    description: text().notNull().default(''),
    avatarUrl: text(),
    kind: text({ enum: CHANNEL_KINDS }).notNull(),
    state: text({ enum: CHANNEL_STATES }).notNull().default('live'),
    /** A private channel's MLS conversation (kind `channel`); null for a standard one. */
    conversationId: text(),
    /** `following` rows, kept in the transaction that adds or removes one. */
    followerCount: integer().notNull().default(0),
    lastPostAt: timestamptz(),
    createdByAccountId: text().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('channels_handle_key').on(t.handle),
    uniqueIndex('channels_conversation_id_key').on(t.conversationId),
    index('channels_owner_account_id_idx').on(t.ownerAccountId),
    // Discover: live standard channels by followers.
    index('channels_discover_idx').on(t.kind, t.state, t.followerCount),
    checkOneOf('channels_kind_check', t.kind, CHANNEL_KINDS),
    checkOneOf('channels_state_check', t.state, CHANNEL_STATES),
    check('channels_handle_check', sql`${t.handle} ~ '^[a-z0-9_]{3,32}$'`),
    check(
      'channels_conversation_check',
      sql`(${t.kind} = 'private') = (${t.conversationId} is not null)`,
    ),
    check('channels_follower_count_check', sql`${t.followerCount} >= 0`),
  ],
);

export const channelFollows = pgTable(
  'channel_follows',
  {
    id: text().primaryKey(),
    channelId: text()
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    accountId: text().notNull(),
    state: text({ enum: CHANNEL_FOLLOW_STATES }).notNull(),
    muted: boolean().notNull().default(false),
    /** When the follower last opened the channel: its posts after it are unread in their chats. Starts at the follow. */
    lastReadAt: timestamptz().notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('channel_follows_channel_id_account_id_key').on(t.channelId, t.accountId),
    index('channel_follows_account_id_idx').on(t.accountId),
    index('channel_follows_channel_id_state_idx').on(t.channelId, t.state, t.createdAt),
    checkOneOf('channel_follows_state_check', t.state, CHANNEL_FOLLOW_STATES),
  ],
);

export const channelPosts = pgTable(
  'channel_posts',
  {
    id: text().primaryKey(),
    channelId: text()
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    writtenByAccountId: text().notNull(),
    text: text().notNull().default(''),
    media: jsonb().$type<ChannelMedia[]>().notNull().default([]),
    state: text({ enum: CHANNEL_POST_STATES }).notNull().default('live'),
    publishedAt: timestamptz().notNull(),
    editedAt: timestamptz(),
    /** The client's idempotency key or an import's source (`mention:<postId>`), unique per channel. */
    sourceRef: text(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('channel_posts_channel_id_source_ref_key').on(t.channelId, t.sourceRef),
    // The feed: newest first, with the id as the tiebreak of the cursor.
    index('channel_posts_channel_id_published_at_idx').on(t.channelId, t.publishedAt, t.id),
    checkOneOf('channel_posts_state_check', t.state, CHANNEL_POST_STATES),
  ],
);

export const channelPostReactions = pgTable(
  'channel_post_reactions',
  {
    id: text().primaryKey(),
    postId: text()
      .notNull()
      .references(() => channelPosts.id, { onDelete: 'cascade' }),
    accountId: text().notNull(),
    emoji: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    // One reaction per person per post; a new one replaces it.
    uniqueIndex('channel_post_reactions_post_id_account_id_key').on(t.postId, t.accountId),
    index('channel_post_reactions_post_id_emoji_idx').on(t.postId, t.emoji),
  ],
);
