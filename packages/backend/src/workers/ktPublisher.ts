/**
 * Publishes the device directory's queued changes every few seconds (ADR 0003, 3.2): what `schedulePublish` did not
 * get to (a failed attempt, another task's lock, a change made by a script). Off when the KT keys are not set.
 */
import { announceEpoch, getKtDirectory } from '../services/kt/ktDirectory';
import { logger } from '../utils/logger';

const INTERVAL_MS = 5_000;
let timer: ReturnType<typeof setInterval> | null = null;

export function startKtPublisher(): void {
  if (timer || !getKtDirectory()) return;
  timer = setInterval(() => {
    getKtDirectory()
      ?.publishPending()
      .then((out) => {
        if (out) announceEpoch(out.accounts, out.epoch);
      })
      .catch((error) =>
        logger.warn('kt publisher failed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
  }, INTERVAL_MS);
}

export async function stopKtPublisher(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  await getKtDirectory()?.close();
}
