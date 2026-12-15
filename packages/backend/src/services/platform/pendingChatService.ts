/**
 * Deferred delivery (ADR 0003, 2026-12-11): a person wrote to someone with no chat device yet. The text stays sealed on
 * the sender's devices; Allo keeps only who waits for whom (`pending_chat_requests`), so that the sender's devices learn
 * the moment the recipient's first device is in the Key Transparency log (`pending.ready` on their sockets, sent with the
 * epoch that publishes it) and deliver, and so that a sender's device that was offline asks again when it comes back
 * (`readyRecipients`).
 */
import { and, count, eq, inArray, isNull } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import { getDb, type AlloDatabase } from '../../db';
import { accountsWithPublishedDevice } from '../../db/platform/deviceDirectoryRepository';
import { pendingChatRequests } from '../../db/schema';
import { AlloHttpError } from '../../utils/httpErrors';
import { getRealtime } from '../../runtime/realtime';
import { logger } from '../../utils/logger';

/**
 * The most people one account may wait for at once. A wait is a promise to tell the sender when someone joins, and the
 * recipient sees it among their message requests the day they do: a sender filling that list for thousands of accounts
 * is spam, not a person writing to friends who are not on Allo yet.
 */
export const PENDING_CHATS_OPEN_MAX = 50;

/**
 * Records that `sender` waits for `recipient`'s first device: one open request per pair, kept as it was if one is open. A
 * new wait past `PENDING_CHATS_OPEN_MAX` open ones is `rate_limited`; the sender's devices close a wait once delivered.
 */
export async function openPendingChat(
  sender: string,
  recipient: string,
  db: AlloDatabase = getDb(),
): Promise<{ recipient: string; createdAt: string }> {
  const [already] = await db
    .select({ id: pendingChatRequests.id })
    .from(pendingChatRequests)
    .where(
      and(
        eq(pendingChatRequests.senderAccountId, sender),
        eq(pendingChatRequests.recipientAccountId, recipient),
        isNull(pendingChatRequests.deliveredAt),
      ),
    )
    .limit(1);
  if (!already) {
    const [open] = await db
      .select({ n: count() })
      .from(pendingChatRequests)
      .where(
        and(
          eq(pendingChatRequests.senderAccountId, sender),
          isNull(pendingChatRequests.deliveredAt),
        ),
      );
    if ((open?.n ?? 0) >= PENDING_CHATS_OPEN_MAX) {
      throw new AlloHttpError(
        'rate_limited',
        `An account waits for at most ${PENDING_CHATS_OPEN_MAX} people at once`,
        { max: PENDING_CHATS_OPEN_MAX },
      );
    }
  }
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

/**
 * The recipients `sender` waits for who have a device in the Key Transparency log now (its latest published change an
 * addition): what its devices deliver to. The log decides, as the sender's engine will when it verifies the device; a
 * device the instance table calls active but no epoch has published, or one the log has since revoked, is not ready.
 */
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
  const listed = await accountsWithPublishedDevice(recipients, db);
  return recipients.filter((r) => listed.has(r));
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
