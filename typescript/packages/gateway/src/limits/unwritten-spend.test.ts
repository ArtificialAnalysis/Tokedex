// Spend the store has not taken outlives the process that settled it. A
// failed write keeps the queue on disk at once, so a crash during an outage
// loses nothing already tried, and while the store keeps refusing the ledger
// retries, and keeps, once a tick rather than once a request; a write that
// hangs is kept behind once it has waited a few seconds; a shutdown keeps
// whatever is left before its last write, and does not wait on one that
// hangs; the next open writes all of it before it reads the counters, once
// however often it is replayed, and refuses to start while it cannot. A
// shutdown that could keep it nowhere says so by rejecting.

import { strict as assert } from 'node:assert';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, it, onTestFinished, vi } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { createInMemorySpendStore, SpendStoreUnavailableError, type SpendApplyOptions, type SpendSettlement, type SpendStore } from '@tokedex/ports';
import { openSpendLedger, type LedgerMode, type SpendLedger } from './ledger.js';
import { SPILL_SEGMENT_ENTRIES } from './spill.js';

const T0 = Date.UTC(2026, 8, 29, 12);
const KEY = { kind: 'key' as const, id: 'K' };
/** The id the store's database holds for itself (the access store's). */
const STORE_ID = 'store-1';

const root = mkdtempSync(join(tmpdir(), 'aa-unwritten-spend-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const freshDir = () => join(root, `spill-${(dirs += 1)}`);

function settlement(id: string, cost: number): SpendSettlement {
  return { settlementId: id, kind: 'attempt', admittedAt: T0, settledAt: T0, scopes: [KEY], costNanoUsd: cost, pricing: 'priced' };
}

interface Brittle {
  readonly store: SpendStore;
  /** Writes fail, as a full disk or a held lock fails them. */
  broken: boolean;
  /** Writes neither fail nor finish, as with a database that stopped answering, until `answer`. */
  hung: boolean;
  /** Every write tried, failed or not. */
  attempts: number;
  /** Ends the hung writes: the store takes them after all. */
  answer(): void;
}

function brittle(location?: string): Brittle {
  const inner = createInMemorySpendStore({ now: () => T0, ...(location === undefined ? {} : { location }) });
  const waiting: (() => void)[] = [];
  const control: Brittle = {
    broken: false,
    hung: false,
    attempts: 0,
    answer() {
      for (const release of waiting.splice(0)) release();
    },
    store: {
      ...inner,
      apply: async (entries: readonly SpendSettlement[], options?: SpendApplyOptions) => {
        control.attempts += 1;
        if (control.hung) await new Promise<void>((resolve) => waiting.push(resolve));
        if (control.broken) throw new SpendStoreUnavailableError('no space left on device');
        return inner.apply(entries, options);
      },
    } satisfies SpendStore,
  };
  return control;
}

interface OpenOptions {
  readonly warnings?: string[];
  readonly storeId?: string;
  readonly mode?: LedgerMode;
  readonly now?: () => number;
  readonly syncIntervalMs?: number;
  readonly publish?: (path: string, text: string) => void;
}

function open(store: SpendStore, spillDir: string | undefined, options: OpenOptions = {}): Promise<SpendLedger> {
  const { warnings = [], storeId = STORE_ID, mode = 'authoritative', now = () => T0, syncIntervalMs, publish } = options;
  return openSpendLedger({
    store, mode, now, warn: (message) => warnings.push(message),
    ...(spillDir === undefined ? {} : { spill: { dir: spillDir, storeId, ...(publish === undefined ? {} : { publish }) } }),
    ...(syncIntervalMs === undefined ? {} : { syncIntervalMs }),
  });
}

const files = (dir: string) => {
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
  } catch {
    return [];
  }
};

/** The settlement ids the files in `dir` keep. */
const keptIds = (dir: string) => files(dir).flatMap((name) => readFileSync(join(dir, name), 'utf8').split('\n').filter((line) => line !== '').map((line) => (JSON.parse(line) as SpendSettlement).settlementId)).sort();

/** Waits, a tick at a time, for what the ledger's timer does. */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let waited = 0; !condition(); waited += 10) {
    if (waited > 5_000) assert.fail(`timed out waiting until ${what}`);
    await delay(10);
  }
}

