/**
 * Channels (ADR 0004): the rules. Routes parse; this decides; the repository
 * writes.
 *
 * - The admins are the owner account's operators, asked of Oxy at every write
 *   (`ChannelAuthority`); nothing about them is stored.
 * - A standard channel is public: anyone signed in follows at once, and the
 *   public reads (`publicChannelService.ts`) serve it to the web.
 * - A private channel is a `channel` conversation; following is a request an
 *   admin approves, approval makes the account a `member` of the conversation
 *   (its devices then join by external commit), and its posts never touch
 *   `channel_posts`.
 * - The writer of a post is stored and never returned: the channel is the
 *   author.
 * - A channel that is not visible to the caller answers `not_found`, never
 *   `forbidden`, so an id is not proof that a private channel exists.
 */

import type { Request } from 'express';
import { OXY_CLOUD_URL } from '@oxy.so/core';
import {
  PRIVATE_CHANNEL_MAX_FOLLOWERS,
  channelWebUrl,
  type Channel,
  type ChannelMedia,
  type ChannelPost,
  type CreateChannelPostRequest,
  type CreateChannelRequest,
  type CreateConversationRequest,
  type NewPrivateChannel,
  type UpdateChannelPostRequest,
  type UpdateChannelRequest,
} from '@allo/shared-types';
import { getDb, type AlloDatabase, type AlloDatabaseOrTransaction } from '../../db';
import {
  decodeCursor,
  discoverChannels,
  encodeCursor,
  findChannelByConversationId,
  findChannelByHandle,
  findChannelById,
  findChannelPost,
  findFollow,
  findFollows,
  insertChannel,
  insertChannelPost,
  listChannelPosts,
  listChannelsByOwners,
  listFollowRequests,
  listFollowedChannels,
  listUnmutedFollowerIds,
  lockChannel,
  markFollowRead,
  myReactions,
  newestPosts,
  putFollow,
  putReaction,
  reactionCounts,
  removeFollow,
  removeReaction,
  setMuted,
  tombstoneChannelPost,
  unreadPostCounts,
  updateChannel as updateChannelRow,
  updateChannelPost,
  type ChannelFollowRow,
  type ChannelPostRow,
  type ChannelRow,
  type KeysetCursor,
} from '../../db/channels/channelRepository';
import {
  findConversationById,
  findMember,
  listMembers,
  lockConversation,
  setMemberRole,
  setMemberState,
  upsertJoinedMember,
} from '../../db/platform/conversationRepository';
import {
  createConversation,
  type Caller as DeviceCaller,
  type CreateConversationResult,
} from '../platform/conversationService';
import { listActiveInstancesForAccounts } from '../../db/platform/instanceRepository';
import { getRealtime } from '../../runtime/realtime';
import { AlloHttpError, forbidden, notFound, validationFailed } from '../../utils/httpErrors';
import { oxyChannelAuthority, type ChannelAuthority } from './channelAuthority';
import { announceInBackground, type ChannelPushSender } from './channelPush';

/** Who is asking: the Oxy account and the request Oxy is asked about. */
export interface ChannelCaller {
  accountId: string;
  req: Request;
}

export interface ChannelDeps {
  db?: AlloDatabase;
  authority?: ChannelAuthority;
  /** The push of a new post (`channelPush.ts`); the one push service when absent. */
  push?: ChannelPushSender;
}

interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

const OXY_CLOUD_HOST = new URL(OXY_CLOUD_URL).host;

/** Media and avatars live in Oxy's storage (ADR 0004, 2): an https URL on Oxy Cloud. */
export function isOxyCloudUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      url.protocol === 'https:' && (url.host === OXY_CLOUD_HOST || url.host.endsWith('.oxy.so'))
    );
  } catch {
    return false;
  }
}

function requireOxyMedia(media: readonly ChannelMedia[] | undefined, avatarUrl?: string | null) {
  for (const [i, item] of (media ?? []).entries()) {
    if (!isOxyCloudUrl(item.url))
      throw validationFailed('Media must be stored in Oxy', { path: ['media', i, 'url'] });
  }
  if (avatarUrl && !isOxyCloudUrl(avatarUrl))
    throw validationFailed('The avatar must be stored in Oxy', { path: ['avatarUrl'] });
}

