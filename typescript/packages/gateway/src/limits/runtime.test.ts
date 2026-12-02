import { strict as assert } from 'node:assert';
import { describe, it, vi, onTestFinished } from 'vitest';
import { createInMemorySpendStore } from '@tokedex/ports';
import type { AccessAuthority } from '../auth/access-types.js';
import { DEFAULT_SPEND_SYNC_INTERVAL_MS } from './ledger.js';
import { openLimitsRuntime, SPEND_MAX_STALENESS_ENV, SPEND_SYNC_INTERVAL_ENV } from './runtime.js';

const authority: AccessAuthority = {
  current() { throw new Error('starting the limits runtime must not read request authority'); },
};

describe('limits runtime polling configuration', () => {
  it('rejects timer overflow before opening the spend store', async (t) => {
    const spend = createInMemorySpendStore();
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    const reads = vi.spyOn(spend, 'changedSince');
    await assert.rejects(openLimitsRuntime({
      spend, mode: 'shared', authority,
      env: { [SPEND_SYNC_INTERVAL_ENV]: '2147483648' },
    }), {
      code: 'Configuration',
      message: `${SPEND_SYNC_INTERVAL_ENV} must be at most 2147483647 milliseconds`,
    });
    assert.equal(reads.mock.calls.length, 0);
  });

  it('schedules default and boundary intervals without constraining the staleness window', async (t) => {
    // node:test restored a case's `t.mock` replacements when the case ended.
    onTestFinished(() => { vi.restoreAllMocks(); });
    const timers = vi.spyOn(globalThis, 'setInterval');
    for (const [raw, expected] of [
      [undefined, DEFAULT_SPEND_SYNC_INTERVAL_MS],
      ['', DEFAULT_SPEND_SYNC_INTERVAL_MS],
      ['1', 1],
      ['2147483647', 2147483647],
    ] as const) {
      const runtime = await openLimitsRuntime({
        spend: createInMemorySpendStore(), mode: 'shared', authority,
        env: { [SPEND_SYNC_INTERVAL_ENV]: raw, [SPEND_MAX_STALENESS_ENV]: '2147483648' },
      });
      try {
        const next = timers.mock.calls.length;
        runtime.start();
        assert.equal(timers.mock.calls[next]![1], expected, String(raw));
      } finally {
        await runtime.close();
      }
    }
  });
});
