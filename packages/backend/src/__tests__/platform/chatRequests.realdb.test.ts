/**
 * Chat settings and message requests against a real database: a direct conversation from someone the recipient does
 * not follow lands in their Requests (only `conversation_members.inbox` says so), Accept moves it to their chats, their
 * devices get no push while it is a request, and "who can message you" refuses (`not_accepted`) a new conversation and
 * a pending chat alike. An existing conversation is only converged on, whatever the setting says now.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import {
  acceptConversationResponseSchema,
  createConversationResponseSchema,
  listConversationsResponseSchema,
  openPendingChatResponseSchema,
} from '@allo/shared-types';
import * as schema from '../../db/schema';
import type { PushDevice, PushNotification } from '../../services/push/delivery';
import { runDeliveryTick } from '../../workers/deliveryWorker';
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

afterEach(() => {
  safetyFixture.reset();
});

let counter = 0;
const key = () => `chat-requests-${process.pid}-${++counter}`;

async function setWhoCanMessage(account: string, value: 'everyone' | 'following' | 'nobody') {
  await h.db
    .insert(schema.userSettings)
    .values({ id: uuidv7(), oxyUserId: account, privacyWhoCanMessage: value })
    .onConflictDoUpdate({
      target: schema.userSettings.oxyUserId,
      set: { privacyWhoCanMessage: value },
    });
}

function createDm(from: TestInstance, to: string) {
  return from.signed('post', '/v1/conversations', {
    kind: 'dm',
    mlsGroupId: mlsGroupId(),
    memberAccountIds: [to],
    idempotencyKey: key(),
  });
}

function inboxOf(summary: { members: { accountId: string; inbox?: string }[] }, account: string) {
  return summary.members.find((member) => member.accountId === account)?.inbox;
}

describe('message requests', () => {
  it('lands a chat from someone the recipient does not follow in their Requests, and Accept moves it', async () => {
    safetyFixture.followAll = false;
    const { a, b, conversationId, created } = await dmBetween(h.app);
    const summary = expectParses(createConversationResponseSchema, created.body).conversation;
    expect(inboxOf(summary, b.accountId)).toBe('request');
    expect(inboxOf(summary, a.accountId)).toBe('accepted');

    const listed = expectParses(
      listConversationsResponseSchema,
      (await b.signed('get', '/v1/conversations')).body,
    ).conversations.find((one) => one.id === conversationId);
    expect(listed && inboxOf(listed, b.accountId)).toBe('request');

    const accepted = await b.signed('post', `/v1/conversations/${conversationId}/accept`);
    expect(accepted.status).toBe(200);
    expect(
      inboxOf(
        expectParses(acceptConversationResponseSchema, accepted.body).conversation,
        b.accountId,
      ),
    ).toBe('accepted');
    // Only the member's own row moved, and only to `accepted`.
    const rows = await h.db
      .select({
        accountId: schema.conversationMembers.accountId,
        inbox: schema.conversationMembers.inbox,
      })
      .from(schema.conversationMembers)
      .where(eq(schema.conversationMembers.conversationId, conversationId));
    expect(rows.every((row) => row.inbox === 'accepted')).toBe(true);
  });

  it('lands a chat from someone the recipient follows in their chats', async () => {
    safetyFixture.followAll = false;
    const a = await TestInstance.register(h.app, accountId('a'));
    const b = accountId('b');
    safetyFixture.follows.add(`${b}>${a.accountId}`);
    const created = await createDm(a, b);
    expect(created.status).toBe(201);
    expect(inboxOf(created.body.conversation, b)).toBe('accepted');
  });

  it('refuses a new chat with not_accepted under "following" and "nobody", a conversation and a pending chat alike', async () => {
    safetyFixture.followAll = false;
    const a = await TestInstance.register(h.app, accountId('a'));
    const strict = accountId('strict');
    await setWhoCanMessage(strict, 'following');
    for (const answer of [
      await createDm(a, strict),
      await a.signed('post', '/v1/pending-chats', { recipient: strict }),
    ]) {
      expect(answer.status).toBe(403);
      expect(answer.body.error.code).toBe('not_accepted');
    }
    // Followed, the same setting takes it.
    safetyFixture.follows.add(`${strict}>${a.accountId}`);
    expect((await createDm(a, strict)).status).toBe(201);

    const closed = accountId('closed');
    await setWhoCanMessage(closed, 'nobody');
    safetyFixture.follows.add(`${closed}>${a.accountId}`);
    const refused = await createDm(a, closed);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('not_accepted');
    expect(
      await h.db
        .select()
        .from(schema.conversations)
        .where(eq(schema.conversations.createdByAccountId, a.accountId)),
    ).toHaveLength(1);
  });

  it('refuses a new chat across an Allo block, either way', async () => {
    const a = await TestInstance.register(h.app, accountId('a'));
    const b = accountId('b');
    await h.db.insert(schema.blocks).values({ id: uuidv7(), userId: b, blockedId: a.accountId });
    expect((await createDm(a, b)).status).toBe(403);
  });

  it('converges on an existing conversation whatever the setting says now', async () => {
    const { a, b, conversationId } = await dmBetween(h.app);
    await setWhoCanMessage(b.accountId, 'nobody');
    const again = await createDm(a, b.accountId);
    expect(again.status).toBe(200);
    expect(again.body.created).toBe(false);
    expect(again.body.conversation.id).toBe(conversationId);
  });

  it('says where a pending chat will land for someone with no device yet', async () => {
    safetyFixture.followAll = false;
    const a = await TestInstance.register(h.app, accountId('a'));
    const stranger = accountId('stranger');
    const opened = await a.signed('post', '/v1/pending-chats', { recipient: stranger });
    expect(opened.status).toBe(201);
    expect(expectParses(openPendingChatResponseSchema, opened.body).inbox).toBe('request');

    const friend = accountId('friend');
    safetyFixture.follows.add(`${friend}>${a.accountId}`);
    const friendly = await a.signed('post', '/v1/pending-chats', { recipient: friend });
    expect(expectParses(openPendingChatResponseSchema, friendly.body).inbox).toBe('accepted');
  });

  it('pushes nothing to a recipient while the chat is a request, and pushes once it is accepted', async () => {
    safetyFixture.followAll = false;
    const { a, b, conversationId } = await dmBetween(h.app);
    await b
      .signed('put', '/v1/instances/me/push', { provider: 'fcm', token: `tok-${b.id}` })
      .expect(204);
    const calls: { devices: PushDevice[]; notification: PushNotification }[] = [];
    const push = async (devices: readonly PushDevice[], notification: PushNotification) => {
      calls.push({ devices: [...devices], notification });
      return { rejected: [] as string[], hasTransientFailure: false, failed: [] as string[] };
    };
    await runDeliveryTick({ db: h.db, realtime: h.realtime, push, leaseOwner: 'drain' });
    calls.length = 0;

    const send = (epoch: number) =>
      a.signed('post', `/v1/conversations/${conversationId}/events`, {
        idempotencyKey: key(),
        kind: 'app_message',
        epoch,
        payload: base64('hello'),
      });
    const first = await send(1);
    expect(first.status).toBe(200);
    await runDeliveryTick({ db: h.db, realtime: h.realtime, push, leaseOwner: 'w-request' });
    expect(calls).toEqual([]);
    const [quiet] = await h.db
      .select()
      .from(schema.instanceDeliveries)
      .where(
        and(
          eq(schema.instanceDeliveries.instanceId, b.id),
          eq(schema.instanceDeliveries.eventId, first.body.event.id),
        ),
      );
    // Still in its stream: it waits, counted, for when they open their chats.
    expect(quiet?.status).toBe('notified');

    expect((await b.signed('post', `/v1/conversations/${conversationId}/accept`)).status).toBe(200);
    expect((await send(1)).status).toBe(200);
    await runDeliveryTick({ db: h.db, realtime: h.realtime, push, leaseOwner: 'w-accepted' });
    expect(calls.map((call) => call.devices[0]?.token)).toEqual([`tok-${b.id}`]);
  });
});

function memberOf(
  summary: { members: { accountId: string; state: string; inbox?: string }[] },
  account: string,
) {
  const member = summary.members.find((one) => one.accountId === account);
  return member ? `${member.state}/${member.inbox}` : 'none';
}

describe('a deleted request comes back (one conversation per pair, for good)', () => {
  it('the person who deleted it writes again: the same conversation, back in their chats, and their device joins it', async () => {
    safetyFixture.followAll = false;
    const { a, b, conversationId } = await dmBetween(h.app);
    await b.signed('post', `/v1/conversations/${conversationId}/leave`).expect(204);

    const again = await createDm(b, a.accountId);
    expect(again.status).toBe(200);
    const summary = expectParses(createConversationResponseSchema, again.body);
    expect(summary.created).toBe(false);
    expect(summary.conversation.id).toBe(conversationId);
    expect(memberOf(summary.conversation, b.accountId)).toBe('joined/accepted');

    // Its `joined` row admits its device's external commit (it left the group with the request).
    const joined = await b.signed('post', `/v1/conversations/${conversationId}/events`, {
      idempotencyKey: key(),
      kind: 'mls_commit',
      epoch: 1,
      payload: base64('external-1'),
      commit: {
        kind: 'external',
        newEpoch: 2,
        addedLeaves: [{ instanceId: b.id, accountId: b.accountId }],
        removedLeaves: [],
        groupInfo: base64('gi-external-2'),
      },
    });
    expect(joined.status).toBe(200);
  });

  it('the person who asked writes again: the same conversation, and it is a request to the other person again', async () => {
    safetyFixture.followAll = false;
    const { a, b, conversationId } = await dmBetween(h.app);
    await b.signed('post', `/v1/conversations/${conversationId}/leave`).expect(204);

    const again = await createDm(a, b.accountId);
    expect(again.status).toBe(200);
    const summary = expectParses(createConversationResponseSchema, again.body);
    expect(summary.conversation.id).toBe(conversationId);
    expect(memberOf(summary.conversation, b.accountId)).toBe('joined/request');
    const listed = expectParses(
      listConversationsResponseSchema,
      (await b.signed('get', '/v1/conversations')).body,
    ).conversations.map((one) => one.id);
    expect(listed).toEqual([conversationId]);
  });

  it('a person whose settings now refuse the chat is not brought back (not_accepted), and stays out', async () => {
    const { a, b, conversationId } = await dmBetween(h.app);
    await b.signed('post', `/v1/conversations/${conversationId}/leave`).expect(204);
    await setWhoCanMessage(b.accountId, 'nobody');

    const again = await createDm(a, b.accountId);
    expect(again.status).toBe(403);
    expect(again.body.error.code).toBe('not_accepted');
    const [member] = await h.db
      .select()
      .from(schema.conversationMembers)
      .where(
        and(
          eq(schema.conversationMembers.conversationId, conversationId),
          eq(schema.conversationMembers.accountId, b.accountId),
        ),
      );
    expect(member.state).toBe('left');
  });
});