export function parseCursor(raw: string | undefined): KeysetCursor | null {
  if (raw === undefined) return null;
  const cursor = decodeCursor(raw);
  if (!cursor) throw validationFailed('malformed cursor', { path: ['cursor'] });
  return cursor;
}

// ── projections ─────────────────────────────────────────────────────────────

export function toChannel(
  row: ChannelRow,
  viewer?: { follow: ChannelFollowRow | null; admin: boolean },
): Channel {
  const member = viewer && (viewer.admin || viewer.follow?.state === 'following');
  return {
    id: row.id,
    handle: row.handle,
    name: row.name,
    description: row.description,
    avatarUrl: row.avatarUrl,
    kind: row.kind,
    ownerAccountId: row.ownerAccountId,
    followerCount: row.followerCount,
    state: row.state,
    lastPostAt: row.lastPostAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    url: row.kind === 'standard' ? channelWebUrl(row.handle) : null,
    ...(row.kind === 'private' && member ? { conversationId: row.conversationId } : {}),
    ...(viewer
      ? {
          viewer: {
            following: viewer.follow?.state === 'following',
            requested: viewer.follow?.state === 'requested',
            muted: viewer.follow?.muted ?? false,
            admin: viewer.admin,
          },
        }
      : {}),
  };
}

export async function toPosts(
  channel: ChannelRow,
  rows: readonly ChannelPostRow[],
  viewerAccountId: string | null,
  db: AlloDatabaseOrTransaction,
): Promise<ChannelPost[]> {
  const ids = rows.map((row) => row.id);
  const counts = await reactionCounts(ids, db);
  const mine = viewerAccountId ? await myReactions(ids, viewerAccountId, db) : new Map();
  return rows.map((row) => ({
    id: row.id,
    channelId: row.channelId,
    text: row.text,
    media: row.media,
    publishedAt: row.publishedAt.toISOString(),
    editedAt: row.editedAt?.toISOString() ?? null,
    state: row.state,
    reactions: counts.get(row.id) ?? [],
    myReaction: mine.get(row.id) ?? null,
    url: channel.kind === 'standard' ? channelWebUrl(channel.handle, row.id) : null,
  }));
}

function postPage(rows: ChannelPostRow[], limit: number): string | null {
  const last = rows[rows.length - 1];
  return rows.length === limit && last
    ? encodeCursor({ key: last.publishedAt.toISOString(), id: last.id })
    : null;
}

// ── reads ───────────────────────────────────────────────────────────────────

const ID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A channel by id or handle; a deleted one is `gone`, a missing one `not_found`. */
async function resolveChannel(idOrHandle: string, db: AlloDatabaseOrTransaction) {
  const row = ID_LIKE.test(idOrHandle)
    ? await findChannelById(idOrHandle, db)
    : await findChannelByHandle(idOrHandle.toLowerCase(), db);
  if (!row) throw notFound('Channel not found');
  if (row.state === 'deleted') throw new AlloHttpError('gone', 'This channel was deleted');
  return row;
}

async function viewerOf(
  caller: ChannelCaller,
  row: ChannelRow,
  deps: ChannelDeps,
  db: AlloDatabaseOrTransaction,
) {
  const follow = await findFollow(row.id, caller.accountId, db);
  const admin = await (deps.authority ?? oxyChannelAuthority).isOperator(
    caller.req,
    row.ownerAccountId,
  );
  return { follow, admin };
}

export async function getChannel(
  caller: ChannelCaller,
  idOrHandle: string,
  deps: ChannelDeps = {},
): Promise<Channel> {
  const db = deps.db ?? getDb();
  const row = await resolveChannel(idOrHandle, db);
  return toChannel(row, await viewerOf(caller, row, deps, db));
}

async function requireAdmin(caller: ChannelCaller, row: ChannelRow, deps: ChannelDeps) {
  if (!(await (deps.authority ?? oxyChannelAuthority).isOperator(caller.req, row.ownerAccountId)))
    throw forbidden('Only the channel’s admins can do this');
}

/**
 * A list that is the reader's chats (followed, administered): each channel with its newest live post and, for a
 * channel the reader follows, how many posts came after they last opened it (an admin's own posts are never unread).
 */
