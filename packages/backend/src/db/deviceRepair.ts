/**
 * The one-time repair of the ghost devices the device-identity bug left (ADR 0003, decision log 2026-12-14): an
 * installation whose stored state did not open, or two tabs that both started, registered a new device beside the one
 * it already was, and the old one stayed active with nobody behind it. From that change on an installation registers
 * again only in place of its own device (`POST /v1/devices` with `replaces`), so this runs once; it is not a recurring
 * cleanup.
 *
 *   bun run db:device-repair --target-database=allo --mode=report               counts only, writes nothing
 *   bun run db:device-repair --target-database=allo --mode=apply --expect=<N> [--rule=window|superseded]
 *                                                                               revokes the N ghosts the report counted
 *
 * A ghost is an active first-party device D for which the same account later registered a device N of the same app and
 * platform, and D was never seen after N appeared, nor more than `GHOST_WINDOW_MINUTES` before it: the installation
 * came back as N within minutes of D's last request (a reload, a second tab), so N is D's successor. A second browser
 * or phone in real use is seen after the other registers, or was idle long before it, and stays.
 *
 * `apply` revokes each ghost as a person's Remove does (`revokeWithin`: the row, the Key Transparency directory, its
 * leaves and `instance_revoked` in each conversation), one transaction each, and refuses unless the ghosts it finds are
 * exactly `--expect` (the count the owner approved). The running service publishes the directory's next epoch and the
 * members' devices commit the removals at their next sync.
 *
 * Output is counts only, as one JSON line (`[deviceRepair] complete`): no account or device id is printed.
 */

