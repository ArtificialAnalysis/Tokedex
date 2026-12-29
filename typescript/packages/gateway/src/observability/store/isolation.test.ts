import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { createEmbeddedStoreDrain } from './drain.js';
import type { ObservabilityStore } from './sqlite-store.js';

// A store that fails every write — the worst case the hot-path-isolation rule
// must survive: capture degrades, the inference request does not.
function failingStore(): ObservabilityStore {
  return {
    path: ':memory:',
    db: undefined as never,
    recordBatch() {
      throw new Error('simulated store failure (disk full / locked)');
    },
    fillCosts() {
      throw new Error('unused');
    },
    stats() {
      throw new Error('unused');
    },
    prune() {
      return 0;
    },
    close() {},
  };
}


describe('hot-path isolation: a failing embedded store never affects the request', () => {

  it('a wedged (full) store queue sheds spans without ever blocking or throwing', () => {
    const d = createEmbeddedStoreDrain(failingStore(), { masterCapture: false, queueCapacity: 1, batchSize: 1000, flushIntervalMs: 60_000, warn: () => {} });
    // Flood far beyond capacity — export must stay O(1) and never throw.
    assert.doesNotThrow(() => {
      for (let i = 0; i < 10_000; i += 1) {
        void d.drain.export({ resourceSpans: [] }, {
          start: { requestId: `r${i}`, trajectoryId: `r${i}`, endpoint: 'chat_completions', provider: 'openai', model: 'm', startedAt: '2026-07-01T00:00:00.000Z', tags: [], requestSummary: { messageCount: 0, hasTools: false, hasImages: false, hasReasoning: false, toolCount: 0 }, captureText: false }, terminal: { endedAt: '2026-07-01T00:00:01.000Z', durationMs: 1, finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }, traceEvents: [],
        });
      }
    });
    const health = d.health();
    assert.equal(health.queueDepth, 1, 'queue stays bounded at capacity');
    assert.ok(health.droppedSinceStart >= 9_999, 'overflow spans are shed and counted');
    d.stop();
  });
});