async function asChats(
  items: Channel[],
  accountId: string,
  db: AlloDatabaseOrTransaction,
): Promise<Channel[]> {
  const ids = items.map((item) => item.id);
  const [unread, newest] = await Promise.all([
    unreadPostCounts(ids, accountId, db),
    newestPosts(ids, db),
  ]);
  return items.map((item) => {
    const post = newest.get(item.id);
    return {
      ...item,
      ...(item.viewer
        ? { viewer: { ...item.viewer, unread: item.viewer.admin ? 0 : (unread.get(item.id) ?? 0) } }
        : {}),
      lastPost: post
        ? {
            text: post.text,
            media: post.media[0]?.kind ?? null,
            publishedAt: post.publishedAt.toISOString(),
          }
        : null,
    };
  });
}

export async function listFollowed(
  caller: ChannelCaller,
  query: { cursor?: string; limit: number },
  deps: ChannelDeps = {},
): Promise<Page<Channel>> {
  const db = deps.db ?? getDb();
  const rows = await listFollowedChannels(
    caller.accountId,
    { after: parseCursor(query.cursor), limit: query.limit },
    db,
  );
  const last = rows[rows.length - 1];
  return {
    items: await asChats(
      rows.map(({ channel, follow }) => toChannel(channel, { follow, admin: false })),
      caller.accountId,
      db,
    ),
    nextCursor:
      rows.length === query.limit && last
        ? encodeCursor({ key: last.follow.createdAt.toISOString(), id: last.follow.id })
        : null,
  };
}

export async function discover(
  caller: ChannelCaller | null,
  query: { q?: string; cursor?: string; limit: number },
  deps: ChannelDeps = {},
): Promise<Page<Channel>> {
  const db = deps.db ?? getDb();
  const rows = await discoverChannels(
    { q: query.q || undefined, after: parseCursor(query.cursor), limit: query.limit },
    db,
  );
  const follows = caller
    ? await findFollows(
        rows.map((row) => row.id),
        caller.accountId,
        db,
      )
    : new Map<string, ChannelFollowRow>();
  const last = rows[rows.length - 1];
  return {
    items: rows.map((row) =>
      toChannel(row, caller ? { follow: follows.get(row.id) ?? null, admin: false } : undefined),
    ),
    nextCursor:
      rows.length === query.limit && last
        ? encodeCursor({ key: String(last.followerCount), id: last.id })
        : null,
  };
}

/** The channels of the accounts the caller lists, those Oxy says they operate. */
export async function listAdministered(
  caller: ChannelCaller,
  accountIds: readonly string[],
  deps: ChannelDeps = {},
): Promise<Page<Channel>> {
  const db = deps.db ?? getDb();
  const authority = deps.authority ?? oxyChannelAuthority;
  const operated: string[] = [];
  for (const accountId of new Set(accountIds)) {
    if (await authority.isOperator(caller.req, accountId)) operated.push(accountId);
  }
  const rows = await listChannelsByOwners(operated, db);
  const follows = await findFollows(
    rows.map((row) => row.id),
    caller.accountId,
    db,
  );
  return {
    items: await asChats(
      rows.map((row) => toChannel(row, { follow: follows.get(row.id) ?? null, admin: true })),
      caller.accountId,
      db,
    ),
    nextCursor: null,
  };
}

/**
 * The reader opened the channel (`PUT /v1/channels/:id/read`): its posts published until now are read in their
 * chats. Only a follower keeps a place; anyone else's open changes nothing.
 */
export async function markRead(
  caller: ChannelCaller,
  idOrHandle: string,
  deps: ChannelDeps = {},
): Promise<void> {
  const db = deps.db ?? getDb();
  const row = await resolveChannel(idOrHandle, db);
  await markFollowRead(row.id, caller.accountId, new Date(), db);
}

// ── channel writes ──────────────────────────────────────────────────────────

