// The spend ledger the budget gate reads: an in-memory view of the store's
// counters that a request reads synchronously, and the queue its settlements
// reach the store through.
//
// Two modes. Embedded (`authoritative`): this process is the store's only
// writer, so the view loaded at boot plus every settlement it makes is the
// truth, and each settlement is written as it happens (`DatabaseSync` commits
// before `apply` returns). Shared (`shared`, Postgres): other replicas write
// too, so the view is what the store said at the last refresh plus this
// replica's own settlements not yet flushed; flushes are batched, and a
// refresh every `syncIntervalMs` reads the counters that moved. A settlement
// is visible to the next request on this replica at once, and to the others
// within one flush plus one refresh; that lag is how long replicas multiply a
// budget's overshoot (README §7, In flight).
//
// The ledger is independent of tracing and observability: nothing here reads
// a trace header or the observability switch.
//
// When the ledger cannot vouch for its view (an embedded write failed, or a
// shared one is staler than `maxStalenessMs`, or too much is unflushed) its
// health is `failed`, and the gate refuses budgeted subjects with a 503.
// Unbudgeted traffic is never refused on the ledger's account, so while the
// store is down its settlements go on queueing in memory, past `maxPending`
// too. A settlement of a shape no store keeps is refused at `settle`, before
// it is counted or queued, so a write that fails later is the store's
// failure, never one settlement's: nothing queued is dropped for it, and it
// fails closed.
//
// While the store refuses writes, settling does not try again: the timer
// retries once a tick (`syncIntervalMs` shared, at least 5 s embedded), so an
// outage costs one failed write a tick, not one a request.
//
// What the store has not taken outlives the process (`spill`, spill.ts). A
// failed write keeps what the queue holds that no segment does yet on disk at
// once, and each failed retry keeps what was settled since, so a crash during
// an outage loses at most one tick's spend, and each settlement goes to disk
// once however long the outage lasts. A write that neither fails nor comes
// back keeps nothing by itself, so while one is in flight and the oldest
// settlement has waited `STUCK_WRITE_MS`, each tick keeps what is new. `close` keeps
// everything before it tries the last write, and waits for that write at most
// `STUCK_WRITE_MS`. The next open writes it all to the store before it reads
// the counters. Kept or not, a settlement stays in the queue, in memory, until
// the store takes it.

import {
  SPEND_COUNTER_LIMIT,
  SPEND_WINDOWS,
  assertSpendSettlementShape,
  saturateSpendAmount,
  spendCounterId,
  spendDeltas,
  spendRepriceDeltas,
  spendWindowStart,
  type SpendApplyOptions,
  type SpendCounter,
  type SpendCounterKey,
  type SpendReprice,
  type SpendRepriceResult,
  type SpendScope,
  type SpendSettlement,
  type SpendStore,
  type SpendWindow,
} from '@tokedex/ports';
import { SPILL_SEGMENT_ENTRIES, createSpendSpill, type SpendSpill, type SpendSpillOptions } from './spill.js';

export type LedgerMode = 'authoritative' | 'shared';

export interface LedgerHealth {
  readonly state: 'ok' | 'failed';
  readonly mode: LedgerMode;
  readonly pending: number;
  readonly oldestPendingMs: number;
  /** When the view last matched the store (a load, a refresh, or an embedded write). */
  readonly lastSyncAt: number | null;
  readonly reason?: string;
}

