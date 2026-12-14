/**
 * The one-time repair of ghost devices (`db/deviceRepair.ts`) against a real database: the report counts devices,
 * ghosts and duplicate 1:1 conversations and writes nothing; a ghost is only a device whose installation came back as
 * a newer device of the same app and platform within minutes of its last request; a second browser in real use, an
 * idle old phone and another app's device stay; `apply` revokes exactly the approved count, as a Remove does, and
 * refuses any other count.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema';
import { applyDeviceRepair, findGhostDevices, readDeviceRepair } from '../../db/deviceRepair';
import { insertInstance } from '../../db/platform/instanceRepository';
import {
  accountId,
  createPlatformHarness,
  generateEd25519,
  generateX25519,
  type PlatformHarness,
} from './harness';

const MENTION = '6a2f851751b784a86fd0e916';
const ALLO = '6a2f851751b784a86fd0e92b';
const MINUTE = 60_000;

let h: PlatformHarness;

beforeAll(async () => {
  h = await createPlatformHarness();
}, 180_000);

afterAll(async () => {
  await h?.drop();
});

/** A first-party device made at `createdAt`, last seen at `lastSeenAt`. */
async function device(
  account: string,
  app: string,
  platform: 'web' | 'android',
  createdAt: Date,
  lastSeenAt: Date,
): Promise<string> {
  const row = await insertInstance(
    {
      accountId: account,
      appId: 'allo',
      platform,
      displayName: 'test',
      signingPublicKey: generateEd25519().publicKeyBase64,
      transferPublicKey: generateX25519().publicKeyBase64,
      status: 'active',
      enrollmentChallenge: null,
      clientApplicationId: app,
    },
    h.db,
  );
  await h.db
    .update(schema.clientInstances)
    .set({ createdAt, lastSeenAt })
    .where(eq(schema.clientInstances.id, row.id));
  return row.id;
}

async function statusOf(id: string): Promise<string> {
  const [row] = await h.db
    .select()
    .from(schema.clientInstances)
    .where(eq(schema.clientInstances.id, id));
  return row.status;
}

describe('the ghost device repair', () => {
  const t0 = new Date('2026-12-12T10:00:00Z').getTime();
  const at = (minutes: number) => new Date(t0 + minutes * MINUTE);
  const ids: Record<string, string> = {};

  it('counts only the devices an installation left behind when it came back, and writes nothing', async () => {
    const owner = accountId();
    // Mention web reloaded three times: each came back as a new device a minute after the last request of the one before.
    ids.reload1 = await device(owner, MENTION, 'web', at(0), at(5));
    ids.reload2 = await device(owner, MENTION, 'web', at(6), at(30));
    ids.reload3 = await device(owner, MENTION, 'web', at(31), at(400));
    // Two tabs that started at once: the first never made a request after the second registered.
    ids.tabA = await device(owner, ALLO, 'web', at(100), at(100));
    ids.tabB = await device(owner, ALLO, 'web', at(100.5), at(400));
    // Allo on the phone: another app and platform, never a ghost.
    ids.phone = await device(owner, ALLO, 'android', at(2), at(400));

    const someone = accountId();
    // A second browser in real use: seen after the newer one registered.
    ids.laptop = await device(someone, MENTION, 'web', at(0), at(500));
    ids.desktop = await device(someone, MENTION, 'web', at(200), at(500));
    // An old phone idle for days before the new one: not this bug's ghost, it stays for the person to remove.
    ids.oldPhone = await device(someone, MENTION, 'android', at(0), at(10));
    ids.newPhone = await device(someone, MENTION, 'android', at(5000), at(5100));

    expect(new Set(await findGhostDevices(h.db))).toEqual(
      new Set([ids.reload1, ids.reload2, ids.tabA]),
    );
    const report = await readDeviceRepair(h.db);
    expect(report.ghosts).toBe(3);
    expect(report.accountsWithGhosts).toBe(1);
    // The wider rule also takes the old phone idle since the new one: the owner chooses between the two counts.
    expect(new Set(await findGhostDevices(h.db, 'superseded'))).toEqual(
      new Set([ids.reload1, ids.reload2, ids.tabA, ids.oldPhone]),
    );
    expect(report.supersededDevices).toBe(4);
    expect(report.accountsWithSuperseded).toBe(2);
    expect(report.supersededByAppAndPlatform).toEqual({
      'mention/web': 2,
      'allo/web': 1,
      'mention/android': 1,
    });
    expect(report.activeDevices).toBe(10);
    expect(report.accountsWithDevices).toBe(2);
    expect(report.largestAccounts).toEqual([6, 4]);
    expect(report.activeByAppAndPlatform).toEqual({
      'mention/web': 5,
      'allo/web': 2,
      'allo/android': 1,
      'mention/android': 2,
    });
    expect(report.duplicateDirectPairs).toBe(0);
    expect(report.directWithoutKey).toBe(0);
    for (const id of Object.values(ids)) expect(await statusOf(id)).toBe('active');
  });

  it('counts two 1:1 conversations of the same people as a duplicate', async () => {
    const a = accountId();
    const b = accountId();
    for (const [n, key] of [
      [1, `allo:${[a, b].sort().join(':')}`],
      [2, `other:${[a, b].sort().join(':')}`],
    ] as const) {
      const id = `dup-${n}-${a.slice(-6)}`;
      await h.db.insert(schema.conversations).values({
        id,
        kind: 'dm',
        appId: 'allo',
        dmKey: key,
        mlsGroupId: `group-${id}`,
        createdByAccountId: a,
        createdByInstanceId: ids.phone,
      });
      for (const account of [a, b]) {
        await h.db
          .insert(schema.conversationMembers)
          .values({ id: `${id}-${account}`, conversationId: id, accountId: account });
      }
    }
    const report = await readDeviceRepair(h.db);
    expect(report.duplicateDirectPairs).toBe(1);
    expect(report.duplicateDirectConversations).toBe(1);
  });

  it('apply refuses a count other than the approved one, then revokes exactly the ghosts into the directory', async () => {
    await expect(applyDeviceRepair(h.db, 2)).rejects.toThrow('refused: 3 ghosts now, 2 approved');
    expect(await statusOf(ids.reload1)).toBe('active');
    expect(await applyDeviceRepair(h.db, 3)).toBe(3);
    for (const id of [ids.reload1, ids.reload2, ids.tabA]) {
      expect(await statusOf(id)).toBe('revoked');
      const updates = await h.db
        .select()
        .from(schema.deviceDirectoryUpdates)
        .where(eq(schema.deviceDirectoryUpdates.instanceId, id));
      expect(updates.map((u) => u.action)).toEqual(['revoked']);
    }
    for (const id of [
      ids.reload3,
      ids.tabB,
      ids.phone,
      ids.laptop,
      ids.desktop,
      ids.oldPhone,
      ids.newPhone,
    ]) {
      expect(await statusOf(id)).toBe('active');
    }
    expect(await findGhostDevices(h.db)).toEqual([]);
  });
});
