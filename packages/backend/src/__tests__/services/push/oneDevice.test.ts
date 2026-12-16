/** One notification per phone (`services/push/oneDevice.ts`): which devices yield, without a database. */
import { describe, expect, it } from 'bun:test';
import { ALLO_APPLICATION_ID } from '../../../config/oxyApplication';
import { yieldingAmong } from '../../../services/push/oneDevice';

const MENTION = 'mention-application';
const device = (
  instanceId: string,
  app: string | null,
  oxyDeviceId: string | null,
  accountId = 'alice',
) => ({
  instanceId,
  accountId,
  clientApplicationId: app,
  oxyDeviceId,
});

describe('yieldingAmong', () => {
  it('Allo takes the notification for its phone; Mention on the same phone yields', () => {
    expect([
      ...yieldingAmong([device('m', MENTION, 'phone'), device('a', ALLO_APPLICATION_ID, 'phone')]),
    ]).toEqual(['m']);
  });

  it('a phone with only Mention still rings', () => {
    expect(yieldingAmong([device('m', MENTION, 'phone')]).size).toBe(0);
  });

  it('two phones ring once each; another account on the same phone rings too', () => {
    const out = yieldingAmong([
      device('a1', ALLO_APPLICATION_ID, 'phone-1'),
      device('m1', MENTION, 'phone-1'),
      device('m2', MENTION, 'phone-2'),
      device('b', MENTION, 'phone-1', 'bob'),
    ]);
    expect([...out]).toEqual(['m1']);
  });

  it('a device with no Oxy device id is its own phone: never yields, nothing lost', () => {
    expect(
      yieldingAmong([device('a', ALLO_APPLICATION_ID, null), device('m', MENTION, null)]).size,
    ).toBe(0);
  });

  it('two devices of the same app on one phone: the lowest id rings, always the same one', () => {
    expect([
      ...yieldingAmong([device('m-b', MENTION, 'phone'), device('m-a', MENTION, 'phone')]),
    ]).toEqual(['m-b']);
  });
});
