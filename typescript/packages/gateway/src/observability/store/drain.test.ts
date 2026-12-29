import { strict as assert } from 'node:assert';
import { afterAll as after, beforeAll as before, describe, it } from 'vitest';
import { createObservabilityRecorder } from '../observability-recorder.js';
import type { OtelCallExport, OtelExportPayload } from '../otel.js';
import { createEmbeddedStoreDrain } from './drain.js';
import { createEmbeddedObservability } from './index.js';
import type { ObservabilityStore } from './sqlite-store.js';
import { openObservabilityStore } from './sqlite-store.js';

function callExport(requestId: string, trajectoryId = requestId): OtelCallExport {
  return {
    start: {
      requestId,
      trajectoryId,
      endpoint: 'chat_completions',
      provider: 'openai',
      model: 'gpt-4o-mini',
      agentName: 'fast',
      startedAt: '2026-07-01T00:00:00.000Z',
      tags: [],
      requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false, toolCount: 0 },
      captureText: false,
    },
    terminal: { endedAt: '2026-07-01T00:00:01.000Z', durationMs: 1000, finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
    traceEvents: [],
  };
}

describe('embedded store drain: backpressure (bounded queue, drop-oldest + count)', () => {
  let store: ObservabilityStore;
  before(async () => {
    store = await openObservabilityStore({ path: ':memory:' });
  });
  after(() => store.close());

  it('caps the queue and sheds the OLDEST items, counting the drops; never throws', () => {
    // Large batch/interval so nothing auto-flushes mid-test.
    const d = createEmbeddedStoreDrain(store, { masterCapture: false, queueCapacity: 2, batchSize: 1000, flushIntervalMs: 60_000 });
    for (let i = 0; i < 5; i += 1) void d.drain.export({ resourceSpans: [] }, callExport(`req_${i}`));

    const before = d.health();
    assert.equal(before.queueDepth, 2, 'queue never exceeds capacity');
    assert.equal(before.queueCapacity, 2);
    assert.equal(before.droppedSinceStart, 3, 'the three oldest were shed');
    assert.equal(before.degraded, true, 'shedding marks capture degraded');

    // The two SURVIVORS are the newest (req_3, req_4).
    const written = d.flush();
    assert.equal(written, 2);
    const ids = (store.db.prepare('SELECT id FROM spans ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
    assert.deepEqual(ids, ['req_3', 'req_4']);
    assert.equal(d.health().queueDepth, 0);
    d.stop();
  });
});


describe('embedded store drain: composes ALONGSIDE external OTLP drains', () => {
  it('a recorder with both an OTLP drain and the embedded drain feeds both', async () => {
    const otelBodies: OtelExportPayload[] = [];
    const emb = await createEmbeddedObservability({ path: ':memory:', captureText: false });
    try {
      const recorder = createObservabilityRecorder({
        now: () => new Date('2026-07-01T00:00:01.000Z'),
        otelDrains: [{ name: 'external', export: (payload) => void otelBodies.push(payload) }, emb.drain],
      });
      const sink = recorder.sinkFor({ endpoint: 'chat_completions', agentName: 'fast', trajectoryId: 'traj_c' });
      await sink?.onRequestStart?.({ requestId: 'req_c', provider: 'openai', model: 'gpt-4o-mini', startedAt: '2026-07-01T00:00:00.000Z', requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false } });
      await sink?.onResponse?.({ requestId: 'req_c', provider: 'openai', model: 'gpt-4o-mini', durationMs: 1000, finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });

      // External OTLP drain received the payload...
      assert.equal(otelBodies.length, 1);
      // ...and the embedded store captured the same call (after flush).
      emb.flush();
      assert.equal((await emb.status()).stats.spans, 1);
      const span = emb.store.db.prepare('SELECT trace_id, total_tokens FROM spans WHERE id = ?').get('req_c') as Record<string, unknown>;
      assert.equal(span['trace_id'], 'traj_c');
      assert.equal(span['total_tokens'], 15);
    } finally {
      await emb.close();
    }
  });
});
