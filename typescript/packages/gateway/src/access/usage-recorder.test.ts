import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { KeyUsageEntry, KeyUsageStore } from '@tokedex/ports';
import { createCoarseUsageRecorder, startUsageFlusher, USAGE_GRANULARITY_MS } from './usage-recorder.js';

const T0 = Date.parse('2026-09-29T00:00:00.000Z');
const KEY = '01J9ZX0000000000000000ABCD';

function recordingStore(fail = false): KeyUsageStore & { readonly batches: KeyUsageEntry[][] } {
  const batches: KeyUsageEntry[][] = [];
  return {
    batches,
    async touch(entries) {
      if (fail) throw new Error('database gone');
      batches.push([...entries]);
    },
    async read() {
      return new Map();
    },
  };
}

describe('coarse key usage', () => {
  it('notes a generation at most once a minute, per generation', () => {
    const recorder = createCoarseUsageRecorder();
    recorder.record(KEY, 0, T0);
    recorder.record(KEY, 0, T0 + USAGE_GRANULARITY_MS);
    recorder.record(KEY, 1, T0 + 1);
    assert.deepEqual(recorder.drain(T0 + 2), [
      { keyId: KEY, generation: 0, lastUsedAt: '2026-09-29T00:00:00.000Z' },
      { keyId: KEY, generation: 1, lastUsedAt: '2026-09-29T00:00:00.001Z' },
    ]);
    recorder.record(KEY, 0, T0 + USAGE_GRANULARITY_MS + 1);
    assert.deepEqual(recorder.drain(T0 + USAGE_GRANULARITY_MS + 2).map((entry) => entry.lastUsedAt), ['2026-09-29T00:01:00.001Z']);
    assert.deepEqual(recorder.drain(T0 + 3 * USAGE_GRANULARITY_MS), []);
  });


  it('flushes on stop, and keeps what a failed flush could not write for the next one', async () => {
    const store = recordingStore();
    const recorder = createCoarseUsageRecorder();
    const flusher = startUsageFlusher({ recorder, store, intervalMs: 60_000, now: () => T0 });
    recorder.record(KEY, 0, T0);
    await flusher.stop();
    assert.deepEqual(store.batches, [[{ keyId: KEY, generation: 0, lastUsedAt: '2026-09-29T00:00:00.000Z' }]]);

    const warnings: string[] = [];
    const failing = recordingStore(true);
    const retried = createCoarseUsageRecorder();
    const broken = startUsageFlusher({ recorder: retried, store: failing, intervalMs: 60_000, now: () => T0, warn: (message) => warnings.push(message) });
    retried.record(KEY, 0, T0);
    await broken.flush();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? '', /could not record access key last use/);
    await broken.stop();
    assert.deepEqual(retried.drain(T0).map((entry) => entry.keyId), [KEY], 'still pending for the next flush');
  });
});
