/**
 * Who may start a chat with whom (Allo's chat settings and message requests), on Allo's `/api` as the person's Oxy
 * session, so an app asks before it offers a chat (a profile's Chat button) without being a chat device:
 *
 *   GET /api/chat-privacy/accepts/:accountId  → {accepts, reason?, inbox?}  whether the caller may start a chat with them
 *   GET /api/chat-privacy/requests            → {count}                      the caller's message requests waiting
 *
 * The person's own setting is `privacy.whoCanMessage` of `/api/profile/settings/me` (and `PUT /api/profile/settings`).
 * The same rule is enforced where a direct conversation or a pending chat is made (`not_accepted`).
 */
import { z } from 'zod';
import { memberInboxSchema } from './conversations';

/** Who may start a chat with a person: anyone (someone they do not follow lands in Requests), the people they follow, nobody. */
export const WHO_CAN_MESSAGE = ['everyone', 'following', 'nobody'] as const;
export const whoCanMessageSchema = z.enum(WHO_CAN_MESSAGE);
export type WhoCanMessage = z.infer<typeof whoCanMessageSchema>;

/** Why a chat cannot be started: a block either way, their setting says nobody, or only people they follow. */
export const CHAT_REFUSALS = ['blocked', 'nobody', 'following'] as const;
export const chatRefusalSchema = z.enum(CHAT_REFUSALS);
export type ChatRefusal = z.infer<typeof chatRefusalSchema>;

export const chatAcceptanceResponseSchema = z.object({
  accepts: z.boolean(),
  /** Why not, when `accepts` is false. */
  reason: chatRefusalSchema.optional(),
  /** Where a new chat lands for them, when `accepts` is true. */
  inbox: memberInboxSchema.optional(),
});
export type ChatAcceptanceResponse = z.infer<typeof chatAcceptanceResponseSchema>;

export const chatRequestsCountResponseSchema = z.object({
  count: z.number().int().min(0),
});
export type ChatRequestsCountResponse = z.infer<typeof chatRequestsCountResponseSchema>;