export async function createChannel(
  caller: ChannelCaller,
  request: CreateChannelRequest,
  deps: ChannelDeps = {},
): Promise<Channel> {
  const db = deps.db ?? getDb();
  requireOxyMedia([], request.avatarUrl);
  if (
    !(await (deps.authority ?? oxyChannelAuthority).isOperator(caller.req, request.ownerAccountId))
  )
    throw forbidden('You do not operate this account');
  // A private channel is made with its conversation (`createPrivateChannel`); the schema refuses one here.
  const inserted = await insertChannel(
    {
      ownerAccountId: request.ownerAccountId,
      handle: request.handle,
      name: request.name,
      description: request.description,
      avatarUrl: request.avatarUrl ?? null,
      kind: 'standard',
      conversationId: null,
      createdByAccountId: caller.accountId,
    },
    db,
  );
  if (!inserted) throw new AlloHttpError('handle_taken', 'This handle is taken');
  return toChannel(inserted, { follow: null, admin: true });
}

/**
 * A private channel and its MLS conversation, one write (ADR 0004, 5): the creating device's
 * `POST /v1/conversations` (kind `channel`) carries the channel's fields. Oxy is asked first whether the
 * caller operates the owner account; then the conversation and the channel are inserted in one
 * transaction, so a taken handle refuses both and leaves no group behind. A repeated creation (the same
 * `mlsGroupId` from the same device) answers the channel made the first time.
 */
export async function createPrivateChannel(
  req: Request,
  caller: DeviceCaller,
  request: CreateConversationRequest & { channel: NewPrivateChannel },
  deps: ChannelDeps = {},
): Promise<{ result: CreateConversationResult; channel: Channel }> {
  const db = deps.db ?? getDb();
  const fields = request.channel;
  requireOxyMedia([], fields.avatarUrl);
  if (!(await (deps.authority ?? oxyChannelAuthority).isOperator(req, fields.ownerAccountId)))
    throw forbidden('You do not operate this account');
  const result = await createConversation(caller, request, {
    db,
    within: async (tx, conversationId) => {
      const inserted = await insertChannel(
        {
          ownerAccountId: fields.ownerAccountId,
          handle: fields.handle,
          name: fields.name,
          description: fields.description,
          avatarUrl: fields.avatarUrl ?? null,
          kind: 'private',
          conversationId,
          createdByAccountId: caller.accountId,
        },
        tx,
      );
      if (!inserted) throw new AlloHttpError('handle_taken', 'This handle is taken');
    },
  });
  const row = await findChannelByConversationId(result.conversation.id, db);
  if (!row) throw new AlloHttpError('handle_taken', 'This handle is taken');
  return { result, channel: toChannel(row, { follow: null, admin: true }) };
}

export async function updateChannel(
  caller: ChannelCaller,
  channelId: string,
  request: UpdateChannelRequest,
  deps: ChannelDeps = {},
): Promise<Channel> {
  const db = deps.db ?? getDb();
  requireOxyMedia([], request.avatarUrl);
  const row = await resolveChannel(channelId, db);
  await requireAdmin(caller, row, deps);
  const updated = await updateChannelRow(row.id, request, db);
  if (!updated) throw notFound('Channel not found');
  return toChannel(updated, {
    follow: await findFollow(row.id, caller.accountId, db),
    admin: true,
  });
}

export async function deleteChannel(
  caller: ChannelCaller,
  channelId: string,
  deps: ChannelDeps = {},
): Promise<void> {
  const db = deps.db ?? getDb();
  const row = await resolveChannel(channelId, db);
  if (!(await (deps.authority ?? oxyChannelAuthority).mayDelete(caller.req, row.ownerAccountId)))
    throw forbidden('Only the account’s owner can delete its channel');
  await updateChannelRow(row.id, { state: 'deleted' }, db);
}

// ── following ───────────────────────────────────────────────────────────────

export async function follow(
  caller: ChannelCaller,
  channelId: string,
  deps: ChannelDeps = {},
): Promise<Channel> {
  const db = deps.db ?? getDb();
  const row = await resolveChannel(channelId, db);
  const updated = await db.transaction(async (tx) => {
    const locked = await lockChannel(row.id, tx);
    if (!locked) throw notFound('Channel not found');
    const existing = await findFollow(row.id, caller.accountId, tx);
    if (existing) return locked;
    if (locked.kind === 'private' && locked.followerCount >= PRIVATE_CHANNEL_MAX_FOLLOWERS)
      throw new AlloHttpError(
        'channel_full',
        'This private channel has reached its follower limit',
      );
    await putFollow(
      row.id,
      caller.accountId,
      locked.kind === 'standard' ? 'following' : 'requested',
      tx,
    );
    return (await findChannelById(row.id, tx)) ?? locked;
  });
  return toChannel(updated, await viewerOf(caller, updated, deps, db));
}

