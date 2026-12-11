/**
 * Deferred delivery (ADR 0003, 2026-12-11) against a real database: a sender's device records that it waits for
 * someone with no device (once per pair, never for itself, never with any content), learns nothing is ready until the
 * recipient's first device is in a published epoch, hears `pending.ready` when it is, and closes the wait once it
 * delivered.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { eq } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import { openPendingChatResponseSchema, readyPendingChatsResponseSchema } from '@allo/shared-types';
import * as schema from '../../db/schema';
import { announcePendingReady } from '../../services/platform/pendingChatService';
import {
  accountId,
  createPlatformHarness,
  expectParses,
  TestInstance,
  type PlatformHarness,
} from './harness';

let h: PlatformHarness;

beforeAll(async () => {
  h = await createPlatformHarness();
}, 180_000);

afterAll(async () => {
  await h?.drop();
});

async function publishDevice(account: string, instanceId: string, epoch: number | null) {
  await h.db.insert(schema.deviceDirectoryUpdates).values({
    id: uuidv7(),
    accountId: account,
    instanceId,
    action: 'added',
    applicationId: 'app-mention',
    platform: 'web',
    signingPublicKey: 'sign',
    transferPublicKey: 'transfer',
    publishedEpoch: epoch,
  });
}

describe('pending chats', () => {
  it('waits for a first device with no content, delivers once it is published, and closes', async () => {
    const alice = await TestInstance.register(h.app, accountId('alice'));
    const bob = accountId('bob');

    const opened = await alice.signed('post', '/v1/pending-chats', { recipient: bob });
    expect(opened.status).toBe(201);
    expect(expectParses(openPendingChatResponseSchema, opened.body).recipient).toBe(bob);
    // The same wait again is the same row; a text field is refused (nothing but the two accounts is kept).
    expect((await alice.signed('post', '/v1/pending-chats', { recipient: bob })).status).toBe(201);
    expect(
      (await alice.signed('post', '/v1/pending-chats', { recipient: bob, text: 'hi' })).status,
    ).toBe(400);
    expect(
      (await alice.signed('post', '/v1/pending-chats', { recipient: alice.accountId })).status,
    ).toBe(400);
    const rows = await h.db
      .select()
      .from(schema.pendingChatRequests)
      .where(eq(schema.pendingChatRequests.senderAccountId, alice.accountId));
    expect(rows.length).toBe(1);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(
      ['createdAt', 'deliveredAt', 'id', 'recipientAccountId', 'senderAccountId'].sort(),
    );

    const ready = async () =>
      expectParses(
        readyPendingChatsResponseSchema,
        (await alice.signed('get', '/v1/pending-chats/ready')).body,
      ).ready;
    expect(await ready()).toEqual([]);

    // Bob's first device: active, its directory change not yet in an epoch, then published.
    const bobDevice = await TestInstance.register(h.app, bob);
    await publishDevice(bob, bobDevice.id, null);
    expect(await ready()).toEqual([]);
    await h.db
      .update(schema.deviceDirectoryUpdates)
      .set({ publishedEpoch: 1 })
      .where(eq(schema.deviceDirectoryUpdates.accountId, bob));
    expect(await ready()).toEqual([bob]);

    // The epoch's announcement tells the waiting sender's account.
    h.realtime.pendingReadies = [];
    await announcePendingReady([bob], h.db);
    expect(h.realtime.pendingReadies).toEqual([{ accountIds: [alice.accountId], recipient: bob }]);

    // Delivered: the wait closes, nothing is ready, and the announcement has nobody to tell.
    expect((await alice.signed('delete', `/v1/pending-chats/${bob}`)).status).toBe(204);
    expect(await ready()).toEqual([]);
    h.realtime.pendingReadies = [];
    await announcePendingReady([bob], h.db);
    expect(h.realtime.pendingReadies).toEqual([]);
  });

  it('is the signed device’s own: an unsigned request is refused', async () => {
    const res = await (await import('supertest')).default(h.app).get('/v1/pending-chats/ready');
    expect(res.status).toBe(401);
  });
});
