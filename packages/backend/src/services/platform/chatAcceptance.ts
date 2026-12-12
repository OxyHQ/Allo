/**
 * Who may start a chat with whom, and where it lands: Allo's chat settings and message requests, decided here once and
 * enforced where a direct conversation or a pending chat is made, never only hidden in a client.
 *
 * In order:
 *
 * 1. A block either way stops it: Allo's own (`blocks`) and Oxy's (the people a person blocked in Mention or any Oxy
 *    app), Oxy's read through its contact lane with the sender's proof (`safety.contactAccess`).
 * 2. The recipient's "who can message you" (`user_settings.privacy_who_can_message`, `everyone` with no row): `nobody`
 *    stops everyone.
 * 3. Whether the recipient follows the sender (Oxy's `relationship.followsYou`, read as the sender): followed, the chat
 *    lands in their chats; not followed, it lands in their Requests when the setting is `everyone`, and is stopped when
 *    it is `following`.
 *
 * Only accounts and a setting are read; nothing written ever reaches this module.
 */
import type { ChatRefusal, MemberInbox } from '@allo/shared-types';
import { getDb, type AlloDatabase } from '../../db';
import { blockedEitherWay } from '../../db/social/blockRepository';
import { findUserSettings } from '../../db/social/userSettingsRepository';
import { oxy } from '../../oxy';
import { AlloHttpError, forbidden } from '../../utils/httpErrors';
import type { MessagingRequester } from './messagingPolicy';

export type ChatAcceptance =
  | { readonly accepts: true; readonly inbox: MemberInbox }
  | { readonly accepts: false; readonly reason: ChatRefusal };

/** The reads the decision needs, replaceable in tests. */
export interface ChatAcceptanceReads {
  /** Whether Allo's own blocks cut the two, either way. */
  alloBlocked(sender: string, recipient: string): Promise<boolean>;
  /** Whether Oxy's blocks cut the two, either way, asked with the sender's proof. */
  oxyBlocked(sender: MessagingRequester, recipient: string): Promise<boolean>;
  /** The recipient's "who can message you". */
  whoCanMessage(recipient: string): Promise<string>;
  /** Whether the recipient follows the sender, read as the sender. */
  followsSender(sender: MessagingRequester, recipient: string): Promise<boolean>;
}

/** The reads over Allo's database and Oxy. */
export function chatAcceptanceReads(db: AlloDatabase = getDb()): ChatAcceptanceReads {
  return {
    alloBlocked: async (sender, recipient) =>
      (await blockedEitherWay(db, sender, [recipient])).size > 0,
    oxyBlocked: async (sender, recipient) => {
      try {
        const answer = await oxy.safety.contactAccess(
          { targetAccountIds: [recipient] },
          { accessToken: sender.accessToken },
        );
        const item = answer.items.find((one) => one.targetAccountId === recipient);
        return item?.decision.reason === 'blocked';
      } catch {
        throw new AlloHttpError('unavailable', 'Chat settings are temporarily unavailable.');
      }
    },
    whoCanMessage: async (recipient) =>
      (await findUserSettings(db, recipient))?.privacyWhoCanMessage ?? 'everyone',
    followsSender: async (sender, recipient) => {
      try {
        const profile = await oxy.withUser(sender.accessToken, (user) => user.users.get(recipient));
        return profile.relationship?.followsYou === true;
      } catch {
        throw new AlloHttpError('unavailable', 'Chat settings are temporarily unavailable.');
      }
    },
  };
}

/** Whether `sender` may start a chat with `recipient`, and where it lands for them. */
export async function chatAcceptance(
  sender: MessagingRequester,
  recipient: string,
  reads: ChatAcceptanceReads = chatAcceptanceReads(),
): Promise<ChatAcceptance> {
  if (recipient === sender.accountId) return { accepts: true, inbox: 'accepted' };
  if (
    (await reads.alloBlocked(sender.accountId, recipient)) ||
    (await reads.oxyBlocked(sender, recipient))
  ) {
    return { accepts: false, reason: 'blocked' };
  }
  const setting = await reads.whoCanMessage(recipient);
  if (setting === 'nobody') return { accepts: false, reason: 'nobody' };
  if (await reads.followsSender(sender, recipient)) return { accepts: true, inbox: 'accepted' };
  if (setting === 'following') return { accepts: false, reason: 'following' };
  return { accepts: true, inbox: 'request' };
}

/**
 * Where a new chat with `recipient` lands for them; `forbidden` (403) across a block, `not_accepted` (403) when their chat
 * settings take none from `sender`.
 */
export async function requireChatAcceptance(
  sender: MessagingRequester,
  recipient: string,
  reads: ChatAcceptanceReads = chatAcceptanceReads(),
): Promise<MemberInbox> {
  const decision = await chatAcceptance(sender, recipient, reads);
  if ('inbox' in decision) return decision.inbox;
  // A block answers as every block always has (`forbidden`, `assertContactAllowed`); the person's chat settings are `not_accepted`.
  if (decision.reason === 'blocked') throw forbidden('Contact is unavailable');
  throw new AlloHttpError('not_accepted', 'This person does not take chats from you.', {
    reason: decision.reason,
  });
}
