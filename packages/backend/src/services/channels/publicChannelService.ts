/**
 * The public reads (ADR 0004, 3–4): what anyone, signed in or not, may see of
 * a standard channel. This is the source of allo.you's `/ch/…` pages and their
 * link previews, so it answers only for a live standard channel:
 *
 * - a private channel is `not_found` — it is never on the web, and a 404 says
 *   nothing about whether one exists under that handle;
 * - a deleted channel or post is `gone` (410), so search engines drop it and
 *   a migrated link that pointed at it says so instead of looking broken.
 */

import type { Channel, ChannelPost } from '@allo/shared-types';
import { getDb, type AlloDatabase } from '../../db';
import {
  findChannelByHandle,
  findChannelPost,
  listChannelPosts,
} from '../../db/channels/channelRepository';
import { AlloHttpError, notFound } from '../../utils/httpErrors';
import { encodeCursor } from '../../db/channels/channelRepository';
import { parseCursor, toChannel, toPosts } from './channelService';

async function liveStandard(handle: string, db: AlloDatabase) {
  const row = await findChannelByHandle(handle, db);
  if (!row || row.kind !== 'standard') throw notFound('Channel not found');
  if (row.state === 'deleted') throw new AlloHttpError('gone', 'This channel was deleted');
  return row;
}

export async function publicChannel(handle: string, db: AlloDatabase = getDb()): Promise<Channel> {
  return toChannel(await liveStandard(handle, db));
}

export async function publicPosts(
  handle: string,
  query: { cursor?: string; limit: number },
  db: AlloDatabase = getDb(),
): Promise<{ channel: Channel; items: ChannelPost[]; nextCursor: string | null }> {
  const row = await liveStandard(handle, db);
  const rows = await listChannelPosts(
    row.id,
    { after: parseCursor(query.cursor), limit: query.limit },
    db,
  );
  const last = rows[rows.length - 1];
  return {
    channel: toChannel(row),
    items: await toPosts(row, rows, null, db),
    nextCursor:
      rows.length === query.limit && last
        ? encodeCursor({ key: last.publishedAt.toISOString(), id: last.id })
        : null,
  };
}

export async function publicPost(
  handle: string,
  postId: string,
  db: AlloDatabase = getDb(),
): Promise<{ channel: Channel; post: ChannelPost }> {
  const row = await liveStandard(handle, db);
  const post = await findChannelPost(row.id, postId, db);
  if (!post) throw notFound('Post not found');
  if (post.state === 'deleted') throw new AlloHttpError('gone', 'This post was deleted');
  const [projected] = await toPosts(row, [post], null, db);
  return { channel: toChannel(row), post: projected };
}
