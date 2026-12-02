// A settlement the spend store refuses never wedges the ledger: the meter
// records what a provider reported in a form the store keeps, and the ledger
// refuses anything else when it is settled, before it is counted or queued.
// A write that fails after that is the store's failure, whatever it throws:
// nothing queued is dropped, and budgeted keys are refused until it is written.

import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, it } from 'vitest';
import type { RouterLifecycleEvent } from '@tokedex/core';
import { SpendAmountError, type SpendSettlement, type SpendStore } from '@tokedex/ports';
import { openSqliteSpendStore } from '../access/store/sqlite-spend-store.js';
import { compilePriceCard } from '@tokedex/provider-configuration/pricing';
import type { Pricer } from '../pricing/types.js';
import { openSpendLedger, type LedgerMode } from './ledger.js';
import { createRequestMeter } from './meter.js';

const T0 = Date.UTC(2026, 8, 29, 12);
const KEY = { kind: 'key' as const, id: 'K' };
const PRICE = { input: '1000', output: '2000' };
const pricer: Pricer = { prices: () => [{ input: PRICE, card: compilePriceCard(PRICE), source: 'catalogue', version: 'catalogue:test' }] };

const dir = mkdtempSync(join(tmpdir(), 'aa-ledger-refusals-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;

async function sqliteStore(): Promise<SpendStore> {
  files += 1;
  return openSqliteSpendStore({ path: join(dir, `spend-${files}.sqlite`), now: () => T0 });
}

function settlement(id: string, cost: number, extra: Partial<SpendSettlement> = {}): SpendSettlement {
  return { settlementId: id, kind: 'attempt', admittedAt: T0, settledAt: T0, scopes: [KEY], costNanoUsd: cost, pricing: 'priced', ...extra };
}

/** Meters one call that the provider reported with `model` and `usage`, settling into `settle`. */
function meterCall(requestId: string, model: string, usage: Record<string, number>, settle: (entry: SpendSettlement) => void, warn: (message: string) => void): void {
  const meter = createRequestMeter({
    requestId, admittedAt: T0, scopes: [KEY], pricer, settle, now: () => T0,
    inputEstimate: () => 10, outputBound: () => 5, warn,
  });
  const observe = meter.observer();
  const base = { providerName: 'anthropic', model, attempt: 0, routeIndex: 0, requestId: 'core-1', at: '2026-09-29T12:00:00.000Z' };
  observe({ ...base, stage: 'pre-submit', request: {} } as unknown as RouterLifecycleEvent);
  observe({ ...base, stage: 'completion', durationMs: 5, response: { usage } } as unknown as RouterLifecycleEvent);
  meter.finish();
}

describe('spend ledger: settlements the store refuses', () => {
  it('writes what a provider reported that the store could not keep as it came, so the spend still counts', async () => {
    const store = await sqliteStore();
    const warnings: string[] = [];
    const ledger = await openSpendLedger({ store, mode: 'authoritative', now: () => T0, warn: (message) => warnings.push(message) });
    const settle = (entry: SpendSettlement) => ledger.settle(entry);
    // A model name longer than the store keeps, then a usage of fractional and negative counts.
    meterCall('req-long', 'x'.repeat(300), { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, settle, (message) => warnings.push(message));
    meterCall('req-odd', 'claude-test', { inputTokens: 10.5, outputTokens: 10, totalTokens: 20.5, reasoningOutputTokens: -1 }, settle, (message) => warnings.push(message));
    meterCall('req-fine', 'claude-test', { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, settle, (message) => warnings.push(message));
    await ledger.flush();

    assert.deepEqual([ledger.health().state, ledger.health().pending], ['ok', 0]);
    const written = await store.settlements({ limit: 10 });
    assert.deepEqual(written.map((entry) => [entry.settlementId, entry.model?.length, entry.usage, entry.costNanoUsd]), [
      // $1000/M input and $2000/M output: 1,000,000 and 2,000,000 nano a token.
      ['req-fine:1', 11, { inputTokens: 1, outputTokens: 1 }, 3_000_000],
      ['req-long:1', 256, { inputTokens: 100, outputTokens: 10 }, 120_000_000],
      // A count that is not a non-negative safe integer was priced as none, and is recorded so.
      ['req-odd:1', 11, { inputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 }, 20_000_000],
    ]);
    assert.equal(ledger.spent(KEY, 'day', T0), 143_000_000, 'the view counts what the store holds');
    await ledger.close();
    assert.deepEqual(warnings, []);
    await store.close();
  });

  it('refuses a settlement the store would refuse when it is settled, and keeps writing the rest', async () => {
    const store = await sqliteStore();
    const warnings: string[] = [];
    const ledger = await openSpendLedger({ store, mode: 'authoritative', now: () => T0, warn: (message) => warnings.push(message) });
    assert.throws(() => ledger.settle(settlement('long:1', 5, { model: 'x'.repeat(300) })), TypeError);
    assert.throws(() => ledger.settle(settlement('odd:1', 5, { usage: { inputTokens: 10.5 } })), SpendAmountError);
    assert.equal(ledger.spent(KEY, 'day', T0), 0, 'nothing refused is counted');
    ledger.settle(settlement('fine:1', 7, { model: 'gpt' }));
    await ledger.flush();
    await ledger.flush();

    assert.deepEqual([ledger.health().state, ledger.health().pending], ['ok', 0]);
    assert.deepEqual((await store.settlements({ limit: 10 })).map((entry) => entry.settlementId), ['fine:1']);
    assert.equal(ledger.spent(KEY, 'day', T0), 7);
    await ledger.close();
    assert.deepEqual(warnings, [], 'nothing was left unwritten at shutdown');
    await store.close();
  });

  for (const mode of ['authoritative', 'shared'] as const satisfies readonly LedgerMode[]) {
    it(`fails closed and drops nothing when the store throws a TypeError for settlements it keeps (${mode})`, async () => {
      const inner = await sqliteStore();
      // A driver fault, not a refusal of any settlement: each one passed the store's own shape check.
      let faulty = true;
      const store: SpendStore = {
        ...inner,
        apply: async (entries) => {
          if (faulty) throw new TypeError("Cannot read properties of undefined (reading 'rows')");
          return inner.apply(entries);
        },
      };
      let now = T0;
      const warnings: string[] = [];
      const ledger = await openSpendLedger({ store, mode, now: () => now, maxStalenessMs: 1_000, warn: (message) => warnings.push(message) });
      for (const [id, cost] of [['before:1', 2], ['middle:1', 100], ['after:1', 3]] as const) ledger.settle(settlement(id, cost));
      await ledger.flush();
      // A shared ledger tolerates an unflushed settlement for `maxStalenessMs`; an embedded one not at all.
      if (mode === 'shared') now += 1_001;

      assert.deepEqual([ledger.health().state, ledger.health().pending], ['failed', 3]);
      assert.equal(ledger.spent(KEY, 'day', T0), 105, 'the view still counts every settlement');
      assert.equal(warnings.length, 1, warnings.join('\n'));
      assert.match(warnings[0]!, /spend settlements could not be written \(\d+ waiting\); budgeted keys are refused until they are: Cannot read properties of undefined/);

      faulty = false;
      await ledger.flush();
      if (mode === 'shared') await ledger.refresh();
      assert.deepEqual([ledger.health().state, ledger.health().pending], ['ok', 0]);
      assert.deepEqual((await inner.settlements({ limit: 10 })).map((entry) => entry.settlementId), ['after:1', 'before:1', 'middle:1']);
      assert.equal(ledger.spent(KEY, 'day', T0), 105);
      await ledger.close();
      assert.deepEqual(warnings.slice(1), ['[tokedex] spend settlements are being written again']);
      await inner.close();
    });
  }
});
