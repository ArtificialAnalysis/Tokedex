import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { createTestCompiledApp, openAiChatModel, testProviderEnv } from '../compiled/test-gateway.fixtures.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import type { GatewayConfig } from '../config/types.js';
import { createObservabilityRecorder } from './observability-recorder.js';
import { createEmbeddedObservability, type EmbeddedObservability } from './store/index.js';
import { testEnv } from '../test-env.fixtures.js';

// Trace OBSERVATION is on by DEFAULT for ordinary traffic (no
// `x-tokedex-trace` header), so toolCalls / events / Timeline populate — WITHOUT
// turning on text capture. `x-tokedex-trace: false` opts a request out of recording
// ENTIRELY (no span either), and a global opt-out is a hard floor no client
// header can lift.

const ENV = testEnv({ OPENAI_API_KEY: 'sk-test' });
const installed = defaultTestAuthority();
const MODEL = openAiChatModel(installed);
const CONFIG: GatewayConfig = {

  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', ENV)},
};
const SECRET = 'AUTO_TRACE_SENTINEL_secret_text';

// An OpenAI chat completion whose assistant message EMITS two tool calls, and
// whose content carries a sentinel we can look for in the store.
function toolCallCompletion(): Response {
  return new Response(
    JSON.stringify({
      id: 'up',
      model: 'gpt-4o-mini',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: SECRET,
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"SF"}' } },
              { id: 'c2', type: 'function', function: { name: 'get_time', arguments: '{}' } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

const mockFetch: typeof fetch = async () => toolCallCompletion();

// `overrides` mirrors what the runtimes resolve: absent = a fresh gateway, which
// is now observability-ON.
function appWith(emb: EmbeddedObservability, overrides: { traceByDefault?: boolean; observabilityEnabled?: boolean } = {}) {
  // The embedded store's drain plugs into the recorder exactly as in production.
  const recorder = createObservabilityRecorder({ otelDrains: [emb.drain] });
  return createTestCompiledApp({ installed, config: CONFIG, env: { ...ENV, ...testProviderEnv(installed) }, fetchImpl: mockFetch, observability: recorder, ...overrides });
}

function post(headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { Authorization: 'Bearer master', 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: SECRET }] }),
  };
}

describe('F1: trace observation is on by default', () => {
  it('store on + NO header → toolCalls + events populate, and NO text is captured', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:', captureText: false });
    try {
      const app = appWith(emb, { traceByDefault: true });
      const res = await app.request('/v1/chat/completions', post());
      assert.equal(res.status, 200);
      emb.flush();

      const span = emb.store.db.prepare('SELECT tool_calls, request_json, response_json FROM spans').get() as Record<string, unknown>;
      assert.equal(span['tool_calls'], 2, 'emitted tool-call metric populated without a trace header');
      const events = (emb.store.db.prepare('SELECT COUNT(*) AS n FROM trace_events').get() as { n: number }).n;
      assert.ok(events > 0, 'timeline events recorded');
      // Observation ON, but text capture OFF: no raw text persisted anywhere.
      assert.equal(span['request_json'], null);
      assert.equal(span['response_json'], null);
      const dumpableFiles = emb.store.db.prepare('SELECT data_json FROM trace_events').all() as Array<{ data_json: string | null }>;
      assert.ok(dumpableFiles.every((e) => e.data_json === null), 'no captured event data with capture off');
    } finally {
      await emb.close();
    }
  });


  it('a FRESH gateway (no traceByDefault dep at all) observes by default', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:', captureText: false });
    try {
      const app = appWith(emb);
      const res = await app.request('/v1/chat/completions', post());
      assert.equal(res.status, 200);
      emb.flush();
      const events = (emb.store.db.prepare('SELECT COUNT(*) AS n FROM trace_events').get() as { n: number }).n;
      assert.ok(events > 0, 'default-ON: observed without any header or dep');
      const span = emb.store.db.prepare('SELECT tool_calls FROM spans').get() as { tool_calls: number };
      assert.equal(span.tool_calls, 2);
    } finally {
      await emb.close();
    }
  });

  it('an embedder opting out per-app (traceByDefault false) records nothing unless a header opts in', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:', captureText: false });
    try {
      // `traceByDefault: false` resolves an EXPLICIT `traceEnabled: false` for
      // every header-less request, which suppresses the
      // sink as well as the observer. So a per-app default of `false` now reads
      // as a per-app opt-OUT. (The library/direct lane is different by
      // construction: it never sets `traceEnabled` at all, so it keeps its
      // metadata-only span — see observability-recorder.test.ts.)
      const app = appWith(emb, { traceByDefault: false });
      const res = await app.request('/v1/chat/completions', post());
      assert.equal(res.status, 200);
      emb.flush();
      const events = (emb.store.db.prepare('SELECT COUNT(*) AS n FROM trace_events').get() as { n: number }).n;
      assert.equal(events, 0, 'no observer unless a header opts in');
      const spans = (emb.store.db.prepare('SELECT COUNT(*) AS n FROM spans').get() as { n: number }).n;
      assert.equal(spans, 0, 'and no span either — an explicit false is an opt-out');
    } finally {
      await emb.close();
    }
  });

  it('explicit `x-tokedex-trace: true` still opts a request IN when the per-app default is off', async () => {
    const emb = await createEmbeddedObservability({ path: ':memory:', captureText: false });
    try {
      const app = appWith(emb, { traceByDefault: false });
      const res = await app.request('/v1/chat/completions', post({ 'x-tokedex-trace': 'true' }));
      assert.equal(res.status, 200);
      emb.flush();
      const span = emb.store.db.prepare('SELECT tool_calls FROM spans').get() as { tool_calls: number };
      assert.equal(span.tool_calls, 2, 'header opt-in observes even without the app default');
    } finally {
      await emb.close();
    }
  });

});
