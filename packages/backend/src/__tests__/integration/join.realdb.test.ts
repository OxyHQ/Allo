/**
 * Self-join by MLS external commit and resync, the real engine against the real backend.
 *
 * The engine proves the client half on its own (`packages/engine/tests`) and the platform suite proves the server's
 * rules with hand-made payloads (`platform/groupInfo.realdb.test.ts`). This suite is the two halves together: the
 * GroupInfo a device PUTs and posts is what THIS server stores and hands back, the external commit the engine builds from
 * it is what this server's `appendClientEvent` accepts, and every leaf, member, delivery and GroupInfo row is read back
 * from Postgres. The commit's `kind` is not a column: an external commit is recognised on the server by its sender
 * holding no leaf beforehand, no welcome following it, its leaf active at the new epoch at once, and the stored
 * GroupInfo signed by it.
 *
 * Scenario 4 is the one that matters most: the server accepts a forged joiner (a joined member row is all it checks)
 * and the honest devices must refuse it, because the log does not list it.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema';
import { HARNESS_APP } from '../platform/harness';
import { registerFixtureActor } from '../platform/oxySafetyFixture';
import { Engine, EngineError } from './engine';
import type { Submit } from './device';
import {
  Harness,
  logMark,
  requestLog,
  stopAll,
  waitFor,
  waitForText,
  waitHeld,
  waitSameEpoch,
} from './harness';

const h = new Harness();
beforeAll(() => h.boot(), 180_000);
afterAll(() => h.shutdown());

const commitsOf = async (conversationId: string) =>
  (await h.eventsOf(conversationId)).filter((e) => e.kind === 'mls_commit');
const welcomesOf = async (conversationId: string) =>
  (await h.eventsOf(conversationId)).filter((e) => e.kind === 'mls_welcome');
const conflictsSince = (mark: number) => requestLog(mark).filter((r) => r.status === 409);

async function leafRow(conversationId: string, instanceId: string) {
  return (await h.leavesOf(conversationId)).find((l) => l.instanceId === instanceId) ?? null;
}

/** The stored bytes are a real GroupInfo, not a placeholder: a fresh engine reads its leaves from them. */
async function expectRealGroupInfo(conversationId: string) {
  const row = await h.groupInfoRow(conversationId);
  expect(row, `GroupInfo of ${conversationId}`).not.toBeNull();
  const e = await Engine.create();
  await e.call('createIdentity', { accountId: 'reader', instanceId: 'reader' });
  // `joinGroup` reads the GroupInfo's tree first: an account its group does not admit is the answer a real one gets.
  await expect(
    e.call('joinGroup', { groupInfo: Buffer.from(row!.data).toString('base64') }),
  ).rejects.toMatchObject({ code: 'join_refused' });
  return row!;
}

async function memberStates(conversationId: string) {
  return (await h.memberRows(conversationId)).map((m) => [m.accountId, m.state]).sort();
}

