import { describe, test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { ConfigurationError } from '@tokedex/core';
import type { ErrorEvent, RequestStartEvent, ResponseEvent } from '@tokedex/core';

import type { TokedexTelemetryOptions } from './config.js';
import { tokedexTelemetry, flushTelemetry } from './sink.js';

// Driver tests: the imperative shell over a mock fetch + a fixed clock. No
// timers anywhere — flush happens on maxBatch or via flushTelemetry(t). The
// pure batching/sampling logic is covered separately in reducer.test.ts.

// ── Mock fetch that records calls ───────────────────────────────────────
interface RecordedCall {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Record<string, string>;
  readonly body: string;
}

function recordingFetch(): { fetch: typeof globalThis.fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, method: init?.method, headers: readHeaders(init?.headers), body: bodyText(init?.body) });
    return new Response('{"accepted":1}', { status: 202, headers: { 'Content-Type': 'application/json' } });
  };
  return { fetch, calls };
}

function readHeaders(h: HeadersInit | undefined): Record<string, string> {
  if (h === undefined) return {};
  if (h instanceof Headers) {
    const out: Record<string, string> = {};
    h.forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  if (Array.isArray(h)) {
    const out: Record<string, string> = {};
    for (const [k, v] of h) out[k] = v;
    return out;
  }
  return { ...h };
}

function bodyText(b: BodyInit | null | undefined): string {
  return typeof b === 'string' ? b : '';
}

const FIXED_NOW = '2026-01-02T03:04:05.000Z';

const reqStart: RequestStartEvent = {
  requestId: 'req_1',
  provider: 'openai',
  model: 'gpt-4o-mini',
  startedAt: '2026-01-01T00:00:00.000Z',
  requestSummary: { messageCount: 2, hasTools: false, hasImages: false, hasReasoning: false },
};

const resp: ResponseEvent = {
  requestId: 'req_1',
  provider: 'openai',
  model: 'gpt-4o-mini',
  durationMs: 100,
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  finishReason: 'stop',
};

describe('tokedexTelemetry driver', () => {
  test('flushTelemetry POSTs a batch with auth header, fixed sentAt, and schema-shaped envelope', async () => {
    const { fetch, calls } = recordingFetch();
    const t = tokedexTelemetry({
      collectorToken: 'synthetic-collector-token',
      endpoint: 'http://x/ingest',
      fetch,
      now: () => FIXED_NOW,
    });

    void t.sink.onRequestStart?.(reqStart);
    void t.sink.onResponse?.(resp);
    await flushTelemetry(t);

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    assert.equal(call.url, 'http://x/ingest');
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['Authorization'], 'Bearer synthetic-collector-token');

    const batch = JSON.parse(call.body);
    assert.equal(batch.schemaVersion, 1);
    assert.equal(batch.sdk.name, '@tokedex/telemetry');
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
    assert.equal(batch.sdk.version, manifest.version);
    assert.equal(batch.sentAt, FIXED_NOW, 'sentAt must come from the injected clock');
    assert.equal(batch.events.length, 2);
    assert.equal(batch.events[0].type, 'request_start');
    assert.equal(batch.events[0].requestSummary.messageCount, 2);
    assert.equal(batch.events[1].type, 'response');
    assert.equal(batch.events[1].usage.totalTokens, 15);
    assert.equal(batch.events[1].finishReason, 'stop');
  });


  test('a non-string collectorToken from a JavaScript caller sends no Authorization', async () => {
    for (const collectorToken of [null, 42]) {
      const { fetch, calls } = recordingFetch();
      const t = tokedexTelemetry({ collectorToken, endpoint: 'http://x', fetch } as unknown as TokedexTelemetryOptions);
      void t.sink.onRequestStart?.(reqStart);
      await flushTelemetry(t);
      assert.equal(calls.length, 1);
      const call = calls[0];
      assert.ok(call);
      assert.deepEqual(Object.keys(call.headers), ['Content-Type'], `collectorToken: ${collectorToken}`);
    }
  });

  test('reaching maxBatch triggers an automatic flush (no explicit call)', async () => {
    const { fetch, calls } = recordingFetch();
    const t = tokedexTelemetry({ endpoint: 'http://x', fetch, maxBatch: 2 });

    void t.sink.onRequestStart?.(reqStart);
    void t.sink.onResponse?.(resp); // second event hits maxBatch -> auto-flush
    // Auto-flush is fire-and-forget; let its microtask settle.
    await Promise.resolve();

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    assert.equal(JSON.parse(call.body).events.length, 2);
  });



  test('a failing POST never throws (fire-and-forget)', async () => {
    const failing: typeof globalThis.fetch = async () => {
      throw new Error('network down');
    };
    const t = tokedexTelemetry({ endpoint: 'http://x', fetch: failing });
    void t.sink.onRequestStart?.(reqStart);
    await assert.doesNotReject(flushTelemetry(t));
  });

  test('enabling telemetry without an endpoint throws before anything is sent', () => {
    const { fetch, calls } = recordingFetch();
    for (const options of [{ fetch }, { endpoint: '  ', fetch }]) {
      assert.throws(
        () => tokedexTelemetry(options as Parameters<typeof tokedexTelemetry>[0]),
        (error: unknown) =>
          error instanceof ConfigurationError &&
          error.data.subkind === 'InvalidConfig' &&
          /`endpoint` is required\. There is no default telemetry receiver/.test(error.message),
      );
    }
    assert.equal(calls.length, 0);
  });


  test('onError forwards error metadata only — no free-text message', async () => {
    const { fetch, calls } = recordingFetch();
    const t = tokedexTelemetry({ endpoint: 'http://x', fetch });

    const err: ErrorEvent = {
      requestId: 'req_2',
      provider: 'openai',
      model: 'gpt-4o-mini',
      data: {
        kind: 'Provider',
        subkind: 'RateLimit',
        provider: 'openai',
        model: 'gpt-4o-mini',
        statusCode: 429,
        message: 'rate limited: do-not-leak',
        retryAfterMs: 5000,
      },
    };
    void t.sink.onError?.(err);
    await flushTelemetry(t);

    const call = calls[0];
    assert.ok(call);
    const batch = JSON.parse(call.body);
    const ev = batch.events[0];
    assert.equal(ev.type, 'error');
    assert.equal(ev.error.kind, 'Provider');
    assert.equal(ev.error.subkind, 'RateLimit');
    assert.equal(ev.error.statusCode, 429);
    assert.equal(ev.error.retryAfterMs, 5000);
    assert.equal(ev.error.message, undefined);
    assert.ok(!call.body.includes('do-not-leak'), 'free-text error message must not be forwarded');
  });
});
