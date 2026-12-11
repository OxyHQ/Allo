/**
 * `device_directory_updates` (ADR 0003, 3.2): the account's device changes waiting for, then carrying, their Key
 * Transparency epoch. Appended in the same transaction as the instance change it records.
 */
import { asc, eq, isNull } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import { getDb, type AlloDatabaseOrTransaction } from '../index';
import { deviceDirectoryUpdates, type DeviceDirectoryAction } from '../schema/deviceDirectory';

export type DeviceDirectoryUpdateRow = typeof deviceDirectoryUpdates.$inferSelect;

export interface AppendDeviceDirectoryUpdateInput {
  accountId: string;
  instanceId: string;
  action: DeviceDirectoryAction;
  applicationId: string;
  platform: string;
  signingPublicKey: string;
  transferPublicKey: string;
}

export async function appendDeviceDirectoryUpdate(
  input: AppendDeviceDirectoryUpdateInput,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<DeviceDirectoryUpdateRow> {
  const [row] = await db
    .insert(deviceDirectoryUpdates)
    .values({ id: uuidv7(), ...input })
    .returning();
  return row;
}

/** Every change of one account, oldest first: what its history proof is built from. */
export async function listDeviceDirectoryUpdates(
  accountId: string,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<DeviceDirectoryUpdateRow[]> {
  return db
    .select()
    .from(deviceDirectoryUpdates)
    .where(eq(deviceDirectoryUpdates.accountId, accountId))
    .orderBy(asc(deviceDirectoryUpdates.createdAt), asc(deviceDirectoryUpdates.id));
}

/** The changes no epoch has published yet, oldest first: what the directory publishes next. */
export async function listUnpublishedDeviceDirectoryUpdates(
  limit: number,
  db: AlloDatabaseOrTransaction = getDb(),
): Promise<DeviceDirectoryUpdateRow[]> {
  return db
    .select()
    .from(deviceDirectoryUpdates)
    .where(isNull(deviceDirectoryUpdates.publishedEpoch))
    .orderBy(asc(deviceDirectoryUpdates.createdAt), asc(deviceDirectoryUpdates.id))
    .limit(limit);
}
