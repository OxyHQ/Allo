/**
 * Channels (ADR 0004): an Oxy account publishes, people follow and react.
 *
 * A standard channel is public: the server holds its posts in the clear and
 * the web shows them. A private one is a `channel` conversation of the MLS
 * engine; only its directory entry (name, followers, requests) lives here, and
 * its posts are conversation events.
 */
import { z } from 'zod';
import { accountIdSchema, conversationIdSchema, idSchema, isoDateSchema } from './common';

export const CHANNEL_KINDS = ['standard', 'private'] as const;
export const channelKindSchema = z.enum(CHANNEL_KINDS);
export type ChannelKind = z.infer<typeof channelKindSchema>;

export const CHANNEL_STATES = ['live', 'deleted'] as const;
export type ChannelState = (typeof CHANNEL_STATES)[number];

export const CHANNEL_FOLLOW_STATES = ['following', 'requested'] as const;
export type ChannelFollowState = (typeof CHANNEL_FOLLOW_STATES)[number];

export const CHANNEL_POST_STATES = ['live', 'deleted'] as const;
export type ChannelPostState = (typeof CHANNEL_POST_STATES)[number];

export const CHANNEL_MEDIA_KINDS = ['image', 'video', 'file'] as const;

/** ADR 0004, 5: about 6,000 MLS leaves at two or three devices each. */
export const PRIVATE_CHANNEL_MAX_FOLLOWERS = 2000;

/**
 * A follower of a private channel submits application messages of at most one
 * padded block: a reaction (ADR 0004, 5). The engine drops any other kind from
 * a non-admin; the server, which cannot read the kind, bounds the size.
 */
export const CHANNEL_FOLLOWER_MAX_MESSAGE_BYTES = 1024;
export const CHANNEL_FOLLOWER_MAX_PAYLOAD_BASE64 =
  Math.ceil(CHANNEL_FOLLOWER_MAX_MESSAGE_BYTES / 3) * 4;

export const CHANNEL_HANDLE_PATTERN = /^[a-z0-9_]{3,32}$/;
export const MAX_CHANNEL_NAME_LENGTH = 80;
export const MAX_CHANNEL_DESCRIPTION_LENGTH = 500;
export const MAX_CHANNEL_POST_TEXT_LENGTH = 4096;
export const MAX_CHANNEL_POST_MEDIA = 10;
export const MAX_CHANNEL_REACTION_LENGTH = 16;
export const MAX_CHANNEL_SOURCE_REF_LENGTH = 128;
export const MAX_CHANNEL_PAGE = 50;

/** Where a standard channel and its posts live on the web (ADR 0004, 4). */
export const CHANNEL_WEB_ORIGIN = 'https://allo.you';

export function channelWebUrl(handle: string, postId?: string): string {
  const base = `${CHANNEL_WEB_ORIGIN}/ch/${encodeURIComponent(handle)}`;
  return postId ? `${base}/${encodeURIComponent(postId)}` : base;
}

export const channelHandleSchema = z
  .string()
  .transform((v) => v.trim().toLowerCase())
  .pipe(z.string().regex(CHANNEL_HANDLE_PATTERN, 'expected 3–32 of a–z, 0–9 and _'));

const httpsUrl = z.url({ protocol: /^https$/ }).max(2048);

export const channelMediaSchema = z.object({
  kind: z.enum(CHANNEL_MEDIA_KINDS),
  url: httpsUrl,
  mime: z.string().min(1).max(255),
  width: z.number().int().positive().max(100_000).optional(),
  height: z.number().int().positive().max(100_000).optional(),
  alt: z.string().max(1000).optional(),
  bytes: z.number().int().nonnegative().optional(),
});
export type ChannelMedia = z.infer<typeof channelMediaSchema>;

export const channelViewerSchema = z.object({
  following: z.boolean(),
  requested: z.boolean(),
  muted: z.boolean(),
  admin: z.boolean(),
  /**
   * The live posts published since the reader last opened the channel (`PUT /v1/channels/:id/read`), on the
   * lists that are the reader's chats (`GET /v1/channels`, `GET /v1/channels/admin`); 0 for an admin.
   */
  unread: z.number().int().nonnegative().optional(),
});
export type ChannelViewer = z.infer<typeof channelViewerSchema>;

/** The newest live post, as the reader's chats show a channel's row: its words and the kind of its first medium. */
export const channelLastPostSchema = z.object({
  text: z.string(),
  media: z.enum(CHANNEL_MEDIA_KINDS).nullable(),
  publishedAt: isoDateSchema,
});
export type ChannelLastPost = z.infer<typeof channelLastPostSchema>;

export const channelSchema = z.object({
  id: idSchema,
  handle: z.string(),
  name: z.string(),
  description: z.string(),
  avatarUrl: z.string().nullable(),
  kind: channelKindSchema,
  ownerAccountId: accountIdSchema,
  followerCount: z.number().int().nonnegative(),
  state: z.enum(CHANNEL_STATES),
  lastPostAt: isoDateSchema.nullable(),
  createdAt: isoDateSchema,
  /** The public page; `null` for a private channel, which is never on the web. */
  url: z.string().nullable(),
  /** The private channel's conversation, only to its members. */
  conversationId: conversationIdSchema.nullable().optional(),
  viewer: channelViewerSchema.optional(),
  /** On the reader's chat lists only: the newest live post of a standard channel, `null` when there is none. */
  lastPost: channelLastPostSchema.nullable().optional(),
});
export type Channel = z.infer<typeof channelSchema>;