describe('spend ledger: spend the store has not taken', () => {
  it('keeps a failed write on disk at once, so a crash during the outage loses none of it', async () => {
    const dir = freshDir();
    const target = brittle();
    target.broken = true;
    const crashed = await open(target.store, dir);
    crashed.settle(settlement('a:1', 5));
    crashed.settle(settlement('b:1', 3));
    await crashed.flush();
    assert.equal(files(dir).length, 1, 'kept when the write failed, not at shutdown');
    // The process dies here: no close, no last flush.

    target.broken = false;
    const warnings: string[] = [];
    const next = await open(target.store, dir, { warnings });
    assert.equal(next.spent(KEY, 'total', T0), 8, 'the next start counts it before admitting anything');
    assert.deepEqual((await target.store.settlements({ limit: 10 })).map((entry) => entry.settlementId), ['a:1', 'b:1']);
    assert.deepEqual(files(dir), [], 'and deletes what the store now holds');
    assert.deepEqual(warnings, [`[tokedex] wrote 2 spend settlements an earlier start kept in ${dir}`]);
    await next.close();
  });

  it('keeps what is still unwritten at shutdown, and shuts down cleanly', async () => {
    const dir = freshDir();
    const target = brittle();
    const warnings: string[] = [];
    const ledger = await open(target.store, dir, { warnings });
    target.broken = true;
    ledger.settle(settlement('a:1', 5));
    await ledger.close();
    assert.match(warnings.at(-1)!, /^\[tokedex\] 1 spend settlements could not be written before shutdown; they are kept in .* and written when the gateway next starts$/);
    target.broken = false;
    const next = await open(target.store, dir);
    assert.equal(next.spent(KEY, 'total', T0), 5);
    await next.close();
  });

  it('removes what it kept once the store takes it', async () => {
    const dir = freshDir();
    const target = brittle();
    const ledger = await open(target.store, dir);
    target.broken = true;
    ledger.settle(settlement('a:1', 5));
    await ledger.flush();
    ledger.settle(settlement('b:1', 5));
    await ledger.flush();
    assert.equal(files(dir).length, 2, 'each failed write keeps only what no file holds yet');
    target.broken = false;
    await ledger.flush();
    assert.deepEqual([ledger.health().pending, files(dir)], [0, []]);
    await ledger.close();
  });

  it('refuses to start while what was kept cannot be written, and keeps it for the start that can', async () => {
    const dir = freshDir();
    const target = brittle();
    target.broken = true;
    const first = await open(target.store, dir);
    first.settle(settlement('a:1', 5));
    await first.close();
    await assert.rejects(open(target.store, dir), /the unwritten spend in .* could not be written to the spend ledger: no space left on device/);
    assert.equal(files(dir).length, 1);
    target.broken = false;
    const next = await open(target.store, dir);
    assert.equal(next.spent(KEY, 'total', T0), 5);
    await next.close();
  });

  it('charges a kept settlement once however often it is replayed, and by however many ledgers sharing the directory', async () => {
    const dir = freshDir();
    const target = brittle();
    // A replica that keeps running while another starts.
    const running = await open(target.store, dir);
    target.broken = true;
    running.settle(settlement('a:1', 5));
    await running.flush();
    const [kept] = files(dir);
    copyFileSync(join(dir, kept!), join(dir, kept!.replace(/\.jsonl$/, '.copy.jsonl')));
    target.broken = false;
    const starting = await open(target.store, dir);
    assert.deepEqual(files(dir), [], 'the starting replica wrote both copies');
    await running.flush();
    assert.equal(running.health().pending, 0);
    assert.equal((await target.store.counters({ scopeKind: 'key', window: 'total', from: 0, to: 0 }))[0]?.spentNanoUsd, 5, 'charged once');
    await Promise.all([running.close(), starting.close()]);
  });

  it('writes what it kept for the store however the store is reached, and wherever the directory moved', async () => {
    const dir = freshDir();
    const target = brittle('postgres://db-primary:5432/aa (schema public) spend ledger');
    target.broken = true;
    const first = await open(target.store, dir);
    first.settle(settlement('a:1', 5));
    await first.close();
    // The same database, reached through a promoted standby, with the spill directory moved.
    const moved = freshDir();
    renameSync(dir, moved);
    target.broken = false;
    const warnings: string[] = [];
    const next = await open({ ...target.store, location: 'postgres://db-standby:5432/aa?sslmode=require (schema public) spend ledger' }, moved, { warnings });
    assert.equal(next.spent(KEY, 'total', T0), 5);
    assert.deepEqual([files(moved), warnings], [[], [`[tokedex] wrote 1 spend settlements an earlier start kept in ${moved}`]]);
    await next.close();
  });

  it('leaves what another store kept to that store, and says which files they are', async () => {
    const dir = freshDir();
    // Both reached at the same address: what tells them apart is the id each database holds.
    const theirs = brittle();
    theirs.broken = true;
    const other = await open(theirs.store, dir, { storeId: 'theirs' });
    other.settle(settlement('a:1', 5));
    await other.close();
    const [theirFile] = files(dir);
    const warnings: string[] = [];
    const mine = await open(brittle().store, dir, { storeId: 'mine', warnings });
    assert.equal(mine.spent(KEY, 'total', T0), 0);
    assert.deepEqual(files(dir), [theirFile]);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0]!.includes(`${dir} also keeps unwritten spend of another spend store, which this gateway leaves alone: ${theirFile!}.`), warnings[0]);
    assert.match(warnings[0]!, /Only a gateway on that store, started with this directory, writes it; if that store is gone, remove those files, and their spend goes uncounted$/);
    await mine.close();
    theirs.broken = false;
    const again = await open(theirs.store, dir, { storeId: 'theirs' });
    assert.equal(again.spent(KEY, 'total', T0), 5);
    await again.close();
  });

  it('refuses to start over a kept file it cannot read, or did not write, naming it', async () => {
    const credit: SpendSettlement = { settlementId: 'adj:planted', kind: 'adjustment', admittedAt: T0, settledAt: T0, scopes: [KEY], windows: ['total'], costNanoUsd: -5, pricing: 'none', reasonCode: 'grant' };
    for (const tail of ['{"settlementId": "trunc', JSON.stringify(credit)]) {
      const dir = freshDir();
      const target = brittle();
      target.broken = true;
      const first = await open(target.store, dir);
      first.settle(settlement('a:1', 5));
      await first.close();
      appendFileSync(join(dir, files(dir)[0]!), tail);
      target.broken = false;
      await assert.rejects(open(target.store, dir), /the unwritten spend in .*\.jsonl could not be read; move the file aside to start without it/);
      assert.deepEqual(await target.store.settlements({ limit: 10 }), [], 'nothing of it was written');
    }
  });

  it('writes each settlement to disk once however long the outage lasts, in files of bounded size', async () => {
    const dir = freshDir();
    const target = brittle();
    const ledger = await open(target.store, dir);
    target.broken = true;
    // A retry a tick, each keeping only what was settled since the last.
    for (let index = 0; index < 100; index += 1) {
      ledger.settle(settlement(`a:${index}`, 1));
      await ledger.flush();
    }
    assert.equal(keptIds(dir).length, 100, 'nothing is rewritten');
    // A backlog bigger than one file, as a write that hung for a while leaves.
    for (let index = 0; index < SPILL_SEGMENT_ENTRIES + 1; index += 1) ledger.settle(settlement(`b:${index}`, 1));
    await ledger.flush();
    assert.deepEqual([files(dir).length, keptIds(dir).length], [102, 100 + SPILL_SEGMENT_ENTRIES + 1], 'split, still once each');
    await ledger.close();
    target.broken = false;
    const next = await open(target.store, dir);
    assert.equal(next.spent(KEY, 'total', T0), 100 + SPILL_SEGMENT_ENTRIES + 1);
    await next.close();
  });

  it('tries a write the store refuses once a tick, not once a settlement, and keeps one file a retry', async () => {
    const dir = freshDir();
    const target = brittle();
    const ledger = await open(target.store, dir);
    target.broken = true;
    ledger.settle(settlement('first', 1));
    await until(() => files(dir).length === 1, 'the failed write is kept');
    // Requests keep settling through the outage, each in a turn of its own.
    for (let index = 0; index < 200; index += 1) {
      ledger.settle(settlement(`during:${index}`, 1));
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.deepEqual([target.attempts, files(dir).length], [1, 1], 'no write tried, and no file kept, per settlement');
    // What the ledger's timer does once a tick.
    await ledger.flush();
    assert.deepEqual([target.attempts, files(dir).length, keptIds(dir).length], [2, 2, 201], 'the retry keeps what was settled since');
    await ledger.close();
  });

  it('writes what waited at the next tick once the store takes writes again', async () => {
    const dir = freshDir();
    const target = brittle();
    const ledger = await open(target.store, dir, { mode: 'shared', syncIntervalMs: 10 });
    ledger.start();
    target.broken = true;
    ledger.settle(settlement('a:1', 5));
    await until(() => files(dir).length > 0, 'the failed write is kept');
    target.broken = false;
    // Nothing is settled from here on: only the timer can write it.
    await until(() => ledger.health().pending === 0 && files(dir).length === 0, 'the timer has written it and removed the file');
    await ledger.close();
  });

  it('keeps what waits behind a write that hangs, so a crash then loses none of it', async () => {
    const dir = freshDir();
    const target = brittle();
    let now = T0;
    const crashed = await open(target.store, dir, { mode: 'shared', syncIntervalMs: 10, now: () => now });
    crashed.start();
    target.hung = true;
    crashed.settle(settlement('a:1', 5));
    await until(() => target.attempts > 0, 'the write is tried');
    await delay(50);
    assert.deepEqual(files(dir), [], 'a write that has not come back yet is not stuck yet');
    now += 2_000;
    await until(() => keptIds(dir).includes('a:1'), 'what waits behind the stuck write is kept');
    crashed.settle(settlement('b:1', 3));
    await until(() => keptIds(dir).includes('b:1'), 'and what is settled after it, at the next tick');
    // The process is killed here, its write still hanging.

    const next = await open(brittle().store, dir);
    assert.equal(next.spent(KEY, 'total', T0), 8);
    await next.close();
    target.hung = false;
    target.answer();
    await crashed.close();
  });

  it('keeps behind a hung write at the first tick past the wait, however long a tick is', async (t) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    // node:test put its mock timers back after each case; so does this.
    onTestFinished(() => { vi.useRealTimers(); });
    const dir = freshDir();
    const target = brittle();
    let now = T0;
    const ledger = await open(target.store, dir, { mode: 'shared', syncIntervalMs: 10_000, now: () => now });
    ledger.start();
    target.hung = true;
    ledger.settle(settlement('a:1', 5));
    // The settle's own write starts, and hangs, before any tick.
    vi.advanceTimersByTime(100);
    assert.equal(target.attempts, 1, 'the write is tried');
    now += 3_000;
    // The first tick would only join that write; it keeps what waits behind it.
    vi.advanceTimersByTime(10_000);
    assert.deepEqual(keptIds(dir), ['a:1']);
    target.hung = false;
    target.answer();
    await ledger.close();
  });

  it('removes no file a keep wrote before the disk filled, while the store has not taken its spend', async (t) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    // node:test put its mock timers back after each case; so does this.
    onTestFinished(() => { vi.useRealTimers(); });
    const dir = freshDir();
    const target = brittle();
    let now = T0;
    let published = 0;
    const warnings: string[] = [];
    const ledger = await open(target.store, dir, {
      mode: 'shared', syncIntervalMs: 10_000, now: () => now, warnings,
      // The first file fits; the disk is full from the second on.
      publish: (path, text) => {
        published += 1;
        if (published > 1) throw new Error('ENOSPC: no space left on device');
        writeFileSync(path, text, { mode: 0o600 });
      },
    });
    ledger.start();
    target.hung = true;
    for (let index = 0; index < SPILL_SEGMENT_ENTRIES + 1; index += 1) ledger.settle(settlement(`a:${index}`, 1));
    vi.advanceTimersByTime(100);
    assert.equal(target.attempts, 1, 'the write is tried, and hangs');
    now += 3_000;
    // The first tick past the wait keeps two files' worth, and the second fails.
    vi.advanceTimersByTime(10_000);
    assert.equal(published, 2);
    assert.match(warnings.at(-1)!, /could not be kept in .*, so a restart now would lose them: ENOSPC/);
    // The next tick removes what the store has taken, which is none of it.
    vi.advanceTimersByTime(10_000);
    assert.equal(keptIds(dir).length, SPILL_SEGMENT_ENTRIES, 'the file that was written is still there');
    // The process is killed here, its write still hanging.

    const next = await open(brittle().store, dir);
    assert.equal(next.spent(KEY, 'total', T0), SPILL_SEGMENT_ENTRIES, 'a crash loses only the settlement no file could hold');
    await next.close();
    target.hung = false;
    target.answer();
    await ledger.close().catch(() => undefined);
  });

  it('keeps everything before its last write at shutdown, and stops waiting for one that hangs', async () => {
    const dir = freshDir();
    const target = brittle();
    const warnings: string[] = [];
    const ledger = await open(target.store, dir, { warnings });
    target.hung = true;
    ledger.settle(settlement('a:1', 5));
    const closing = ledger.close();
    assert.deepEqual(keptIds(dir), ['a:1'], 'kept before the last write is tried, so a kill during it loses nothing');
    await closing;
    assert.match(warnings.at(-1)!, /^\[tokedex\] 1 spend settlements could not be written before shutdown; they are kept in /);
    const next = await open(brittle().store, dir);
    assert.equal(next.spent(KEY, 'total', T0), 5);
    await next.close();
    target.answer();
  });

  it('keeps nothing on disk past a shutdown whose last write the store takes', async () => {
    const dir = freshDir();
    const ledger = await open(brittle().store, dir, { mode: 'shared' });
    ledger.settle(settlement('a:1', 5));
    await ledger.close();
    assert.deepEqual(files(dir), []);
  });

  it('removes what the store took once it can, while it runs, rather than leave it to replay after the store pruned it', async () => {
    const dir = freshDir();
    const target = brittle();
    const warnings: string[] = [];
    const ledger = await open(target.store, dir, { mode: 'shared', syncIntervalMs: 10, warnings });
    target.broken = true;
    ledger.settle(settlement('a:1', 5));
    await ledger.flush();
    const [name] = files(dir);
    const path = join(dir, name!);
    const contents = readFileSync(path, 'utf8');
    // Something in its place that cannot be unlinked, as a permission change would make it.
    rmSync(path);
    mkdirSync(path);
    writeFileSync(join(path, 'held'), '');
    target.broken = false;
    await ledger.flush();
    assert.equal(ledger.health().pending, 0);
    assert.ok(existsSync(path));
    assert.match(warnings.at(-1)!, /spend the store has taken could not be removed from .*; trying again\. A start before it is removed writes it again, which charges nothing twice while the store still holds those settlements \(35 days\)/);
    rmSync(path, { recursive: true });
    writeFileSync(path, contents);
    ledger.start();
    await until(() => !existsSync(path), 'the timer removes it');
    assert.equal(warnings.at(-1), `[tokedex] spend the store has taken is removed from ${dir} again`);
    await ledger.close();
  });

  it.skipIf(process.getuid?.() === 0 ? 'root deletes from a read-only directory' : false)('removes a file it replayed but could not delete, once it can', async () => {
    const dir = freshDir();
    const target = brittle();
    target.broken = true;
    const first = await open(target.store, dir);
    first.settle(settlement('a:1', 5));
    await first.close();
    target.broken = false;
    chmodSync(dir, 0o500);
    let next: SpendLedger;
    const warnings: string[] = [];
    try {
      next = await open(target.store, dir, { mode: 'shared', syncIntervalMs: 10, warnings });
    } finally {
      chmodSync(dir, 0o700);
    }
    assert.equal(next.spent(KEY, 'total', T0), 5);
    assert.match(warnings.join('\n'), /was written to the spend ledger but could not be removed yet/);
    assert.equal(files(dir).length, 1);
    next.start();
    await until(() => files(dir).length === 0, 'the timer removes it');
    await next.close();
  });

  it('rejects the shutdown when what is unwritten can be kept nowhere, since that spend is lost', async () => {
    const blocker = join(root, 'not-a-directory');
    writeFileSync(blocker, '');
    const target = brittle();
    target.broken = true;
    const warnings: string[] = [];
    const ledger = await open(target.store, join(blocker, 'spill'), { warnings });
    ledger.settle(settlement('a:1', 5));
    await ledger.flush();
    assert.match(warnings.at(-1)!, /could not be kept in .*, so a restart now would lose them/);
    await assert.rejects(ledger.close(), /1 spend settlements could not be written before shutdown \(no space left on device\) and they could not be kept in .* either .*, so their spend is lost/);

    const unkept = await open(target.store, undefined);
    unkept.settle(settlement('b:1', 5));
    await assert.rejects(unkept.close(), /nothing keeps them past this process, so their spend is lost/);
  });
});
