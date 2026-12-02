// Spend the store has not taken yet, kept on local disk so that a restart, or
// a crash, while the store refuses writes does not forget it.
//
// A settlement waits in the ledger's queue until the store takes it. The
// ledger keeps what the queue holds that no file holds yet as new segments
// here (when a write fails or hangs, and at shutdown), so an outage writes each
// settlement to disk once, and once the store holds
// everything its segments kept it removes them; one that cannot be removed
// stays listed and is tried again. The next start replays every segment of
// its store through `store.apply` before it reads the counters, and deletes
// each once the store holds it. `apply` is idempotent per settlement id while
// the store still holds that settlement (the limits runtime prunes them after
// `SPEND_SETTLEMENT_RETENTION_MS`), so a segment replayed twice, or one the
// store took most of before a crash, charges each settlement once.
//
// A segment is published atomically under a name of its own
// (`durablePublishSync`: a temporary file, fsync, rename, fsync of the
// directory) and never changed after, so a reader sees all of one or none of
// it. That is what lets replicas share one directory: a replica starting
// while another runs may replay the other's segments, which only writes early
// what their owner still holds and will write anyway, and it deletes them only
// once the store holds them. A segment's name carries a digest of the id the
// store's database keeps for itself, so a ledger on that database replays it
// however the database is reached or wherever the directory moved, and a
// ledger on any other leaves it alone.

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { durablePublishSync } from '@tokedex/credential-envelope-file';
import type { SpendSettlement } from '@tokedex/ports';

export interface SpendSpill {
  readonly dir: string;
  /** Segments this process wrote, or replayed but could not delete, and has not removed yet. */
  readonly segments: number;
  /**
   * Writes every segment of this store the directory holds to the store, an
   * earlier process's or another replica's, deleting each once the store
   * holds it; one that cannot be deleted is left to `clear`. Throws, naming
   * the file, when one cannot be read or written: the counters would
   * otherwise be read without that spend.
   */
  replay(apply: (entries: readonly SpendSettlement[]) => Promise<unknown>): Promise<number>;
  /**
   * Keeps `entries`, at most `SPILL_SEGMENT_ENTRIES` of them, as one new
   * segment. Throws when it cannot, keeping none of them; an entry kept
   * twice is charged once.
   */
  keep(entries: readonly SpendSettlement[]): void;
  /**
   * Removes this process's segments, once the store holds everything they
   * kept. One that cannot be removed stays listed, so the next call tries it
   * again; throws the first failure.
   */
  clear(): void;
}

export interface SpendSpillOptions {
  readonly dir: string;
  /**
   * What the store is, not how it is reached: an id its database keeps for
   * itself (the access store's `storeId`, held in the same database or
   * file). Only a ledger on that store replays a segment.
   */
  readonly storeId: string;
  readonly warn: (message: string) => void;
  /** Test seam: writes a segment's text to its path, in place of `durablePublishSync`. */
  readonly publish?: (path: string, text: string) => void;
}

/**
 * The most settlements one segment holds, so keeping what waited behind a
 * long outage never builds one string the size of the queue. The ledger
 * keeps a long queue a segment at a time.
 */
export const SPILL_SEGMENT_ENTRIES = 10_000;
const SUFFIX = '.jsonl';
/** As many as one `apply` call takes at a time; the ledger's flush batch. */
const REPLAY_BATCH = 500;
/** How many of another store's files a warning names; the rest are counted. */
const FOREIGN_NAMED = 3;
/** A temporary file this old was left by a write that never finished, whose process is gone. */
const ABANDONED_TEMPORARY_MS = 60_000;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function code(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
}

function missing(error: unknown): boolean {
  return code(error) === 'ENOENT';
}

function removeIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

/**
 * A segment's settlements. Only a call's own spend is ever queued, and so
 * kept (an adjustment is written at once or not at all), so a line that is
 * anything else was not written here: a credit planted in the directory
 * would otherwise give spend back.
 */
function parseSegment(path: string, text: string): SpendSettlement[] {
  const entries: SpendSettlement[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const value: unknown = JSON.parse(line);
    if (typeof value !== 'object' || value === null || (value as { kind?: unknown }).kind !== 'attempt') throw new Error(`${path} holds a line that is not a call's settlement`);
    entries.push(value as SpendSettlement);
  }
  return entries;
}

