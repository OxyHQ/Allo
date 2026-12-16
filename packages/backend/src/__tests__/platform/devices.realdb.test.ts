/**
 * `POST /v1/devices` (ADR 0003, 3.1–3.3) against a real database: a device registers with the Oxy session and an
 * app assertion Oxy signed as first-party (`authority`, from Oxy's code registry: no list here) and is active at once; the directory records it; every other socket of
 * the account hears `device.added`; removal re-keys and records it too. The assertion is verified by the real
 * `verifyAppAssertion` over a key the test signs with.
 */
import { generateKeyPairSync } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { eq } from 'drizzle-orm';
import { signOxyAppAssertion, verifyAppAssertion } from '@oxy.so/core/server';
import {
  APP_ASSERTION_HEADER,
  controlEventSchema,
  dmKeyFor,
  listDevicesResponseSchema,
  registerDeviceResponseSchema,
  revokeDeviceResponseSchema,
} from '@allo/shared-types';
import * as schema from '../../db/schema';
import type { ClientApplication } from '../../services/platform/deviceService';
import {
  insertConversation,
  upsertJoinedMember,
  upsertLeaf,
} from '../../db/platform/conversationRepository';
import {
  accountId,
  createPlatformHarness,
  expectParses,
  generateEd25519,
  generateX25519,
  mlsGroupId,
  TestInstance,
  USER_HEADER,
  type PlatformHarness,
} from './harness';

const ISSUER = 'https://api.oxy.so';
const KEY_ID = 'test-app-assertion-key';
const ALLO_APP = 'app-allo';
const MENTION_APP = 'app-mention';
/** Public client ids as Oxy's registry answers them (`GET /auth/oauth/client/:clientId`). */
const MENTION_CLIENT = 'oxy_dk_ba07b16e89bd180d2b58c09b02db550e727fa598ed73e2f2';
const STRANGER_CLIENT = 'oxy_dk_0000000000000000000000000000000000000000000000aa';
const UNKNOWN_CLIENT = 'oxy_dk_ffffffffffffffffffffffffffffffffffffffffffffffff';
/** What Oxy's registry answers for each client id: the application and its trust fields. */
const REGISTRY: Record<string, ClientApplication> = {
  [MENTION_CLIENT]: { id: MENTION_APP, type: 'first_party', isOfficial: true, isInternal: false },
  [STRANGER_CLIENT]: {
    id: 'app-stranger',
    type: 'third_party',
    isOfficial: false,
    isInternal: false,
  },
};
/** A client id whose lookup finds Oxy down. */
const OUTAGE_CLIENT = 'oxy_dk_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
/** Applications Oxy's registry calls its own; any other one is a third party's. */
const FIRST_PARTY = new Set([ALLO_APP, MENTION_APP]);
const OUTAGE_ASSERTION = 'assertion-while-oxy-keys-are-down';
const signing = generateKeyPairSync('ed25519');

function assertion(
  userId: string,
  app: string,
  options: {
    session?: string;
    platform?: 'android' | 'web' | 'ios';
    authority?: 'first_party' | 'third_party' | null;
  } = {},
): string {
  const authority =
    options.authority === undefined
      ? FIRST_PARTY.has(app)
        ? 'first_party'
        : 'third_party'
      : options.authority;
  const now = Math.floor(Date.now() / 1000);
  return signOxyAppAssertion(
    {
      iss: ISSUER,
      aud: 'oxy-apps',
      sub: userId,
      // The session Oxy's middleware sets for the fixture's bearer (`oxySafetyFixture.ts`).
      sid: options.session ?? `fixture-${userId}`,
      app,
      platform: options.platform ?? 'android',
      ...(authority ? { authority } : {}),
      iat: now,
      exp: now + 300,
      jti: crypto.randomUUID(),
    },
    { keyId: KEY_ID, privateKey: signing.privateKey },
  );
}

let h: PlatformHarness;

beforeAll(async () => {
  h = await createPlatformHarness({
    devices: {
      verifyAssertion: (token, options) => {
        // Oxy's keys cannot be read: core throws `OxyJwksUnavailableError` (7.90.0).
        if (token === OUTAGE_ASSERTION) throw new Error("Oxy's JWKS cannot be read");
        return verifyAppAssertion(token, {
          ...options,
          issuer: ISSUER,
          resolvePublicKey: async (kid) => (kid === KEY_ID ? signing.publicKey : undefined),
        });
      },
      resolveClient: async (clientId) => {
        if (clientId === OUTAGE_CLIENT) throw new Error('Oxy is down');
        return REGISTRY[clientId] ?? null;
      },
    },
  });
}, 180_000);