export async function unfollow(
  caller: ChannelCaller,
  channelId: string,
  deps: ChannelDeps = {},
): Promise<Channel> {
  const db = deps.db ?? getDb();
  const row = await resolveChannel(channelId, db);
  const updated = await db.transaction(async (tx) => {
    await lockChannel(row.id, tx);
    await removeFollow(row.id, caller.accountId, tx);
    if (row.kind === 'private' && row.conversationId) {
      // Leaving the conversation: an admin device's elector removes the leaves and re-keys.
      await lockConversation(row.conversationId, tx);
      const member = await findMember(row.conversationId, caller.accountId, tx);
      if (member?.role === 'member')
        await setMemberState(row.conversationId, caller.accountId, 'left', tx);
    }
    return (await findChannelById(row.id, tx)) ?? row;
  });
  if (row.kind === 'private' && row.conversationId) await nudgeConversation(row.conversationId, db);
  return toChannel(updated, await viewerOf(caller, updated, deps, db));
}

export async function mute(
  caller: ChannelCaller,
  channelId: string,
  muted: boolean,
  deps: ChannelDeps = {},
): Promise<Channel> {
  const db = deps.db ?? getDb();
  const row = await resolveChannel(channelId, db);
  if (!(await setMuted(row.id, caller.accountId, muted, db)))
    throw validationFailed('Only a follower can mute a channel');
  return toChannel(row, await viewerOf(caller, row, deps, db));
}

export async function listRequests(
  caller: ChannelCaller,
  channelId: string,
  query: { cursor?: string; limit: number },
  deps: ChannelDeps = {},
): Promise<Page<{ accountId: string; requestedAt: string }>> {
  const db = deps.db ?? getDb();
  const row = await resolveChannel(channelId, db);
  await requireAdmin(caller, row, deps);
  const rows = await listFollowRequests(
    row.id,
    { after: parseCursor(query.cursor), limit: query.limit },
    db,
  );
  const last = rows[rows.length - 1];
  return {
    items: rows.map((r) => ({ accountId: r.accountId, requestedAt: r.createdAt.toISOString() })),
    nextCursor:
      rows.length === query.limit && last
        ? encodeCursor({ key: last.createdAt.toISOString(), id: last.id })
        : null,
  };
}

/** Approve: the account follows and becomes a `member` of the conversation; its devices join by themselves. */
export async function decideRequest(
  caller: ChannelCaller,
  channelId: string,
  accountId: string,
  approve: boolean,
  deps: ChannelDeps = {},
): Promise<void> {
  const db = deps.db ?? getDb();
  const row = await resolveChannel(channelId, db);
  if (row.kind !== 'private' || !row.conversationId) throw notFound('No such request');
  await requireAdmin(caller, row, deps);
  const conversationId = row.conversationId;
  await db.transaction(async (tx) => {
    const locked = await lockChannel(row.id, tx);
    const request = await findFollow(row.id, accountId, tx);
    if (!locked || request?.state !== 'requested') throw notFound('No such request');
    if (!approve) {
      await removeFollow(row.id, accountId, tx);
      return;
    }
    if (locked.followerCount >= PRIVATE_CHANNEL_MAX_FOLLOWERS)
      throw new AlloHttpError(
        'channel_full',
        'This private channel has reached its follower limit',
      );
    if (!(await lockConversation(conversationId, tx))) throw notFound('Channel not found');
    await putFollow(row.id, accountId, 'following', tx);
    const seated = (await findMember(conversationId, accountId, tx))?.state === 'joined';
    await upsertJoinedMember(
      { conversationId, accountId, role: 'member', addedByAccountId: caller.accountId },
      tx,
    );
    // A row that comes back keeps its old role: a returning follower is a `member` (a seated admin stays one).
    if (!seated) await setMemberRole(conversationId, accountId, 'member', tx);
  });
  if (approve) {
    await nudgeAccounts([accountId], conversationId, db);
    await nudgeConversation(conversationId, db);
  }
}

