/**
 * `channels`, `channel_follows`, `channel_posts`, `channel_post_reactions` —
 * SQL only (ADR 0004). Who may do what is decided in
 * `services/channels/channelService.ts`; nothing here asks Oxy.
 *
 * Pages are keyset pages: a cursor is base64url of the sort key and the id,
 * never an offset, so a post published while somebody scrolls neither repeats
 * nor hides a row.
 */

import { and, desc, eq, ilike, inArray, lt, or, sql } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import type { ChannelFollowState, ChannelKind, ChannelMedia } from '@allo/shared-types';
import type { AlloDatabaseOrTransaction } from '../index';
import { channelFollows, channelPostReactions, channelPosts, channels } from '../schema/channels';

export type ChannelRow = typeof channels.$inferSelect;
export type ChannelPostRow = typeof channelPosts.$inferSelect;
export type ChannelFollowRow = typeof channelFollows.$inferSelect;

/** A keyset position: the sort value as text and the row's id. */
export interface KeysetCursor {
  key: string;
  id: string;
}

export function encodeCursor(cursor: KeysetCursor): string {
  return Buffer.from(`${cursor.key}|${cursor.id}`, 'utf8').toString('base64url');
}

/** `null` for a cursor that is not one of ours (the caller answers 400). */
export function decodeCursor(raw: string): KeysetCursor | null {
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  const at = text.lastIndexOf('|');
  if (at <= 0 || at === text.length - 1) return null;
  return { key: text.slice(0, at), id: text.slice(at + 1) };
}

// ── channels ────────────────────────────────────────────────────────────────

export interface InsertChannelInput {
  ownerAccountId: string;
  handle: string;
  name: string;
  description: string;
  avatarUrl: string | null;
  kind: ChannelKind;
  conversationId: string | null;
  createdByAccountId: string;
}

/** `null` when the handle (or the conversation) is already a channel's. */
export async function insertChannel(
  input: InsertChannelInput,
  db: AlloDatabaseOrTransaction,
): Promise<ChannelRow | null> {
  const [row] = await db
    .insert(channels)
    .values({ id: uuidv7(), ...input })
    .onConflictDoNothing()
    .returning();
  return row ?? null;
}

export async function findChannelById(
  id: string,
  db: AlloDatabaseOrTransaction,
): Promise<ChannelRow | null> {
  const [row] = await db.select().from(channels).where(eq(channels.id, id)).limit(1);
  return row ?? null;
}

export async function findChannelByHandle(
  handle: string,
  db: AlloDatabaseOrTransaction,
): Promise<ChannelRow | null> {
  const [row] = await db.select().from(channels).where(eq(channels.handle, handle)).limit(1);
  return row ?? null;
}

/** The private channel whose MLS conversation is `conversationId`, if any. */
export async function findChannelByConversationId(
  conversationId: string,
  db: AlloDatabaseOrTransaction,
): Promise<ChannelRow | null> {
  const [row] = await db
    .select()
    .from(channels)
    .where(eq(channels.conversationId, conversationId))
    .limit(1);
  return row ?? null;
}

export async function lockChannel(
  id: string,
  db: AlloDatabaseOrTransaction,
): Promise<ChannelRow | null> {
  const [row] = await db.select().from(channels).where(eq(channels.id, id)).for('update').limit(1);
  return row ?? null;
}

export async function updateChannel(
  id: string,
  patch: Partial<Pick<ChannelRow, 'name' | 'description' | 'avatarUrl' | 'state'>>,
  db: AlloDatabaseOrTransaction,
): Promise<ChannelRow | null> {
  const [row] = await db
    .update(channels)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(channels.id, id))
    .returning();
  return row ?? null;
}

export async function listChannelsByOwners(
  ownerAccountIds: readonly string[],
  db: AlloDatabaseOrTransaction,
): Promise<ChannelRow[]> {
  if (ownerAccountIds.length === 0) return [];
  return db
    .select()
    .from(channels)
    .where(and(inArray(channels.ownerAccountId, [...ownerAccountIds]), eq(channels.state, 'live')))
    .orderBy(desc(channels.createdAt));
}