export const channelReactionCountSchema = z.object({
  emoji: z.string(),
  count: z.number().int().positive(),
});

export const channelPostSchema = z.object({
  id: idSchema,
  channelId: idSchema,
  text: z.string(),
  media: z.array(channelMediaSchema),
  publishedAt: isoDateSchema,
  editedAt: isoDateSchema.nullable(),
  state: z.enum(CHANNEL_POST_STATES),
  reactions: z.array(channelReactionCountSchema),
  myReaction: z.string().nullable(),
  url: z.string().nullable(),
});
export type ChannelPost = z.infer<typeof channelPostSchema>;

export const createChannelRequestSchema = z
  .object({
    ownerAccountId: accountIdSchema,
    handle: channelHandleSchema,
    name: z.string().trim().min(1).max(MAX_CHANNEL_NAME_LENGTH),
    description: z.string().trim().max(MAX_CHANNEL_DESCRIPTION_LENGTH).default(''),
    avatarUrl: httpsUrl.nullable().optional(),
    kind: channelKindSchema.default('standard'),
  })
  .superRefine((v, ctx) => {
    // A private channel and its MLS conversation are one write (`POST /v1/conversations`,
    // kind `channel`, with `channel`), so a taken handle never leaves a group behind.
    if (v.kind === 'private') {
      ctx.addIssue({
        code: 'custom',
        path: ['kind'],
        message: 'a private channel is created with its conversation: POST /v1/conversations',
      });
    }
  });
export type CreateChannelRequest = z.infer<typeof createChannelRequestSchema>;

/**
 * A private channel's fields, carried by the `POST /v1/conversations` that creates
 * its `channel` conversation: the channel and the group are created together or
 * not at all.
 */
export const newPrivateChannelSchema = z.object({
  ownerAccountId: accountIdSchema,
  handle: channelHandleSchema,
  name: z.string().trim().min(1).max(MAX_CHANNEL_NAME_LENGTH),
  description: z.string().trim().max(MAX_CHANNEL_DESCRIPTION_LENGTH).default(''),
  avatarUrl: httpsUrl.nullable().optional(),
});
export type NewPrivateChannel = z.infer<typeof newPrivateChannelSchema>;

export const updateChannelRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(MAX_CHANNEL_NAME_LENGTH).optional(),
    description: z.string().trim().max(MAX_CHANNEL_DESCRIPTION_LENGTH).optional(),
    avatarUrl: httpsUrl.nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'nothing to change');
export type UpdateChannelRequest = z.infer<typeof updateChannelRequestSchema>;

const pastDate = isoDateSchema.refine(
  (v) => Date.parse(v) <= Date.now() + 60_000,
  'publishedAt is not in the future',
);

export const createChannelPostRequestSchema = z
  .object({
    text: z.string().max(MAX_CHANNEL_POST_TEXT_LENGTH).default(''),
    media: z.array(channelMediaSchema).max(MAX_CHANNEL_POST_MEDIA).default([]),
    /** The client's idempotency key, or an import's source (`mention:<postId>`). */
    sourceRef: z.string().min(1).max(MAX_CHANNEL_SOURCE_REF_LENGTH).optional(),
    /** Only with `sourceRef`: an imported post keeps its original date. */
    publishedAt: pastDate.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.text.trim().length === 0 && v.media.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['text'], message: 'a post has text or media' });
    }
    if (v.publishedAt !== undefined && v.sourceRef === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['publishedAt'],
        message: 'only an import (with sourceRef) sets publishedAt',
      });
    }
  });
export type CreateChannelPostRequest = z.infer<typeof createChannelPostRequestSchema>;

export const updateChannelPostRequestSchema = z
  .object({
    text: z.string().max(MAX_CHANNEL_POST_TEXT_LENGTH).optional(),
    media: z.array(channelMediaSchema).max(MAX_CHANNEL_POST_MEDIA).optional(),
  })
  .refine((v) => v.text !== undefined || v.media !== undefined, 'nothing to change');
export type UpdateChannelPostRequest = z.infer<typeof updateChannelPostRequestSchema>;

export const channelReactionRequestSchema = z.object({
  emoji: z.string().trim().min(1).max(MAX_CHANNEL_REACTION_LENGTH),
});

export const channelMuteRequestSchema = z.object({ muted: z.boolean() });

export const channelPageQuerySchema = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_CHANNEL_PAGE).default(20),
});

export const channelDiscoverQuerySchema = channelPageQuerySchema.extend({
  q: z.string().trim().max(64).optional(),
});

export const channelAdminQuerySchema = z.object({
  accounts: z
    .string()
    .max(64 * 26)
    .transform((v) => v.split(',').filter(Boolean))
    .pipe(z.array(accountIdSchema).min(1).max(25)),
});

export const channelRequestSchema = z.object({
  accountId: accountIdSchema,
  requestedAt: isoDateSchema,
});

export const channelPageSchema = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

/** `channel.post` on the socket: a new post of a followed, unmuted channel. */
export const channelPostEventSchema = z.object({ channelId: idSchema, postId: idSchema });
export type ChannelPostEvent = z.infer<typeof channelPostEventSchema>;
