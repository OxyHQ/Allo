/**
 * Conversations: a DM or a group, one MLS group each. The server knows who
 * is in it and which instances hold a leaf; it never knows its name.
 */
import { z } from 'zod';
import {
  accountIdSchema,
  appIdSchema,
  base64Schema,
  conversationIdSchema,
  idempotencyKeySchema,
  instanceIdSchema,
  isoDateSchema,
  nonNegativeIntSchema,
} from './common';
import { channelSchema, newPrivateChannelSchema } from './channels';
import { submitEventRequestSchema } from './events';

/** `channel`: a private channel's MLS group (ADR 0004, 5): admins send, followers only react. */
export const CONVERSATION_KINDS = ['dm', 'group', 'channel'] as const;
export const conversationKindSchema = z.enum(CONVERSATION_KINDS);
export type ConversationKind = z.infer<typeof conversationKindSchema>;

export const MEMBER_ROLES = ['owner', 'admin', 'member'] as const;
export const memberRoleSchema = z.enum(MEMBER_ROLES);
export type MemberRole = z.infer<typeof memberRoleSchema>;

export const MEMBER_STATES = ['joined', 'left', 'removed'] as const;
export const memberStateSchema = z.enum(MEMBER_STATES);
export type MemberState = z.infer<typeof memberStateSchema>;

/**
 * Where a direct conversation sits for one member (Allo's message requests): `accepted` in their chats, `request` in
 * their Requests until they accept it. Someone they do not follow lands in `request` when their "who can message you"
 * setting is everyone. The server knows only this, never what was written.
 */
export const MEMBER_INBOXES = ['accepted', 'request'] as const;
export const memberInboxSchema = z.enum(MEMBER_INBOXES);
export type MemberInbox = z.infer<typeof memberInboxSchema>;

export const LEAF_STATES = ['pending_welcome', 'active', 'removed'] as const;
export const leafStateSchema = z.enum(LEAF_STATES);
export type LeafState = z.infer<typeof leafStateSchema>;

export const MAX_GROUP_MEMBERS = 255;

/** The MLS `group_id`, base64. Chosen by the creator, unique server-wide. */
export const mlsGroupIdSchema = base64Schema(128);

export const conversationMemberSchema = z.object({
  accountId: accountIdSchema,
  role: memberRoleSchema,
  state: memberStateSchema,
  joinedAt: isoDateSchema,
  /** Absent from a server older than message requests: `accepted`. */
  inbox: memberInboxSchema.optional(),
});
export type ConversationMember = z.infer<typeof conversationMemberSchema>;

export const conversationLeafSchema = z.object({
  instanceId: instanceIdSchema,
  accountId: accountIdSchema,
  state: leafStateSchema,
  addedEpoch: nonNegativeIntSchema,
});
export type ConversationLeaf = z.infer<typeof conversationLeafSchema>;

export const conversationSummarySchema = z.object({
  id: conversationIdSchema,
  kind: conversationKindSchema,
  appId: appIdSchema,
  mlsGroupId: mlsGroupIdSchema,
  epoch: nonNegativeIntSchema,
  lastSeq: nonNegativeIntSchema,
  members: z.array(conversationMemberSchema),
  leaves: z.array(conversationLeafSchema),
  /** The calling instance's leaf state, `null` when it holds no leaf. */
  myLeafState: leafStateSchema.nullable(),
  createdByAccountId: accountIdSchema,
  createdAt: isoDateSchema,
});
export type ConversationSummary = z.infer<typeof conversationSummarySchema>;

/**
 * `POST /v1/conversations`. `memberAccountIds` are the OTHER members: exactly
 * one for a DM, up to {@link MAX_GROUP_MEMBERS} for a group. The creator is
 * implied and must not be listed. `initialCommit` is a commit at epoch 0 that
 * adds their leaves and, in its `welcome`, lets them in.
 */
export const createConversationRequestSchema = z
  .object({
    kind: conversationKindSchema,
    mlsGroupId: mlsGroupIdSchema,
    memberAccountIds: z.array(accountIdSchema).max(MAX_GROUP_MEMBERS),
    idempotencyKey: idempotencyKeySchema,
    initialCommit: submitEventRequestSchema.optional(),
    teamOperationId: z.string().min(1).max(200).optional(),
    /** A `channel` conversation's private channel (ADR 0004, 5), created in the same write. */
    channel: newPrivateChannelSchema.optional(),
  })
  .superRefine((v, ctx) => {
    if ((v.kind === 'channel') !== (v.channel !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['channel'],
        message: 'a channel conversation, and only one, carries its channel',
      });
    }
    // Its admins are the owner account's operators, each taking a seat when Oxy says so
    // (`POST /v1/channels/:id/seat`); its creation names nobody else.
    if (v.kind === 'channel' && v.memberAccountIds.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['memberAccountIds'],
        message: 'a channel conversation names no other account at creation',
      });
    }
    if (v.kind === 'dm' && v.memberAccountIds.length !== 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['memberAccountIds'],
        message: 'a dm names exactly one other account',
      });
    }
    if (new Set(v.memberAccountIds).size !== v.memberAccountIds.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['memberAccountIds'],
        message: 'an account is listed twice',
      });
    }
    if (v.initialCommit !== undefined) {
      if (v.initialCommit.kind !== 'mls_commit') {
        ctx.addIssue({
          code: 'custom',
          path: ['initialCommit', 'kind'],
          message: 'the initial commit is an mls_commit',
        });
      }
      if (v.initialCommit.epoch !== 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['initialCommit', 'epoch'],
          message: 'the initial commit is at epoch 0',
        });
      }
    }
  });