afterAll(async () => {
  await h?.drop();
});

beforeEach(() => h.realtime.reset());

function body(platform: 'android' | 'web' | 'ios' = 'android', displayName = 'Pixel') {
  return {
    platform,
    displayName,
    signingPublicKey: generateEd25519().publicKeyBase64,
    transferPublicKey: generateX25519().publicKeyBase64,
  };
}

async function register(
  account: string,
  app: string,
  payload: ReturnType<typeof body> & { replaces?: string } = body(),
) {
  return request(h.app)
    .post('/v1/devices')
    .set(USER_HEADER, account)
    .set(APP_ASSERTION_HEADER, assertion(account, app))
    .send(payload);
}

describe('POST /v1/devices', () => {
  it('a first device is active at once, in the allo space, with its verified app, and in the directory', async () => {
    const account = accountId();
    const res = await register(account, ALLO_APP);
    expect(res.status).toBe(201);
    const out = expectParses(registerDeviceResponseSchema, res.body);
    expect(out.device.status).toBe('active');
    expect(out.device.appId).toBe('allo');
    expect(out.device.enrollmentChallenge).toBeNull();
    expect(out.applicationId).toBe(ALLO_APP);
    const [row] = await h.db
      .select()
      .from(schema.clientInstances)
      .where(eq(schema.clientInstances.id, out.device.id));
    expect(row.clientApplicationId).toBe(ALLO_APP);
    const updates = await h.db
      .select()
      .from(schema.deviceDirectoryUpdates)
      .where(eq(schema.deviceDirectoryUpdates.accountId, account));
    expect(updates.map((u) => [u.instanceId, u.action, u.applicationId, u.publishedEpoch])).toEqual(
      [[out.device.id, 'added', ALLO_APP, null]],
    );
  });

  it('a second device (Mention) is active at once too, and the account hears device.added', async () => {
    const account = accountId();
    await register(account, ALLO_APP);
    h.realtime.reset();
    const res = await register(account, MENTION_APP, body('web', 'Mention web'));
    expect(res.status).toBe(201);
    const out = expectParses(registerDeviceResponseSchema, res.body);
    expect(out.device.status).toBe('active');
    expect(h.realtime.devicesAdded).toEqual([
      {
        accountId: account,
        event: {
          instanceId: out.device.id,
          applicationId: MENTION_APP,
          platform: 'web',
          displayName: 'Mention web',
        },
      },
    ]);
  });

  it('refuses a missing assertion, a third-party app, and an assertion of another session or person', async () => {
    const account = accountId();
    const missing = await request(h.app).post('/v1/devices').set(USER_HEADER, account).send(body());
    expect(missing.status).toBe(403);
    // Oxy signed it as a third party's app: it goes the third-party way, which is no device of Allo's chats.
    const thirdParty = await register(account, 'app-stranger');
    expect(thirdParty.status).toBe(403);
    expect(thirdParty.body.error.code).toBe('forbidden');
    // The same app id Oxy signs as first-party elsewhere is refused when this assertion says third party: only the
    // signed authority counts, never the id.
    const signedThirdParty = await request(h.app)
      .post('/v1/devices')
      .set(USER_HEADER, account)
      .set(APP_ASSERTION_HEADER, assertion(account, ALLO_APP, { authority: 'third_party' }))
      .send(body());
    expect(signedThirdParty.status).toBe(403);
    // An assertion signed before Oxy wrote the authority is not first-party.
    const noAuthority = await request(h.app)
      .post('/v1/devices')
      .set(USER_HEADER, account)
      .set(APP_ASSERTION_HEADER, assertion(account, ALLO_APP, { authority: null }))
      .send(body());
    expect(noAuthority.status).toBe(403);
    const otherSession = await request(h.app)
      .post('/v1/devices')
      .set(USER_HEADER, account)
      .set(APP_ASSERTION_HEADER, assertion(account, ALLO_APP, { session: 'another-session' }))
      .send(body());
    expect(otherSession.status).toBe(403);
    const otherPerson = await request(h.app)
      .post('/v1/devices')
      .set(USER_HEADER, account)
      .set(APP_ASSERTION_HEADER, assertion(accountId(), ALLO_APP))
      .send(body());
    expect(otherPerson.status).toBe(403);
    const rows = await h.db
      .select()
      .from(schema.clientInstances)
      .where(eq(schema.clientInstances.accountId, account));
    expect(rows).toHaveLength(0);
  });

  it('an Android device with no assertion registers as the app its client id names in Oxy, and the account hears it', async () => {
    const account = accountId();
    await register(account, ALLO_APP);
    h.realtime.reset();
    const res = await request(h.app)
      .post('/v1/devices')
      .set(USER_HEADER, account)
      .send({ ...body('android', 'Mention en Pixel'), clientId: MENTION_CLIENT });
    expect(res.status).toBe(201);
    const out = expectParses(registerDeviceResponseSchema, res.body);
    expect(out.device.status).toBe('active');
    expect(out.applicationId).toBe(MENTION_APP);
    expect(h.realtime.devicesAdded.map((added) => added.event.applicationId)).toEqual([
      MENTION_APP,
    ]);
    const updates = await h.db
      .select()
      .from(schema.deviceDirectoryUpdates)
      .where(eq(schema.deviceDirectoryUpdates.instanceId, out.device.id));
    expect(updates.map((u) => [u.action, u.applicationId])).toEqual([['added', MENTION_APP]]);
  });

  it("a client id alone is refused off Android, for an app Oxy does not know, and for a third party's app", async () => {
    const account = accountId();
    const web = await request(h.app)
      .post('/v1/devices')
      .set(USER_HEADER, account)
      .send({ ...body('web'), clientId: MENTION_CLIENT });
    expect(web.status).toBe(403);
    const ios = await request(h.app)
      .post('/v1/devices')
      .set(USER_HEADER, account)
      .send({ ...body('ios'), clientId: MENTION_CLIENT });
    expect(ios.status).toBe(403);
    const unknown = await request(h.app)
      .post('/v1/devices')
      .set(USER_HEADER, account)
      .send({ ...body(), clientId: UNKNOWN_CLIENT });
    expect(unknown.status).toBe(403);
    const stranger = await request(h.app)
      .post('/v1/devices')
      .set(USER_HEADER, account)
      .send({ ...body(), clientId: STRANGER_CLIENT });
    expect(stranger.status).toBe(403);
    // Oxy down is not a refusal: 503, which the device retries.
    const outage = await request(h.app)
      .post('/v1/devices')
      .set(USER_HEADER, account)
      .send({ ...body(), clientId: OUTAGE_CLIENT });
    expect(outage.status).toBe(503);
    expect(outage.body.error.code).toBe('unavailable');
    const rows = await h.db
      .select()
      .from(schema.clientInstances)
      .where(eq(schema.clientInstances.accountId, account));
    expect(rows).toHaveLength(0);
  });

  it("an assertion Oxy's keys cannot check while Oxy is down is 503 (retried), never a refusal", async () => {
    const account = accountId();
    const outage = await request(h.app)
      .post('/v1/devices')
      .set(USER_HEADER, account)
      .set(APP_ASSERTION_HEADER, OUTAGE_ASSERTION)
      .send(body('web'));
    expect(outage.status).toBe(503);
    expect(outage.body.error.code).toBe('unavailable');
    const rows = await h.db
      .select()
      .from(schema.clientInstances)
      .where(eq(schema.clientInstances.accountId, account));
    expect(rows).toHaveLength(0);
  });

  it('a retry of the same registration is the same device (200), never a second one or a conflict', async () => {
    const account = accountId();
    const payload = body();
    const first = await register(account, ALLO_APP, payload);
    expect(first.status).toBe(201);
    const created = expectParses(registerDeviceResponseSchema, first.body);
    h.realtime.reset();
    const again = await register(account, ALLO_APP, payload);
    expect(again.status).toBe(200);
    const found = expectParses(registerDeviceResponseSchema, again.body);
    expect(found.device.id).toBe(created.device.id);
    expect(found.directoryUpdateId).toBe(created.directoryUpdateId);
    expect(h.realtime.devicesAdded).toEqual([]);
    const rows = await h.db
      .select()
      .from(schema.clientInstances)
      .where(eq(schema.clientInstances.accountId, account));
    expect(rows).toHaveLength(1);
    const updates = await h.db
      .select()
      .from(schema.deviceDirectoryUpdates)
      .where(eq(schema.deviceDirectoryUpdates.accountId, account));
    expect(updates).toHaveLength(1);
  });

  it('copies of one registration at once make one device', async () => {
    const account = accountId();
    const payload = body();
    const answers = await Promise.all(
      Array.from({ length: 5 }, () => register(account, ALLO_APP, payload)),
    );
    expect(answers.map((a) => a.status).sort()).toEqual([200, 200, 200, 200, 201]);
    const ids = new Set(
      answers.map((a) => expectParses(registerDeviceResponseSchema, a.body).device.id),
    );
    expect(ids.size).toBe(1);
    const updates = await h.db
      .select()
      .from(schema.deviceDirectoryUpdates)
      .where(eq(schema.deviceDirectoryUpdates.accountId, account));
    expect(updates).toHaveLength(1);
  });

  it('the same signing key as another app, another transfer key, or a revoked device is a conflict', async () => {
    const account = accountId();
    const payload = body();
    const created = expectParses(
      registerDeviceResponseSchema,
      (await register(account, ALLO_APP, payload)).body,
    );
    const otherApp = await register(account, MENTION_APP, payload);
    expect(otherApp.status).toBe(409);
    expect(otherApp.body.error.code).toBe('idempotency_conflict');
    const otherTransfer = await register(account, ALLO_APP, {
      ...payload,
      transferPublicKey: generateX25519().publicKeyBase64,
    });
    expect(otherTransfer.status).toBe(409);
    await request(h.app).delete(`/v1/devices/${created.device.id}`).set(USER_HEADER, account);
    const revoked = await register(account, ALLO_APP, payload);
    expect(revoked.status).toBe(409);
    expect(revoked.body.error.code).toBe('idempotency_conflict');
  });

  it('a retry of a registration that replaced a device is the same device, and replaced it once', async () => {
    const account = accountId();
    const lost = expectParses(
      registerDeviceResponseSchema,
      (await register(account, ALLO_APP)).body,
    );
    const payload = { ...body(), replaces: lost.device.id };
    const first = await register(account, ALLO_APP, payload);
    expect(first.status).toBe(201);
    const again = await register(account, ALLO_APP, payload);
    expect(again.status).toBe(200);
    const out = expectParses(registerDeviceResponseSchema, again.body);
    expect(out.device.id).toBe(expectParses(registerDeviceResponseSchema, first.body).device.id);
    expect(out.replaced).toBe(lost.device.id);
    const updates = await h.db
      .select()
      .from(schema.deviceDirectoryUpdates)
      .where(eq(schema.deviceDirectoryUpdates.instanceId, lost.device.id));
    expect(updates.map((u) => u.action)).toEqual(['added', 'revoked']);
  });

  it('removing a device revokes it, tells the account and records it in the directory', async () => {
    const account = accountId();
    const first = expectParses(
      registerDeviceResponseSchema,
      (await register(account, ALLO_APP)).body,
    );
    const second = expectParses(
      registerDeviceResponseSchema,
      (await register(account, MENTION_APP)).body,
    );
    const removed = await request(h.app)
      .delete(`/v1/devices/${second.device.id}`)
      .set(USER_HEADER, account);
    expect(removed.status).toBe(200);
    const out = expectParses(revokeDeviceResponseSchema, removed.body);
    expect(out.device).toMatchObject({
      id: second.device.id,
      status: 'revoked',
      applicationId: MENTION_APP,
    });
    expect(h.realtime.revoked).toContainEqual({ accountId: account, instanceId: second.device.id });
    const updates = await h.db
      .select()
      .from(schema.deviceDirectoryUpdates)
      .where(eq(schema.deviceDirectoryUpdates.accountId, account));
    expect(updates.map((u) => [u.instanceId, u.action])).toEqual([
      [first.device.id, 'added'],
      [second.device.id, 'added'],
      [second.device.id, 'revoked'],
    ]);
  });

  it('an installation whose state stopped opening registers in place of its device: the old one is revoked in the same step', async () => {
    const account = accountId();
    const other = expectParses(
      registerDeviceResponseSchema,
      (await register(account, ALLO_APP)).body,
    );
    const lost = expectParses(
      registerDeviceResponseSchema,
      (await register(account, MENTION_APP, body('web', 'Mention web'))).body,
    );
    h.realtime.reset();
    const res = await register(account, MENTION_APP, {
      ...body('web', 'Mention web'),
      replaces: lost.device.id,
    });
    expect(res.status).toBe(201);
    const again = expectParses(registerDeviceResponseSchema, res.body);
    expect(again.replaced).toBe(lost.device.id);
    const rows = await h.db
      .select()
      .from(schema.clientInstances)
      .where(eq(schema.clientInstances.accountId, account));
    const status = Object.fromEntries(rows.map((r) => [r.id, r.status]));
    // One device per installation: the account has the Allo device and the new Mention one, never the ghost beside it.
    expect(status).toEqual({
      [other.device.id]: 'active',
      [lost.device.id]: 'revoked',
      [again.device.id]: 'active',
    });
    expect(h.realtime.revoked).toContainEqual({ accountId: account, instanceId: lost.device.id });
    const updates = await h.db
      .select()
      .from(schema.deviceDirectoryUpdates)
      .where(eq(schema.deviceDirectoryUpdates.accountId, account));
    expect(updates.map((u) => [u.instanceId, u.action])).toEqual([
      [other.device.id, 'added'],
      [lost.device.id, 'added'],
      [lost.device.id, 'revoked'],
      [again.device.id, 'added'],
    ]);
  });

  it('replaces only a device of the same account (404, nothing written), and takes one already revoked as it is', async () => {
    const account = accountId();
    const stranger = expectParses(
      registerDeviceResponseSchema,
      (await register(accountId(), ALLO_APP)).body,
    );
    const refused = await register(account, ALLO_APP, { ...body(), replaces: stranger.device.id });
    expect(refused.status).toBe(404);
    const none = await h.db
      .select()
      .from(schema.clientInstances)
      .where(eq(schema.clientInstances.accountId, account));
    expect(none).toHaveLength(0);
    const [still] = await h.db
      .select()
      .from(schema.clientInstances)
      .where(eq(schema.clientInstances.id, stranger.device.id));
    expect(still.status).toBe('active');

    const gone = expectParses(
      registerDeviceResponseSchema,
      (await register(account, ALLO_APP)).body,
    );
    await request(h.app).delete(`/v1/devices/${gone.device.id}`).set(USER_HEADER, account);
    const res = await register(account, ALLO_APP, { ...body(), replaces: gone.device.id });
    expect(res.status).toBe(201);
    expect(expectParses(registerDeviceResponseSchema, res.body).replaced).toBe(gone.device.id);
    const updates = await h.db
      .select()
      .from(schema.deviceDirectoryUpdates)
      .where(eq(schema.deviceDirectoryUpdates.instanceId, gone.device.id));
    // Revoked once, by its removal: replacing it changed nothing more.
    expect(updates.map((u) => u.action)).toEqual(['added', 'revoked']);
  });

  it('an instance of the retired enrollment flow is no device: its removal is not_found, and it leaves no directory entry', async () => {
    const account = accountId();
    const old = await TestInstance.retired(h.app, h.db, account);
    const removal = await request(h.app).delete(`/v1/devices/${old.id}`).set(USER_HEADER, account);
    expect(removal.status).toBe(404);
    const [row] = await h.db
      .select()
      .from(schema.clientInstances)
      .where(eq(schema.clientInstances.id, old.id));
    expect(row.status).toBe('active');
    const updates = await h.db
      .select()
      .from(schema.deviceDirectoryUpdates)
      .where(eq(schema.deviceDirectoryUpdates.accountId, account));
    expect(updates).toHaveLength(0);
  });
});