/**
 * An operator's admin seat in a private channel's conversation (ADR 0004 §1, 5): Oxy says, now, that the
 * caller operates the owner account, so they are a joined `admin` of the conversation and their devices
 * join it by external commit. Nothing keeps a list: the seat is taken when Oxy says so, and given up the
 * moment it no longer does (`confirmChannelSender`).
 */
export async function takeAdminSeat(
  caller: ChannelCaller,
  channelId: string,
  deps: ChannelDeps = {},
): Promise<void> {
  const db = deps.db ?? getDb();
  const row = await resolveChannel(channelId, db);
  if (row.kind !== 'private' || !row.conversationId) throw notFound('Channel not found');
  await requireAdmin(caller, row, deps);
  const conversationId = row.conversationId;
  await db.transaction(async (tx) => {
    if (!(await lockConversation(conversationId, tx))) throw notFound('Channel not found');
    const member = await findMember(conversationId, caller.accountId, tx);
    if (member?.state === 'joined') {
      if (member.role === 'member')
        await setMemberRole(conversationId, caller.accountId, 'admin', tx);
      return;
    }
    await upsertJoinedMember(
      { conversationId, accountId: caller.accountId, role: 'admin', addedByAccountId: null },
      tx,
    );
    // A row that comes back (an admin who left) keeps its old role; the seat is an admin's.
    await setMemberRole(conversationId, caller.accountId, 'admin', tx);
  });
  await nudgeConversation(conversationId, db);
}

/**
 * Before a private channel's admin sends anything to its conversation: is the sender still an operator
 * of the owner account, as Oxy answers now? When not, the seat goes before the event is judged: a
 * follower keeps following as a `member` (and may react), anyone else is `removed` (nothing more is
 * delivered to them, and an admin device's elector removes their leaves). Other conversations, and
 * followers, are untouched.
 */
export async function confirmChannelSender(
  req: Request,
  conversationId: string,
  accountId: string,
  deps: ChannelDeps = {},
): Promise<void> {
  const db = deps.db ?? getDb();
  const member = await findMember(conversationId, accountId, db);
  if (member?.state !== 'joined' || member.role === 'member') return;
  const row = await findChannelByConversationId(conversationId, db);
  if (!row) return;
  if (await (deps.authority ?? oxyChannelAuthority).isOperator(req, row.ownerAccountId)) return;
  const follows = (await findFollow(row.id, accountId, db))?.state === 'following';
  await db.transaction(async (tx) => {
    await lockConversation(conversationId, tx);
    if (follows) await setMemberRole(conversationId, accountId, 'member', tx);
    else await setMemberState(conversationId, accountId, 'removed', tx);
  });
  await nudgeConversation(conversationId, db);
}

async function nudgeAccounts(accountIds: string[], conversationId: string, db: AlloDatabase) {
  const instances = await listActiveInstancesForAccounts(accountIds, db);
  if (instances.length > 0)
    getRealtime().nudge(
      instances.map((instance) => instance.id),
      { conversationId },
    );
}

/**
 * Wakes the devices of the conversation's seated admins: the seats changed (a follower approved or gone, an admin seated or
 * not), and an admin's device writes them into the group (engine rule 7), removing a departed account's leaves.
 */
async function nudgeConversation(conversationId: string, db: AlloDatabase) {
  const admins = (await listMembers(conversationId, db))
    .filter((m) => m.state === 'joined' && (m.role === 'owner' || m.role === 'admin'))
    .map((m) => m.accountId);
  if (admins.length > 0) await nudgeAccounts(admins, conversationId, db);
}

// ── posts (standard) ────────────────────────────────────────────────────────

async function standardChannel(channelId: string, db: AlloDatabaseOrTransaction) {
  const row = await resolveChannel(channelId, db);
  // A private channel's posts are conversation events; this table never holds them.
  if (row.kind !== 'standard') throw notFound('Channel not found');
  return row;
}

export async function listPosts(
  caller: ChannelCaller,
  channelId: string,
  query: { cursor?: string; limit: number },
  deps: ChannelDeps = {},
): Promise<Page<ChannelPost>> {
  const db = deps.db ?? getDb();
  const row = await standardChannel(channelId, db);
  const rows = await listChannelPosts(
    row.id,
    { after: parseCursor(query.cursor), limit: query.limit },
    db,
  );
  return {
    items: await toPosts(row, rows, caller.accountId, db),
    nextCursor: postPage(rows, query.limit),
  };
}

