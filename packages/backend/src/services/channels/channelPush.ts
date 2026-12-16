/**
 * A new standard channel post, pushed to its followers (ADR 0004 §3, owner 2026-12-14: on by default), through the
 * durable push outbox (`push_outbox`, `db/schema/pushOutbox.ts`).
 *
 * - When: `createPost` writes the post's fan-out row in the transaction that writes the post, only for a post it created
 *   that is not an import (an import keeps its old date and tells nobody), so a retried publish never pushes twice and a
 *   deploy or a crash after the write still pushes.
 * - Who: every active device of each follower who has not muted the channel and holds a push token, except the writer's
 *   own devices, a device whose phone takes the notification through another app (`services/push/oneDevice.ts`) and
 *   a device with a live socket (it already took `channel.post` and refreshes the feed itself). The
 *   delivery worker expands the fan-out a page of followers at a time into one row per device.
 * - What: a standard channel is public, so the push carries the channel's name and the post's opening words (or what
 *   its media is); its data is where a tap goes: `{ kind, channelId, handle, postId, url }`.
 * - Delivery: each device's row is retried on its own with the chat's policy (`workers/outboxRetry.ts`); a rejected
 *   token is cleared, a revoked device is dropped, and a post deleted before its push goes out is not pushed. The post is
 *   in the feed either way. Nothing here can fail the publish.
 *
 * `muted` on the follow is the one switch ("Turn off notifications"); there is no second flag.
 */

import { randomUUID } from 'node:crypto';
import { channelWebUrl } from '@allo/shared-types';
import { getDb, type AlloDatabase } from '../../db';
import type { ChannelPostRow, ChannelRow } from '../../db/channels/channelRepository';
import {
  clearRejectedPushToken,
  findPushTargets,
  listActiveInstancesForAccounts,
} from '../../db/platform/instanceRepository';
import {
  claimDuePushes,
  deferPush,
  expandFanoutPage,
  findPostsWithChannels,
  listUnmutedFollowersPage,
  settlePush,
  type PushOutboxRow,
} from '../../db/platform/pushOutboxRepository';
import { getRealtime, type Realtime } from '../../runtime/realtime';
import { logger } from '../../utils/logger';
import { backoffMs, DELIVERY_LEASE_MS, MAX_DELIVERY_ATTEMPTS } from '../../workers/outboxRetry';
import { pushDeviceFor, type PushDevice, type PushNotification } from '../push/delivery';
import { devicesThatYield } from '../push/oneDevice';
import { sendPush, type PushDispatchResult } from '../push/dispatch';

/** Devices per send (FCM's `sendEach` takes up to 500 messages), and followers per page of a fan-out. */
export const CHANNEL_PUSH_BATCH = 500;
/** How much of a post's words a push shows. */
export const CHANNEL_PUSH_BODY_MAX = 140;

export type ChannelPushSender = (
  devices: readonly PushDevice[],
  notification: PushNotification,
) => Promise<PushDispatchResult>;

export interface ChannelPushDeps {
  db?: AlloDatabase;
  realtime?: Realtime;
  push?: ChannelPushSender;
  leaseOwner?: string;
  now?: () => Date;
}

export interface ChannelPushTickResult {
  claimed: number;
  /** Fan-out pages expanded. */
  expanded: number;
  pushed: number;
  /** Not pushed and done: a live socket, no token, a post no longer live. */
  skipped: number;
  rejected: number;
  deferred: number;
  dead: number;
}

/** The push's words: the channel's name, and the post's opening words or what its media is. */
export function channelPostNotification(
  channel: ChannelRow,
  post: ChannelPostRow,
): PushNotification {
  const words = post.text.replace(/\s+/g, ' ').trim();
  const kinds = new Set(post.media.map((medium) => medium.kind));
  const media = kinds.has('video')
    ? 'Video'
    : kinds.has('image')
      ? 'Photo'
      : kinds.size > 0
        ? 'File'
        : '';
  const body =
    words.length === 0
      ? media
      : words.length > CHANNEL_PUSH_BODY_MAX
        ? `${words.slice(0, CHANNEL_PUSH_BODY_MAX - 1).trimEnd()}…`
        : words;
  return {
    title: channel.name,
    body,
    data: {
      kind: 'channel_post',
      channelId: channel.id,
      handle: channel.handle,
      postId: post.id,
      url: channelWebUrl(channel.handle, post.id),
    },
  };
}

/** A post that may still be pushed: live, in a live standard channel. */
function pushable(found: { post: ChannelPostRow; channel: ChannelRow } | undefined): boolean {
  return (
    found !== undefined &&
    found.channel.kind === 'standard' &&
    found.channel.state === 'live' &&
    found.post.state === 'live'
  );
}

/**
 * One pass over the channel push outbox: claims due rows, expands each claimed fan-out by one page of followers, and
 * pushes each claimed device row. Returns counts rather than throwing: a failing row is retried on its own.
 */
