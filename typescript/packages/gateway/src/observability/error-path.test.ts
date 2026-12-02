import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { createRouter, chat } from '@tokedex/core';
import { openAiCompatible } from '@tokedex/openai-compatible';
import { createObservabilityRecorder } from './observability-recorder.js';
import { createEmbeddedObservability } from './store/index.js';

// F2-a: the REAL provider-error path. A synthetic ingest fixture gave a false
// green because the thrown ProviderError never had `error.code`/`error.type` on
// it. This drives the retained direct SDK/core request against a stub upstream that returns
// a 429 with a structured OpenAI-shaped error body, and asserts the structured
// signal is persisted while the freeform message stays redacted with capture off.

const SECRET = 'ERROR_PATH_SENTINEL_leak_me_not';
// 429 with structured code/type AND a sentinel-bearing freeform message.
function rateLimited(): Response {
  return new Response(
    JSON.stringify({ error: { code: 'rate_limit_exceeded', type: 'rate_limit_error', message: `slow down: ${SECRET}` } }),
    { status: 429, headers: { 'Content-Type': 'application/json' } }
  );
}

const mockFetch: typeof fetch = async (input) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.includes('artificialanalysis.ai')) return new Response('{}', { status: 200 });
  return rateLimited();
};

async function recordDirectError(recorder: ReturnType<typeof createObservabilityRecorder>, captureText: boolean): Promise<void> {
  const context = { endpoint: 'direct' as const, traceEnabled: true, captureText };
  const sink = recorder.sinkFor(context);
  const observer = recorder.observerFor?.(context);
  const router = createRouter({
    routes: [{ provider: openAiCompatible({ baseUrl: 'https://provider.invalid', fetch: mockFetch }), model: 'test-model' }],
    sinks: sink === undefined ? [] : [sink],
    observers: observer === undefined ? [] : [observer],
    retries: { maxAttempts: 1 },
  });
  await assert.rejects(chat(router, 'hi'));
}

describe('direct SDK structured provider errors reach the shared recorder', () => {
  it('persists error_code/error_type/http_status from a live 429; message redacted with capture off', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:', captureText: false });
    try {
      const recorder = createObservabilityRecorder({ otelDrains: [emb.drain] });
      await recordDirectError(recorder, false);
      emb.flush();

      const span = emb.store.db
        .prepare('SELECT status, error_http_status, error_code, error_type, error_retryable, error_message FROM spans')
        .get() as Record<string, unknown>;
      assert.equal(span['status'], 'error');
      assert.equal(span['error_http_status'], 429);
      assert.equal(span['error_code'], 'rate_limit_exceeded', 'upstream structured code propagated end-to-end');
      assert.equal(span['error_type'], 'rate_limit_error', 'upstream structured type propagated end-to-end');
      assert.equal(span['error_retryable'], 1);
      assert.equal(span['error_message'], null, 'freeform message redacted with capture off');
    } finally {
      await emb.close();
    }
  });

  it('captures the freeform error message only when the server switch is ON', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:', captureText: true });
    try {
      const recorder = createObservabilityRecorder({ otelDrains: [emb.drain], serverTextCapture: true });
      await recordDirectError(recorder, true);
      emb.flush();
      const span = emb.store.db.prepare('SELECT error_code, error_message FROM spans').get() as Record<string, unknown>;
      assert.equal(span['error_code'], 'rate_limit_exceeded', 'structured code unaffected by capture');
      assert.ok(String(span['error_message']).includes(SECRET), 'freeform message present under capture');
    } finally {
      await emb.close();
    }
  });
});