/** A 1:1 conversation of `account` and `peer` whose MLS group holds `leaves` (devices of `account`). */
async function dmWithLeaves(account: string, peer: string, leaves: string[]): Promise<string> {
  return h.db.transaction(async (tx) => {
    const row = await insertConversation(
      {
        kind: 'dm',
        appId: 'allo',
        dmKey: dmKeyFor(account, peer),
        mlsGroupId: mlsGroupId(),
        createdByAccountId: account,
        createdByInstanceId: leaves[0],
      },
      tx,
    );
    for (const member of [account, peer]) {
      await upsertJoinedMember(
        { conversationId: row.id, accountId: member, role: 'member', addedByAccountId: null },
        tx,
      );
    }
    for (const instanceId of leaves) {
      await upsertLeaf(
        { conversationId: row.id, instanceId, accountId: account, state: 'active', addedEpoch: 0 },
        tx,
      );
    }
    return row.id;
  });
}

describe('GET and DELETE /v1/devices', () => {
  it("lists the account's active devices with their app, never another account's or a revoked one", async () => {
    const account = accountId();
    const allo = expectParses(
      registerDeviceResponseSchema,
      (await register(account, ALLO_APP)).body,
    );
    const mention = expectParses(
      registerDeviceResponseSchema,
      (await register(account, MENTION_APP, body('web', 'Mention web'))).body,
    );
    await register(accountId(), ALLO_APP);
    await TestInstance.retired(h.app, h.db, account);
    const before = await request(h.app).get('/v1/devices').set(USER_HEADER, account);
    expect(before.status).toBe(200);
    const listed = expectParses(listDevicesResponseSchema, before.body).devices;
    expect(listed.map((d) => [d.id, d.applicationId, d.status])).toEqual([
      [allo.device.id, ALLO_APP, 'active'],
      [mention.device.id, MENTION_APP, 'active'],
    ]);
    await request(h.app).delete(`/v1/devices/${mention.device.id}`).set(USER_HEADER, account);
    const after = expectParses(
      listDevicesResponseSchema,
      (await request(h.app).get('/v1/devices').set(USER_HEADER, account)).body,
    ).devices;
    expect(after.map((d) => d.id)).toEqual([allo.device.id]);
  });

  it("another account's device, or an instance of the retired flow, is 404 and stays as it is", async () => {
    const account = accountId();
    const stranger = expectParses(
      registerDeviceResponseSchema,
      (await register(accountId(), ALLO_APP)).body,
    );
    const theirs = await request(h.app)
      .delete(`/v1/devices/${stranger.device.id}`)
      .set(USER_HEADER, account);
    expect(theirs.status).toBe(404);
    const old = await TestInstance.retired(h.app, h.db, account);
    const retired = await request(h.app).delete(`/v1/devices/${old.id}`).set(USER_HEADER, account);
    expect(retired.status).toBe(404);
    const rows = await h.db
      .select()
      .from(schema.clientInstances)
      .where(eq(schema.clientInstances.id, stranger.device.id));
    expect(rows[0].status).toBe('active');
  });

  it('revocations of one device at once revoke it once: one directory entry, one instance_revoked per conversation, with ktEpoch', async () => {
    const account = accountId();
    const peer = accountId();
    const keep = expectParses(
      registerDeviceResponseSchema,
      (await register(account, ALLO_APP)).body,
    );
    const gone = expectParses(
      registerDeviceResponseSchema,
      (await register(account, MENTION_APP, body('web', 'Mention web'))).body,
    );
    const conversation = await dmWithLeaves(account, peer, [keep.device.id, gone.device.id]);
    h.realtime.reset();
    const answers = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(h.app).delete(`/v1/devices/${gone.device.id}`).set(USER_HEADER, account),
      ),
    );
    expect(answers.every((a) => a.status === 200)).toBe(true);
    const updates = await h.db
      .select()
      .from(schema.deviceDirectoryUpdates)
      .where(eq(schema.deviceDirectoryUpdates.instanceId, gone.device.id));
    expect(updates.map((u) => u.action)).toEqual(['added', 'revoked']);
    const events = await h.db
      .select()
      .from(schema.conversationEvents)
      .where(eq(schema.conversationEvents.conversationId, conversation));
    const controls = events
      .filter((e) => e.kind === 'control')
      .map((e) =>
        expectParses(controlEventSchema, JSON.parse(Buffer.from(e.payload).toString('utf8'))),
      );
    expect(controls.filter((c) => c.t === 'instance_revoked')).toHaveLength(1);
    const [revoked] = controls.filter((c) => c.t === 'instance_revoked');
    expect(revoked).toMatchObject({ instanceId: gone.device.id, accountId: account });
    expect(revoked.t === 'instance_revoked' && revoked.ktEpoch).toBeGreaterThan(0);
    expect(h.realtime.revoked).toEqual([{ accountId: account, instanceId: gone.device.id }]);
  });
});
