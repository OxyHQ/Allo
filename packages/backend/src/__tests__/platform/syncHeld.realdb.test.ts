/**
 * Deliveries Oxy's live messaging policy refuses (a supervised account whose contact is not approved yet) are held OUT of
 * the sync stream, never skipped: `readSync` moves them to `instance_held_deliveries` before it names a cursor past them,
 * and puts them back as new deliveries, after the client's cursor, when the policy allows them. So a client that follows
 * `nextCursor` and acks it loses nothing, reads nothing twice, and one held conversation never stalls the others.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { eq } from 'drizzle-orm';
import { decodeCursor, syncResponseSchema, type SyncResponse } from '@allo/shared-types';
import * as schema from '../../db/schema';
import {
  accountId,
  base64,
  createPlatformHarness,
  dmBetween,
  expectParses,
  mlsGroupId,
  TestInstance,
  type PlatformHarness,
} from './harness';
import { safetyFixture } from './oxySafetyFixture';

let h: PlatformHarness;
beforeAll(async () => {
  h = await createPlatformHarness();
}, 180_000);
afterAll(async () => {
  await h?.drop();
});
beforeEach(() => {
  safetyFixture.reset();
});

/** A 1:1 that `from` opens with an existing `to` (dmBetween's shape, with `to` given). */
async function dmWith(from: TestInstance, to: TestInstance): Promise<string> {
  await to.stockKeyPackages(3);
  const created = await from.signed('post', '/v1/conversations', {
    kind: 'dm',
    mlsGroupId: mlsGroupId(),
    memberAccountIds: [to.accountId],
    idempotencyKey: `create-held-${Date.now()}-${Math.random()}`,
    initialCommit: {
      idempotencyKey: `commit0-held-${Date.now()}-${Math.random()}`,
      kind: 'mls_commit',
      epoch: 0,
      payload: base64('commit-0'),
      commit: {
        newEpoch: 1,
        groupInfo: base64('gi-1'),
        addedLeaves: [{ instanceId: to.id, accountId: to.accountId }],
        removedLeaves: [],
        welcome: { payload: base64('welcome-0'), recipients: [to.id] },
      },
    },
  });
  if (created.status !== 201)
    throw new Error(`dm create failed: ${created.status} ${JSON.stringify(created.body)}`);
  return created.body.conversation.id as string;
}

let count = 0;
async function send(from: TestInstance, conversationId: string, text: string): Promise<void> {
  await from
    .signed('post', `/v1/conversations/${conversationId}/events`, {
      idempotencyKey: `held-${process.pid}-${++count}`,
      kind: 'app_message',
      epoch: 1,
      payload: base64(text),
    })
    .expect(200);
}

/** One sync as a client does it: read from `cursor`, ack `nextCursor`, and return what came and where it stands. */
async function syncOnce(device: TestInstance, cursor: string | null, limit = 100) {
  const query = cursor ? `?cursor=${cursor}&limit=${limit}` : `?limit=${limit}`;
  const res = await device.signed('get', `/v1/sync${query}`);
  expect(res.status).toBe(200);
  const page: SyncResponse = expectParses(syncResponseSchema, res.body);
  await device.signed('post', '/v1/sync/ack', { cursor: page.nextCursor }).expect(204);
  return page;
}

/** Follows `nextCursor` until `hasMore` is false; returns every payload read, in order, and the last cursor. */
async function drain(device: TestInstance, cursor: string | null, limit = 100) {
  const payloads: string[] = [];
  let at = cursor;
  for (let i = 0; i < 50; i += 1) {
    const page = await syncOnce(device, at, limit);
    if (at) expect(decodeCursor(page.nextCursor)).toBeGreaterThanOrEqual(decodeCursor(at));
    payloads.push(
      ...page.deliveries.filter((d) => d.event.kind === 'app_message').map((d) => d.event.payload),
    );
    at = page.nextCursor;
    if (!page.hasMore) return { payloads, cursor: at };
  }
  throw new Error('the stream never ended');
}

async function heldRows(instanceId: string) {
  return h.db
    .select()
    .from(schema.instanceHeldDeliveries)
    .where(eq(schema.instanceHeldDeliveries.instanceId, instanceId));
}

describe('held deliveries in GET /v1/sync', () => {
  it('held, then allowed: delivered once, after the cursor the client already acked', async () => {
    const { a, b, conversationId } = await dmBetween(h.app);
    const start = await drain(b, null);
    // Sent while nothing refused it; then b's account comes under supervision and a is not an approved contact yet.
    await send(a, conversationId, 'while-held');
    safetyFixture.supervised.add(b.accountId);

    const held = await drain(b, start.cursor);
    expect(held.payloads).toEqual([]);
    expect((await heldRows(b.id)).length).toBe(1);

    safetyFixture.contacts.add(safetyFixture.pair(b.accountId, a.accountId));
    const released = await drain(b, held.cursor);
    expect(released.payloads).toEqual([base64('while-held')]);
    expect(decodeCursor(released.cursor)).toBeGreaterThan(decodeCursor(held.cursor));
    expect(await heldRows(b.id)).toEqual([]);

    // Read once: the next sync from where the client stands has nothing more.
    expect((await drain(b, released.cursor)).payloads).toEqual([]);
  });

  it('held, then still refused: never delivered, however often the client syncs', async () => {
    const { a, b, conversationId } = await dmBetween(h.app);
    const start = await drain(b, null);
    await send(a, conversationId, 'never');
    safetyFixture.supervised.add(b.accountId);

    let cursor = start.cursor;
    for (let i = 0; i < 3; i += 1) {
      const round = await drain(b, cursor);
      expect(round.payloads).toEqual([]);
      cursor = round.cursor;
    }
    const rows = await heldRows(b.id);
    expect(rows.length).toBe(1);
    expect(rows[0]?.reason).not.toBe('allowed');
  });

  it('the cursor never skips: an allowed conversation keeps flowing past a held one, and the held one arrives whole and in order', async () => {
    const held = await dmBetween(h.app);
    const device = held.b;
    const friend = await TestInstance.register(h.app, accountId('friend'));
    const openId = await dmWith(friend, device);
    const start = await drain(device, null);
    await send(held.a, held.conversationId, 'h1');
    await send(friend, openId, 'o1');
    await send(held.a, held.conversationId, 'h2');
    await send(friend, openId, 'o2');
    // Then the device's account comes under supervision: its contact with `friend` is approved, with `held.a` not yet.
    safetyFixture.supervised.add(device.accountId);
    safetyFixture.contacts.add(safetyFixture.pair(device.accountId, friend.accountId));
    // Pages of one: the held conversation never stalls the open one.
    const first = await drain(device, start.cursor, 1);
    expect(first.payloads).toEqual([base64('o1'), base64('o2')]);
    expect((await heldRows(device.id)).length).toBe(2);

    safetyFixture.contacts.add(safetyFixture.pair(device.accountId, held.a.accountId));
    await send(held.a, held.conversationId, 'h3');
    // Every delivery read exactly once: the held ones back first, in their order, then the new one.
    const after = await drain(device, first.cursor, 1);
    expect(after.payloads).toEqual([base64('h1'), base64('h2'), base64('h3')]);
    expect((await drain(device, after.cursor)).payloads).toEqual([]);
    expect(await heldRows(device.id)).toEqual([]);
  });
});
