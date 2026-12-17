/**
 * The switch's clean cut (ADR 0003, 2.4): its dry run and its gate.
 *
 * The deletion itself is migration `0016_switch_clean_cut` (phase `pre`), so the
 * migration ledger is its record: it runs once, from the deploy's pre-rollout
 * one-shot, before the image with the new routes rolls. This script runs in the
 * same one-shot, BEFORE the migrator, so the deletion never happens unasked:
 *
 *   bun run db:clean-cut --target-database=allo --mode=report    the dry run: what 0016 deletes, and whether it ran
 *   bun run db:clean-cut --target-database=allo --mode=gate      the dry run, then refuse (exit 1) while 0016 is
 *                                                                pending and its tables hold rows
 *   bun run db:clean-cut --target-database=allo --mode=approve   the dry run, then let the migrator delete
 *
 * `deploy-aws.yml` runs `gate` on every release and `approve` only when dispatched with `clean_cut: approve`
 * (docs/agent-rules/deployment.md, "The switch's clean cut"). Once 0016 is applied every mode passes: the rows these
 * tables hold from then on are the new system's.
 *
 * Reads only; never writes. `--target-database` is required, as for the migrator.
 */

import { join } from 'node:path';
import type { RawSqlClient } from '@oxy.so/db';
import {
  assertMigrationTarget,
  pendingEntries,
  readJournal,
  readLastAppliedMillis,
  readTargetDatabase,
} from '@oxy.so/db/migrate';
import { openDatabase } from './index';

/** The migration that deletes the old system's rows. */
export const CLEAN_CUT_TAG = '0016_switch_clean_cut';

/**
 * What `0016_switch_clean_cut` empties, in its order, of the tables that still exist. It also emptied
 * `history_offers`, `account_backups`, `blob_bytes` and `blobs`, which `0026_retire_blobs_backups_history_offers`
 * dropped with the routes that used them.
 */
export const CLEAN_CUT_TABLES = [
  'instance_deliveries',
  'conversation_events',
  'conversation_group_info',
  'conversation_leaves',
  'conversation_members',
  'managed_teams',
  'conversations',
  'key_packages',
  'client_instances',
  'status_views',
  'status_keys',
  'statuses',
  'call_participants',
  'calls',
  'device_directory_updates',
  'kt_epochs',
] as const;

export type CleanCutMode = 'report' | 'gate' | 'approve';
const MODES: readonly CleanCutMode[] = ['report', 'gate', 'approve'];

export interface CleanCutState {
  /** Whether the migration has run (the ledger's high-water rule, as the migrator applies it). */
  readonly applied: boolean;
  readonly counts: Readonly<Record<(typeof CLEAN_CUT_TABLES)[number], number>>;
  readonly total: number;
}

const MIGRATIONS = join(__dirname, '..', '..', 'drizzle');

/** Rows in each table the clean cut empties, and whether it already ran. */
export async function readCleanCut(
  client: RawSqlClient,
  options: { migrationsFolder?: string; tag?: string } = {},
): Promise<CleanCutState> {
  const tag = options.tag ?? CLEAN_CUT_TAG;
  const journal = readJournal(options.migrationsFolder ?? MIGRATIONS);
  if (!journal.some((entry) => entry.tag === tag)) {
    throw new Error(`the migration journal has no ${tag}`);
  }
  const pending = pendingEntries(journal, await readLastAppliedMillis(client));
  const counts = {} as Record<(typeof CLEAN_CUT_TABLES)[number], number>;
  let total = 0;
  for (const table of CLEAN_CUT_TABLES) {
    // A fixed list of identifiers, never input. The gate runs BEFORE the migrator, so a table a pending migration
    // creates (0013's device_directory_updates, 0014's kt_epochs) may not exist yet: it holds nothing.
    const [present] = (await client.unsafe(
      `select to_regclass('public."${table}"') is not null as present`,
    )) as Array<{ present: boolean }>;
    if (!present?.present) {
      counts[table] = 0;
      continue;
    }
    const rows = (await client.unsafe(`select count(*)::int as n from "${table}"`)) as Array<{
      n: number | string;
    }>;
    const n = Number(rows[0]?.n ?? 0);
    counts[table] = n;
    total += n;
  }
  return { applied: !pending.some((entry) => entry.tag === tag), counts, total };
}

/** The dry run as lines, and whether `mode` lets the deploy go on. */
export function cleanCutVerdict(
  mode: CleanCutMode,
  state: CleanCutState,
): { ok: boolean; lines: string[] } {
  const lines = [
    `clean cut (${CLEAN_CUT_TAG}): ${state.applied ? 'APPLIED' : 'PENDING'}; mode ${mode}`,
    ...CLEAN_CUT_TABLES.map((table) => `  ${table}: ${state.counts[table]}`),
    `  total: ${state.total} rows`,
  ];
  if (state.applied) {
    lines.push('already applied: nothing will be deleted; the rows above are the new system’s.');
    return { ok: true, lines };
  }
  if (mode === 'report') {
    lines.push(`dry run only: the migrator would delete these ${state.total} rows.`);
    return { ok: true, lines };
  }
  if (mode === 'approve') {
    lines.push(`approved: the migrator now deletes these ${state.total} rows (${CLEAN_CUT_TAG}).`);
    return { ok: true, lines };
  }
  if (state.total === 0) {
    lines.push('nothing to delete: the migrator applies it as a no-op.');
    return { ok: true, lines };
  }
  lines.push(
    `refused: ${CLEAN_CUT_TAG} would delete ${state.total} rows and nobody approved it. Read the counts above, then ` +
      'dispatch "Deploy to AWS" with clean_cut: approve (docs/agent-rules/deployment.md, "The switch\'s clean cut").',
  );
  return { ok: false, lines };
}

function readMode(argv: readonly string[]): CleanCutMode {
  const flag = argv.find((arg) => arg.startsWith('--mode='));
  const value = flag?.slice('--mode='.length).trim();
  if (!value || !(MODES as readonly string[]).includes(value)) {
    throw new Error(`--mode is required: one of ${MODES.join(', ')}`);
  }
  return value as CleanCutMode;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const mode = readMode(argv);
  const expectedDatabase = readTargetDatabase(argv);
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');

  const database = openDatabase(databaseUrl);
  try {
    await assertMigrationTarget(database.client, expectedDatabase);
    const verdict = cleanCutVerdict(mode, await readCleanCut(database.client));
    for (const line of verdict.lines) console.info(line);
    if (!verdict.ok) process.exitCode = 1;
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
