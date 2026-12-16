/**
 * A person with no device yet, the real engine against the real backend.
 *
 * A message to someone the log lists no device for waits on the sender's device (AlloSDK's deferred delivery): its text
 * stays on that device, sealed with its state, and Allo records only who waits for whom (`POST /v1/pending-chats`). This
 * suite proves THIS server's half: nothing about the conversation exists on the server while the person has no device,
 * their first device's publication in the Key Transparency log reaches the sender over a real socket
 * (`pending.ready`), and the sender's device then creates the 1:1 conversation with that verified device and posts what
 * waited, in order, closing the wait.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import * as schema from '../../db/schema';
import { Harness, logMark, requestLog, stopAll, waitFor, waitForText } from './harness';

const h = new Harness();
beforeAll(() => h.boot(), 180_000);
afterAll(() => h.shutdown());

async function openWaits(sender: string, recipient: string) {
  return h.db
    .select()
    .from(schema.pendingChatRequests)
    .where(
      and(
        eq(schema.pendingChatRequests.senderAccountId, sender),
        eq(schema.pendingChatRequests.recipientAccountId, recipient),
      ),
    );
}

describe('a person with no device', () => {
  it('(a) two texts to an account with no device wait on the sender, and arrive in order once Bob installs; the server held no conversation and no text meanwhile', async () => {
    const aliceId = h.account('alice');
    const bobId = h.account('bob');
    const alice = await h.install(aliceId, 'Alice');
    const mark = logMark();

    // The log lists no device for Bob: both texts wait on Alice's device.
    const first = h.unique('first');
    const second = h.unique('second');
    expect(await alice.send(first, bobId)).toBe('queued');
    expect(await alice.send(second, bobId)).toBe('queued');
    expect(alice.queuedFor(bobId)).toEqual([first, second]);
    expect(alice.heldWith(bobId)).toBeUndefined();
    // Allo holds only the wait, with no content: no conversation, no event.
    const waits = await openWaits(aliceId, bobId);
    expect(waits).toHaveLength(1);
    expect(waits[0].deliveredAt).toBeNull();
    expect(
      await h.db
        .select()
        .from(schema.conversationMembers)
        .where(eq(schema.conversationMembers.accountId, bobId)),
    ).toEqual([]);
    expect(
      requestLog(mark).filter((r) => r.method === 'POST' && r.route === '/v1/conversations'),
    ).toEqual([]);
    expect(
      requestLog(mark).some(
        (r) => r.method === 'GET' && r.route === '/v1/kt/lookup/:accountId' && r.status === 404,
      ),
    ).toBe(true);

    // Bob installs: his device is published in the log, Alice's socket hears `pending.ready`, and her device creates the
    // conversation with his verified device and posts what waited, in order.
    const bob = await h.install(bobId, 'Bob', { platform: 'android' });
    await waitFor(() => alice.socketEvents.some((e) => e.event === 'pending.ready'), 20_000);
    await waitFor(() => alice.queuedFor(bobId).length === 0, 30_000);
    const conv = alice.heldWith(bobId)!;
    await waitForText(bob, conv.id, second, 30_000);
    expect(bob.texts(conv.id)).toEqual([first, second]);
    for (const m of bob.timeline(conv.id)) expect(m.sender).toBe(aliceId);

    // The server's view: one commit (Alice's, with a Welcome to Bob's device), Alice's two texts, Bob's leaf, and the
    // wait closed.
    const events = await h.eventsOf(conv.id);
    const commits = events.filter((e) => e.kind === 'mls_commit');
    expect(commits).toHaveLength(1);
    expect(commits[0].senderInstanceId).toBe(alice.deviceId);
    const welcomes = events.filter((e) => e.kind === 'mls_welcome');
    expect(welcomes).toHaveLength(1);
    expect(await h.recipientsOf(welcomes[0].id)).toEqual([bob.deviceId]);
    expect(
      events.filter((e) => e.kind === 'app_message' && e.senderInstanceId === alice.deviceId),
    ).toHaveLength(2);
    expect((await h.leavesOf(conv.id)).map((l) => l.instanceId).sort()).toEqual(
      [alice.deviceId, bob.deviceId].sort(),
    );
    await waitFor(async () => (await openWaits(aliceId, bobId))[0]?.deliveredAt != null);
    const ready = requestLog(mark).filter((r) => r.route === '/v1/pending-chats/ready');
    expect(ready.length).toBeGreaterThanOrEqual(1);

    // And it keeps working both ways.
    const back = h.unique('hi alice');
    await bob.send(back, aliceId);
    await waitForText(alice, conv.id, back);
    await stopAll(alice, bob);
  }, 120_000);

  it('the server held ciphertext only', async () => {
    expect(h.sent.length).toBeGreaterThan(0);
    const payloads = await h.allPayloads();
    for (const text of h.sent) {
      const needle = Buffer.from(text, 'utf8');
      expect(
        payloads.some((p) => p.includes(needle)),
        `plaintext "${text}" in a stored payload`,
      ).toBe(false);
    }
  });
});
