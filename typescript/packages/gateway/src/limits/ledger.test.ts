// The ledger's view and its health: what the gate reads synchronously, and
// when it stops vouching for it (and budgeted keys get a 503). A write takes
// what was queued when it began, so neither a credit nor a refresh waits on
// spend that keeps arriving behind it.

import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { createInMemorySpendStore, SpendFloorError, spendWindowStart, SpendStoreUnavailableError, type SpendSettlement, type SpendStore } from '@tokedex/ports';
import { openSpendLedger } from './ledger.js';

const T0 = Date.UTC(2026, 8, 29, 12);
const KEY = { kind: 'key' as const, id: 'K' };

function settlement(id: string, cost: number, admittedAt = T0): SpendSettlement {
  return { settlementId: id, kind: 'attempt', admittedAt, settledAt: admittedAt, scopes: [KEY], costNanoUsd: cost, pricing: 'priced' };
}

function credit(id: string, cost: number): SpendSettlement {
  return { settlementId: id, kind: 'adjustment', admittedAt: T0, settledAt: T0, scopes: [KEY], windows: ['day'], costNanoUsd: cost, pricing: 'none', reasonCode: 'refund' };
}



function failing(inner: SpendStore): { readonly store: SpendStore; set(value: boolean): void } {
  let broken = false;
  return {
    store: { ...inner, apply: async (entries) => (broken ? Promise.reject(new SpendStoreUnavailableError('down')) : inner.apply(entries)) },
    set: (value) => {
      broken = value;
    },
  };
}

/**
 * A read shaped like the Postgres adapter's, the shared store: the rows when
 * it starts, the store clock (the cursor) after them. `hold` keeps the next
 * read open between the two; `cursorLagMs` moves the store clock on before the
 * cursor is read, as a slow statement would.
 */
function heldReads(inner: SpendStore, advance: (ms: number) => void): { readonly store: SpendStore; hold(cursorLagMs?: number): () => void } {
  let held: { readonly released: Promise<void>; readonly cursorLagMs: number } | undefined;
  return {
    store: {
      ...inner,
      async changedSince(cursor, windows) {
        const rows = await inner.changedSince(cursor, windows);
        if (held !== undefined) {
          const { released, cursorLagMs } = held;
          await released;
          advance(cursorLagMs);
        }
        return { counters: rows.counters, cursor: (await inner.changedSince(undefined, [])).cursor };
      },
    },
    hold(cursorLagMs = 0) {
      let release = () => undefined as void;
      const released = new Promise<void>((resolve) => {
        release = () => {
          held = undefined;
          resolve();
        };
      });
      held = { released, cursorLagMs };
      return release;
    },
  };
}

