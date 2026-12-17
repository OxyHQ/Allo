import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { readJournal } from '@oxy.so/db/migrate';

import { closePostgres, connectPostgres, getPostgresClient } from '../../db';
import { CLEAN_CUT_TABLES, CLEAN_CUT_TAG, cleanCutVerdict, readCleanCut } from '../../db/cleanCut';
import { setUpTestDatabase, type TestDatabaseHandle } from '../../db/testDatabase';

/**
 * The switch's clean cut (ADR 0003, 2.4): `0016_switch_clean_cut` empties the old system's tables, and the deploy's
 * gate refuses to let it run unasked while they hold rows. The pending state is produced as in a deploy, by a journal
 * whose newest entry is not applied yet: a throwaway folder with the real journal plus a tail entry carrying 0016's
 * own SQL (the ledger is a high-water mark; see migrationGate.realdb.test.ts).
 */

const MIGRATIONS = join(__dirname, '..', '..', '..', 'drizzle');
const SQL = readFileSync(join(MIGRATIONS, `${CLEAN_CUT_TAG}.sql`), 'utf8');
const FOLDER = join(tmpdir(), `allo-clean-cut-${process.pid}`);
const TAIL = '0900_synthetic_clean_cut';
/** Tables 0016 empties that a later migration dropped (`0026_retire_blobs_backups_history_offers`). */
const DROPPED_SINCE = ['history_offers', 'account_backups', 'blob_bytes', 'blobs'];
const dropsNamed = (statement: string) =>
  DROPPED_SINCE.some((table) => statement.includes(`DELETE FROM "${table}";`));

let handle: TestDatabaseHandle;

function pendingFolder(): string {
  const journal = readJournal(MIGRATIONS);
  const last = journal[journal.length - 1];
  mkdirSync(join(FOLDER, 'meta'), { recursive: true });
  const entries = [
    ...journal.map((entry, idx) => ({ idx, version: '7', when: entry.when, tag: entry.tag })),
    { idx: journal.length, version: '7', when: last.when + 1_000, tag: TAIL },
  ].map((entry) => ({ ...entry, breakpoints: true }));
  writeFileSync(
    join(FOLDER, 'meta', '_journal.json'),
    JSON.stringify({ version: '7', dialect: 'postgresql', entries }, null, 2),
  );
  writeFileSync(join(FOLDER, `${TAIL}.sql`), SQL);
  return FOLDER;
}

/** The old system's rows: an instance with a key package, a group with a member, an event and its delivery. */
async function seedOldSystem(): Promise<void> {
  const client = getPostgresClient();
  await client.unsafe(
    `insert into client_instances (id, account_id, app_id, platform, display_name, signing_public_key, status)
       values ('old-instance', 'acct-old', 'allo', 'android', 'Pixel', 'spk', 'active')`,
  );
  await client.unsafe(
    `insert into key_packages (id, instance_id, ciphersuite, ref, data)
       values ('old-kp', 'old-instance', 1, 'old-ref', 'kp')`,
  );
  await client.unsafe(
    `insert into conversations (id, kind, app_id, mls_group_id, created_by_account_id, created_by_instance_id)
       values ('old-conversation', 'group', 'allo', 'old-group', 'acct-old', 'old-instance')`,
  );
}

beforeAll(async () => {
  handle = await setUpTestDatabase();
  connectPostgres(handle.databaseUrl);
}, 180_000);

afterAll(async () => {
  await closePostgres();
  await handle?.drop();
  rmSync(FOLDER, { recursive: true, force: true });
});

describe('the switch clean cut', () => {
  it('names every table 0016 empties that still exists, and 0016 empties every table it names', () => {
    const deleted = [...SQL.matchAll(/^DELETE FROM "([a-z_]+)";$/gm)].map((m) => m[1]);
    expect(deleted.filter((table) => !DROPPED_SINCE.includes(table))).toEqual([
      ...CLEAN_CUT_TABLES,
    ]);
    expect(deleted.filter((table) => DROPPED_SINCE.includes(table)).sort()).toEqual(
      [...DROPPED_SINCE].sort(),
    );
    expect(SQL.startsWith('-- oxy:deploy-phase=pre\n')).toBe(true);
  });

  it('passes on a database where it already ran, whatever the tables hold now', async () => {
    await seedOldSystem();
    const state = await readCleanCut(getPostgresClient());
    expect(state.applied).toBe(true);
    expect(state.counts.client_instances).toBe(1);
    expect(cleanCutVerdict('gate', state).ok).toBe(true);
  });

  it('refuses unasked while pending with rows, reports them, and passes when approved', async () => {
    const state = await readCleanCut(getPostgresClient(), {
      migrationsFolder: pendingFolder(),
      tag: TAIL,
    });
    expect(state.applied).toBe(false);
    expect(state.counts).toMatchObject({ client_instances: 1, key_packages: 1, conversations: 1 });
    expect(state.total).toBe(3);

    const gate = cleanCutVerdict('gate', state);
    expect(gate.ok).toBe(false);
    expect(gate.lines.join('\n')).toContain('client_instances: 1');
    expect(gate.lines[gate.lines.length - 1]).toContain('clean_cut: approve');
    expect(cleanCutVerdict('report', state).ok).toBe(true);
    expect(cleanCutVerdict('approve', state).ok).toBe(true);
  });

  it("0016's statements empty the old system's tables", async () => {
    const client = getPostgresClient();
    for (const statement of SQL.split('--> statement-breakpoint')) {
      if (!dropsNamed(statement)) await client.unsafe(statement);
    }
    const state = await readCleanCut(client, { migrationsFolder: pendingFolder(), tag: TAIL });
    expect(state.total).toBe(0);
    expect(cleanCutVerdict('gate', state).ok).toBe(true);
  });

  it('counts a table a pending migration has not created yet as empty (the gate runs before the migrator)', async () => {
    const client = getPostgresClient();
    await client.unsafe('alter table kt_epochs rename to kt_epochs_not_yet');
    await client.unsafe(
      'alter table device_directory_updates rename to device_directory_updates_not_yet',
    );
    try {
      const state = await readCleanCut(client, { migrationsFolder: pendingFolder(), tag: TAIL });
      expect(state.counts.kt_epochs).toBe(0);
      expect(state.counts.device_directory_updates).toBe(0);
      expect(state.applied).toBe(false);
    } finally {
      await client.unsafe('alter table kt_epochs_not_yet rename to kt_epochs');
      await client.unsafe(
        'alter table device_directory_updates_not_yet rename to device_directory_updates',
      );
    }
  });
});
