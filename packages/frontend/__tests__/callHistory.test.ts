import { describe, expect, it } from 'bun:test';
import { callHistory, supportsCall } from '../lib/calls/history';
import { callLabel } from '../lib/calls/log';
import { conversation, type Message } from '../lib/chat/record';
import i18n from '../lib/i18n';

const me = 'reader';
const dm = conversation('room', 'group-id', 'friend');
const club = conversation('club', 'club-id', '', true);
const call: Message = {
  id: 'event',
  conversationId: dm.id,
  sender: 'friend',
  text: '',
  pending: false,
  at: 100,
  call: { v: 1, t: 'call_log', callId: 'log-call-1', mode: 'video', outcome: 'not_answered' },
};

describe('call history', () => {
  it('offers calls only in existing direct or group chats that can ring', () => {
    expect(supportsCall(dm, me)).toBe(true);
    expect(supportsCall(club, me)).toBe(true);
    for (const room of [
      undefined,
      { ...dm, peer: me },
      { ...dm, request: true },
      { ...dm, peerLeft: true },
      { ...dm, groupId: '' },
      { ...dm, peer: '' },
      { ...club, channelId: 'news' },
    ]) {
      expect(supportsCall(room, me)).toBe(false);
    }
  });
  it('uses only delivered call events for the current conversations and deduplicates per room', () => {
    const items = callHistory(
      [
        dm,
        club,
        { ...dm, id: 'request', request: true },
        { ...dm, id: 'channel', channelId: 'news' },
      ],
      [
        { ...call, id: 'older', at: 90 },
        { ...call, id: 'pending', at: 200, pending: true },
        { ...call, conversationId: 'request' },
        { ...call, conversationId: 'channel' },
        { ...call, conversationId: 'deleted' },
        { ...call, call: undefined },
        call,
        { ...call, conversationId: club.id, id: 'outgoing', at: 110, sender: me },
      ],
      me,
    );
    expect(items.map((item) => [item.message.id, item.missed])).toEqual([
      ['outgoing', false],
      ['event', true],
    ]);
    expect(callHistory([], [call], me)).toHaveLength(0);
    expect(callHistory([dm], [call], 'friend')[0].missed).toBe(false);
  });
  it('uses the existing translator and the viewer perspective for each locale', () => {
    for (const [locale, missed, declined] of [
      ['en-US', 'Missed video call', 'You declined a video call'],
      ['es-ES', 'Perdida: videollamada', 'Rechazaste una videollamada'],
      ['it-IT', 'Persa: videochiamata', 'Hai rifiutato una videochiamata'],
    ]) {
      const t = i18n.getFixedT(locale);
      expect(callLabel(t, call, me)).toBe(missed);
      const event = {
        ...call,
        call: {
          v: 1 as const,
          t: 'call_log' as const,
          mode: 'video' as const,
          callId: 'log-call-2',
        },
      };
      expect(
        callLabel(t, { ...event, sender: me, call: { ...event.call, outcome: 'declined' } }, me),
      ).toBe(declined);
      expect(
        callLabel(
          t,
          { ...event, call: { ...event.call, outcome: 'answered', durationMs: 91000 } },
          me,
        ),
      ).toEndWith(' · 1:31');
      expect(t('calls.callBack', { name: 'Ana' })).toContain('Ana');
      expect(t('calls.more', { count: 3 })).toContain('3');
    }
  });
});
