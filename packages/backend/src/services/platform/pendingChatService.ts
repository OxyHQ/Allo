/**
 * Deferred delivery (ADR 0003, 2026-12-11): a person wrote to someone with no chat device yet. The text stays sealed on
 * the sender's devices; Allo keeps only who waits for whom (`pending_chat_requests`), so that the sender's devices learn
 * the moment the recipient's first device is in the Key Transparency log (`pending.ready` on their sockets, sent with the
 * epoch that publishes it) and deliver, and so that a sender's device that was offline asks again when it comes back
 * (`readyRecipients`).
 */
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import { getDb, type AlloDatabase } from '../../db';
import { clientInstances, deviceDirectoryUpdates, pendingChatRequests } from '../../db/schema';
import { getRealtime } from '../../runtime/realtime';
import { logger } from '../../utils/logger';

/** Records that `sender` waits for `recipient`'s first device: one open request per pair, kept as it was if one is open. */
export async function openPendingChat(
  sender: string,
  recipient: string,
  db: AlloDatabase = getDb(),
): Promise<{ recipient: string; createdAt: string }> {
  await db
    .insert(pendingChatRequests)
    .values({ id: uuidv7(), senderAccountId: sender, recipientAccountId: recipient })
    .onConflictDoNothing();
  const [open] = await db
    .select({ createdAt: pendingChatRequests.createdAt })
    .from(pendingChatRequests)
    .where(
      and(
        eq(pendingChatRequests.senderAccountId, sender),
        eq(pendingChatRequests.recipientAccountId, recipient),
        isNull(pendingChatRequests.deliveredAt),
      ),
    )
    .limit(1);
  return { recipient, createdAt: (open?.createdAt ?? new Date()).toISOString() };
}

/** The recipients `sender` waits for whose first device is now published in the log: what its devices deliver to. */
export async function readyRecipients(
  sender: string,
  db: AlloDatabase = getDb(),
): Promise<string[]> {
  const open = await db
    .select({ recipient: pendingChatRequests.recipientAccountId })
    .from(pendingChatRequests)
    .where(
      and(eq(pendingChatRequests.senderAccountId, sender), isNull(pendingChatRequests.deliveredAt)),
    );
  if (open.length === 0) return [];
  const recipients = open.map((r) => r.recipient);
  const active = await db
    .selectDistinct({ account: clientInstances.accountId })
    .from(clientInstances)
    .where(
      and(inArray(clientInstances.accountId, recipients), eq(clientInstances.status, 'active')),
    );
  const activeSet = new Set(active.map((a) => a.account));
  // A device is deliverable once its directory change is in a signed epoch: the sender's engine verifies it there.
  const published = await db
    .selectDistinct({ account: deviceDirectoryUpdates.accountId })
    .from(deviceDirectoryUpdates)
    .where(
      and(
        inArray(deviceDirectoryUpdates.accountId, recipients),
        isNotNull(deviceDirectoryUpdates.publishedEpoch),
      ),
    );
  const publishedSet = new Set(published.map((p) => p.account));
  return recipients.filter((r) => activeSet.has(r) && publishedSet.has(r));
}

/** A sender's device delivered what was queued for `recipient`: the request closes (a later wait opens a new one). */
export async function closePendingChat(
  sender: string,
  recipient: string,
  db: AlloDatabase = getDb(),
): Promise<void> {
  await db
    .update(pendingChatRequests)
    .set({ deliveredAt: new Date() })
    .where(
      and(
        eq(pendingChatRequests.senderAccountId, sender),
        eq(pendingChatRequests.recipientAccountId, recipient),
        isNull(pendingChatRequests.deliveredAt),
      ),
    );
}

/** After an epoch: every sender waiting for one of `accounts` hears `pending.ready` for it, and its devices deliver. */
export async function announcePendingReady(
  accounts: readonly string[],
  db: AlloDatabase = getDb(),
): Promise<void> {
  if (accounts.length === 0) return;
  const waiting = await db
    .select({
      sender: pendingChatRequests.senderAccountId,
      recipient: pendingChatRequests.recipientAccountId,
    })
    .from(pendingChatRequests)
    .where(
      and(
        inArray(pendingChatRequests.recipientAccountId, [...accounts]),
        isNull(pendingChatRequests.deliveredAt),
      ),
    );
  const byRecipient = new Map<string, string[]>();
  for (const row of waiting)
    byRecipient.set(row.recipient, [...(byRecipient.get(row.recipient) ?? []), row.sender]);
  for (const [recipient, senders] of byRecipient)
    getRealtime().pendingReady(senders, { recipient });
}

/** {@link announcePendingReady} without awaiting it: an epoch's announcement never waits on, or fails with, this. */
export function announcePendingReadySoon(accounts: readonly string[]): void {
  announcePendingReady(accounts).catch((error) =>
    logger.warn('pending.ready announcement failed', {
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

/** The senders waiting for `recipient`'s first device (open requests): what their message requests count reads. */
export async function waitingSenders(
  recipient: string,
  db: AlloDatabase = getDb(),
): Promise<string[]> {
  const rows = await db
    .select({ sender: pendingChatRequests.senderAccountId })
    .from(pendingChatRequests)
    .where(
      and(
        eq(pendingChatRequests.recipientAccountId, recipient),
        isNull(pendingChatRequests.deliveredAt),
      ),
    );
  return [...new Set(rows.map((row) => row.sender))];
}
