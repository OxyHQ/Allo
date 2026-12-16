/**
 * A device's keys and state, the real engine against the real backend: the X25519 transfer key every device registers
 * with, a state that survives a restart, a state that is lost and replaced (never duplicated), and the proof that the
 * server never holds a byte of plaintext.
 *
 * Same harness as the other integration suites (`harness.ts`).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { eq, isNull } from 'drizzle-orm';
import { APP_ASSERTION_HEADER } from '@allo/shared-types';
import * as schema from '../../db/schema';
import { harnessAssertion } from '../platform/harness';
import { registerFixtureActor } from '../platform/oxySafetyFixture';
import { Harness, stopAll, waitFor, waitForText, waitHeld } from './harness';

const h = new Harness();
beforeAll(() => h.boot(), 180_000);
afterAll(() => h.shutdown());

async function instanceRow(id: string) {
  const [row] = await h.db
    .select()
    .from(schema.clientInstances)
    .where(eq(schema.clientInstances.id, id));
  return row;
}

describe('a device that lost its state', () => {
  it('registers again in place of the device it was (`replaces`): the old one is revoked in the same step, leaves the log and the DM, and the new one reads what follows', async () => {
    const aliceId = h.account('alice');
    const bobId = h.account('bob');
    const alice = await h.install(aliceId, 'Alice');
    const bobOld = await h.install(bobId, 'Bob', { platform: 'android' });
    const one = h.unique('one');
    await alice.send(one, bobId);
    const conv = alice.heldWith(bobId)!;
    await waitForText(bobOld, conv.id, one);
    await bobOld.stop();

    // The same installation, its state gone: it names the device it was.
    const bobNew = await h.install(bobId, 'Bob', {
      platform: 'android',
      replaces: bobOld.deviceId,
    });
    expect(bobNew.registration?.replaced).toBe(bobOld.deviceId);
    expect(bobNew.deviceId).not.toBe(bobOld.deviceId);
    expect((await instanceRow(bobOld.deviceId)).status).toBe('revoked');
    expect((await instanceRow(bobNew.deviceId)).status).toBe('active');
    // The log lists the new device alone.
    expect((await alice.lookUp(bobId))?.devices.map((d) => d.id)).toEqual([bobNew.deviceId]);
    expect((await bobNew.devices()).map((d) => d.id)).toEqual([bobNew.deviceId]);

    // The elector takes the old leaf out once the log has dropped it; Alice's next message brings the new device in.
    await waitFor(async () => {
      await alice.sync();
      const old = (await h.leavesOf(conv.id)).find((l) => l.instanceId === bobOld.deviceId);
      return old?.state === 'removed' && old.removedEpoch !== null;
    }, 30_000);
    expect((await alice.members(conv.id)).map((m) => m.instanceId)).not.toContain(bobOld.deviceId);
    const two = h.unique('two');
    await alice.send(two, bobId);
    await waitHeld(bobNew, conv.id);
    await waitForText(bobNew, conv.id, two);
    expect(bobNew.texts(conv.id)).toEqual([two]); // from its join onward
    const back = h.unique('back');
    await bobNew.send(back, aliceId);
    await waitForText(alice, conv.id, back);
    await stopAll(alice, bobNew);
  }, 90_000);
});

describe('a device that keeps its state', () => {
  it('starts again as the same device, with its keys and its chats, and registers nothing', async () => {
    const aliceId = h.account('alice');
    const bobId = h.account('bob');
    const alice = await h.install(aliceId, 'Alice');
    const bob = await h.install(bobId, 'Bob', { platform: 'android' });
    const one = h.unique('one');
    await alice.send(one, bobId);
    const conv = alice.heldWith(bobId)!;
    await waitForText(bob, conv.id, one);
    const devicesBefore = await h.db
      .select()
      .from(schema.clientInstances)
      .where(eq(schema.clientInstances.accountId, bobId));

    const saved = await bob.quit();
    const again = await h.reopen(saved);
    expect(again.deviceId).toBe(bob.deviceId);
    expect(again.texts(conv.id)).toEqual([one]);
    expect(
      await h.db
        .select()
        .from(schema.clientInstances)
        .where(eq(schema.clientInstances.accountId, bobId)),
    ).toHaveLength(devicesBefore.length);
    const two = h.unique('two');
    await alice.send(two, bobId);
    await waitForText(again, conv.id, two);
    await stopAll(alice, again);
  }, 60_000);
});

describe('transfer keys', () => {
  it('registration without a transfer key is refused by the contract, and every device the engine registered carries its own', async () => {
    const bobId = h.account('bob');
    // The contract: `transferPublicKey` is required on `POST /v1/devices`.
    const res = await fetch(`${h.baseUrl}/v1/devices`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${registerFixtureActor(bobId)}`,
        [APP_ASSERTION_HEADER]: harnessAssertion(bobId),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        platform: 'android',
        displayName: 'raw',
        signingPublicKey: Buffer.alloc(32, 1).toString('base64'),
      }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'validation_failed',
    );
    expect(
      await h.db
        .select()
        .from(schema.clientInstances)
        .where(eq(schema.clientInstances.accountId, bobId)),
    ).toEqual([]);

    // The engine's X25519 transfer key is the one the server holds, and it stays the device's across a restart.
    const bob = await h.install(bobId, 'Bob', { platform: 'android' });
    const key = await bob.engine.call<string>('transferKey');
    expect(key).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect((await instanceRow(bob.deviceId)).transferPublicKey).toBe(key);
    const again = await h.reopen(await bob.quit());
    expect(await again.engine.call<string>('transferKey')).toBe(key);
    await stopAll(again);

    // Every device this suite registered has a transfer key.
    const rows = await h.db.select().from(schema.clientInstances);
    expect(rows.length).toBeGreaterThanOrEqual(5);
    expect(
      await h.db
        .select({ id: schema.clientInstances.id })
        .from(schema.clientInstances)
        .where(isNull(schema.clientInstances.transferPublicKey)),
    ).toEqual([]);
  }, 60_000);
});

describe('plaintext', () => {
  it('no event payload or blob on the server contains the text of any message sent above', async () => {
    expect(h.sent.length).toBeGreaterThanOrEqual(5);
    const material = [...(await h.allPayloads()), ...(await h.allBlobBytes())];
    expect(material.length).toBeGreaterThan(h.sent.length);
    for (const text of h.sent) {
      const needle = Buffer.from(text, 'utf8');
      expect(
        material.some((m) => m.includes(needle)),
        `server material contains "${text}"`,
      ).toBe(false);
    }
    // Control: the search finds a planted copy.
    expect(
      [...material, Buffer.from(`>${h.sent[0]}<`)].some((m) => m.includes(Buffer.from(h.sent[0]))),
    ).toBe(true);
  });
});
