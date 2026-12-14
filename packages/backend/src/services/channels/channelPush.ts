/**
 * A new standard channel post, pushed to its followers (ADR 0004 §3, owner 2026-12-14: on by default).
 *
 * - Who: every active device of each follower who has not muted the channel and holds a push token, except the writer's
 *   own devices and a device with a live socket (it already took `channel.post` and refreshes the feed itself).
 * - What: a standard channel is public, so the push carries the channel's name and the post's opening words (or what
 *   its media is); its data is where a tap goes: `{ kind, channelId, handle, postId, url }`.
 * - When: once per post, after it is written. `createPost` calls this only for a post it created that is not an import
 *   (an import keeps its old date and tells nobody), so a retried publish (the same `sourceRef`) never pushes twice.
 * - Delivery is best effort, like the socket: a rejected token is cleared, a transient failure is logged, and the post
 *   is there in the feed either way. Nothing here can fail the publish.
 *
 * `muted` on the follow is the one switch ("Turn off notifications"); there is no second flag.
 */

import { channelWebUrl } from '@allo/shared-types';
import { getDb, type AlloDatabase } from '../../db';
import {
  listUnmutedFollowerIds,
  type ChannelPostRow,
  type ChannelRow,
} from '../../db/channels/channelRepository';
import {
  clearRejectedPushToken,
  findPushTargets,
  listActiveInstancesForAccounts,
} from '../../db/platform/instanceRepository';
import type { PushPlatform } from '../../config/push';
import { getRealtime, type Realtime } from '../../runtime/realtime';
import { logger } from '../../utils/logger';
import type { PushDevice, PushNotification } from '../push/delivery';
import { sendPush, type PushDispatchResult } from '../push/dispatch';

/** Devices per send: FCM's `sendEach` takes up to 500 messages. */
export const CHANNEL_PUSH_BATCH = 500;
/** How much of a post's words a push shows. */
export const CHANNEL_PUSH_BODY_MAX = 140;

const PLATFORM_BY_PROVIDER: Record<'fcm' | 'apns', PushPlatform> = {
  fcm: 'android',
  apns: 'ios',
};

export type ChannelPushSender = (
  devices: readonly PushDevice[],
  notification: PushNotification,
) => Promise<PushDispatchResult>;

export interface ChannelPushDeps {
  db?: AlloDatabase;
  realtime?: Realtime;
  push?: ChannelPushSender;
}

export interface ChannelPushResult {
  devices: number;
  rejected: number;
  transientFailure: boolean;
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

/** Pushes one new standard post to its followers' devices. Never throws. */
export async function announceChannelPost(
  channel: ChannelRow,
  post: ChannelPostRow,
  deps: ChannelPushDeps = {},
): Promise<ChannelPushResult> {
  const result: ChannelPushResult = { devices: 0, rejected: 0, transientFailure: false };
  if (channel.kind !== 'standard' || channel.state !== 'live' || post.state !== 'live')
    return result;
  const db = deps.db ?? getDb();
  const realtime = deps.realtime ?? getRealtime();
  const push = deps.push ?? ((devices, notification) => sendPush(devices, notification));
  try {
    const followers = (await listUnmutedFollowerIds(channel.id, db)).filter(
      (accountId) => accountId !== post.writtenByAccountId,
    );
    if (followers.length === 0) return result;
    const instances = await listActiveInstancesForAccounts(followers, db);
    const targets = await findPushTargets(
      instances.map((instance) => instance.id),
      db,
    );
    const reachable: { instanceId: string; device: PushDevice }[] = [];
    for (const target of targets) {
      if (target.status !== 'active' || !target.pushProvider || !target.pushToken) continue;
      if (await realtime.isInstanceConnected(target.instanceId)) continue;
      reachable.push({
        instanceId: target.instanceId,
        device: { platform: PLATFORM_BY_PROVIDER[target.pushProvider], token: target.pushToken },
      });
    }
    const notification = channelPostNotification(channel, post);
    for (let start = 0; start < reachable.length; start += CHANNEL_PUSH_BATCH) {
      const batch = reachable.slice(start, start + CHANNEL_PUSH_BATCH);
      const outcome = await push(
        batch.map((entry) => entry.device),
        notification,
      );
      result.devices += batch.length;
      result.transientFailure ||= outcome.hasTransientFailure;
      const rejected = new Set(outcome.rejected);
      for (const entry of batch) {
        if (!rejected.has(entry.device.token)) continue;
        await clearRejectedPushToken(entry.instanceId, entry.device.token, db);
        result.rejected += 1;
      }
    }
    if (result.transientFailure)
      logger.warn('[Channels] some devices did not take a post push', {
        channelId: channel.id,
        postId: post.id,
      });
  } catch (error) {
    logger.error('[Channels] pushing a post failed', {
      channelId: channel.id,
      postId: post.id,
      error,
    });
  }
  return result;
}

/** The pushes still going out, so a shutdown (and a test) can wait for them. */
const inFlight = new Set<Promise<unknown>>();

/** Starts the push of a new post without holding up the publish. */
export function announceInBackground(
  channel: ChannelRow,
  post: ChannelPostRow,
  deps: ChannelPushDeps = {},
): void {
  const pending = announceChannelPost(channel, post, deps).finally(() => inFlight.delete(pending));
  inFlight.add(pending);
}

/** Waits for every push started so far. */
export async function settleChannelAnnouncements(): Promise<void> {
  await Promise.all([...inFlight]);
}