export interface SpendLedger {
  readonly mode: LedgerMode;
  /** Synchronous and never throws: the counter's amount as this replica knows it, 0 when it has none. */
  spent(scope: SpendScope, window: SpendWindow, atMs: number): number;
  /**
   * Applies to the view at once and queues the durable write. Throws, with
   * nothing applied, for a settlement no store keeps
   * (`assertSpendSettlementShape`).
   */
  settle(entry: SpendSettlement): void;
  /**
   * Writes one settlement to the store now, and folds it into the view only
   * once the store holds it: for a change that must not be reported done
   * before it is durable (an audited adjustment). True when the store applied
   * it, false when it already held that settlement id (a retry). A floor is
   * judged on what the store holds, so what this replica had queued is
   * written first, waiting at most `STUCK_WRITE_MS` for it. Throws, with
   * nothing applied, when the store refuses it (`SpendFloorError`) or cannot
   * be written.
   */
  settleDurably(entry: SpendSettlement, options?: SpendApplyOptions): Promise<boolean>;
  /**
   * Prices attempts the store holds as unpriced (`SpendStore.reprice`), and
   * folds what that charged into the view once the store holds it. What this
   * replica queued is written first, waiting at most `STUCK_WRITE_MS`, so a
   * call settled a moment ago is there to be priced.
   */
  reprice(entries: readonly SpendReprice[]): Promise<SpendRepriceResult>;
  health(): LedgerHealth;
  /**
   * Writes what is queued now. Resolves once all of it has been tried; what
   * is settled meanwhile is the next write's.
   */
  flush(): Promise<void>;
  /**
   * Re-reads the counters of the current windows that moved (a full reload
   * with `full`). An embedded ledger reads nothing: it drops the counters of
   * windows that ended.
   */
  refresh(options?: { readonly full?: boolean }): Promise<void>;
  /** Starts the flush and refresh timers. */
  start(): void;
  /**
   * Stops the timers, keeps what is queued on disk, and writes it, waiting
   * at most `STUCK_WRITE_MS`. What the store has not taken by then stays on
   * disk for the next start; close rejects when it could be kept nowhere,
   * since that spend is then lost.
   */
  close(): Promise<void>;
}

export interface SpendLedgerOptions {
  readonly store: SpendStore;
  readonly mode: LedgerMode;
  readonly now?: () => number;
  /** How often a shared ledger re-reads what other replicas spent. */
  readonly syncIntervalMs?: number;
  /** How old an unflushed settlement or the last refresh may be before budgeted subjects are refused. */
  readonly maxStalenessMs?: number;
  /** How many settlements may wait unflushed before budgeted subjects are refused. */
  readonly maxPending?: number;
  /**
   * Where settlements the store has not taken are kept until it does, and
   * replayed from at open, and the id of the store they are kept for. Without
   * it they live in this process alone.
   */
  readonly spill?: Pick<SpendSpillOptions, 'dir' | 'storeId' | 'publish'>;
  readonly warn?: (message: string) => void;
}

export const DEFAULT_SPEND_SYNC_INTERVAL_MS = 1_000;
export const DEFAULT_SPEND_MAX_STALENESS_MS = 300_000;
export const DEFAULT_SPEND_MAX_PENDING = 100_000;
/**
 * How long a store keeps a settlement (the limits runtime prunes older ones):
 * for explaining a bill, and the window in which writing one again, as a
 * replayed segment does, charges nothing twice.
 */
export const SPEND_SETTLEMENT_RETENTION_MS = 35 * 86_400_000;
/**
 * How long a store keeps an attempt it holds as unpriced: as long as the day
 * counters it landed in, so a price set later still finds it and charges it
 * to the days it was made.
 */
export const UNPRICED_SETTLEMENT_RETENTION_MS = 400 * 86_400_000;
const FLUSH_BATCH = 500;
const SHARED_FLUSH_DELAY_MS = 50;
const FULL_RELOAD_MS = 60_000;
/**
 * How long a write may go without failing or coming back before it counts
 * as stuck: each tick then keeps what waits behind it on disk, and a credit
 * or a shutdown stops waiting for it.
 */
