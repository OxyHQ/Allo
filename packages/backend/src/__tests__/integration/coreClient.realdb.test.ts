/**
 * The real client against the real backend: devices, MLS and attachments.
 *
 * The harness (`harness.ts`) is `createApp` with the production `requireInstance`, the production Socket.IO server,
 * the real Key Transparency directory and a real Postgres; devices over the real engine (`device.ts`, AlloSDK's
 * `AlloChat` flows) on real HTTP and real sockets on an ephemeral port. The only double is Oxy.
 *
 * What this proves that the unit suites cannot: the engine's request signing, its MLS commits, Welcomes, external joins,
 * removals and attachment cipher all round-trip through THIS server's rules, and the server never holds a byte of
 * plaintext, asserted by searching every stored payload and blob.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import * as schema from '../../db/schema';
import { createHash } from 'node:crypto';
import { BLOB_SHA256_HEADER } from '@allo/shared-types';
import type { Attachment, TestDevice } from './device';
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

describe('the engine against the real backend', () => {
  it('DM: Alice(web) and Bob(android) exchange text both ways over real HTTP and sockets', async () => {
    const aliceId = h.account('alice');
    const bobId = h.account('bob');
    const alice = await h.install(aliceId, 'Alice');
    const bob = await h.install(bobId, 'Bob', { platform: 'android' });
    expect(alice.connected && bob.connected).toBe(true);

    const hiBob = h.unique('hi bob');
    expect(await alice.send(hiBob, bobId)).toBe('sent');
    const conv = alice.heldWith(bobId)!;
    expect(conv.kind).toBe('dm');
    // Bob is nudged over his socket, opens the Welcome and the message: no call from the test.
    await waitFor(() => bob.texts(conv.id).includes(hiBob));
    const onBob = bob.timeline(conv.id).find((m) => m.text === hiBob)!;
    // Who wrote it is the MLS credential of the leaf that sent it.
    expect(onBob.sender).toBe(aliceId);
    expect(onBob.senderInstance).toBe(alice.deviceId);

    const hiAlice = h.unique('hi alice');
    expect(await bob.send(hiAlice, aliceId)).toBe('sent');
    expect(bob.heldWith(aliceId)?.id).toBe(conv.id);
    await waitFor(() => alice.texts(conv.id).includes(hiAlice));
    expect(alice.timeline(conv.id).find((m) => m.text === hiAlice)?.sender).toBe(bobId);

    // The server's view: two leaves, both active, one DM row, created with Bob's device in its first commit.
    const row = await h.conversationRow(conv.id);
    expect(row.kind).toBe('dm');
    const leaves = await h.leavesOf(conv.id);
    expect(leaves.map((l) => l.state)).toEqual(['active', 'active']);
    const welcomes = (await h.eventsOf(conv.id)).filter((e) => e.kind === 'mls_welcome');
    expect(welcomes).toHaveLength(1);
    expect(await h.recipientsOf(welcomes[0].id)).toEqual([bob.deviceId]);

    await stopAll(alice, bob);
  }, 60_000);

  it("second device: Bob's desktop is active at once, joins the DM by itself, reads Alice's next message (not the earlier one), and its own reaches everyone", async () => {
    const aliceId = h.account('alice');
    const bobId = h.account('bob');
    const alice = await h.install(aliceId, 'Alice');
    const bobPhone = await h.install(bobId, 'Bob phone', { platform: 'android' });
    const before = h.unique('before desktop');
    await alice.send(before, bobId);
    const conv = alice.heldWith(bobId)!;
    await waitFor(() => bobPhone.texts(conv.id).includes(before));

    // No pending state, no approval: the registration is a device, published in the log; its first start joins every
    // 1:1 conversation of the account by external commit, checked by every member against the log.
    const bobDesktop = await h.install(bobId, 'Bob desktop');
    const [desktopRow] = await h.db
      .select()
      .from(schema.clientInstances)
      .where(eq(schema.clientInstances.id, bobDesktop.deviceId));
    expect(desktopRow.status).toBe('active');
    expect(bobDesktop.held(conv.id)).toBeDefined();
    const epoch = await waitSameEpoch(conv.id, [alice, bobPhone, bobDesktop]);
    expect(epoch).toBe(2);
    // A device that joins sees messages from its join onward.
    expect(bobDesktop.texts(conv.id)).toEqual([]);

    const after = h.unique('after desktop');
    await alice.send(after, bobId);
    await waitFor(() => bobPhone.texts(conv.id).includes(after));
    await waitFor(() => bobDesktop.texts(conv.id).includes(after));

    const fromDesktop = h.unique('from desktop');
    await bobDesktop.send(fromDesktop, aliceId);
    await waitFor(() => alice.texts(conv.id).includes(fromDesktop));
    await waitFor(() => bobPhone.texts(conv.id).includes(fromDesktop));
    // On the phone it is the account's own message, by the desktop's leaf.
    const onPhone = bobPhone.timeline(conv.id).find((m) => m.text === fromDesktop)!;
    expect(onPhone.sender).toBe(bobId);
    expect(onPhone.senderInstance).toBe(bobDesktop.deviceId);

    const leaves = await h.leavesOf(conv.id);
    expect(leaves.filter((l) => l.state === 'active')).toHaveLength(3);
    const joins = (await h.eventsOf(conv.id)).filter(
      (e) => e.kind === 'mls_commit' && e.senderInstanceId === bobDesktop.deviceId,
    );
    expect(joins).toHaveLength(1);

    await stopAll(alice, bobPhone, bobDesktop);
  }, 90_000);

  it("removal: Bob removes his phone from the desktop's settings; once the log drops it the elector's Remove re-keys the DM and the phone reads nothing after", async () => {
    const aliceId = h.account('alice');
    const bobId = h.account('bob');
    const alice = await h.install(aliceId, 'Alice');
    const bobPhone = await h.install(bobId, 'Bob phone', { platform: 'android' });
    await alice.send(h.unique('hello'), bobId);
    const conv = alice.heldWith(bobId)!;
    await waitHeld(bobPhone, conv.id);
    const bobDesktop = await h.install(bobId, 'Bob desktop');
    const epochBefore = await waitSameEpoch(conv.id, [alice, bobPhone, bobDesktop]);

    // Settings → Devices → Remove, with the Oxy session (no device signature).
    expect((await bobDesktop.devices()).map((d) => d.id).sort()).toEqual(
      [bobPhone.deviceId, bobDesktop.deviceId].sort(),
    );
    await bobDesktop.removeDevice(bobPhone.deviceId);
    await h.ktSettled();
    // Server side: revoked, sockets cut, leaf marked removed; then a member's Remove commit sets its epoch.
    await waitFor(async () => !(await h.sockets.realtime.isInstanceConnected(bobPhone.deviceId)));
    await waitFor(async () => {
      await alice.sync();
      return (await alice.epoch(conv.id)) === epochBefore + 1;
    }, 30_000);
    const [phoneLeaf] = await h.db
      .select()
      .from(schema.conversationLeaves)
      .where(
        and(
          eq(schema.conversationLeaves.conversationId, conv.id),
          eq(schema.conversationLeaves.instanceId, bobPhone.deviceId),
        ),
      );
    expect(phoneLeaf.state).toBe('removed');
    expect(phoneLeaf.removedEpoch).toBe(epochBefore + 1);
    const removal = (await h.eventsOf(conv.id)).filter((e) => e.kind === 'mls_commit').pop()!;
    expect([alice.deviceId, bobDesktop.deviceId]).toContain(removal.senderInstanceId);

    const afterRemoval = h.unique('after removal');
    await waitSameEpoch(conv.id, [alice, bobDesktop]);
    await alice.send(afterRemoval, bobId);
    await waitForText(bobDesktop, conv.id, afterRemoval);

    // The removed device: the server refuses its signature outright, nothing was addressed to it, and nothing it
    // holds can show the message.
    await expect(bobPhone.sync()).rejects.toMatchObject({ code: 'instance_revoked' });
    expect(bobPhone.removed).toBe(true);
    expect(bobPhone.texts(conv.id)).not.toContain(afterRemoval);
    const [phoneRow] = await h.db
      .select()
      .from(schema.clientInstances)
      .where(eq(schema.clientInstances.id, bobPhone.deviceId));
    expect(phoneRow.status).toBe('revoked');
    const last = (await h.eventsOf(conv.id)).filter((e) => e.kind === 'app_message').pop()!;
    expect(await h.recipientsOf(last.id)).not.toContain(bobPhone.deviceId);

    await stopAll(alice, bobPhone, bobDesktop);
  }, 90_000);

  it("epoch conflict: Bob's two new devices join the DM at once; one is answered 409, both end up in once, everyone agrees", async () => {
    const aliceId = h.account('alice');
    const bobId = h.account('bob');
    const alice = await h.install(aliceId, 'Alice');
    const bobPhone = await h.install(bobId, 'Bob phone', { platform: 'android' });
    await alice.send(h.unique('hello'), bobId);
    const conv = alice.heldWith(bobId)!;
    await waitHeld(bobPhone, conv.id);

    const mark = logMark();
    const [laptop, tablet] = await Promise.all([
      h.install(bobId, 'Bob laptop'),
      h.install(bobId, 'Bob tablet'),
    ]);
    // The loser of the race joins again from the newer GroupInfo (the next start's `joinMissing`).
    for (const d of [laptop, tablet]) if (!d.held(conv.id)) await d.joinMissing();
    expect(laptop.held(conv.id) && tablet.held(conv.id)).toBeTruthy();

    const conflicts = requestLog(mark).filter((r) => r.status === 409);
    expect(conflicts.length).toBeGreaterThanOrEqual(1);
    expect(conflicts[0].route).toBe('/v1/conversations/:id/events');

    for (const d of [laptop, tablet]) {
      const leaves = (await h.leavesOf(conv.id)).filter((l) => l.instanceId === d.deviceId);
      expect(leaves).toHaveLength(1);
      expect(leaves[0].state).toBe('active');
    }
    const commits = (await h.eventsOf(conv.id)).filter((e) => e.kind === 'mls_commit');
    // Alice's first commit (with Bob's phone), then one external join per new device.
    expect(commits).toHaveLength(3);
    const epoch = await waitSameEpoch(conv.id, [alice, bobPhone, laptop, tablet]);
    expect(epoch).toBe(3);
    expect((await h.conversationRow(conv.id)).currentEpoch).toBe(epoch);

    const all = h.unique('all of us');
    await alice.send(all, bobId);
    for (const d of [bobPhone, laptop, tablet]) await waitForText(d, conv.id, all);
    await stopAll(alice, bobPhone, laptop, tablet);
  }, 90_000);

  it('attachment: the engine seals the file before it leaves the device; its plaintext is nowhere on the server, and the recipient opens it', async () => {
    const aliceId = h.account('alice');
    const bobId = h.account('bob');
    const alice = await h.install(aliceId, 'Alice');
    const bob = await h.install(bobId, 'Bob', { platform: 'android' });
    await alice.send(h.unique('a file follows'), bobId);
    const conv = alice.heldWith(bobId)!;
    await waitHeld(bob, conv.id);

    // AlloSDK's attachment message (ADR 0005): the file sealed a chunk at a time under a fresh key (`fileKey`,
    // `fileSeal`) and stored as ciphertext; the key travels only inside the MLS message. Here the ciphertext is kept in
    // Allo's blob store, where the app keeps it in the person's Oxy files.
    const bytes = new Uint8Array(5000).map((_, i) => (i * 7) & 0xff);
    const caption = h.unique('cap');
    const key = await alice.engine.call<string>('fileKey');
    const sealed = Buffer.from(
      await alice.engine.call<string>('fileSeal', {
        key,
        index: 0,
        last: true,
        plaintext: Buffer.from(bytes).toString('base64'),
      }),
      'base64',
    );
    const uploaded = await uploadBlob(alice, sealed);
    const file: Attachment = {
      id: uploaded,
      key,
      chunk: 1048576,
      size: sealed.length,
      plain: bytes.length,
      kind: 'file',
      mime: 'application/octet-stream',
      name: 'data.bin',
    };
    await alice.exclusive(() =>
      alice.postSealed(JSON.stringify({ v: 1, t: 'attachment', file, caption }), conv, [uploaded]),
    );
    await waitFor(async () => {
      await bob.sync();
      return bob.timeline(conv.id).some((m) => m.attachment);
    });
    const got = bob.timeline(conv.id).find((m) => m.attachment)!;
    expect(got.text).toBe(caption);
    expect(got.attachment?.plain).toBe(5000);
    const fetched = await downloadBlob(bob, got.attachment!.id);
    const opened = await bob.engine.call<string>('fileOpen', {
      key: got.attachment!.key,
      index: 0,
      last: true,
      ciphertext: fetched.toString('base64'),
    });
    expect(Buffer.compare(Buffer.from(opened, 'base64'), Buffer.from(bytes))).toBe(0);

    // The blob row holds ciphertext, is retained (referenced by the event), and no blob or payload anywhere contains a
    // window of the plaintext.
    const [blob] = await h.db.select().from(schema.blobs).where(eq(schema.blobs.id, uploaded));
    expect(blob.expiresAt).toBeNull();
    expect(blob.size).toBe(sealed.toString('base64').length);
    const window = Buffer.from(bytes.subarray(0, 64));
    for (const stored of await h.allBlobBytes()) expect(stored.includes(window)).toBe(false);
    for (const payload of await h.allPayloads()) expect(payload.includes(window)).toBe(false);
    await stopAll(alice, bob);
  }, 60_000);

  it('no payload on the server contains the plaintext of any message h.sent above', async () => {
    expect(h.sent.length).toBeGreaterThanOrEqual(8);
    const payloads = await h.allPayloads();
    expect(payloads.length).toBeGreaterThanOrEqual(h.sent.length);
    for (const text of h.sent) {
      const needle = Buffer.from(text, 'utf8');
      for (const payload of payloads)
        expect(payload.includes(needle), `payload contains "${text}"`).toBe(false);
    }
    // Control: the search would find a payload that DID carry plaintext.
    const [probe] = h.sent;
    expect(
      Buffer.concat([Buffer.from('x'), Buffer.from(probe, 'utf8')]).includes(
        Buffer.from(probe, 'utf8'),
      ),
    ).toBe(true);
  });
});

/**
 * `POST /v1/blobs`, signed by the device: its id. The engine signs a request over its exact text, so the ciphertext goes up
 * as base64 text (the bytes Allo stores are that text).
 */
async function uploadBlob(device: TestDevice, ciphertext: Buffer): Promise<string> {
  const body = ciphertext.toString('base64');
  const headers = await device.engine.call<Record<string, string>>('signRequest', {
    method: 'POST',
    target: '/v1/blobs',
    timestampMs: Date.now(),
    body,
  });
  const response = await fetch(`${h.baseUrl}/v1/blobs`, {
    method: 'POST',
    headers: {
      ...headers,
      authorization: device.bearer(),
      'content-type': 'application/octet-stream',
      [BLOB_SHA256_HEADER]: createHash('sha256').update(body).digest('hex'),
    },
    body,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { blobId: string }).blobId;
}

/** `GET /v1/blobs/:id`, signed by the device: the ciphertext. */
async function downloadBlob(device: TestDevice, id: string): Promise<Buffer> {
  const headers = await device.engine.call<Record<string, string>>('signRequest', {
    method: 'GET',
    target: `/v1/blobs/${id}`,
    timestampMs: Date.now(),
  });
  const response = await fetch(`${h.baseUrl}/v1/blobs/${id}`, {
    headers: { ...headers, authorization: device.bearer() },
  });
  expect(response.status).toBe(200);
  return Buffer.from(await response.text(), 'base64');
}