/** One post of a standard channel, as a signed-in reader sees it (its reactions and theirs). */
export async function getPost(
  caller: ChannelCaller,
  channelId: string,
  postId: string,
  deps: ChannelDeps = {},
): Promise<ChannelPost> {
  const db = deps.db ?? getDb();
  const row = await standardChannel(channelId, db);
  const post = await findChannelPost(row.id, postId, db);
  if (!post) throw notFound('Post not found');
  if (post.state === 'deleted') throw new AlloHttpError('gone', 'This post was deleted');
  const [projected] = await toPosts(row, [post], caller.accountId, db);
  return projected;
}

export async function createPost(
  caller: ChannelCaller,
  channelId: string,
  request: CreateChannelPostRequest,
  deps: ChannelDeps = {},
): Promise<{ post: ChannelPost; created: boolean }> {
  const db = deps.db ?? getDb();
  const row = await standardChannel(channelId, db);
  await requireAdmin(caller, row, deps);
  requireOxyMedia(request.media);
  const { post, created } = await db.transaction((tx) =>
    insertChannelPost(
      {
        channelId: row.id,
        writtenByAccountId: caller.accountId,
        text: request.text,
        media: request.media,
        publishedAt: request.publishedAt ? new Date(request.publishedAt) : new Date(),
        sourceRef: request.sourceRef ?? null,
      },
      tx,
    ),
  );
  // An import keeps its old date and tells nobody; a new post reaches followers' devices: the socket now, and a push to
  // the devices it does not reach (on by default; `muted` turns both off).
  if (created && !request.publishedAt) {
    const followers = await listUnmutedFollowerIds(row.id, db);
    getRealtime().channelPosted(followers, { channelId: row.id, postId: post.id });
    announceInBackground(row, post, { db, ...(deps.push ? { push: deps.push } : {}) });
  }
  const [projected] = await toPosts(row, [post], caller.accountId, db);
  return { post: projected, created };
}

export async function editPost(
  caller: ChannelCaller,
  channelId: string,
  postId: string,
  request: UpdateChannelPostRequest,
  deps: ChannelDeps = {},
): Promise<ChannelPost> {
  const db = deps.db ?? getDb();
  const row = await standardChannel(channelId, db);
  await requireAdmin(caller, row, deps);
  requireOxyMedia(request.media);
  const existing = await findChannelPost(row.id, postId, db);
  if (!existing) throw notFound('Post not found');
  if (existing.state === 'deleted') throw new AlloHttpError('gone', 'This post was deleted');
  const text = request.text ?? existing.text;
  const media = request.media ?? existing.media;
  if (text.trim().length === 0 && media.length === 0)
    throw validationFailed('a post has text or media', { path: ['text'] });
  const updated = await updateChannelPost(postId, { text, media }, db);
  if (!updated) throw new AlloHttpError('gone', 'This post was deleted');
  const [projected] = await toPosts(row, [updated], caller.accountId, db);
  return projected;
}

export async function deletePost(
  caller: ChannelCaller,
  channelId: string,
  postId: string,
  deps: ChannelDeps = {},
): Promise<void> {
  const db = deps.db ?? getDb();
  const row = await standardChannel(channelId, db);
  await requireAdmin(caller, row, deps);
  if (!(await findChannelPost(row.id, postId, db))) throw notFound('Post not found');
  await db.transaction((tx) => tombstoneChannelPost(postId, tx));
}

export async function react(
  caller: ChannelCaller,
  channelId: string,
  postId: string,
  emoji: string | null,
  deps: ChannelDeps = {},
): Promise<ChannelPost> {
  const db = deps.db ?? getDb();
  const row = await standardChannel(channelId, db);
  const post = await findChannelPost(row.id, postId, db);
  if (!post) throw notFound('Post not found');
  if (post.state === 'deleted') throw new AlloHttpError('gone', 'This post was deleted');
  if (emoji === null) await removeReaction(postId, caller.accountId, db);
  else await putReaction(postId, caller.accountId, emoji, db);
  const [projected] = await toPosts(row, [post], caller.accountId, db);
  return projected;
}
