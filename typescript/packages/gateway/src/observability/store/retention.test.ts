import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { createEmbeddedObservability, createEmbeddedObservabilityFromEnv, observabilityRuntimeOptionsFromEnv } from './index.js';
import type { StoredCall } from './records.js';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'aa-obs-retain-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function storedCall(id: string, startedAt: string, opts: { bigTextBytes?: number } = {}): StoredCall {
  const text = opts.bigTextBytes ? 'x'.repeat(opts.bigTextBytes) : null;
  return {
    requestId: id,
    trajectoryId: id,
    otelTraceId: null,
    title: 'fast',
    endpoint: 'chat_completions',
    agentName: 'fast',
    projectId: null,
    projectName: null,
    provider: 'openai',
    model: 'gpt-4o-mini',
    status: 'ok',
    keyHash: null,
    keyLabel: null,
    startedAt,
    endedAt: startedAt,
    durationMs: 1,
    finishReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, costUsd: 0 },
    requestShape: null,
    toolCalls: 0,
    toolCallNames: [],
    tags: [],
    error: null,
    captureText: text !== null,
    requestJson: text,
    responseJson: text,
    events: [],
  };
}

describe('retention: environment overrides', () => {
  const retentionEnv = (value: string | undefined) => ({
    TOKEDEX_OBSERVABILITY_MAX_AGE_SECONDS: value,
    TOKEDEX_OBSERVABILITY_MAX_BYTES: value,
    TOKEDEX_OBSERVABILITY_MAX_TRACES: value,
  });


  it('leaves the defaults in place for unset or invalid overrides', () => {
    for (const value of [undefined, '', '-1', '1.5', '9007199254740992', 'NaN', 'Infinity', 'invalid']) {
      assert.deepEqual(observabilityRuntimeOptionsFromEnv(retentionEnv(value)).retention, {}, String(value));
    }
  });

  it('starts SQLite with its default trace bound when the environment supplies a fraction', async () => {
    const emb = await createEmbeddedObservabilityFromEnv({
      TOKEDEX_OBSERVABILITY_STORE_PATH: ':memory:',
      TOKEDEX_OBSERVABILITY_MAX_TRACES: '1.5',
    });
    assert.ok(emb);
    try {
      assert.equal(emb.retention.maxTraces, null);
      assert.equal((await emb.status()).stats.traces, 0);
    } finally {
      await emb.close();
    }
  });
});

describe('retention: max-age pruning under an injected clock', () => {
  it('drops traces older than the cutoff and keeps newer ones deterministically', async () => {
    const now = new Date('2026-07-01T12:00:00.000Z');
    const emb = await createEmbeddedObservability({
      path: ':memory:',
      now: () => now,
      retention: { maxAgeSeconds: 3600, maxBytes: null, maxTraces: null },
      pruneIntervalMs: 60_000,
    });
    try {
      emb.store.recordBatch([
        storedCall('old', '2026-07-01T10:00:00.000Z'), // 2h old → past 1h cutoff
        storedCall('edge', '2026-07-01T11:45:00.000Z'), // 15m old → kept
      ]);
      const deleted = (await emb.prune());
      assert.equal(deleted, 1);
      const ids = (emb.store.db.prepare('SELECT id FROM traces ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
      assert.deepEqual(ids, ['edge']);
    } finally {
      await emb.close();
    }
  });
});

describe('retention: max-trace-count pruning', () => {
  it('keeps only the newest N traces, dropping the oldest overflow', async () => {
    const now = new Date('2026-07-01T12:00:00.000Z');
    const emb = await createEmbeddedObservability({
      path: ':memory:',
      now: () => now,
      retention: { maxAgeSeconds: null, maxBytes: null, maxTraces: 2 },
      pruneIntervalMs: 60_000,
    });
    try {
      emb.store.recordBatch([
        storedCall('t1', '2026-07-01T09:00:00.000Z'),
        storedCall('t2', '2026-07-01T10:00:00.000Z'),
        storedCall('t3', '2026-07-01T11:00:00.000Z'),
        storedCall('t4', '2026-07-01T11:30:00.000Z'),
      ]);
      const deleted = (await emb.prune());
      assert.equal(deleted, 2);
      const ids = (emb.store.db.prepare('SELECT id FROM traces ORDER BY started_at DESC').all() as Array<{ id: string }>).map((r) => r.id);
      assert.deepEqual(ids, ['t4', 't3'], 'newest two survive');
    } finally {
      await emb.close();
    }
  });
});

describe('retention: byte-budget pruning', () => {
  it('deletes oldest-first until under the byte budget', async () => {
    const now = new Date('2026-07-01T12:00:00.000Z');
    // An empty store is already 76 KiB (a page per table and index), so the
    // budget leaves room above it for a handful of traces.
    const maxBytes = 96 * 1024;
    const emb = await createEmbeddedObservability({
      path: join(dir, 'bytes.sqlite'),
      captureText: true,
      now: () => now,
      retention: { maxAgeSeconds: null, maxBytes, maxTraces: null },
      pruneIntervalMs: 60_000,
    });
    try {
      // ~4 KiB of text per trace, 80 traces → well over the 96 KiB budget.
      const calls: StoredCall[] = [];
      for (let i = 0; i < 80; i += 1) {
        const minute = String(i).padStart(2, '0');
        calls.push(storedCall(`t${minute}`, `2026-07-01T10:${minute}:00.000Z`, { bigTextBytes: 4096 }));
      }
      emb.store.recordBatch(calls);
      assert.ok((await emb.status()).stats.storageBytes > maxBytes, 'setup exceeds the budget');

      const deleted = (await emb.prune());
      assert.ok(deleted > 0, 'some traces were pruned');
      const stats = (await emb.status()).stats;
      assert.ok(stats.storageBytes <= maxBytes, `size ${stats.storageBytes} must be within budget ${maxBytes}`);
      assert.ok(stats.traces > 0 && stats.traces < 80, 'a subset survives (oldest gone, newest kept)');
      // The survivors are the newest — the oldest ids are gone.
      const oldest = emb.store.db.prepare("SELECT COUNT(*) AS n FROM traces WHERE id = 't00'").get() as { n: number };
      assert.equal(oldest.n, 0, 'the oldest trace was pruned first');
    } finally {
      await emb.close();
    }
  });

});
