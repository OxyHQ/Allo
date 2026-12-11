/**
 * Deferred delivery (ADR 0003, 2026-12-11): a person writes to someone with no chat device yet. The message stays sealed
 * on the sender's devices; Allo keeps only who waits for whom. No content crosses any of these.
 *
 *   POST   /v1/pending-chats           {recipient}   the sender's device records the wait (idempotent per pair)
 *   GET    /v1/pending-chats/ready     → {ready}     the recipients waited for whose first device is in the log now
 *   DELETE /v1/pending-chats/:account                the sender's device delivered: the wait closes
 *
 * and the socket's `pending.ready` {recipient} to the sender's account when that first device is published.
 */
import { z } from 'zod';
import { accountIdSchema } from './common';

export const openPendingChatRequestSchema = z.object({ recipient: accountIdSchema }).strict();
export type OpenPendingChatRequest = z.infer<typeof openPendingChatRequestSchema>;

export const openPendingChatResponseSchema = z.object({
  recipient: accountIdSchema,
  createdAt: z.string(),
});
export type OpenPendingChatResponse = z.infer<typeof openPendingChatResponseSchema>;

export const readyPendingChatsResponseSchema = z.object({ ready: z.array(accountIdSchema) });
export type ReadyPendingChatsResponse = z.infer<typeof readyPendingChatsResponseSchema>;

/** `pending.ready`: an account a sender's device waited for has a device in the log now. */
export const pendingReadyEventSchema = z.object({ recipient: accountIdSchema });
export type PendingReadyEvent = z.infer<typeof pendingReadyEventSchema>;
