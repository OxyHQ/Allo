/**
 * The Key Transparency directory (ADR 0003, 3.2) as the backend runs it: `allo-kt` as a child process holding the
 * auditable key directory in memory, rebuilt at start from `kt_epochs` and `device_directory_updates`, and every
 * publish recorded in the same Postgres transaction that marks its updates published.
 *
 * Each account's value is its device list after every change up to that epoch (`device_list_value` in `allo-kt`):
 * added devices in, revoked ones out. One publisher at a time across tasks (an advisory lock); a task whose directory
 * is behind the table catches up by publishing the stored epochs it lacks, checking each root hash, before it answers.
 *
 * Keys: `ALLO_KT_VRF_KEY` and `ALLO_KT_SIGNING_KEY` (base64 32-byte seeds, secrets). Production refuses to boot
 * without them (`assertKtReady`). Elsewhere the directory is then off: registration still works, the KT routes answer
 * `unavailable`, and nothing is published.
 */
import { and, asc, eq, gte, inArray, isNull, lte, max, sql } from 'drizzle-orm';
import { getDb, type AlloDatabase, type AlloDatabaseOrTransaction } from '../../db';
import { deviceDirectoryUpdates, ktEpochs } from '../../db/schema/deviceDirectory';
import { getRealtime } from '../../runtime/realtime';
import { logger } from '../../utils/logger';
import { AlloHttpError } from '../../utils/httpErrors';
import { announcePendingReadySoon } from '../platform/pendingChatService';
import { KtProcess, KtProcessError } from './ktProcess';

export interface KtKeys {
  vrfKey: string;
  signingKey: string;
}

export interface SignedEpoch {
  epoch: number;
  rootHash: string;
  signature: string;
}

export interface KtProof extends SignedEpoch {
  proof: string;
}

type UpdateRow = typeof deviceDirectoryUpdates.$inferSelect;

/** One device as `allo-kt` takes it (`allo-kt-wire`'s keys); `allo-kt` writes the list's canonical bytes itself. */
export interface DeviceListEntry {
  id: string;
  app: string;
  platform: string;
  sign: string;
  transfer: string;
}

/**
 * An account's device list after `updates` (oldest first), as `allo-kt` publishes it: the entries only. The bytes the
 * log signs (sorted, fixed keys, no spaces) are written once, in Rust (`packages/engine/kt/wire`), for the log and the
 * engine that verifies it, never here.
 */
export function deviceList(updates: readonly UpdateRow[]): DeviceListEntry[] {
  const devices = new Map<string, UpdateRow>();
  for (const u of updates) {
    if (u.action === 'added') devices.set(u.instanceId, u);
    else devices.delete(u.instanceId);
  }
  return [...devices.values()].map((d) => ({
    id: d.instanceId,
    app: d.applicationId,
    platform: d.platform,
    sign: d.signingPublicKey,
    transfer: d.transferPublicKey,
  }));
}

const PUBLISH_LOCK = sql`select pg_try_advisory_xact_lock(hashtextextended('allo-kt-publish', 0)) as locked`;
const PUBLISH_LOCK_WAIT = sql`select pg_advisory_xact_lock(hashtextextended('allo-kt-publish', 0))`;
const BATCH = 500;

/**
 * Inside a transaction that appends a device's removal to the directory: waits for the publish lock (held to the end of
 * `tx`, so no epoch is published while the removal is uncommitted) and returns the first epoch that can carry it, the
 * latest stored one plus one. A client reads it as "not before": a verified list older than it says nothing yet.
 */
export async function firstEpochAfterWithin(tx: AlloDatabaseOrTransaction): Promise<number> {
  await tx.execute(PUBLISH_LOCK_WAIT);
  const [row] = await tx.select({ value: max(ktEpochs.epoch) }).from(ktEpochs);
  return (row?.value ?? 0) + 1;
}

export function readKtKeys(env: NodeJS.ProcessEnv = process.env): KtKeys | null {
  const vrfKey = env.ALLO_KT_VRF_KEY;
  const signingKey = env.ALLO_KT_SIGNING_KEY;
  return vrfKey && signingKey ? { vrfKey, signingKey } : null;
}

export class KtDirectory {
  private process: KtProcess | null = null;
  /** One directory operation at a time in this process: a catch-up and a publish must not interleave. */
  private queue: Promise<unknown> = Promise.resolve();
  private epoch = 0;
  private publicKeys: { vrfPublicKey: string; signingPublicKey: string } | null = null;
  private readonly db: AlloDatabase;

  constructor(
    private readonly secrets: KtKeys,
    options: { db?: AlloDatabase; binary?: string } = {},
  ) {
    this.db = options.db ?? getDb();
    this.binary = options.binary;
  }

