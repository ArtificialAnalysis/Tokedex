// End-to-end: a FRESH gateway records inference telemetry out of the
// box. No `traceByDefault`, no `observabilityEnabled`, no `x-tokedex-trace` header —
// just a recorder and a store, exactly what the runtimes hand `createCompiledGatewayApp`.
//
// The other half of this test is the non-regression: turning observation on by
// default must not widen CONTENT storage by one byte. Text capture still needs
// the server switch AND the per-request `x-tokedex-trace-text` header, so every text
// column stays NULL here and the request/response sentinels appear nowhere in
// the database.

import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { createTestCompiledApp, openAiChatModel, testProviderEnv } from '../compiled/test-gateway.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import type { GatewayConfig } from '../config/types.js';
import { createObservabilityRecorder } from './observability-recorder.js';
import { createEmbeddedObservability, type EmbeddedObservability } from './store/index.js';
import { testEnv } from '../test-env.fixtures.js';

const ENV = testEnv({ OPENAI_API_KEY: 'sk-test' });
const installed = defaultTestAuthority();
const MODEL = openAiChatModel(installed);
const CONFIG: GatewayConfig = {

  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV)},
};
const PROMPT_SENTINEL = 'DEFAULT_ON_PROMPT_SENTINEL_do_not_store';
const REPLY_SENTINEL = 'DEFAULT_ON_REPLY_SENTINEL_do_not_store';

function completion(): Response {
  return new Response(
    JSON.stringify({
      id: 'up',
      model: 'gpt-4o-mini',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: REPLY_SENTINEL,
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"SF"}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

const mockFetch: typeof fetch = async () => completion();

// A FRESH deps object: nothing about observability is configured beyond handing
// the app a recorder, which is what the runtimes do.
function freshApp(emb: EmbeddedObservability) {
  return createTestCompiledApp({ installed,
    config: CONFIG,
    env: { ...ENV, ...testProviderEnv(installed) },
    fetchImpl: mockFetch,
    observability: createObservabilityRecorder({ otelDrains: [emb.drain] }),
  });
}

function post(headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { Authorization: 'Bearer master', 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: PROMPT_SENTINEL }] }),
  };
}

// Every column that could hold captured text, across all three tables.
function textColumns(emb: EmbeddedObservability): {
  spans: ReadonlyArray<Record<string, unknown>>;
  events: ReadonlyArray<Record<string, unknown>>;
} {
  return {
    spans: emb.store.db.prepare('SELECT request_json, response_json, error_message FROM spans').all() as Array<
      Record<string, unknown>
    >,
    events: emb.store.db.prepare('SELECT data_json FROM trace_events').all() as Array<Record<string, unknown>>,
  };
}

describe('a fresh gateway observes by default', () => {
  it('records a span, timeline events, and the emitted-tool-call metric with no configuration at all', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:', captureText: false });
    try {
      const res = await freshApp(emb).request('/v1/chat/completions', post());
      assert.equal(res.status, 200);
      emb.flush();

      const span = emb.store.db
        .prepare('SELECT status, endpoint, tool_calls, input_tokens, output_tokens, total_tokens FROM spans')
        .get() as Record<string, unknown>;
      assert.ok(span !== undefined, 'the metadata span is persisted');
      assert.equal(span['status'], 'ok');
      assert.equal(span['endpoint'], 'chat_completions');
      assert.equal(span['tool_calls'], 1, 'the observer-derived tool-call metric populated');
      assert.equal(span['input_tokens'], 11);
      assert.equal(span['output_tokens'], 7);
      assert.equal(span['total_tokens'], 18);

      const events = (emb.store.db.prepare('SELECT COUNT(*) AS n FROM trace_events').get() as { n: number }).n;
      assert.ok(events > 0, 'the Timeline populates for ordinary traffic');

      const traces = (emb.store.db.prepare('SELECT COUNT(*) AS n FROM traces').get() as { n: number }).n;
      assert.equal(traces, 1, 'and the trace row the read API lists');
    } finally {
      await emb.close();
    }
  });

  it('stores NO text: request/response/event payload columns are all NULL', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:', captureText: false });
    try {
      const res = await freshApp(emb).request('/v1/chat/completions', post());
      assert.equal(res.status, 200);
      emb.flush();

      const { spans, events } = textColumns(emb);
      assert.equal(spans.length, 1);
      for (const row of spans) {
        assert.equal(row['request_json'], null);
        assert.equal(row['response_json'], null);
        assert.equal(row['error_message'], null);
      }
      assert.ok(events.length > 0, 'events exist — they are just text-free');
      assert.ok(
        events.every((row) => row['data_json'] === null),
        'no captured event data with the server switch off'
      );
    } finally {
      await emb.close();
    }
  });

  it('the prompt/response sentinels appear NOWHERE in the database', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:', captureText: false });
    try {
      const res = await freshApp(emb).request('/v1/chat/completions', post());
      assert.equal(res.status, 200);
      emb.flush();

      // Dump every text-typed cell of every row and scan it, so a future column
      // that starts carrying content trips this test rather than shipping.
      const dump = JSON.stringify([
        emb.store.db.prepare('SELECT * FROM traces').all(),
        emb.store.db.prepare('SELECT * FROM spans').all(),
        emb.store.db.prepare('SELECT * FROM trace_events').all(),
      ]);
      assert.equal(dump.includes(PROMPT_SENTINEL), false, 'the prompt is not persisted');
      assert.equal(dump.includes(REPLY_SENTINEL), false, 'the completion is not persisted');
    } finally {
      await emb.close();
    }
  });

});
