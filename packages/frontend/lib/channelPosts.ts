import type { Channel, ChannelMedia, ChannelPost } from '@allo/shared-types';
import { channelLinks, validId } from './links';
import { buildTimeline, type threadClock } from './chat/timeline';

function isPublic(channel: Channel, post?: ChannelPost) {
  return (
    channel.kind === 'standard' &&
    channel.state === 'live' &&
    (!post || (post.channelId === channel.id && post.state === 'live'))
  );
}

/** A post's public address belongs to its channel, even when a photo has a separate URL. */
export function channelAddress(channel: Channel, post?: ChannelPost) {
  if (!isPublic(channel, post)) return null;
  return channelLinks(channel.handle, post?.id)?.web ?? null;
}

export function channelMedia(channel: Channel, post: ChannelPost) {
  const photos: { uri: string; alt?: string; aspectRatio: number; shareUrl: string | null }[] = [];
  // Private channel events never fetch external media. A mixed post's gallery
  // pages count only images, including repeated copies of the same image.
  const media = isPublic(channel, post) ? post.media : [];
  const shareUrl = channelAddress(channel, post);
  const occurrences = new Map<string, number>();
  const entries = media.map((medium) => {
    const count = occurrences.get(medium.url) ?? 0;
    occurrences.set(medium.url, count + 1);
    const key = `${medium.url}:${count}`;
    const photoIndex = photos.length;
    if (medium.kind === 'image')
      photos.push({
        uri: medium.url,
        alt: medium.alt,
        shareUrl,
        aspectRatio: channelAspect(medium),
      });
    return { medium, key, photoIndex };
  });
  return { entries, photos };
}

function channelAspect({ width, height }: ChannelMedia) {
  return width && height && width > 0 && height > 0 ? width / height : 1;
}

export function channelPostLookup(
  channel: Channel,
  id: string | undefined,
  posts: readonly ChannelPost[],
  changes: ReadonlyMap<string, ChannelPost | null>,
) {
  if (!isPublic(channel) || !validId(id)) return;
  if (changes.has(id) || posts.some((post) => post.channelId === channel.id && post.id === id))
    return;
  return id;
}

export function channelReaction(post: ChannelPost, emoji: string) {
  return post.myReaction === emoji
    ? { method: 'DELETE' as const, body: undefined }
    : { method: 'PUT' as const, body: { emoji } };
}

// Feed pages can overlap. The focused post fills a gap until its page arrives.
// Responses to edits and reactions win over an older page, even after paging.
// A locally confirmed deletion remains a tombstone until an explicit refresh.
export function channelTurns(
  channelId: string,
  pages: readonly ChannelPost[],
  focused: ChannelPost | undefined,
  changes: ReadonlyMap<string, ChannelPost | null>,
  clock: ReturnType<typeof threadClock>,
) {
  const byId = new Map<string, ChannelPost>();
  function add(post: ChannelPost) {
    if (post.channelId !== channelId || !validId(post.id)) return;
    if (post.state === 'live') byId.set(post.id, post);
    else byId.delete(post.id);
  }
  if (focused) add(focused);
  for (const post of pages) add(post);
  for (const [id, post] of changes) {
    if (!post) byId.delete(id);
    else if (post.id === id) add(post);
  }
  // The channel itself is the single speaker. Share the chat's time breaks,
  // grouping and inverted-list ordering without treating posts as chat events.
  const messages = Array.from(byId.values(), (post) => ({
    id: post.id,
    sender: channelId,
    conversationId: channelId,
    text: post.text,
    at: Date.parse(post.publishedAt),
    pending: false,
  })).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  return buildTimeline(messages, [], channelId, '', clock).map((turn) => {
    const post = byId.get(turn.message.id);
    if (!post) throw new Error('missing_post');
    return {
      ...turn,
      post,
      reactions: post.reactions
        .filter(({ count }) => count > 0)
        .sort((a, b) => b.count - a.count)
        .map((reaction) => ({ ...reaction, mine: reaction.emoji === post.myReaction })),
    };
  });
}

export type ChannelTurn = ReturnType<typeof channelTurns>[number];