describe('spend ledger', () => {

  it('stops vouching while an embedded write fails, and recovers when one succeeds', async () => {
    const brittle = failing(createInMemorySpendStore({ now: () => T0 }));
    const warnings: string[] = [];
    const ledger = await openSpendLedger({ store: brittle.store, mode: 'authoritative', now: () => T0, warn: (message) => warnings.push(message) });
    brittle.set(true);
    ledger.settle(settlement('a', 5));
    await ledger.flush();
    assert.equal(ledger.health().state, 'failed');
    assert.equal(ledger.spent(KEY, 'day', T0), 5, 'the view still counts it');
    brittle.set(false);
    await ledger.flush();
    assert.deepEqual([ledger.health().state, ledger.health().pending], ['ok', 0]);
    assert.equal(warnings.length, 2, 'one warning when writes stop, one when they resume');
  });

  it('keeps spend an embedded write still holds across a day boundary', async () => {
    let now = Date.UTC(2026, 8, 29, 23, 59);
    const brittle = failing(createInMemorySpendStore({ now: () => now }));
    const ledger = await openSpendLedger({ store: brittle.store, mode: 'authoritative', now: () => now, warn: () => undefined });
    brittle.set(true);
    ledger.settle(settlement('a', 5, now));
    await ledger.flush();
    now += 2 * 60_000;
    // What the refresh timer does at midnight UTC, while the write still fails.
    await ledger.refresh({ full: true });
    assert.deepEqual([ledger.spent(KEY, 'day', now), ledger.spent(KEY, 'month', now)], [0, 5], 'a new day starts empty; the month still counts it');
    brittle.set(false);
    await ledger.flush();
    assert.equal(ledger.spent(KEY, 'month', now), 5);
    const reopened = await openSpendLedger({ store: brittle.store, mode: 'authoritative', now: () => now });
    assert.equal(reopened.spent(KEY, 'month', now), 5, 'the store holds what the view shows');
  });

  it('follows other writers in shared mode, and stops vouching when its reads are stale', async () => {
    let now = T0;
    const store = createInMemorySpendStore({ now: () => now });
    const ledger = await openSpendLedger({ store, mode: 'shared', now: () => now, maxStalenessMs: 10_000 });
    await store.apply([settlement('elsewhere', 7)]);
    assert.equal(ledger.spent(KEY, 'day', now), 0, 'not seen until a refresh');
    now += 1;
    await ledger.refresh();
    assert.equal(ledger.spent(KEY, 'day', now), 7);
    ledger.settle(settlement('here', 3, now));
    assert.equal(ledger.spent(KEY, 'day', now), 10, 'its own settlement at once');
    await ledger.flush();
    assert.equal(ledger.spent(KEY, 'day', now), 10, 'and not twice once flushed');
    now += 10_001;
    assert.equal(ledger.health().state, 'failed');
    await ledger.refresh();
    assert.equal(ledger.health().state, 'ok');
  });

  it('judges a durable credit on the store, after writing its own queued spend there', async () => {
    const store = createInMemorySpendStore({ now: () => T0 });
    const ledger = await openSpendLedger({ store, mode: 'shared', now: () => T0 });
    ledger.settle(settlement('a', 5));
    assert.equal(await ledger.settleDurably(credit('adj:1', -5), { floorNanoUsd: 0 }), true, 'the $5 this replica has not flushed yet is in the store first');
    assert.equal(ledger.spent(KEY, 'day', T0), 0);
    await assert.rejects(ledger.settleDurably(credit('adj:2', -1), { floorNanoUsd: 0 }), SpendFloorError);
    assert.equal(await ledger.settleDurably(credit('adj:1', -5), { floorNanoUsd: 0 }), false, 'a settlement the store holds is a retry, not a refusal');
    assert.equal(ledger.spent(KEY, 'day', T0), 0, 'nothing refused or replayed is counted');
    await ledger.close();
  });


  it('does not hold a credit behind a write of its own spend that never comes back', async () => {
    const inner = createInMemorySpendStore({ now: () => T0 });
    await inner.apply([settlement('earlier', 10)]);
    const hung: (() => void)[] = [];
    // A call's settlement hangs, as on a connection the database stopped answering; the credit goes another way.
    const store: SpendStore = {
      ...inner,
      apply: async (entries, options) => {
        if (entries.some((entry) => entry.kind === 'attempt')) await new Promise<void>((resolve) => hung.push(resolve));
        return inner.apply(entries, options);
      },
    };
    const ledger = await openSpendLedger({ store, mode: 'shared', now: () => T0 });
    ledger.settle(settlement('a', 5));
    assert.equal(await ledger.settleDurably(credit('adj:1', -3), { floorNanoUsd: 0 }), true, 'judged on what the store holds without it');
    for (const release of hung.splice(0)) release();
    await ledger.close();
    assert.equal(ledger.spent(KEY, 'day', T0), 12);
  });

  it('keeps what its own flush wrote while a full read was in flight, a counter the read never returned included, and takes what another writer changed from the read', async () => {
    let now = T0;
    const inner = createInMemorySpendStore({ now: () => now });
    const { store, hold } = heldReads(inner, (ms) => (now += ms));
    const OLD = { kind: 'key' as const, id: 'OLD' };
    const NEW = { kind: 'key' as const, id: 'NEW' };
    const OTHER = { kind: 'key' as const, id: 'OTHER' };
    await inner.apply([{ ...settlement('old:1', 50), scopes: [OLD] }]);
    const ledger = await openSpendLedger({ store, mode: 'shared', now: () => now });
    try {
      // Another replica's write since this one last read: only the read returns it.
      await inner.apply([{ ...settlement('other:1', 40), scopes: [OTHER] }]);
      // The full read (every minute, and the first after midnight UTC) takes its rows now.
      const release = hold();
      const reading = ledger.refresh({ full: true });
      now += 1;
      ledger.settle({ ...settlement('new:1', 100, now), scopes: [NEW] });
      ledger.settle({ ...settlement('old:2', 50, now), scopes: [OLD] });
      await ledger.flush();
      release();
      await reading;
      const durable = await inner.counters({ scopeKind: 'key', window: 'day', from: spendWindowStart('day', T0), to: spendWindowStart('day', T0) });
      assert.deepEqual(durable.map((counter) => [counter.scope.id, counter.spentNanoUsd]), [['NEW', 100], ['OLD', 100], ['OTHER', 40]]);
      assert.equal(ledger.spent(OLD, 'day', now), 100, 'the read returned an older value; the flushed one is newer');
      assert.equal(ledger.spent(NEW, 'day', now), 100, 'the read returned no counter; the flush created it');
      assert.equal(ledger.spent(OTHER, 'day', now), 40, 'the read returned another writer\'s newer value');
    } finally {
      await ledger.close();
    }
  });

  it('keeps that counter when the read took longer than the refresh margin, so no later incremental read returns it', async () => {
    let now = T0;
    const inner = createInMemorySpendStore({ now: () => now });
    const { store, hold } = heldReads(inner, (ms) => (now += ms));
    const ledger = await openSpendLedger({ store, mode: 'shared', now: () => now });
    try {
      const release = hold(6_000);
      const reading = ledger.refresh({ full: true });
      now += 1;
      ledger.settle(settlement('a', 100, now));
      await ledger.flush();
      release();
      await reading;
      assert.equal(ledger.spent(KEY, 'day', now), 100);
      now += 1_000;
      await ledger.refresh();
      assert.equal(ledger.spent(KEY, 'day', now), 100);
    } finally {
      await ledger.close();
    }
  });


  it('drops the windows that ended on a full read across midnight, and keeps the new day\'s counter a flush created during it', async () => {
    const yesterday = Date.UTC(2026, 8, 29, 23, 59, 59, 900);
    let now = yesterday;
    const inner = createInMemorySpendStore({ now: () => now });
    const { store, hold } = heldReads(inner, (ms) => (now += ms));
    await inner.apply([settlement('late', 30, now)]);
    const ledger = await openSpendLedger({ store, mode: 'shared', now: () => now });
    try {
      assert.equal(ledger.spent(KEY, 'day', yesterday), 30);
      const release = hold();
      const reading = ledger.refresh({ full: true });
      now += 200;
      ledger.settle(settlement('early', 100, now));
      await ledger.flush();
      release();
      await reading;
      assert.equal(ledger.spent(KEY, 'day', now), 100, 'today');
      assert.equal(ledger.spent(KEY, 'day', yesterday), 0, 'yesterday\'s counter is gone from the view');
      assert.equal(ledger.spent(KEY, 'month', now), 130);
    } finally {
      await ledger.close();
    }
  });

  it('stops vouching when too much waits to be written', async () => {
    const brittle = failing(createInMemorySpendStore({ now: () => T0 }));
    const ledger = await openSpendLedger({ store: brittle.store, mode: 'shared', now: () => T0, maxPending: 2 });
    brittle.set(true);
    for (const id of ['a', 'b', 'c']) ledger.settle(settlement(id, 1));
    await ledger.flush();
    assert.deepEqual([ledger.health().state, ledger.health().pending], ['failed', 3]);
    // Nothing keeps them past this ledger (no `spillDir`), so shutting down loses them, and says so.
    await assert.rejects(ledger.close(), /3 spend settlements could not be written before shutdown/);
  });

  it('says how many settlements are waiting when their writes start failing, not how many one write tried', async () => {
    const brittle = failing(createInMemorySpendStore({ now: () => T0 }));
    const warnings: string[] = [];
    const ledger = await openSpendLedger({ store: brittle.store, mode: 'shared', now: () => T0, warn: (message) => warnings.push(message) });
    brittle.set(true);
    // More than one write takes (500 a batch).
    for (let index = 0; index < 600; index += 1) ledger.settle(settlement(`s${index}`, 1));
    await ledger.flush();
    const failed = warnings.filter((line) => line.includes('spend settlements could not be written'));
    assert.deepEqual(failed.map((line) => /\((\d+) waiting\)/u.exec(line)?.[1]), ['600'], failed.join('\n'));
    brittle.set(false);
    await ledger.close();
    assert.equal(ledger.health().pending, 0, 'and every one is written once the store is back');
  });
});