  private readonly binary: string | undefined;

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /**
   * The running child, started when there is none. Supervised: a child that exits on its own (a crash, the OOM killer)
   * is dropped when it goes, so the next call starts a new one and rebuilds the directory from the tables, checking
   * every root; nothing keeps answering from a dead process.
   */
  private async start(): Promise<KtProcess> {
    if (this.process) return this.process;
    const child = new KtProcess(this.binary);
    try {
      this.publicKeys = await child.call({ op: 'init', ...this.secrets });
    } catch (error) {
      await child.close();
      throw error;
    }
    this.process = child;
    this.epoch = 0;
    void child.exited.then((code) => {
      if (this.process !== child) return; // closed on purpose (`reset`, `close`)
      this.process = null;
      this.epoch = 0;
      this.restarts += 1;
      logger.error('allo-kt exited; the next call starts it again and rebuilds the directory', {
        code,
        pid: child.pid,
        restarts: this.restarts,
      });
    });
    return child;
  }

  /** How many times the child died on its own and was replaced (for the log and the tests). */
  restarts = 0;

  /** The running child's pid, or null when none runs (it starts on the next call). */
  childPid(): number | null {
    return this.process?.pid ?? null;
  }

  /** Throws the directory away; the next call rebuilds it from the tables. */
  async reset(): Promise<void> {
    const child = this.process;
    this.process = null;
    this.epoch = 0;
    await child?.close();
  }

  /** Publishes the stored epochs this directory lacks, checking each root hash against the table. */
  private async catchUp(db: AlloDatabaseOrTransaction = this.db): Promise<KtProcess> {
    const child = await this.start();
    const stored = await db
      .select()
      .from(ktEpochs)
      .where(sql`${ktEpochs.epoch} > ${this.epoch}`)
      .orderBy(asc(ktEpochs.epoch));
    for (const row of stored) {
      const inEpoch = await db
        .select({ accountId: deviceDirectoryUpdates.accountId })
        .from(deviceDirectoryUpdates)
        .where(eq(deviceDirectoryUpdates.publishedEpoch, row.epoch));
      const accounts = [...new Set(inEpoch.map((r) => r.accountId))].sort();
      const updates = [];
      for (const account of accounts) {
        const history = await db
          .select()
          .from(deviceDirectoryUpdates)
          .where(
            and(
              eq(deviceDirectoryUpdates.accountId, account),
              lte(deviceDirectoryUpdates.publishedEpoch, row.epoch),
            ),
          )
          .orderBy(asc(deviceDirectoryUpdates.createdAt), asc(deviceDirectoryUpdates.id));
        updates.push({ account, devices: deviceList(history) });
      }
      const out = await child.call<SignedEpoch>({ op: 'publish', updates });
      if (out.epoch !== row.epoch || out.rootHash !== row.rootHash) {
        await this.reset();
        throw new Error(
          `kt: epoch ${row.epoch} rebuilt to a different root; the directory refuses to serve`,
        );
      }
      this.epoch = out.epoch;
    }
    return child;
  }

  /** Publishes up to 500 queued changes as one epoch. Returns it, or null when nothing waited or another task holds the lock. */
  publishPending(): Promise<{ epoch: SignedEpoch; accounts: string[] } | null> {
    return this.serial(() => this.publishPendingNow());
  }

  private async publishPendingNow(): Promise<{ epoch: SignedEpoch; accounts: string[] } | null> {
    try {
      return await this.db.transaction(async (tx) => {
        const [{ locked }] = (await tx.execute(PUBLISH_LOCK)) as unknown as Array<{
          locked: boolean;
        }>;
        if (!locked) return null;
        const child = await this.catchUp(tx);
        const queued = await tx
          .select()
          .from(deviceDirectoryUpdates)
          .where(isNull(deviceDirectoryUpdates.publishedEpoch))
          .orderBy(asc(deviceDirectoryUpdates.createdAt), asc(deviceDirectoryUpdates.id))
          .limit(BATCH);
        if (queued.length === 0) return null;
        const accounts = [...new Set(queued.map((u) => u.accountId))].sort();
        const queuedIds = new Set(queued.map((u) => u.id));
        const updates = [];
        for (const account of accounts) {
          const history = await tx
            .select()
            .from(deviceDirectoryUpdates)
            .where(eq(deviceDirectoryUpdates.accountId, account))
            .orderBy(asc(deviceDirectoryUpdates.createdAt), asc(deviceDirectoryUpdates.id));
          // Everything published before, plus this batch; a queued change beyond the batch waits for the next epoch.
          const known = history.filter((u) => u.publishedEpoch !== null || queuedIds.has(u.id));
          updates.push({ account, devices: deviceList(known) });
        }
        const epoch = await child.call<SignedEpoch>({ op: 'publish', updates });
        await tx.insert(ktEpochs).values(epoch);
        await tx
          .update(deviceDirectoryUpdates)
          .set({ publishedEpoch: epoch.epoch })
          .where(inArray(deviceDirectoryUpdates.id, [...queuedIds]));
        this.epoch = epoch.epoch;
        return { epoch, accounts };
      });
    } catch (error) {
      // The child may hold an epoch the table does not: rebuild from the table next time.
      await this.reset();
      throw error;
    }
  }

