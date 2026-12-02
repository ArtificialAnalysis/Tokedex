// What the stores every replica writes at once share. Times are the database
// clock, so a time one replica stamps and another compares (a ledger cursor,
// a delivery lease) does not depend on either replica's clock. A transaction
// Postgres aborts as a deadlock victim or a serialization failure is run
// again, a few times, after a short jittered wait, because the next attempt
// usually succeeds once the other transaction has finished.

import { sql } from 'kysely';

/**
 * Epoch milliseconds on the database clock. `clock_timestamp()` moves while
 * a statement runs, so a write whose rows must share one time reads it once
 * and binds the value.
 */
export const DB_CLOCK_MS = sql<number>`(extract(epoch from clock_timestamp()) * 1000)::bigint`;

const ATTEMPTS = 5;

/** The SQLSTATE a pg error carries, if any. */
export function sqlState(error: unknown): string | undefined {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Run `attempt`, and again after a deadlock (40P01) or a serialization
 * failure (40001), or an error `alsoRetry` accepts; at most five attempts,
 * after which the last error propagates.
 */
export async function retryingConflicts<T>(attempt: () => Promise<T>, alsoRetry?: (error: unknown) => boolean): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await attempt();
    } catch (error) {
      const code = sqlState(error);
      const retryable = code === '40P01' || code === '40001' || alsoRetry?.(error) === true;
      if (!retryable || tries >= ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * tries + Math.floor(Math.random() * 20)));
    }
  }
}