export type CreateConversationRequest = z.infer<typeof createConversationRequestSchema>;

export const createConversationResponseSchema = z.object({
  conversation: conversationSummarySchema,
  /** `false` when a DM already existed for the pair and that one was returned. */
  created: z.boolean(),
  /** A `channel` conversation's private channel. */
  channel: channelSchema.optional(),
});
export type CreateConversationResponse = z.infer<typeof createConversationResponseSchema>;

/**
 * `POST /v1/conversations/:id/reset` — REVIVE a conversation whose MLS group
 * has no active leaf left.
 *
 * A group can lose every one of them: the only device in it was revoked, or
 * the last member signed out. Nothing can be committed to such a group ever
 * again, so nobody can be added back to it — and because a DM is unique on its
 * `dm_key`, "start a new conversation with that person" returns the same dead
 * row. Without this the two of you can never speak again, which is not a thing
 * a messenger may do.
 *
 * The conversation keeps its id, its members and its `dm_key`; only the MLS
 * group underneath is replaced, by the same initial commit a creation uses.
 *
 * **The rule the server enforces is that the group is provably dead**: zero
 * leaves in state `active`. While even one is alive the reset is refused, so
 * this can never eject anybody or take over a live conversation — the one
 * device still in it would have to be revoked first, which is a thing only
 * that account can do.
 *
 * What it costs is stated rather than hidden: everything sent before the reset
 * stays unreadable. It already was. No one holds the keys, and neither a
 * history transfer nor a backup carries MLS state, so a group with no live
 * leaf was unreadable for ever before this route existed.
 */
export const resetConversationRequestSchema = z.object({
  /** The new group, which must not be any other conversation's. */
  mlsGroupId: mlsGroupIdSchema,
  idempotencyKey: idempotencyKeySchema,
  /** Epoch 0, adding every other member's devices, exactly as a creation does. */
  initialCommit: submitEventRequestSchema.optional(),
});
export type ResetConversationRequest = z.infer<typeof resetConversationRequestSchema>;

export const resetConversationResponseSchema = z.object({
  conversation: conversationSummarySchema,
});
export type ResetConversationResponse = z.infer<typeof resetConversationResponseSchema>;

/** `GET /v1/conversations` */
export const listConversationsResponseSchema = z.object({
  conversations: z.array(conversationSummarySchema),
});
export type ListConversationsResponse = z.infer<typeof listConversationsResponseSchema>;

/** `POST /v1/conversations/:id/accept`: the caller's request moves to their chats. */
export const acceptConversationResponseSchema = z.object({
  conversation: conversationSummarySchema,
});
export type AcceptConversationResponse = z.infer<typeof acceptConversationResponseSchema>;

/** `GET /v1/conversations/:id` */
export const conversationResponseSchema = z.object({
  conversation: conversationSummarySchema,
});
export type ConversationResponse = z.infer<typeof conversationResponseSchema>;

/**
 * A managed team's address (`allo.you/team/<source>/<ref>`, `docs/platform/managed-teams.md`): the product whose record
 * owns the team's policy (`homiio`) and that record's id there (a Homiio case id). Neither is a conversation id.
 */
export const managedTeamSourceSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
export const managedTeamReferenceSchema = z.string().min(1).max(200);

/**
 * `GET /v1/managed-teams/:source/:ref`: the team a member is in, answered to its members only (anyone else, and a team
 * that does not exist, is the same 404). `ownerAccountId` manages it through its source; `frozen` is true while an
 * operation of the source is unfinished (the owner resumes it, messages wait).
 */
export const managedTeamResponseSchema = z.object({
  conversationId: conversationIdSchema,
  source: managedTeamSourceSchema,
  sourceReference: managedTeamReferenceSchema,
  ownerAccountId: accountIdSchema,
  frozen: z.boolean(),
});
export type ManagedTeamResponse = z.infer<typeof managedTeamResponseSchema>;

/**
 * The `dm_key` a DM is unique on: `dm:${a}:${b}` with the two account ids in
 * lexical order, so both ends compute the same key. It names no app: one 1:1
 * conversation per pair of people, whether Allo or Mention started it. A
 * self-DM is refused rather than keyed.
 */
export function dmKeyFor(accountA: string, accountB: string): string {
  if (accountA === accountB) throw new RangeError('a dm needs two different accounts');
  return `dm:${[accountA, accountB].sort().join(':')}`;
}