describe('self-join by external commit', () => {
  it("(1) the creator alone: Bob's only device has no key packages, so Alice's chat starts with her leaf and its epoch-0 GroupInfo; with Alice offline Bob joins by himself, and messages flow both ways once she is back", async () => {
    const aliceId = h.account('alice');
    const bobId = h.account('bob');
    // Bob's device is in the log but has uploaded no key package: nobody can add it.
    const bobFirst = await h.install(bobId, 'Bob', { keyPackages: false, socket: false });
    const bobSaved = await bobFirst.quit();
    const alice = await h.install(aliceId, 'Alice');

    const whileOut = h.unique('while you were out');
    expect(await alice.send(whileOut, bobId)).toBe('sent');
    const conv = alice.heldWith(bobId)!;
    expect(await commitsOf(conv.id)).toEqual([]);
    expect((await h.leavesOf(conv.id)).map((l) => l.instanceId)).toEqual([alice.deviceId]);
    expect(await expectRealGroupInfo(conv.id)).toMatchObject({
      epoch: 0,
      signerInstanceId: alice.deviceId,
    });
    const aliceSaved = await alice.quit();
    const mark = logMark();

    // Bob's app starts again (now with key packages). Nobody is online to add him: he reads the GroupInfo and joins.
    const bob = await h.reopen(bobSaved, { platform: 'android' });
    expect(bob.deviceId).toBe(bobFirst.deviceId);
    expect(bob.held(conv.id)).toBeDefined();
    expect(await bob.epoch(conv.id)).toBe(1);
    expect((await bob.members(conv.id)).map((m) => m.accountId).sort()).toEqual(
      [aliceId, bobId].sort(),
    );
    // What was sent before his join is not his to read.
    expect(bob.texts(conv.id)).toEqual([]);

    // The server's view: one commit, Bob's, at epoch 0; no welcome; his leaf active at epoch 1 at once; the GroupInfo
    // of epoch 1 signed by him; the commit delivered to Alice's leaf and to nobody else.
    const commits = await commitsOf(conv.id);
    expect(commits).toHaveLength(1);
    expect(commits[0]).toMatchObject({ senderInstanceId: bob.deviceId, epoch: 0 });
    expect(await welcomesOf(conv.id)).toEqual([]);
    expect((await h.conversationRow(conv.id)).currentEpoch).toBe(1);
    expect(await leafRow(conv.id, bob.deviceId)).toMatchObject({
      state: 'active',
      addedEpoch: 1,
      removedEpoch: null,
      accountId: bobId,
    });
    expect(await leafRow(conv.id, alice.deviceId)).toMatchObject({
      state: 'active',
      addedEpoch: 0,
    });
    expect(await expectRealGroupInfo(conv.id)).toMatchObject({
      epoch: 1,
      signerInstanceId: bob.deviceId,
    });
    expect(await h.recipientsOf(commits[0].id)).toEqual([alice.deviceId]);
    expect(await memberStates(conv.id)).toEqual(
      [
        [aliceId, 'joined'],
        [bobId, 'joined'],
      ].sort(),
    );
    const gets = requestLog(mark).filter(
      (r) => r.method === 'GET' && r.route.endsWith('/group-info'),
    );
    expect(gets.length).toBeGreaterThanOrEqual(1);
    expect(gets.every((r) => r.status === 200)).toBe(true);
    expect(conflictsSince(mark)).toEqual([]); // nobody to race

    // Alice starts again on the same device, admits Bob's commit once the log vouches for his device, and traffic flows.
    const alice2 = await h.reopen(aliceSaved);
    expect(alice2.deviceId).toBe(alice.deviceId);
    await waitFor(async () => (await alice2.epoch(conv.id)) === 1, 20_000);
    const back = h.unique('hi alice');
    await bob.send(back, aliceId);
    await waitForText(alice2, conv.id, back);
    const forth = h.unique('hi bob');
    await alice2.send(forth, bobId);
    await waitForText(bob, conv.id, forth);
    expect(await commitsOf(conv.id)).toHaveLength(1);
    expect(conflictsSince(mark)).toEqual([]);
    await stopAll(alice2, bob);
  }, 120_000);

  it("(2) a second device with the first offline: Bob's desktop joins every conversation by itself; Alice admits it and her next message decrypts there; the phone, back, reads the desktop's message as its account's", async () => {
    const aliceId = h.account('alice');
    const bobId = h.account('bob');
    const alice = await h.install(aliceId, 'Alice');
    const bobPhone = await h.install(bobId, 'Bob phone', { platform: 'android' });
    const before = h.unique('before desktop');
    await alice.send(before, bobId);
    const conv = alice.heldWith(bobId)!;
    await waitForText(bobPhone, conv.id, before);
    const phoneSaved = await bobPhone.quit();
    const epochBefore = (await h.conversationRow(conv.id)).currentEpoch;
    expect(await leafRow(conv.id, bobPhone.deviceId)).toMatchObject({ state: 'active' });
    const mark = logMark();

    // The desktop registers and, with the phone offline, joins the DM on its first start.
    const bobDesktop = await h.install(bobId, 'Bob desktop');
    expect(bobDesktop.held(conv.id)).toBeDefined();
    expect((await bobDesktop.members(conv.id)).map((m) => m.accountId).sort()).toEqual(
      [aliceId, bobId, bobId].sort(),
    );

    // The join commit's sender is the desktop; no welcome followed it; its leaf is active at the new epoch.
    const commits = await commitsOf(conv.id);
    expect(commits).toHaveLength(2);
    expect(commits[0].senderInstanceId).toBe(alice.deviceId); // the first commit, with the phone
    expect(commits[1]).toMatchObject({ senderInstanceId: bobDesktop.deviceId, epoch: epochBefore });
    const welcomes = await welcomesOf(conv.id);
    expect(welcomes).toHaveLength(1); // the phone's, from the first commit
    expect(welcomes[0].seq).toBeLessThan(commits[1].seq);
    expect((await h.conversationRow(conv.id)).currentEpoch).toBe(epochBefore + 1);
    expect(await leafRow(conv.id, bobDesktop.deviceId)).toMatchObject({
      state: 'active',
      addedEpoch: epochBefore + 1,
      removedEpoch: null,
    });
    expect(
      (await h.leavesOf(conv.id)).filter((l) => l.accountId === bobId && l.state === 'active'),
    ).toHaveLength(2);
    expect(await expectRealGroupInfo(conv.id)).toMatchObject({
      epoch: epochBefore + 1,
      signerInstanceId: bobDesktop.deviceId,
    });
    expect(await h.recipientsOf(commits[1].id)).toEqual([alice.deviceId, bobPhone.deviceId].sort());
    expect(conflictsSince(mark)).toEqual([]);

    // Alice admits the desktop (in Bob's verified list) and her next message decrypts there; `before` never does.
    await waitFor(async () => (await alice.epoch(conv.id)) === epochBefore + 1, 20_000);
    const after = h.unique('after desktop');
    await alice.send(after, bobId);
    await waitForText(bobDesktop, conv.id, after, 20_000);
    expect(bobDesktop.texts(conv.id)).toEqual([after]);
    const fromDesktop = h.unique('from desktop');
    await bobDesktop.send(fromDesktop, aliceId);
    await waitForText(alice, conv.id, fromDesktop);

    // The phone returns, follows the desktop's commit, and reads the desktop's message as its own account's.
    const bobPhone2 = await h.reopen(phoneSaved);
    await waitFor(async () => (await bobPhone2.epoch(conv.id)) === epochBefore + 1, 20_000);
    const onPhone = await waitForText(bobPhone2, conv.id, fromDesktop, 20_000);
    expect(onPhone.sender).toBe(bobId);
    expect(onPhone.senderInstance).toBe(bobDesktop.deviceId);
    expect(await commitsOf(conv.id)).toHaveLength(2); // nobody added the desktop after the fact
    await stopAll(alice, bobPhone2, bobDesktop);
  }, 120_000);

  it('(3) resync: the group state thrown away, the device kept: one commit by the same device replaces its own leaf (same row), members unchanged, traffic resumes both ways', async () => {
    const aliceId = h.account('alice');
    const bobId = h.account('bob');
    const alice = await h.install(aliceId, 'Alice');
    const bob = await h.install(bobId, 'Bob', { platform: 'android' });
    const one = h.unique('one');
    await alice.send(one, bobId);
    const conv = alice.heldWith(bobId)!;
    await waitForText(bob, conv.id, one);
    const two = h.unique('two');
    await bob.send(two, aliceId);
    await waitForText(alice, conv.id, two);
    const leafBefore = await leafRow(conv.id, bob.deviceId);
    expect(leafBefore).toMatchObject({ state: 'active', addedEpoch: 1 });
    const epochBefore = (await h.conversationRow(conv.id)).currentEpoch;
    const commitsBefore = (await commitsOf(conv.id)).length;
    const mark = logMark();

    // `AlloChat.resync`: a group whose commit does not apply is deleted and joined again from the stored GroupInfo.
    expect(await bob.resyncNow(conv.id)).toBe(true);
    expect(bob.texts(conv.id)).toEqual([one, two]); // the device's record is kept

    // One resync commit, by the same device, at the epoch it had; the leaf ROW is the same one, re-added at the new
    // epoch; still exactly two leaves, both active; no welcome.
    const commits = await commitsOf(conv.id);
    expect(commits).toHaveLength(commitsBefore + 1);
    const resync = commits[commits.length - 1];
    expect(resync).toMatchObject({ senderInstanceId: bob.deviceId, epoch: epochBefore });
    expect(await welcomesOf(conv.id)).toHaveLength(1);
    expect((await h.conversationRow(conv.id)).currentEpoch).toBe(epochBefore + 1);
    expect(await leafRow(conv.id, bob.deviceId)).toMatchObject({
      id: leafBefore!.id,
      state: 'active',
      addedEpoch: epochBefore + 1,
      removedEpoch: null,
    });
    expect((await h.leavesOf(conv.id)).map((l) => [l.instanceId, l.state]).sort()).toEqual(
      [
        [alice.deviceId, 'active'],
        [bob.deviceId, 'active'],
      ].sort(),
    );
    expect(await expectRealGroupInfo(conv.id)).toMatchObject({
      epoch: epochBefore + 1,
      signerInstanceId: bob.deviceId,
    });
    expect(await h.recipientsOf(resync.id)).toEqual([alice.deviceId]);
    expect(await memberStates(conv.id)).toEqual(
      [
        [aliceId, 'joined'],
        [bobId, 'joined'],
      ].sort(),
    );
    expect(conflictsSince(mark)).toEqual([]);

    // Alice follows it (her tree still holds two leaves) and traffic resumes both ways.
    await waitSameEpoch(conv.id, [alice, bob]);
    expect((await alice.members(conv.id)).map((m) => m.accountId).sort()).toEqual(
      [aliceId, bobId].sort(),
    );
    const three = h.unique('three');
    await alice.send(three, bobId);
    await waitForText(bob, conv.id, three, 20_000);
    const four = h.unique('four');
    await bob.send(four, aliceId);
    await waitForText(alice, conv.id, four);
    expect(bob.texts(conv.id)).toEqual([one, two, three, four]);
    await stopAll(alice, bob);
  }, 120_000);

  it("(4) a forged joiner: an active device planted on Bob's account outside the log is accepted by the server and refused by both members; it never reads a message, and Alice's later send fails closed", async () => {
    const aliceId = h.account('alice');
    const bobId = h.account('bob');
    const alice = await h.install(aliceId, 'Alice');
    const bob = await h.install(bobId, 'Bob', { platform: 'android' });
    const earlier = h.unique('before the forgery');
    await alice.send(earlier, bobId);
    const conv = alice.heldWith(bobId)!;
    await waitForText(bob, conv.id, earlier);
    const epochBefore = (await h.conversationRow(conv.id)).currentEpoch;
    const seqBefore = (await h.conversationRow(conv.id)).lastSeq;

    // Somebody with the database plants an `active` device on Bob's account that the log never published: the
    // registration route would have published it, so it goes straight into the table.
    const forged = await Engine.create();
    await forged.call('ktUseLog', await h.ktLog());
    const plantedId = `planted-${randomUUID()}`;
    const identity = await forged.call<{ signingPublicKey: string; transferPublicKey: string }>(
      'createIdentity',
      { accountId: bobId, instanceId: plantedId },
    );
    await h.db.insert(schema.clientInstances).values({
      id: plantedId,
      accountId: bobId,
      appId: 'allo',
      platform: 'android',
      displayName: 'planted',
      signingPublicKey: identity.signingPublicKey,
      transferPublicKey: identity.transferPublicKey,
      status: 'active',
      enrolledAt: new Date(),
      clientApplicationId: HARNESS_APP,
    });
    const signed = async (method: 'GET' | 'POST' | 'PUT', target: string, body?: unknown) => {
      const text = body === undefined ? '' : JSON.stringify(body);
      const headers = await forged.call<Record<string, string>>('signRequest', {
        method,
        target,
        timestampMs: Date.now(),
        body: text,
      });
      const res = await fetch(`${h.baseUrl}${target}`, {
        method,
        headers: {
          ...headers,
          authorization: `Bearer ${registerFixtureActor(bobId)}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : text,
      });
      return { status: res.status, body: (await res.json().catch(() => null)) as any };
    };
    // The signed surface takes it as any device: its key packages go up, and the GroupInfo comes down.
    expect(
      (await signed('PUT', '/v1/key-packages', await forged.call('keyPackageUpload', { count: 2 })))
        .status,
    ).toBe(200);
    const gi = await signed('GET', `/v1/conversations/${conv.id}/group-info`);
    expect(gi.status).toBe(200);
    expect(gi.body.groupInfo).toMatchObject({
      epoch: epochBefore,
      signerInstanceId: alice.deviceId,
    });

    // A valid external commit for it, built by the engine after it verified the tree's devices against the log.
    const kt = async (target: string) =>
      (await fetch(`${h.baseUrl}${target}`, {
        headers: { authorization: `Bearer ${registerFixtureActor(bobId)}` },
      }).then((r) => r.json())) as Record<string, unknown>;
    await forged.call('ktTrustEpoch', await kt('/v1/kt/epoch'));
    for (const account of [aliceId, bobId])
      await forged.call('ktAcceptLookup', { account, ...(await kt(`/v1/kt/lookup/${account}`)) });
    const join = await forged.call<{ groupId: string; event: Submit }>('joinGroup', {
      groupInfo: gi.body.groupInfo.data,
    });
    expect(join.event.epoch).toBe(epochBefore);
    const mark = logMark();
    const posted = await signed('POST', `/v1/conversations/${conv.id}/events`, join.event);
    expect(posted.status).toBe(200); // the server cannot tell: a joined member row is all it checks
    await forged.call('mergePending', { groupId: join.groupId });
    const forgedSeq = posted.body.event.seq as number;
    expect((await h.conversationRow(conv.id)).currentEpoch).toBe(epochBefore + 1);
    expect(await leafRow(conv.id, plantedId)).toMatchObject({
      state: 'active',
      addedEpoch: epochBefore + 1,
    });
    expect(await h.groupInfoRow(conv.id)).toMatchObject({
      epoch: epochBefore + 1,
      signerInstanceId: plantedId,
    });
    const forgedEvent = (await commitsOf(conv.id)).find((c) => c.senderInstanceId === plantedId)!;
    expect(await h.recipientsOf(forgedEvent.id)).toEqual([alice.deviceId, bob.deviceId].sort());

    // Both members pull the commit and refuse it: the joiner is not in Bob's verified device list, even after a fresh
    // lookup. Their state is untouched.
    for (const d of [alice, bob]) {
      await waitFor(async () => {
        await d.sync();
        return d.opened.some((o) => o.eventId === forgedEvent.id);
      });
      expect(d.opened.find((o) => o.eventId === forgedEvent.id)?.refused).toBe('join_refused');
      expect(await d.epoch(conv.id)).toBe(epochBefore);
      expect((await d.members(conv.id)).map((m) => m.accountId).sort()).toEqual(
        [aliceId, bobId].sort(),
      );
    }

    // An honest sender, now that the server sits at an epoch it refused: Alice seals at `epochBefore` and Allo answers
    // `epoch_conflict`. She does not adopt the forged epoch to get through: the send fails closed.
    const later = h.unique('after the forgery');
    await expect(alice.send(later, bobId)).rejects.toMatchObject({ code: 'epoch_conflict' });
    expect(await alice.epoch(conv.id)).toBe(epochBefore);
    expect(
      conflictsSince(mark).filter((r) => r.method === 'POST' && r.route.endsWith('/events')),
    ).toHaveLength(1);

    // The security property. Nothing landed after the forgery, so there is nothing for the planted device to read; and
    // it cannot read what came before either, an external joiner holds no earlier epoch's keys.
    const events = await h.eventsOf(conv.id);
    expect(events.filter((ev) => ev.seq > forgedSeq)).toEqual([]);
    expect(bob.texts(conv.id)).toEqual([earlier]);
    const appMessages = events.filter((ev) => ev.kind === 'app_message');
    expect(appMessages.length).toBeGreaterThanOrEqual(1);
    for (const ev of appMessages) {
      await expect(
        forged.call('open', {
          groupId: join.groupId,
          event: { ...ev, payload: Buffer.from(ev.payload).toString('base64') },
        }),
        `planted device opens event ${ev.seq}`,
      ).rejects.toBeInstanceOf(EngineError);
    }
    const toPlanted = await h.db
      .select()
      .from(schema.instanceDeliveries)
      .where(eq(schema.instanceDeliveries.instanceId, plantedId));
    expect(toPlanted).toEqual([]); // nothing was ever addressed to it
    expect(await memberStates(conv.id)).toEqual(
      [
        [aliceId, 'joined'],
        [bobId, 'joined'],
      ].sort(),
    );
    expect(forgedSeq).toBeGreaterThan(seqBefore);
    await stopAll(alice, bob);
  }, 120_000);

  it("(5) a conversation with no stored GroupInfo: Bob's device cannot join it by itself; Alice's next message adds it with a Welcome, and her commit leaves the GroupInfo behind", async () => {
    const aliceId = h.account('alice');
    const bobId = h.account('bob');
    const bobFirst = await h.install(bobId, 'Bob', { keyPackages: false, socket: false });
    const bobSaved = await bobFirst.quit();
    const alice = await h.install(aliceId, 'Alice');
    await alice.send(h.unique('first'), bobId);
    const conv = alice.heldWith(bobId)!;
    expect(await h.groupInfoRow(conv.id)).toMatchObject({ epoch: 0 });
    // As if the conversation predated the field.
    await h.db
      .delete(schema.conversationGroupInfo)
      .where(eq(schema.conversationGroupInfo.conversationId, conv.id));
    const mark = logMark();

    // Bob's app starts again, with key packages: it asks, finds nothing, and waits.
    const bob = await h.reopen(bobSaved, { platform: 'android' });
    expect(bob.held(conv.id)).toBeUndefined();
    expect(bob.errors.some((e) => e.includes('group_info_missing'))).toBe(true);
    const gets = requestLog(mark).filter(
      (r) => r.method === 'GET' && r.route.endsWith('/group-info'),
    );
    expect(gets.length).toBeGreaterThanOrEqual(1);
    expect(gets.every((r) => r.status === 200)).toBe(true);

    // Alice writes again: Bob holds no leaf, so her device adds his verified device first (`bringBack`, `addDevices`).
    const hello = h.unique('hello');
    await alice.send(hello, bobId);
    await waitForText(bob, conv.id, hello);
    const commits = await commitsOf(conv.id);
    expect(commits).toHaveLength(1);
    expect(commits[0]).toMatchObject({ senderInstanceId: alice.deviceId, epoch: 0 });
    expect(await welcomesOf(conv.id)).toHaveLength(1);
    expect(await leafRow(conv.id, bob.deviceId)).toMatchObject({ addedEpoch: 1 });
    expect(await expectRealGroupInfo(conv.id)).toMatchObject({
      epoch: 1,
      signerInstanceId: alice.deviceId,
    });
    expect(conflictsSince(mark)).toEqual([]);

    const back = h.unique('hello back');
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
    // Control: the search finds a planted copy.
    expect(
      [...payloads, Buffer.from(`>${h.sent[0]}<`)].some((p) => p.includes(Buffer.from(h.sent[0]))),
      'control',
    ).toBe(true);
  });
});