export async function runChannelPushTick(
  deps: ChannelPushDeps = {},
): Promise<ChannelPushTickResult> {
  const db = deps.db ?? getDb();
  const realtime = deps.realtime ?? getRealtime();
  const push = deps.push ?? ((devices, notification) => sendPush(devices, notification));
  const leaseOwner = deps.leaseOwner ?? `allo-channel-push-${randomUUID()}`;
  const now = deps.now ?? (() => new Date());
  const result: ChannelPushTickResult = {
    claimed: 0,
    expanded: 0,
    pushed: 0,
    skipped: 0,
    rejected: 0,
    deferred: 0,
    dead: 0,
  };

  const claimed = await claimDuePushes(
    { leaseOwner, leaseMs: DELIVERY_LEASE_MS, limit: CHANNEL_PUSH_BATCH, now: now() },
    db,
  );
  result.claimed = claimed.length;
  if (claimed.length === 0) return result;
  const posts = await findPostsWithChannels([...new Set(claimed.map((row) => row.postId))], db);

  const retry = async (row: PushOutboxRow, error: string) => {
    if (row.attempts >= MAX_DELIVERY_ATTEMPTS) {
      await settlePush(row.id, leaseOwner, 'dead', db);
      result.dead += 1;
      return;
    }
    await deferPush(
      row.id,
      leaseOwner,
      { availableAt: new Date(now().getTime() + backoffMs(row.attempts)), error },
      db,
    );
    result.deferred += 1;
  };

  for (const fanout of claimed.filter((row) => row.instanceId === null)) {
    const found = posts.get(fanout.postId);
    if (!found || !pushable(found)) {
      await settlePush(fanout.id, leaseOwner, 'done', db);
      result.skipped += 1;
      continue;
    }
    try {
      const page = await listUnmutedFollowersPage(
        found.channel.id,
        fanout.cursor,
        CHANNEL_PUSH_BATCH,
        db,
      );
      const followers = page.filter((accountId) => accountId !== found.post.writtenByAccountId);
      const instances = await listActiveInstancesForAccounts(followers, db);
      const targets = await findPushTargets(
        instances.map((instance) => instance.id),
        db,
      );
      const withToken = targets
        .filter((target) => target.pushProvider && target.pushToken)
        .map((target) => target.instanceId);
      const last = page.length < CHANNEL_PUSH_BATCH ? null : (page[page.length - 1] ?? null);
      if (await expandFanoutPage({ fanout, leaseOwner, instanceIds: withToken, last }, db))
        result.expanded += 1;
    } catch (error) {
      logger.error('[Channels] expanding a post push failed', { postId: fanout.postId, error });
      await retry(fanout, error instanceof Error ? error.message : String(error));
    }
  }

  const byPost = new Map<string, PushOutboxRow[]>();
  for (const row of claimed) {
    if (row.instanceId === null) continue;
    byPost.set(row.postId, [...(byPost.get(row.postId) ?? []), row]);
  }
  for (const [postId, rows] of byPost) {
    try {
      await pushPost(posts.get(postId), rows);
    } catch (error) {
      logger.error('[Channels] pushing a post failed', { postId, error });
      for (const row of rows)
        await retry(row, error instanceof Error ? error.message : String(error));
    }
  }
  return result;

  async function pushPost(
    found: { post: ChannelPostRow; channel: ChannelRow } | undefined,
    rows: readonly PushOutboxRow[],
  ): Promise<void> {
    if (!found || !pushable(found)) {
      for (const row of rows) await settlePush(row.id, leaseOwner, 'done', db);
      result.skipped += rows.length;
      return;
    }
    const targets = new Map(
      (
        await findPushTargets(
          rows.map((row) => row.instanceId as string),
          db,
        )
      ).map((target) => [target.instanceId, target]),
    );
    // One notification per phone: a device whose phone has the account's preferred app takes none (oneDevice.ts).
    const yielding = await devicesThatYield([...targets.values()], db);
    const sending: { row: PushOutboxRow; instanceId: string; device: PushDevice }[] = [];
    for (const row of rows) {
      const target = targets.get(row.instanceId as string);
      if (!target || target.status !== 'active') {
        await settlePush(row.id, leaseOwner, 'dead', db);
        result.dead += 1;
      } else if (
        !target.pushProvider ||
        !target.pushToken ||
        yielding.has(target.instanceId) ||
        (await realtime.isInstanceConnected(target.instanceId))
      ) {
        await settlePush(row.id, leaseOwner, 'done', db);
        result.skipped += 1;
      } else {
        sending.push({
          row,
          instanceId: target.instanceId,
          device: pushDeviceFor(target.pushProvider, target.pushToken),
        });
      }
    }
    if (sending.length === 0) return;
    const outcome = await push(
      sending.map((entry) => entry.device),
      channelPostNotification(found.channel, found.post),
    );
    const rejected = new Set(outcome.rejected);
    const failed = new Set(outcome.failed);
    for (const entry of sending) {
      if (rejected.has(entry.device.token)) {
        await clearRejectedPushToken(entry.instanceId, entry.device.token, db);
        await settlePush(entry.row.id, leaseOwner, 'done', db);
        result.rejected += 1;
      } else if (failed.has(entry.device.token)) {
        await retry(entry.row, 'push transient failure');
      } else {
        await settlePush(entry.row.id, leaseOwner, 'done', db);
        result.pushed += 1;
      }
    }
  }
}
