/**
 * Who may start a chat with whom, and where it lands (`chatAcceptance.ts`), over stand-in reads: a block either way
 * (Allo's or Oxy's) stops it, "nobody" stops everyone, a followed sender lands in the chats, anyone else lands in the
 * Requests under "everyone" and is stopped under "following".
 */
import { describe, expect, it } from 'bun:test';
import {
  chatAcceptance,
  requireChatAcceptance,
  type ChatAcceptanceReads,
} from '../../services/platform/chatAcceptance';
import { isAlloHttpError } from '../../utils/httpErrors';

const SENDER = { accountId: 'sender-1', accessToken: 'token-1' };
const RECIPIENT = 'recipient-1';

function reads(
  over: Partial<Record<keyof ChatAcceptanceReads, unknown>> = {},
): ChatAcceptanceReads {
  return {
    alloBlocked: async () => (over.alloBlocked as boolean) ?? false,
    oxyBlocked: async () => (over.oxyBlocked as boolean) ?? false,
    whoCanMessage: async () => (over.whoCanMessage as string) ?? 'everyone',
    followsSender: async () => (over.followsSender as boolean) ?? false,
  };
}

describe('chatAcceptance', () => {
  it('lands a followed sender in the chats and anyone else in the Requests under "everyone"', async () => {
    expect(await chatAcceptance(SENDER, RECIPIENT, reads({ followsSender: true }))).toEqual({
      accepts: true,
      inbox: 'accepted',
    });
    expect(await chatAcceptance(SENDER, RECIPIENT, reads())).toEqual({
      accepts: true,
      inbox: 'request',
    });
  });

  it('takes only followed senders under "following"', async () => {
    expect(
      await chatAcceptance(
        SENDER,
        RECIPIENT,
        reads({ whoCanMessage: 'following', followsSender: true }),
      ),
    ).toEqual({ accepts: true, inbox: 'accepted' });
    expect(await chatAcceptance(SENDER, RECIPIENT, reads({ whoCanMessage: 'following' }))).toEqual({
      accepts: false,
      reason: 'following',
    });
  });

  it('takes nobody under "nobody", followed or not', async () => {
    expect(
      await chatAcceptance(
        SENDER,
        RECIPIENT,
        reads({ whoCanMessage: 'nobody', followsSender: true }),
      ),
    ).toEqual({ accepts: false, reason: 'nobody' });
  });

  it("stops at a block either way, Allo's or Oxy's, whatever the setting", async () => {
    for (const blocked of [{ alloBlocked: true }, { oxyBlocked: true }]) {
      expect(
        await chatAcceptance(SENDER, RECIPIENT, reads({ ...blocked, followsSender: true })),
      ).toEqual({ accepts: false, reason: 'blocked' });
    }
  });

  it('refuses with not_accepted and its reason, and a block with forbidden', async () => {
    try {
      await requireChatAcceptance(SENDER, RECIPIENT, reads({ whoCanMessage: 'nobody' }));
      throw new Error('accepted');
    } catch (error) {
      expect(isAlloHttpError(error) && error.code).toBe('not_accepted');
      expect(isAlloHttpError(error) && error.status).toBe(403);
      expect(isAlloHttpError(error) && error.details).toEqual({ reason: 'nobody' });
    }
    // A block answers as blocks always have.
    try {
      await requireChatAcceptance(SENDER, RECIPIENT, reads({ oxyBlocked: true }));
      throw new Error('accepted');
    } catch (error) {
      expect(isAlloHttpError(error) && error.code).toBe('forbidden');
    }
    expect(await requireChatAcceptance(SENDER, RECIPIENT, reads())).toBe('request');
  });
});