import { and, asc, eq, exists, gt, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { assertMigrationTarget, readTargetDatabase } from '@oxy.so/db/migrate';
import type { AlloDatabase } from './index';
import { openDatabase } from './index';
import { clientInstances, conversationMembers, conversations } from './schema';
import { revokeWithin } from '../services/platform/deviceRevocation';
import { FIRST_PARTY_APP_SPACE } from '../services/platform/deviceService';

/** How long before its successor registered a ghost may last have been seen. */
export const GHOST_WINDOW_MINUTES = 15;

export type DeviceRepairMode = 'report' | 'apply';

export interface DeviceRepairReport {
  readonly accountsWithDevices: number;
  readonly activeDevices: number;
  /** Accounts by how many active devices they have: "1", "2", "3-5", "6-10", "11+". */
  readonly devicesPerAccount: Readonly<Record<string, number>>;
  /** The five largest device counts of one account, largest first (no account named). */
  readonly largestAccounts: readonly number[];
  /** Active devices by `<app>/<platform>` (`allo/android`, `mention/web`). */
  readonly activeByAppAndPlatform: Readonly<Record<string, number>>;
  readonly ghosts: number;
  readonly accountsWithGhosts: number;
  /**
   * The wider rule (`superseded`): a newer device of the same account, app and platform exists and this one was never seen
   * after it registered, however long before. It takes in the visits that came back hours or days later as a new device,
   * and also an old phone idle since its owner got a new one. Counted for the owner to choose; `apply --rule=superseded`.
   */
  readonly supersededDevices: number;
  readonly accountsWithSuperseded: number;
  /** `supersededDevices` by `<app>/<platform>`. */
  readonly supersededByAppAndPlatform: Readonly<Record<string, number>>;
  /** Person pairs with more than one 1:1 conversation, and how many conversations beyond the first. */
  readonly duplicateDirectPairs: number;
  readonly duplicateDirectConversations: number;
  /** 1:1 conversations with no `dm_key` (the CHECK forbids them; 0 expected). */
  readonly directWithoutKey: number;
}

const APP_NAMES: Record<string, string> = {
  '6a2f851751b784a86fd0e92b': 'allo',
  '6a2f851751b784a86fd0e916': 'mention',
};

function bucket(n: number): string {
  if (n <= 2) return String(n);
  if (n <= 5) return '3-5';
  if (n <= 10) return '6-10';
  return '11+';
}

/** Which ghosts: within `GHOST_WINDOW_MINUTES` of the successor (`window`), or never seen after it at all (`superseded`). */
export type GhostRule = 'window' | 'superseded';

/** The ghosts' ids by `rule`, oldest first: the devices the bug left beside their successor. */
export async function findGhostDevices(
  db: AlloDatabase,
  rule: GhostRule = 'window',
): Promise<string[]> {
  const d = clientInstances;
  const n = alias(clientInstances, 'successor');
  const lastSeen = sql`coalesce(${d.lastSeenAt}, ${d.createdAt})`;
  const rows = await db
    .select({ id: d.id })
    .from(d)
    .where(
      and(
        eq(d.status, 'active'),
        eq(d.appId, FIRST_PARTY_APP_SPACE),
        isNotNull(d.clientApplicationId),
        exists(
          db
            .select({ one: sql`1` })
            .from(n)
            .where(
              and(
                eq(n.accountId, d.accountId),
                eq(n.appId, d.appId),
                eq(n.clientApplicationId, d.clientApplicationId),
                eq(n.platform, d.platform),
                ne(n.id, d.id),
                gt(n.createdAt, d.createdAt),
                sql`${lastSeen} <= ${n.createdAt}`,
                rule === 'window'
                  ? sql`${lastSeen} >= ${n.createdAt} - make_interval(mins => ${GHOST_WINDOW_MINUTES})`
                  : sql`true`,
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(d.createdAt), asc(d.id));
  return rows.map((row) => row.id);
}

/** The counts the owner reads before saying yes: devices, ghosts and duplicate 1:1 conversations. */
export async function readDeviceRepair(db: AlloDatabase): Promise<DeviceRepairReport> {
  const active = await db
    .select({
      accountId: clientInstances.accountId,
      app: clientInstances.clientApplicationId,
      platform: clientInstances.platform,
    })
    .from(clientInstances)
    .where(
      and(
        eq(clientInstances.status, 'active'),
        eq(clientInstances.appId, FIRST_PARTY_APP_SPACE),
        isNotNull(clientInstances.clientApplicationId),
      ),
    );
  const perAccount = new Map<string, number>();
  const activeByAppAndPlatform: Record<string, number> = {};
  for (const row of active) {
    perAccount.set(row.accountId, (perAccount.get(row.accountId) ?? 0) + 1);
    const key = `${APP_NAMES[row.app ?? ''] ?? 'other'}/${row.platform}`;
    activeByAppAndPlatform[key] = (activeByAppAndPlatform[key] ?? 0) + 1;
  }
  const devicesPerAccount: Record<string, number> = {};
  const sizes = [...perAccount.values()].sort((a, b) => b - a);
  for (const size of sizes)
    devicesPerAccount[bucket(size)] = (devicesPerAccount[bucket(size)] ?? 0) + 1;

  const ghostIds = new Set(await findGhostDevices(db));
  const supersededIds = new Set(await findGhostDevices(db, 'superseded'));
  const activeRows = await db
    .select({
      id: clientInstances.id,
      accountId: clientInstances.accountId,
      app: clientInstances.clientApplicationId,
      platform: clientInstances.platform,
    })
    .from(clientInstances)
    .where(eq(clientInstances.status, 'active'));
  const ghostAccounts = new Set(
    activeRows.filter((row) => ghostIds.has(row.id)).map((row) => row.accountId),
  );
  const supersededAccounts = new Set(
    activeRows.filter((row) => supersededIds.has(row.id)).map((row) => row.accountId),
  );
  const supersededByAppAndPlatform: Record<string, number> = {};
  for (const row of activeRows.filter((r) => supersededIds.has(r.id))) {
    const key = `${APP_NAMES[row.app ?? ''] ?? 'other'}/${row.platform}`;
    supersededByAppAndPlatform[key] = (supersededByAppAndPlatform[key] ?? 0) + 1;
  }

  const members = await db
    .select({
      conversationId: conversationMembers.conversationId,
      accountId: conversationMembers.accountId,
    })
    .from(conversationMembers)
    .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
    .where(eq(conversations.kind, 'dm'));
  const byConversation = new Map<string, string[]>();
  for (const row of members) {
    byConversation.set(row.conversationId, [
      ...(byConversation.get(row.conversationId) ?? []),
      row.accountId,
    ]);
  }
  const byPair = new Map<string, number>();
  for (const accounts of byConversation.values()) {
    const pair = [...accounts].sort().join(':');
    byPair.set(pair, (byPair.get(pair) ?? 0) + 1);
  }
  let duplicateDirectPairs = 0;
  let duplicateDirectConversations = 0;
  for (const count of byPair.values()) {
    if (count > 1) {
      duplicateDirectPairs += 1;
      duplicateDirectConversations += count - 1;
    }
  }
  const keyless = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.kind, 'dm'), isNull(conversations.dmKey)));

  return {
    accountsWithDevices: perAccount.size,
    activeDevices: active.length,
    devicesPerAccount,
    largestAccounts: sizes.slice(0, 5),
    activeByAppAndPlatform,
    ghosts: ghostIds.size,
    accountsWithGhosts: ghostAccounts.size,
    supersededDevices: supersededIds.size,
    accountsWithSuperseded: supersededAccounts.size,
    supersededByAppAndPlatform,
    duplicateDirectPairs,
    duplicateDirectConversations,
    directWithoutKey: keyless.length,
  };
}

/** Revokes every ghost by `rule`, one transaction each, only when they are exactly the `expect` the owner approved. */
export async function applyDeviceRepair(
  db: AlloDatabase,
  expect: number,
  rule: GhostRule = 'window',
): Promise<number> {
  const ghosts = await findGhostDevices(db, rule);
  if (ghosts.length !== expect) {
    throw new Error(
      `refused: ${ghosts.length} ghosts now, ${expect} approved; run the report again and approve its count`,
    );
  }
  let revoked = 0;
  for (const id of ghosts) {
    const revocation = await db.transaction((tx) => revokeWithin(id, tx));
    // The running service publishes the directory's next epoch; members' devices read `instance_revoked` at sync.
    if (!revocation?.revokedNow) continue;
    revoked += 1;
  }
  return revoked;
}

function readFlag(argv: readonly string[], name: string): string | undefined {
  return argv
    .find((arg) => arg.startsWith(`--${name}=`))
    ?.slice(name.length + 3)
    .trim();
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const mode = readFlag(argv, 'mode');
  if (mode !== 'report' && mode !== 'apply') throw new Error('--mode is required: report or apply');
  const expectedDatabase = readTargetDatabase(argv);
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');

  const database = openDatabase(databaseUrl);
  try {
    await assertMigrationTarget(database.client, expectedDatabase);
    const before = await readDeviceRepair(database.db);
    let revoked = 0;
    if (mode === 'apply') {
      const expect = Number(readFlag(argv, 'expect'));
      if (!Number.isInteger(expect) || expect < 0)
        throw new Error('--expect=<the approved ghost count> is required');
      const rule = readFlag(argv, 'rule') ?? 'window';
      if (rule !== 'window' && rule !== 'superseded')
        throw new Error('--rule is window or superseded');
      revoked = await applyDeviceRepair(database.db, expect, rule);
    }
    const after = mode === 'apply' ? await readDeviceRepair(database.db) : undefined;
    console.info(
      JSON.stringify({
        msg: '[deviceRepair] complete',
        mode,
        windowMinutes: GHOST_WINDOW_MINUTES,
        before,
        revoked,
        after,
      }),
    );
  } finally {
    await database.close();
  }
}

if (require.main === module) {
  main().then(
    () => process.exit(process.exitCode ?? 0),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