export function createSpendSpill(options: SpendSpillOptions): SpendSpill {
  const { dir, warn } = options;
  const write = options.publish ?? ((path: string, text: string) => durablePublishSync(path, text, { mode: 'replace', fileMode: 0o600 }));
  const prefix = `${createHash('sha256').update(options.storeId).digest('hex').slice(0, 16)}.`;
  // Unique to this process, so replicas sharing the directory never write one name.
  const own = `${prefix}${randomUUID()}.`;
  let sequence = 0;
  const written: string[] = [];

  function publish(entries: readonly SpendSettlement[]): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    sequence += 1;
    const path = join(dir, `${own}${sequence}${SUFFIX}`);
    // The name is this process's alone, so a rename publishes it: the step
    // every filesystem makes atomic, hard links or not.
    write(path, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
    written.push(path);
  }

  /** Removes every segment listed; one that cannot be removed stays listed for the next call. */
  function removeWritten(): void {
    const left: string[] = [];
    let failure: unknown;
    for (const path of written) {
      try {
        removeIfPresent(path);
      } catch (error) {
        left.push(path);
        failure ??= error;
      }
    }
    written.splice(0, written.length, ...left);
    if (failure !== undefined) throw failure;
  }

  return {
    dir,
    get segments() {
      return written.length;
    },
    async replay(apply) {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch (error) {
        // No directory, or a file where one would be: nothing was ever kept there.
        if (missing(error) || code(error) === 'ENOTDIR') return 0;
        throw new Error(`the unwritten spend in ${dir} could not be read: ${describe(error)}`, { cause: error });
      }
      const foreign = names.filter((name) => name.endsWith(SUFFIX) && !name.startsWith(prefix));
      if (foreign.length > 0) {
        const named = foreign.slice(0, FOREIGN_NAMED).join(', ');
        const more = foreign.length > FOREIGN_NAMED ? ` and ${foreign.length - FOREIGN_NAMED} more` : '';
        warn(
          `[tokedex] ${dir} also keeps unwritten spend of another spend store, which this gateway leaves alone: ${named}${more}. ` +
            'Only a gateway on that store, started with this directory, writes it; if that store is gone, remove those files, and their spend goes uncounted',
        );
      }
      let replayed = 0;
      for (const name of names.filter((each) => each.startsWith(prefix) && each.endsWith(SUFFIX)).sort()) {
        const path = join(dir, name);
        let entries: SpendSettlement[];
        try {
          entries = parseSegment(path, readFileSync(path, 'utf8'));
        } catch (error) {
          // Another replica starting at the same time wrote and deleted it first.
          if (missing(error)) continue;
          throw new Error(`the unwritten spend in ${path} could not be read; move the file aside to start without it, and its spend uncounted: ${describe(error)}`, { cause: error });
        }
        try {
          for (let index = 0; index < entries.length; index += REPLAY_BATCH) await apply(entries.slice(index, index + REPLAY_BATCH));
        } catch (error) {
          throw new Error(`the unwritten spend in ${path} could not be written to the spend ledger: ${describe(error)}`, { cause: error });
        }
        try {
          removeIfPresent(path);
        } catch (error) {
          // Written, so `clear` tries again, rather than leave it to a start
          // that may come after the store pruned those settlements.
          written.push(path);
          warn(`[tokedex] ${path} was written to the spend ledger but could not be removed yet: ${describe(error)}`);
        }
        replayed += entries.length;
      }
      for (const name of names.filter((each) => each.startsWith(prefix) && each.includes(`${SUFFIX}.tmp-`))) {
        const path = join(dir, name);
        try {
          if (Date.now() - statSync(path).mtimeMs > ABANDONED_TEMPORARY_MS) removeIfPresent(path);
        } catch {
          // A leftover that is not ours to explain; it is never replayed.
        }
      }
      return replayed;
    },
    keep(entries) {
      if (entries.length > SPILL_SEGMENT_ENTRIES) throw new RangeError(`a segment keeps at most ${SPILL_SEGMENT_ENTRIES} settlements, not ${entries.length}`);
      publish(entries);
    },
    clear() {
      removeWritten();
    },
  };
}