/** Live standard channels, most followed first; `q` matches the handle or the name. */
export async function discoverChannels(
  query: { q?: string; after: KeysetCursor | null; limit: number },
  db: AlloDatabaseOrTransaction,
): Promise<ChannelRow[]> {
  const conditions = [eq(channels.kind, 'standard'), eq(channels.state, 'live')];
  if (query.q) {
    const pattern = `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const match = or(ilike(channels.handle, pattern), ilike(channels.name, pattern));
    if (match) conditions.push(match);
  }
  if (query.after) {
    const count = Number(query.after.key);
    const before = or(
      lt(channels.followerCount, count),
      and(eq(channels.followerCount, count), lt(channels.id, query.after.id)),
    );
    if (before) conditions.push(before);
  }
  return db
    .select()
    .from(channels)
    .where(and(...conditions))
    .orderBy(desc(channels.followerCount), desc(channels.id))
    .limit(query.limit);
}

// ── follows ─────────────────────────────────────────────────────────────────

export async function findFollow(
  channelId: string,
  accountId: string,
  db: AlloDatabaseOrTransaction,
): Promise<ChannelFollowRow | null> {
  const [row] = await db
    .select()
    .from(channelFollows)
    .where(and(eq(channelFollows.channelId, channelId), eq(channelFollows.accountId, accountId)))
    .limit(1);
  return row ?? null;
}

export async function findFollows(
  channelIds: readonly string[],
  accountId: string,
  db: AlloDatabaseOrTransaction,
): Promise<Map<string, ChannelFollowRow>> {
  if (channelIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(channelFollows)
    .where(
      and(
        inArray(channelFollows.channelId, [...channelIds]),
        eq(channelFollows.accountId, accountId),
      ),
    );
  return new Map(rows.map((row) => [row.channelId, row]));
}

/**
 * Writes the follow in `state` and moves the channel's count by what changed.
 * Call inside a transaction holding the channel's row lock.
 */
export async function putFollow(
  channelId: string,
  accountId: string,
  state: ChannelFollowState,
  db: AlloDatabaseOrTransaction,
): Promise<void> {
  const existing = await findFollow(channelId, accountId, db);
  if (existing?.state === state) return;
  if (existing) {
    // A request approved: the posts from before it are not unread.
    await db
      .update(channelFollows)
      .set(state === 'following' ? { state, lastReadAt: sql`now()` } : { state })
      .where(eq(channelFollows.id, existing.id));
  } else {
    await db.insert(channelFollows).values({ id: uuidv7(), channelId, accountId, state });
  }
  const delta = (state === 'following' ? 1 : 0) - (existing?.state === 'following' ? 1 : 0);
  if (delta !== 0) await moveFollowerCount(channelId, delta, db);
}

/** Removes the follow (or request); `true` when there was one. */
export async function removeFollow(
  channelId: string,
  accountId: string,
  db: AlloDatabaseOrTransaction,
): Promise<boolean> {
  const [row] = await db
    .delete(channelFollows)
    .where(and(eq(channelFollows.channelId, channelId), eq(channelFollows.accountId, accountId)))
    .returning();
  if (!row) return false;
  if (row.state === 'following') await moveFollowerCount(channelId, -1, db);
  return true;
}

async function moveFollowerCount(channelId: string, delta: number, db: AlloDatabaseOrTransaction) {
  await db
    .update(channels)
    .set({ followerCount: sql`greatest(${channels.followerCount} + ${delta}, 0)` })
    .where(eq(channels.id, channelId));
}

export async function setMuted(
  channelId: string,
  accountId: string,
  muted: boolean,
  db: AlloDatabaseOrTransaction,
): Promise<boolean> {
  const rows = await db
    .update(channelFollows)
    .set({ muted })
    .where(
      and(
        eq(channelFollows.channelId, channelId),
        eq(channelFollows.accountId, accountId),
        eq(channelFollows.state, 'following'),
      ),
    )
    .returning({ id: channelFollows.id });
  return rows.length > 0;
}

/**
 * The follower opened the channel up to `at`: its posts published until then are read. Never moves back; `false`
 * when the account does not follow it.
 */
export async function markFollowRead(
  channelId: string,
  accountId: string,
  at: Date,
  db: AlloDatabaseOrTransaction,
): Promise<boolean> {
  const rows = await db
    .update(channelFollows)
    .set({
      lastReadAt: sql`greatest(${channelFollows.lastReadAt}, ${at.toISOString()}::timestamptz)`,
    })
    .where(
      and(
        eq(channelFollows.channelId, channelId),
        eq(channelFollows.accountId, accountId),
        eq(channelFollows.state, 'following'),
      ),
    )
    .returning({ id: channelFollows.id });
  return rows.length > 0;
}

/**
 * How many live posts each followed channel published after the account last opened it (`last_read_at`), by
 * channel id; a channel with none is absent.
 */
export async function unreadPostCounts(
  channelIds: readonly string[],
  accountId: string,
  db: AlloDatabaseOrTransaction,
): Promise<Map<string, number>> {
  if (channelIds.length === 0) return new Map();
  const rows = await db
    .select({ channelId: channelPosts.channelId, count: sql<number>`count(*)::int` })
    .from(channelFollows)
    .innerJoin(
      channelPosts,
      and(
        eq(channelPosts.channelId, channelFollows.channelId),
        eq(channelPosts.state, 'live'),
        sql`${channelPosts.publishedAt} > ${channelFollows.lastReadAt}`,
      ),
    )
    .where(
      and(
        inArray(channelFollows.channelId, [...channelIds]),
        eq(channelFollows.accountId, accountId),
        eq(channelFollows.state, 'following'),
      ),
    )
    .groupBy(channelPosts.channelId);
  return new Map(rows.map((row) => [row.channelId, Number(row.count)]));
}

/** Each channel's newest live post (a standard channel's; a private one holds none here), by channel id. */
export async function newestPosts(
  channelIds: readonly string[],
  db: AlloDatabaseOrTransaction,
): Promise<Map<string, ChannelPostRow>> {
  if (channelIds.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([channelPosts.channelId])
    .from(channelPosts)
    .where(and(inArray(channelPosts.channelId, [...channelIds]), eq(channelPosts.state, 'live')))
    .orderBy(channelPosts.channelId, desc(channelPosts.publishedAt), desc(channelPosts.id));
  return new Map(rows.map((row) => [row.channelId, row]));
}

/** The channels an account follows or asked to, newest follow first. */
export async function listFollowedChannels(
  accountId: string,
  query: { after: KeysetCursor | null; limit: number },
  db: AlloDatabaseOrTransaction,
): Promise<{ channel: ChannelRow; follow: ChannelFollowRow }[]> {
  const conditions = [eq(channelFollows.accountId, accountId), eq(channels.state, 'live')];
  if (query.after) {
    const at = new Date(query.after.key);
    const before = or(
      lt(channelFollows.createdAt, at),
      and(eq(channelFollows.createdAt, at), lt(channelFollows.id, query.after.id)),
    );
    if (before) conditions.push(before);
  }
  return db
    .select({ channel: channels, follow: channelFollows })
    .from(channelFollows)
    .innerJoin(channels, eq(channels.id, channelFollows.channelId))
    .where(and(...conditions))
    .orderBy(desc(channelFollows.createdAt), desc(channelFollows.id))
    .limit(query.limit);
}

export async function listFollowRequests(
  channelId: string,
  query: { after: KeysetCursor | null; limit: number },
  db: AlloDatabaseOrTransaction,
): Promise<ChannelFollowRow[]> {
  const conditions = [
    eq(channelFollows.channelId, channelId),
    eq(channelFollows.state, 'requested'),
  ];
  if (query.after) {
    const at = new Date(query.after.key);
    const before = or(
      lt(channelFollows.createdAt, at),
      and(eq(channelFollows.createdAt, at), lt(channelFollows.id, query.after.id)),
    );
    if (before) conditions.push(before);
  }
  return db
    .select()
    .from(channelFollows)
    .where(and(...conditions))
    .orderBy(desc(channelFollows.createdAt), desc(channelFollows.id))
    .limit(query.limit);
}

/** Followers who hear of a new post: following and not muted. */
export async function listUnmutedFollowerIds(
  channelId: string,
  db: AlloDatabaseOrTransaction,
): Promise<string[]> {
  const rows = await db
    .select({ accountId: channelFollows.accountId })
    .from(channelFollows)
    .where(
      and(
        eq(channelFollows.channelId, channelId),
        eq(channelFollows.state, 'following'),
        eq(channelFollows.muted, false),
      ),
    );
  return rows.map((row) => row.accountId);
}

/**
 * Followers who muted a private channel, by its conversation: their devices still receive its messages, but no push
 * (the delivery worker treats them as it treats a message request).
 */
export async function listMutedChannelMembers(
  conversationIds: readonly string[],
  db: AlloDatabaseOrTransaction,
): Promise<{ conversationId: string; accountId: string }[]> {
  if (conversationIds.length === 0) return [];
  const rows = await db
    .select({ conversationId: channels.conversationId, accountId: channelFollows.accountId })
    .from(channelFollows)
    .innerJoin(channels, eq(channels.id, channelFollows.channelId))
    .where(
      and(
        inArray(channels.conversationId, [...conversationIds]),
        eq(channelFollows.state, 'following'),
        eq(channelFollows.muted, true),
      ),
    );
  return rows.flatMap((row) =>
    row.conversationId ? [{ conversationId: row.conversationId, accountId: row.accountId }] : [],
  );
}

// ── posts ───────────────────────────────────────────────────────────────────

export interface InsertChannelPostInput {
  channelId: string;
  writtenByAccountId: string;
  text: string;
  media: ChannelMedia[];
  publishedAt: Date;
  sourceRef: string | null;
}

/** The new post, or the one already written under the same `sourceRef` (`created: false`). */
export async function insertChannelPost(
  input: InsertChannelPostInput,
  db: AlloDatabaseOrTransaction,
): Promise<{ post: ChannelPostRow; created: boolean }> {
  const [row] = await db
    .insert(channelPosts)
    .values({ id: uuidv7(), ...input })
    .onConflictDoNothing()
    .returning();
  if (row) {
    const at = row.publishedAt.toISOString();
    await db
      .update(channels)
      .set({
        // A raw Date is not a driver value: pass the ISO text, typed (as `revokeInstance` does).
        lastPostAt: sql`greatest(coalesce(${channels.lastPostAt}, ${at}::timestamptz), ${at}::timestamptz)`,
      })
      .where(eq(channels.id, input.channelId));
    return { post: row, created: true };
  }
  const [existing] = await db
    .select()
    .from(channelPosts)
    .where(
      and(
        eq(channelPosts.channelId, input.channelId),
        eq(channelPosts.sourceRef, input.sourceRef ?? ''),
      ),
    )
    .limit(1);
  if (!existing) throw new Error('channel post insert conflicted on no source_ref');
  return { post: existing, created: false };
}

export async function findChannelPost(
  channelId: string,
  postId: string,
  db: AlloDatabaseOrTransaction,
): Promise<ChannelPostRow | null> {
  const [row] = await db
    .select()
    .from(channelPosts)
    .where(and(eq(channelPosts.channelId, channelId), eq(channelPosts.id, postId)))
    .limit(1);
  return row ?? null;
}

/** Live posts, newest first. */
export async function listChannelPosts(
  channelId: string,
  query: { after: KeysetCursor | null; limit: number },
  db: AlloDatabaseOrTransaction,
): Promise<ChannelPostRow[]> {
  const conditions = [eq(channelPosts.channelId, channelId), eq(channelPosts.state, 'live')];
  if (query.after) {
    const at = new Date(query.after.key);
    const before = or(
      lt(channelPosts.publishedAt, at),
      and(eq(channelPosts.publishedAt, at), lt(channelPosts.id, query.after.id)),
    );
    if (before) conditions.push(before);
  }
  return db
    .select()
    .from(channelPosts)
    .where(and(...conditions))
    .orderBy(desc(channelPosts.publishedAt), desc(channelPosts.id))
    .limit(query.limit);
}

export async function updateChannelPost(
  postId: string,
  patch: { text?: string; media?: ChannelMedia[] },
  db: AlloDatabaseOrTransaction,
): Promise<ChannelPostRow | null> {
  const [row] = await db
    .update(channelPosts)
    .set({ ...patch, editedAt: new Date() })
    .where(and(eq(channelPosts.id, postId), eq(channelPosts.state, 'live')))
    .returning();
  return row ?? null;
}

/** The tombstone: text and media cleared, reactions gone, the row (and its URL's 410) kept. */
export async function tombstoneChannelPost(
  postId: string,
  db: AlloDatabaseOrTransaction,
): Promise<boolean> {
  const rows = await db
    .update(channelPosts)
    .set({ state: 'deleted', text: '', media: [] })
    .where(and(eq(channelPosts.id, postId), eq(channelPosts.state, 'live')))
    .returning({ id: channelPosts.id });
  if (rows.length === 0) return false;
  await db.delete(channelPostReactions).where(eq(channelPostReactions.postId, postId));
  return true;
}

// ── reactions ───────────────────────────────────────────────────────────────

export async function putReaction(
  postId: string,
  accountId: string,
  emoji: string,
  db: AlloDatabaseOrTransaction,
): Promise<void> {
  await db
    .insert(channelPostReactions)
    .values({ id: uuidv7(), postId, accountId, emoji })
    .onConflictDoUpdate({
      target: [channelPostReactions.postId, channelPostReactions.accountId],
      set: { emoji, createdAt: new Date() },
    });
}

export async function removeReaction(
  postId: string,
  accountId: string,
  db: AlloDatabaseOrTransaction,
): Promise<void> {
  await db
    .delete(channelPostReactions)
    .where(
      and(eq(channelPostReactions.postId, postId), eq(channelPostReactions.accountId, accountId)),
    );
}

/** Per post: each emoji's count, most used first. */
export async function reactionCounts(
  postIds: readonly string[],
  db: AlloDatabaseOrTransaction,
): Promise<Map<string, { emoji: string; count: number }[]>> {
  const counts = new Map<string, { emoji: string; count: number }[]>();
  if (postIds.length === 0) return counts;
  const rows = await db
    .select({
      postId: channelPostReactions.postId,
      emoji: channelPostReactions.emoji,
      count: sql<number>`count(*)::int`,
    })
    .from(channelPostReactions)
    .where(inArray(channelPostReactions.postId, [...postIds]))
    .groupBy(channelPostReactions.postId, channelPostReactions.emoji)
    .orderBy(desc(sql`count(*)`), channelPostReactions.emoji);
  for (const row of rows) {
    const list = counts.get(row.postId) ?? [];
    list.push({ emoji: row.emoji, count: Number(row.count) });
    counts.set(row.postId, list);
  }
  return counts;
}

export async function myReactions(
  postIds: readonly string[],
  accountId: string,
  db: AlloDatabaseOrTransaction,
): Promise<Map<string, string>> {
  if (postIds.length === 0) return new Map();
  const rows = await db
    .select({ postId: channelPostReactions.postId, emoji: channelPostReactions.emoji })
    .from(channelPostReactions)
    .where(
      and(
        inArray(channelPostReactions.postId, [...postIds]),
        eq(channelPostReactions.accountId, accountId),
      ),
    );
  return new Map(rows.map((row) => [row.postId, row.emoji]));
}