const STUCK_WRITE_MS = 2_000;
/** A refresh re-reads a little before its cursor: a write stamped just before a read can commit just after it. */
const REFRESH_MARGIN_MS = 5_000;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolves when `work` does, or after `ms`, whichever is first; `work` carries on. */
async function waitAtMost(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([work, new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function currentWindows(atMs: number): readonly Pick<SpendCounterKey, 'window' | 'windowStart'>[] {
  return SPEND_WINDOWS.map((window) => ({ window, windowStart: spendWindowStart(window, atMs) }));
}

function counterKey(scope: SpendScope, window: SpendWindow, atMs: number): string {
  return spendCounterId({ scope, window, windowStart: spendWindowStart(window, atMs) });
}

/**
 * Writes what an earlier process kept unwritten, then loads the current
 * windows' counters before anything is admitted; a store that cannot take the
 * one or give the other fails the boot.
 */
/**
 * Where a `changedSince` reader starts next, before its margin: the store
 * clock a read returned, less how long the read took here. A store reads its
 * clock after its rows, so another writer's change committed between the two
 * is stamped up to that long before the clock; a read slower than the margin
 * would otherwise leave it behind the cursor.
 */
export function changedSinceCursor(readCursor: number, startedAt: number, now: number): number {
  return readCursor - Math.max(0, now - startedAt);
}

export async function openSpendLedger(options: SpendLedgerOptions): Promise<SpendLedger> {
  const { store, mode } = options;
  const clock = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const syncIntervalMs = options.syncIntervalMs ?? DEFAULT_SPEND_SYNC_INTERVAL_MS;
  const maxStalenessMs = options.maxStalenessMs ?? DEFAULT_SPEND_MAX_STALENESS_MS;
  const maxPending = options.maxPending ?? DEFAULT_SPEND_MAX_PENDING;

  /** What the store said, by counter id, with its store clock so an older read never replaces a newer one. */
  const stored = new Map<string, { spent: number; updatedAt: number }>();
  /** This replica's settlements not yet in `stored` (shared mode), by counter id. */
  const unflushed = new Map<string, number>();
  const queue: { readonly entry: SpendSettlement; readonly queuedAt: number }[] = [];
  /** Settlements ever queued: the queue holds the newest, so `queued - queue.length` of them are written. */
  let queued = 0;
  /**
   * How many of the queue's first entries a segment on disk holds. A keep
   * takes everything queued, a segment at a time, and writes take the
   * oldest, so those kept are always the oldest.
   */
  let kept = 0;
  const spill: SpendSpill | undefined = options.spill === undefined ? undefined : createSpendSpill({ ...options.spill, warn });
  let keepFailure: string | undefined;
  let removeFailure: string | undefined;
  let lastSyncAt: number | null = null;
  let cursor: number | undefined;
  let lastFullAt = 0;
  let windowsDay = spendWindowStart('day', clock());
  let writeFailure: string | undefined;
  let flushing: Promise<void> | undefined;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let refreshing = false;
  let closed = false;
  let failingRefresh = false;

  function adopt(counters: readonly SpendCounter[]): void {
    for (const counter of counters) {
      const id = spendCounterId(counter);
      const held = stored.get(id);
      if (held === undefined || counter.updatedAt >= held.updatedAt) stored.set(id, { spent: counter.spentNanoUsd, updatedAt: counter.updatedAt });
    }
  }

  function cursorAfter(read: { readonly cursor: number }, startedAt: number): number {
    return changedSinceCursor(read.cursor, startedAt, clock());
  }

  /** A new window starts empty, so the counters of windows that ended by `atMs` go. */
  function dropEndedWindows(atMs: number): void {
    const live = new Set(currentWindows(atMs).map(({ window, windowStart }) => `${window}\u0000${windowStart}`));
    for (const id of [...stored.keys()]) {
      if (!live.has(id.split('\u0000').slice(-2).join('\u0000'))) stored.delete(id);
    }
  }

  async function load(): Promise<void> {
    const now = clock();
    const read = await store.changedSince(undefined, currentWindows(now));
    stored.clear();
    adopt(read.counters);
    cursor = cursorAfter(read, now);
    lastSyncAt = clock();
    lastFullAt = lastSyncAt;
    windowsDay = spendWindowStart('day', now);
  }

  if (spill !== undefined) {
    const replayed = await spill.replay((entries) => store.apply(entries));
    if (replayed > 0) warn(`[tokedex] wrote ${replayed} spend settlements an earlier start kept in ${spill.dir}`);
  }
  await load();

  /** A settlement's delta: into the view itself when this process is the store's only writer, else beside what the store said. */
  function addLocal(id: string, delta: number): void {
    if (mode === 'shared') {
      unflushed.set(id, saturateSpendAmount((unflushed.get(id) ?? 0) + delta));
      return;
    }
    const held = stored.get(id);
    stored.set(id, { spent: saturateSpendAmount((held?.spent ?? 0) + delta), updatedAt: held?.updatedAt ?? 0 });
  }

  function scheduleFlush(): void {
    // While the store refuses writes the timer retries, once a tick: a retry
    // per settlement would be a failed write, and a segment kept, per request.
    if (closed || flushTimer !== undefined || writeFailure !== undefined) return;
    if (mode === 'authoritative' || queue.length >= 128) {
      void startFlush();
      return;
    }
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      void startFlush();
    }, SHARED_FLUSH_DELAY_MS);
    flushTimer.unref?.();
  }

  /**
   * Keeps on disk what the queue holds that no segment does yet; false when
   * it could not. `quietly` when the caller is about to try the write that
   * would make the keep unnecessary, and reports a loss itself.
   */
  function keepUnwritten(quietly = false): boolean {
    if (spill === undefined) return false;
    if (kept === queue.length) return true;
    try {
      // Each segment counts as kept once it is on disk, so one that fails
      // after it leaves it kept, and it is never removed before the store
      // has taken its spend.
      while (kept < queue.length) {
        const segment = queue.slice(kept, kept + SPILL_SEGMENT_ENTRIES);
        spill.keep(segment.map((item) => item.entry));
        kept += segment.length;
      }
    } catch (error) {
      if (quietly) return false;
      if (keepFailure === undefined) warn(`[tokedex] spend settlements the store has not taken could not be kept in ${spill.dir}, so a restart now would lose them: ${describe(error)}`);
      keepFailure = describe(error);
      return false;
    }
    if (keepFailure !== undefined) warn(`[tokedex] unwritten spend settlements are being kept in ${spill.dir} again`);
    keepFailure = undefined;
    return true;
  }

  /** Removes this process's segments once the store holds everything they kept; one that cannot be is tried again each tick. */
  function removeTaken(): void {
    if (spill === undefined || kept > 0 || spill.segments === 0) return;
    try {
      spill.clear();
    } catch (error) {
      if (removeFailure === undefined) {
        warn(
          `[tokedex] spend the store has taken could not be removed from ${spill.dir}; trying again. A start before it is removed writes it again, ` +
            `which charges nothing twice while the store still holds those settlements (${SPEND_SETTLEMENT_RETENTION_MS / 86_400_000} days): ${describe(error)}`,
        );
      }
      removeFailure = describe(error);
      return;
    }
    if (removeFailure !== undefined) warn(`[tokedex] spend the store has taken is removed from ${spill.dir} again`);
    removeFailure = undefined;
  }

  /**
   * Writes what is queued when it starts, and no more: under steady traffic
   * the queue is rarely empty, and a write that chased it would never end.
   * What is settled meanwhile is the next one's.
   */
  async function flushOnce(): Promise<void> {
    for (let remaining = queue.length; remaining > 0;) {
      const batch = queue.slice(0, Math.min(FLUSH_BATCH, remaining));
      let result;
      try {
        result = await store.apply(batch.map((item) => item.entry));
      } catch (error) {
        // Even a TypeError is the store's: `settle` refused every shape a
        // store refuses, so no entry is at fault, and dropping one would
        // leave its spend uncounted.
        if (writeFailure === undefined) warn(`[tokedex] spend settlements could not be written (${queue.length} waiting); budgeted keys are refused until they are: ${describe(error)}`);
        writeFailure = describe(error);
        keepUnwritten();
        return;
      }
      queue.splice(0, batch.length);
      kept = Math.max(0, kept - batch.length);
      remaining -= batch.length;
      if (writeFailure !== undefined) warn('[tokedex] spend settlements are being written again');
      writeFailure = undefined;
      if (mode === 'shared') {
        // The flushed entries are in the store's post-values now; stop adding them locally.
        for (const delta of spendDeltas(batch.map((item) => item.entry)).counters) {
          const id = spendCounterId(delta);
          const left = saturateSpendAmount((unflushed.get(id) ?? 0) - delta.spentNanoUsd);
          if (left === 0) unflushed.delete(id);
          else unflushed.set(id, left);
        }
        adopt(result.counters);
      } else {
        lastSyncAt = clock();
      }
    }
    // A removal that failed is left to the tick, not tried again every write.
    if (removeFailure === undefined) removeTaken();
  }

  function startFlush(): Promise<void> {
    if (flushing !== undefined) return flushing;
    flushing = flushOnce().finally(() => {
      flushing = undefined;
      // What was settled while it wrote.
      if (queue.length > 0) scheduleFlush();
    });
    return flushing;
  }

  async function flush(): Promise<void> {
    const through = queued;
    // One already writing took only what was queued when it began.
    if (flushing !== undefined) await flushing;
    if (queued - queue.length < through) await startFlush();
  }

  async function refresh(refreshOptions: { readonly full?: boolean } = {}): Promise<void> {
    const now = clock();
    const day = spendWindowStart('day', now);
    if (mode === 'authoritative') {
      // This process is the store's only writer, so the view already is the
      // truth, settlements a failed write still holds included: a re-read
      // would drop those, and any settled while it was in flight.
      dropEndedWindows(now);
      windowsDay = day;
      return;
    }
    if (refreshOptions.full === true || day !== windowsDay || now - lastFullAt >= FULL_RELOAD_MS) {
      // Merged, never swapped in: a flush that lands while the read is in
      // flight adopts post-values the read may not hold, a counter it creates
      // included, and an older read never replaces a newer one. A counter
      // deleted from the store by hand therefore stays in the view until its
      // window ends (a `total` one never does) or the replica restarts.
      const read = await store.changedSince(undefined, currentWindows(now));
      adopt(read.counters);
      // By the clock after the read, so a read that crosses midnight keeps
      // the new day's counters a flush adopted meanwhile.
      dropEndedWindows(clock());
      cursor = cursorAfter(read, now);
      lastFullAt = clock();
      windowsDay = day;
    } else {
      const read = await store.changedSince(cursor === undefined ? undefined : cursor - REFRESH_MARGIN_MS, currentWindows(now));
      adopt(read.counters);
      cursor = cursorAfter(read, now);
    }
    lastSyncAt = clock();
  }

  function health(): LedgerHealth {
    const now = clock();
    const oldest = queue[0]?.queuedAt;
    const oldestPendingMs = oldest === undefined ? 0 : Math.max(0, now - oldest);
    const base = { mode, pending: queue.length, oldestPendingMs, lastSyncAt };
    if (mode === 'authoritative' && writeFailure !== undefined) return { ...base, state: 'failed', reason: `the embedded ledger could not be written: ${writeFailure}` };
    if (queue.length > maxPending) return { ...base, state: 'failed', reason: `${queue.length} settlements are waiting to be written` };
    if (oldestPendingMs > maxStalenessMs) return { ...base, state: 'failed', reason: `a settlement has waited ${Math.round(oldestPendingMs / 1000)} s to be written` };
    if (mode === 'shared' && (lastSyncAt === null || now - lastSyncAt > maxStalenessMs)) return { ...base, state: 'failed', reason: 'the shared ledger has not been read recently' };
    return { ...base, state: 'ok' };
  }

  return {
    mode,
    spent(scope, window, atMs) {
      try {
        const id = counterKey(scope, window, atMs);
        const total = (stored.get(id)?.spent ?? 0) + (mode === 'shared' ? unflushed.get(id) ?? 0 : 0);
        return Math.min(total, SPEND_COUNTER_LIMIT);
      } catch {
        return 0;
      }
    },
    settle(entry) {
      // Refused here, where its settler hears of it: every store runs this
      // check first and refuses the whole batch for one entry, so a queued
      // settlement that failed it would hold back every one behind it.
      assertSpendSettlementShape(entry);
      for (const delta of spendDeltas([entry]).counters) addLocal(spendCounterId(delta), delta.spentNanoUsd);
      queue.push({ entry, queuedAt: clock() });
      queued += 1;
      scheduleFlush();
    },
    async settleDurably(entry, applyOptions) {
      // A floor is judged on the store, which should hold this replica's own
      // spend first. A credit runs inside an audited mutation, holding the
      // access serialiser, so it waits for what was queued before it, and not
      // past a stuck write: judged without some of that spend, the floor
      // refuses a credit sooner, never later.
      if (applyOptions?.floorNanoUsd !== undefined) await waitAtMost(flush(), STUCK_WRITE_MS);
      const result = await store.apply([entry], applyOptions);
      if (!result.applied.includes(entry.settlementId)) return false;
      // Embedded, the view is the truth and holds settlements still queued, so
      // this one is added to it; shared, the store's post-values replace what
      // it said before, beside this replica's unflushed ones.
      if (mode === 'shared') adopt(result.counters);
      else for (const delta of spendDeltas([entry]).counters) addLocal(spendCounterId(delta), delta.spentNanoUsd);
      return true;
    },
    async reprice(entries) {
      await waitAtMost(flush(), STUCK_WRITE_MS);
      const result = await store.reprice(entries);
      // As for a durable settlement: shared, the store's post-values replace
      // what it said before; embedded, the view is the truth, so what the
      // store added is added to it, in the windows the view still follows.
      if (mode === 'shared') adopt(result.counters);
      else {
        const live = new Set(currentWindows(clock()).map(({ window, windowStart }) => `${window}\u0000${windowStart}`));
        const priced = result.repriced.map((settlement) => ({ settlement, costNanoUsd: settlement.costNanoUsd, pricing: settlement.pricing === 'estimated' ? 'estimated' as const : 'priced' as const }));
        for (const delta of spendRepriceDeltas(priced).counters) {
          if (live.has(`${delta.window}\u0000${delta.windowStart}`)) addLocal(spendCounterId(delta), delta.spentNanoUsd);
        }
      }
      return result;
    },
    health,
    flush,
    refresh,
    start() {
      if (refreshTimer !== undefined || closed) return;
      const interval = mode === 'shared' ? syncIntervalMs : Math.max(syncIntervalMs, 5_000);
      refreshTimer = setInterval(() => {
        // A segment the store took but that could not be removed is tried again here.
        removeTaken();
        // A write that hangs rather than fails keeps nothing by itself, so
        // while one is in flight (this tick's own would only join it) and the
        // oldest settlement has waited this long, each tick keeps what is new.
        const oldest = queue[0];
        if ((refreshing || flushing !== undefined) && oldest !== undefined && clock() - oldest.queuedAt >= STUCK_WRITE_MS) keepUnwritten();
        // The last tick's write, or read, has not come back.
        if (refreshing) return;
        refreshing = true;
        const work = async () => {
          // An embedded ledger re-tries a failed write; a shared one also re-reads.
          if (queue.length > 0) await flush();
          if (mode === 'shared') await refresh();
          else if (spendWindowStart('day', clock()) !== windowsDay) await refresh({ full: true });
        };
        void work()
          .then(() => {
            if (failingRefresh) warn('[tokedex] the spend ledger is being read again');
            failingRefresh = false;
          }, (error: unknown) => {
            if (!failingRefresh) warn(`[tokedex] the spend ledger could not be read; retrying: ${describe(error)}`);
            failingRefresh = true;
          })
          .finally(() => {
            refreshing = false;
          });
      }, interval);
      refreshTimer.unref?.();
    },
    async close() {
      closed = true;
      if (refreshTimer !== undefined) clearInterval(refreshTimer);
      if (flushTimer !== undefined) clearTimeout(flushTimer);
      // Kept before the last write is tried, so a write that hangs until the
      // process is killed loses nothing; once the store takes it, it goes.
      keepUnwritten(true);
      await waitAtMost(flush(), STUCK_WRITE_MS);
      if (queue.length === 0) {
        removeTaken();
        return;
      }
      if (spill !== undefined && keepUnwritten()) {
        warn(`[tokedex] ${queue.length} spend settlements could not be written before shutdown; they are kept in ${spill.dir} and written when the gateway next starts`);
        return;
      }
      const where = spill === undefined ? 'nothing keeps them past this process' : `they could not be kept in ${spill.dir} either (${keepFailure ?? 'unknown failure'})`;
      throw new Error(`${queue.length} spend settlements could not be written before shutdown (${writeFailure ?? 'the store did not take them'}) and ${where}, so their spend is lost`);
    },
  };
}
