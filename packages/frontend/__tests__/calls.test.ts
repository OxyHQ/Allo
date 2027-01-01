import { describe, expect, it } from 'bun:test';
import type { Call } from '@allo/shared-types';
import { admittedSignal } from '../lib/calls/runtime';
import { mediaRoster } from '../lib/calls/context';
import type { Signal } from '../lib/calls/events';

const origin = { accountId: 'sourceAccount', instanceId: 'sourceDevice' };
const peer = { accountId: 'recipientAccount', instanceId: 'recipientDevice' };
const waiting = { accountId: 'unknownAccount', instanceId: 'waitingDevice' };
const now = new Date().toISOString();
const call: Call = {
  id: 'call-example',
  conversationId: 'verified-chat',
  state: 'active',
  mode: 'video',
  group: false,
  relayed: false,
  initiatorAccountId: origin.accountId,
  initiatorInstanceId: origin.instanceId,
  startedAt: now,
  answeredAt: now,
  ringExpiresAt: null,
  endedAt: null,
  endReason: null,
  participants: [
    { ...peer, state: 'joined', joinedAt: now, leftAt: null },
    { ...waiting, state: 'ringing', joinedAt: null, leftAt: null },
  ],
};
function event(sender: Signal['sender'], kind: Signal['message']['kind']): Signal {
  return {
    kind: 'signal',
    conversationId: call.conversationId,
    sender,
    message: { v: 1, t: 'call', ctl: true, callId: call.id, kind },
  };
}
describe('call authority', () => {
  it('admits only the initiator’s offer and a joined device’s answer for that call and conversation', () => {
    expect(admittedSignal(call, event(origin, 'offer'), peer.instanceId)).toBe(true);
    expect(admittedSignal(call, event(peer, 'answer'), origin.instanceId)).toBe(true);
    expect(admittedSignal(call, event(peer, 'offer'), origin.instanceId)).toBe(false);
    expect(admittedSignal(call, event(waiting, 'answer'), origin.instanceId)).toBe(false);
    expect(
      admittedSignal(
        call,
        event({ ...peer, accountId: waiting.accountId }, 'answer'),
        origin.instanceId,
      ),
    ).toBe(false);
    expect(admittedSignal(call, event(origin, 'offer'), 'unenrolled')).toBe(false);
    expect(
      admittedSignal(
        call,
        { ...event(origin, 'offer'), conversationId: 'another-chat' },
        peer.instanceId,
      ),
    ).toBe(false);
    expect(
      admittedSignal({ ...call, id: 'different-call' }, event(origin, 'offer'), peer.instanceId),
    ).toBe(false);
    expect(
      admittedSignal({ ...call, state: 'ended' }, event(origin, 'offer'), peer.instanceId),
    ).toBe(false);
  });
  it('accepts room keys only from the origin or a joined seat in an active group call', () => {
    const group = { ...call, group: true, relayed: true };
    expect(mediaRoster(group).participants[0]).toMatchObject({ ...origin, state: 'joined' });
    expect(mediaRoster(group).participants).toHaveLength(3);
    expect(group.participants).toHaveLength(2);
    expect(admittedSignal(group, event(origin, 'key'), peer.instanceId)).toBe(true);
    expect(admittedSignal(group, event(peer, 'key'), origin.instanceId)).toBe(true);
    expect(admittedSignal(group, event(waiting, 'key'), origin.instanceId)).toBe(false);
    expect(admittedSignal(group, event(peer, 'end'), origin.instanceId)).toBe(false);
    expect(admittedSignal(group, event(origin, 'offer'), peer.instanceId)).toBe(false);
    expect(
      admittedSignal({ ...group, state: 'ringing' }, event(peer, 'key'), origin.instanceId),
    ).toBe(false);
    expect(mediaRoster({ ...group, state: 'ended' }).participants).toHaveLength(2);
  });
});