  keys(): Promise<{ vrfPublicKey: string; signingPublicKey: string }> {
    return this.serial(async () => {
      await this.start();
      return this.publicKeys as { vrfPublicKey: string; signingPublicKey: string };
    });
  }

  head(): Promise<SignedEpoch> {
    return this.serial(async () => (await this.catchUp()).call<SignedEpoch>({ op: 'head' }));
  }

  lookup(accountId: string): Promise<KtProof> {
    return this.serial(async () =>
      absentIsNotFound((await this.catchUp()).call<KtProof>({ op: 'lookup', account: accountId })),
    );
  }

  history(accountId: string): Promise<KtProof> {
    return this.serial(async () =>
      absentIsNotFound((await this.catchUp()).call<KtProof>({ op: 'history', account: accountId })),
    );
  }

  /** The append-only proof from `from` to `to` and the signed epochs it chains (`from` to `to`, oldest first). */
  audit(from: number, to: number): Promise<{ proof: string; epochs: SignedEpoch[] }> {
    return this.serial(async () => {
      const child = await this.catchUp();
      const { proof } = await child.call<{ proof: string }>({ op: 'audit', from, to });
      const epochs = await this.db
        .select({
          epoch: ktEpochs.epoch,
          rootHash: ktEpochs.rootHash,
          signature: ktEpochs.signature,
        })
        .from(ktEpochs)
        .where(and(gte(ktEpochs.epoch, from), lte(ktEpochs.epoch, to)))
        .orderBy(asc(ktEpochs.epoch));
      return { proof, epochs };
    });
  }

  async latestStoredEpoch(): Promise<number> {
    const [row] = await this.db.select({ value: max(ktEpochs.epoch) }).from(ktEpochs);
    return row?.value ?? 0;
  }

  async close(): Promise<void> {
    await this.reset();
  }
}

/**
 * An account the log has never published (no device list yet, or nothing published at all) is `not_found` (404), which a
 * client reads as "no device yet" and answers with a link into Allo; it was a 500, which broke a first chat.
 */
async function absentIsNotFound<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (error instanceof KtProcessError && error.message === 'not_found') {
      throw new AlloHttpError('not_found', 'The log lists no device for this account');
    }
    throw error;
  }
}

/**
 * At boot (`server.ts`), before the task takes traffic. In production the log is not optional: without its keys no
 * device list could be proved, so the boot fails; with them, `allo-kt` must start and rebuild every stored epoch to the
 * same roots, or the boot fails too. Outside production a server without the keys is allowed and says so.
 */
export async function assertKtReady(
  isProduction: boolean,
  log: Pick<typeof logger, 'info' | 'warn'> = logger,
): Promise<void> {
  const found = getKtDirectory();
  if (!found) {
    if (isProduction) {
      throw new Error(
        'Key Transparency is required in production: ALLO_KT_VRF_KEY and ALLO_KT_SIGNING_KEY are not set ' +
          '(SSM /oxy/allo/ALLO_KT_*), so no device list could be proved',
      );
    }
    log.warn(
      '[KT] off: ALLO_KT_VRF_KEY and ALLO_KT_SIGNING_KEY are not set; /v1/kt answers unavailable',
    );
    return;
  }
  const head = await found.head();
  log.info('[KT] directory ready', { epoch: head.epoch });
}

let directory: KtDirectory | null = null;

/** The process's directory, or `null` when the keys are not configured. */
export function getKtDirectory(): KtDirectory | null {
  if (directory) return directory;
  const keys = readKtKeys();
  if (!keys) return null;
  directory = new KtDirectory(keys);
  return directory;
}

export function setKtDirectory(next: KtDirectory | null): void {
  directory = next;
}

export function requireKtDirectory(): KtDirectory {
  const found = getKtDirectory();
  if (!found)
    throw new AlloHttpError('unavailable', 'Key Transparency is not configured on this server');
  return found;
}

let scheduled: ReturnType<typeof setTimeout> | null = null;

/**
 * Publish soon: called after a device change, so the epoch lands within a moment (several changes in that moment
 * share one epoch). The interval worker publishes anything left.
 */
export function schedulePublish(
  onPublished?: (accounts: string[], epoch: SignedEpoch) => void,
): void {
  const found = getKtDirectory();
  if (!found || scheduled) return;
  scheduled = setTimeout(() => {
    scheduled = null;
    found
      .publishPending()
      .then((out) => {
        if (out) onPublished?.(out.accounts, out.epoch);
      })
      .catch((error) =>
        logger.warn('kt publish failed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
  }, 250);
}

/** After an epoch: the changed accounts' devices check their own list (ADR 0003, 3.2, self-monitoring). */
export function announceEpoch(accounts: string[], epoch: SignedEpoch): void {
  getRealtime().ktEpoch(accounts, { epoch: epoch.epoch });
  // Senders waiting for one of these accounts' first device can deliver now that it is in a signed epoch.
  announcePendingReadySoon(accounts);
}
