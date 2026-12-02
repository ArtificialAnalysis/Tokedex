import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';
import { resetInstallFingerprintKeyForTests } from '../fingerprint-key.js';
import {
  createObservabilityRecorder,
  createObservabilityRecorderFromEnv,
  fingerprintSecret,
  type ObservabilityPricing,
  type ObservabilityRequestContext,
} from './observability-recorder.js';
import { catalogueOf, cataloguePricing, PRICED_AT } from '../pricing/catalogue-prices.fixtures.js';
import { compilePriceCard } from '@tokedex/provider-configuration/pricing';
import { createPricer } from '../pricing/pricer.js';
import type { BilledAttempt, PriceKey } from '../pricing/types.js';
import { resolveRequestTrace } from './request-context.js';
import {
  createArizeOtelDrain,
  createBraintrustOtelDrain,
  createDatadogOtelDrain,
  createGalileoOtelDrain,
  createHoneycombOtelDrain,
  createLangfuseOtelDrain,
  createLangSmithOtelDrain,
  createNewRelicOtelDrain,
  createOtelBroadcastHeaders,
  createOtelTraceMetadata,
  createOtelHttpDrain,
  createSignozOtelDrain,
  createWeaveOtelDrain,
  type OtelExportPayload,
} from './otel.js';



// The request-surface golden: what each `x-tokedex-trace` outcome records.
type RequestOptOutVector = {
  readonly header: string;
  readonly headerAlias: string;
  readonly textHeader: string;
  readonly truthy: ReadonlyArray<string>;
  readonly falsy: ReadonlyArray<string>;
  readonly cases: ReadonlyArray<{
    readonly name: string;
    readonly globalEnabled: boolean;
    readonly traceByDefault: boolean;
    readonly headers: Readonly<Record<string, string>>;
    readonly serverTextCapture?: boolean;
    readonly expected: {
      readonly traceEnabled: boolean;
      readonly recordSpan: boolean;
      readonly recordTimeline: boolean;
      readonly captureText: boolean;
    };
  }>;
};

// Vectors root: the committed tree by default, overridable via
// `TOKEDEX_CONFORMANCE_VECTORS` — the same env seam the Python loader honors
// (`VECTORS_ROOT_ENV` in `conformance/vectors.py`). It exists so a NEGATIVE test
// ("prove this guard actually fires") can point at a mutated COPY in a tempdir.
// Never mutate the real golden to test a guard: it is generator-owned and
// untracked on a feature branch, so a crash mid-test leaves it corrupt with
// nothing in git to restore from — and other packages' suites read it too.
function vectorUrl(relative: string): URL {
  const override = process.env.TOKEDEX_CONFORMANCE_VECTORS;
  return override !== undefined && override !== ''
    ? new URL(`file://${override.replace(/\/$/, '')}/${relative}`)
    : new URL(`../../../../../conformance/vectors/${relative}`, import.meta.url);
}

const REQUEST_OPT_OUT_VECTOR_URL = vectorUrl('observability/request-opt-out.json');

describe('observability recorder', () => {
  it('exports token usage, cache buckets, tags, key fingerprint, and estimated cost as OTLP', async () => {
    const otelBodies: OtelExportPayload[] = [];
    const recorder = createObservabilityRecorder({
      now: () => new Date('2026-06-01T00:00:01.000Z'),
      otelDrains: [
        {
          export(payload) {
            otelBodies.push(payload);
          },
        },
      ],
    });

    const sink = recorder.sinkFor({
      endpoint: 'chat_completions',
      agentName: 'fast',
      trajectoryId: 'traj_1',
      projectId: 'proj_eval',
      projectName: 'Eval project',
      tags: ['eval', 'billing'],
      keyHash: 'key_1234567890abcdef',
      keyLabel: 'virtual key abcdef',
      pricing: cataloguePricing('gpt-4o-mini', { input: '0.15', output: '0.6', cachedInput: '0.075' }),
    });

    await sink?.onRequestStart?.({
      requestId: 'req_1',
      provider: 'openai',
      model: 'gpt-4o-mini',
      startedAt: '2026-06-01T00:00:00.000Z',
      routeTags: ['prod'],
      requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false },
    });
    await sink?.onResponse?.({
      requestId: 'req_1',
      provider: 'openai',
      model: 'gpt-4o-mini',
      durationMs: 1000,
      finishReason: 'stop',
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        cachedInputTokens: 20,
        cacheCreationInputTokens: 10,
      },
    });

    assert.equal(otelBodies.length, 1);
    const attrs = attrMap(spanAt(payloadAt(otelBodies)).attributes);
    assert.deepEqual(arrayAttr(attrs['tokedex.tags']), ['prod', 'eval', 'billing']);
    assert.equal(attrs['tokedex.key.label']?.stringValue, 'virtual key abcdef');
    assert.equal(attrs['tokedex.project.id']?.stringValue, 'proj_eval');
    assert.equal(attrs['tokedex.project.name']?.stringValue, 'Eval project');
    assert.equal(attrs['gen_ai.usage.cache_read.input_tokens']?.intValue, '20');
    assert.equal(attrs['gen_ai.usage.cache_creation.input_tokens']?.intValue, '10');
    assert.equal(attrs['gen_ai.system']?.stringValue, 'openai');
    assert.equal(attrs['gen_ai.usage.total_tokens']?.intValue, '150');
    assert.equal(attrs['gen_ai.usage.cached_input_tokens'], undefined);
    assert.equal(attrs['gen_ai.usage.cache_creation_input_tokens'], undefined);
    assert.equal(attrs['openinference.span.kind'], undefined);
    assert.equal(attrs['llm.system'], undefined);
    assert.equal(attrs['tokedex.usage.cached_input_tokens']?.intValue, '20');
    assert.equal(attrs['tokedex.usage.cache_creation_input_tokens']?.intValue, '10');
    assert.equal(attrs['tokedex.cost.usd']?.doubleValue, 0.0000435);
  });





  it('omits captured OTLP input and output payloads when text capture is disabled', async () => {
    const otelBodies: OtelExportPayload[] = [];
    const recorder = createObservabilityRecorder({
      now: () => new Date('2026-06-01T00:00:01.000Z'),
      otelDrains: [
        {
          export(payload) {
            otelBodies.push(payload);
          },
        },
      ],
    });
    const context = { endpoint: 'direct' as const, traceEnabled: true, captureText: false };
    const sink = recorder.sinkFor(context);
    const observer = recorder.observerFor?.(context);
    // Pre-submit observer fires before onRequestStart (real core order).
    observer?.({
      requestId: 'req_private',
      providerName: 'openai',
      model: 'gpt-4o-mini',
      attempt: 0,
      routeIndex: 0,
      at: '2026-06-01T00:00:00.100Z',
      stage: 'pre-submit',
      request: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'do not export this' }] },
    });
    await sink?.onRequestStart?.({
      requestId: 'req_private',
      provider: 'openai',
      model: 'gpt-4o-mini',
      startedAt: '2026-06-01T00:00:00.000Z',
      requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false },
    });
    await sink?.onResponse?.({
      requestId: 'req_private',
      provider: 'openai',
      model: 'gpt-4o-mini',
      durationMs: 1000,
      finishReason: 'stop',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });

    const privatePayload = payloadAt(otelBodies);
    const span = spanAt(privatePayload);
    const attrs = attrMap(span.attributes);
    assert.equal(attrs['gen_ai.input.messages'], undefined);
    assert.equal(attrs['gen_ai.output.messages'], undefined);
    assert.equal(attrs['tokedex.capture_text']?.boolValue, false);
    assert.equal(JSON.stringify(privatePayload).includes('do not export this'), false);
  });

  it('builds provider-compatible OTLP drains and upstream broadcast metadata', async () => {
    const posts: Array<{ readonly url: string; readonly headers: HeadersInit | undefined; readonly body: string }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      posts.push({ url: String(url), headers: init?.headers, body: String(init?.body) });
      return new Response('{}', { status: 200 });
    };
    const payload: OtelExportPayload = { resourceSpans: [] };
    await createBraintrustOtelDrain({ apiKey: 'bt_test', projectName: 'Demo project', fetchImpl }).export(payload);
    await createArizeOtelDrain({ apiKey: 'arize_test', spaceId: 'space_test', projectName: 'Demo project', fetchImpl }).export(payload);
    await createLangSmithOtelDrain({ apiKey: 'ls_test', projectName: 'Demo project', fetchImpl }).export(payload);
    await createLangfuseOtelDrain({ publicKey: 'pk_test', secretKey: 'sk_test', fetchImpl }).export(payload);
    await createWeaveOtelDrain({ apiKey: 'wandb_test', entity: 'acme', project: 'demo', fetchImpl }).export(payload);
    await createGalileoOtelDrain({ apiKey: 'galileo_test', projectName: 'Demo project', logStream: 'default', fetchImpl }).export(payload);
    await createDatadogOtelDrain({ apiKey: 'dd_test', site: 'datadoghq.eu', fetchImpl }).export(payload);
    await createHoneycombOtelDrain({ apiKey: 'hny_test', dataset: 'llm-traces', region: 'eu', fetchImpl }).export(payload);
    await createNewRelicOtelDrain({ licenseKey: 'nr_test', region: 'eu', fetchImpl }).export(payload);

    assert.equal(posts[0]?.url, 'https://api.braintrust.dev/otel/v1/traces');
    assert.equal((posts[0]?.headers as Record<string, string>)['Authorization'], 'Bearer bt_test');
    assert.equal((posts[0]?.headers as Record<string, string>)['x-bt-parent'], 'project_name:Demo project');
    assert.equal(posts[1]?.url, 'https://otlp.arize.com/v1/traces');
    assert.equal((posts[1]?.headers as Record<string, string>)['api_key'], 'arize_test');
    assert.equal((posts[1]?.headers as Record<string, string>)['space_id'], 'space_test');
    assert.equal(posts[2]?.url, 'https://api.smith.langchain.com/otel/v1/traces');
    assert.equal((posts[2]?.headers as Record<string, string>)['x-api-key'], 'ls_test');
    assert.equal((posts[2]?.headers as Record<string, string>)['Langsmith-Project'], 'Demo project');
    assert.equal(posts[3]?.url, 'https://cloud.langfuse.com/api/public/otel/v1/traces');
    assert.equal((posts[3]?.headers as Record<string, string>)['Authorization'], 'Basic cGtfdGVzdDpza190ZXN0');
    assert.equal((posts[3]?.headers as Record<string, string>)['x-langfuse-ingestion-version'], '4');
    assert.equal(posts[4]?.url, 'https://trace.wandb.ai/otel/v1/traces');
    assert.equal((posts[4]?.headers as Record<string, string>)['wandb-api-key'], 'wandb_test');
    assert.equal((posts[4]?.headers as Record<string, string>)['project_id'], 'acme/demo');
    assert.equal(posts[5]?.url, 'https://api.galileo.ai/otel/traces');
    assert.equal((posts[5]?.headers as Record<string, string>)['Galileo-API-Key'], 'galileo_test');
    assert.equal((posts[5]?.headers as Record<string, string>)['project'], 'Demo project');
    assert.equal((posts[5]?.headers as Record<string, string>)['logstream'], 'default');
    assert.equal(posts[6]?.url, 'https://otlp.datadoghq.eu/v1/traces');
    assert.equal((posts[6]?.headers as Record<string, string>)['dd-api-key'], 'dd_test');
    assert.equal((posts[6]?.headers as Record<string, string>)['dd-otlp-source'], 'llmobs');
    assert.equal(posts[7]?.url, 'https://api.eu1.honeycomb.io/v1/traces');
    assert.equal((posts[7]?.headers as Record<string, string>)['x-honeycomb-team'], 'hny_test');
    assert.equal((posts[7]?.headers as Record<string, string>)['x-honeycomb-dataset'], 'llm-traces');
    assert.equal(posts[8]?.url, 'https://otlp.eu01.nr-data.net/v1/traces');
    assert.equal((posts[8]?.headers as Record<string, string>)['api-key'], 'nr_test');

    const broadcastOptions = {
      apiKey: 'fixture-key',
      headerPrefix: 'X-Synthetic',
      collectorEndpoint: 'https://collector.example/v1/traces',
      referer: 'https://tokedex.local',
      title: 'tokedex',
    };
    const broadcastHeaders = {
      'HTTP-Referer': 'https://tokedex.local',
      Authorization: 'Bearer fixture-key',
      'X-Title': 'tokedex',
      'X-Synthetic-Provider': 'opentelemetry',
      'X-Synthetic-Endpoint': 'https://collector.example/v1/traces',
    };
    assert.deepEqual(createOtelBroadcastHeaders(broadcastOptions), broadcastHeaders);
    assert.deepEqual(
      createOtelBroadcastHeaders({
        ...broadcastOptions,
        collectorAuthorization: 'Basic abc',
      }),
      {
        ...broadcastHeaders,
        'X-Synthetic-Authorization': 'Basic abc',
      }
    );
    assert.deepEqual(createOtelTraceMetadata({ traceId: 'trace_1', generationName: 'demo' }), {
      metadata: { trace_id: 'trace_1', generation_name: 'demo' },
    });
    assert.deepEqual(createOtelTraceMetadata({}), {});
  });

  it('builds the local console OTLP drain from TOKEDEX_CONSOLE_URL', async () => {
    const originalFetch = globalThis.fetch;
    const posts: Array<{ readonly url: string; readonly body: string; readonly headers: HeadersInit | undefined }> = [];
    globalThis.fetch = (async (url, init) => {
      posts.push({ url: String(url), body: String(init?.body), headers: init?.headers });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    try {
      const recorder = createObservabilityRecorderFromEnv({
        TOKEDEX_CONSOLE_URL: 'http://console.test',
        TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN: 'console-token',
      });
      const sink = recorder?.sinkFor({ endpoint: 'direct' });
      await sink?.onRequestStart?.({
        requestId: 'req_env',
        provider: 'openai',
        model: 'gpt-4o-mini',
        startedAt: '2026-06-01T00:00:00.000Z',
        requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false },
      });
      await sink?.onResponse?.({
        requestId: 'req_env',
        provider: 'openai',
        model: 'gpt-4o-mini',
        durationMs: 1000,
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      });

      assert.equal(posts.length, 1);
      assert.equal(posts[0]?.url, 'http://console.test/v1/traces');
      assert.equal((posts[0]?.headers as Record<string, string>)['x-tokedex-console-otlp-ingest-token'], 'console-token');
      const payload = JSON.parse(posts[0]!.body) as OtelExportPayload;
      assert.equal(attrMap(resourceAttributesAt(payload))['service.name']?.stringValue, 'tokedex-gateway');
      assert.equal(spanAt(payload).name, 'llm openai/gpt-4o-mini');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });




  it('treats a non-2xx OTLP response as a delivery failure', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response('forbidden: invalid api key', { status: 403, statusText: 'Forbidden' });
    const drain = createOtelHttpDrain({ name: 'braintrust', url: 'https://otlp.example/v1/traces', fetchImpl });
    await assert.rejects(
      async () => {
        await drain.export({ resourceSpans: [] });
      },
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /403/);
        assert.match(err.message, /invalid api key/);
        return true;
      }
    );
  });


  it('builds SigNoz Cloud and self-hosted drains without capturing text', async () => {
    const posts: Array<{ readonly url: string; readonly headers: HeadersInit | undefined; readonly body: string }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      posts.push({ url: String(url), headers: init?.headers, body: String(init?.body ?? '') });
      return new Response('{}', { status: 200 });
    };

    const cloud = createSignozOtelDrain({ ingestionKey: ' cloud-key ', region: 'eu', fetchImpl });
    const selfHosted = createSignozOtelDrain({ url: 'http://signoz-collector:4318/v1/traces', fetchImpl });
    await cloud.export({ resourceSpans: [] });
    await selfHosted.export({ resourceSpans: [] });

    assert.deepEqual(posts.map((post) => post.url), [
      'https://ingest.eu.signoz.cloud:443/v1/traces',
      'http://signoz-collector:4318/v1/traces',
    ]);
    assert.equal((posts[0]?.headers as Record<string, string>)['signoz-ingestion-key'], 'cloud-key');
    assert.equal((posts[1]?.headers as Record<string, string>)['signoz-ingestion-key'], undefined);
    assert.equal(posts[0]?.body.includes('input.messages'), false);
    assert.throws(
      () => createSignozOtelDrain({ fetchImpl }),
      /requires ingestionKey.*or url/,
    );
  });

  it('strips captured content from SigNoz exports while preserving span metadata', async () => {
    const sentinel = 'SIGNOZ_CONTENT_SENTINEL';
    const posts: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      posts.push(String(init?.body ?? ''));
      return new Response('{}', { status: 200 });
    };
    const drain = createSignozOtelDrain({
      url: 'http://signoz-collector:4318/v1/traces',
      resourceAttributes: { 'deployment.environment': 'test' },
      fetchImpl,
    });
    const payload: OtelExportPayload = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'deployment.environment', value: { stringValue: 'test' } },
            ],
          },
          scopeSpans: [
            {
              scope: { name: '@tokedex/gateway', version: '1' },
              spans: [
                {
                  traceId: '0123456789abcdef0123456789abcdef',
                  spanId: '0123456789abcdef',
                  name: 'llm openai/gpt-4o-mini',
                  kind: 3,
                  startTimeUnixNano: '1',
                  endTimeUnixNano: '2',
                  attributes: [
                    { key: 'gen_ai.input.messages', value: { stringValue: sentinel } },
                    { key: 'gen_ai.output.messages', value: { stringValue: sentinel } },
                    { key: 'error.message', value: { stringValue: sentinel } },
                    { key: 'tokedex.capture_text', value: { boolValue: true } },
                  ],
                  events: [
                    {
                      name: 'tokedex.pre-submit',
                      timeUnixNano: '1',
                      attributes: [
                        { key: 'tokedex.event.data_json', value: { stringValue: sentinel } },
                        { key: 'tokedex.event.stage', value: { stringValue: 'pre-submit' } },
                      ],
                    },
                  ],
                  status: { code: 2, message: sentinel },
                },
              ],
            },
          ],
        },
      ],
    };

    await drain.export(payload);

    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.includes(sentinel), false);
    const exported = JSON.parse(posts[0]!) as OtelExportPayload;
    const span = spanAt(exported);
    const attributes = attrMap(span.attributes);
    assert.equal(attributes['gen_ai.input.messages'], undefined);
    assert.equal(attributes['gen_ai.output.messages'], undefined);
    assert.equal(attributes['error.message'], undefined);
    assert.equal(attributes['tokedex.capture_text']?.boolValue, true);
    assert.equal(span.events[0]?.attributes[0]?.key, 'tokedex.event.stage');
    assert.equal(span.status.message, undefined);
    assert.equal(exported.resourceSpans[0]?.resource.attributes[0]?.key, 'deployment.environment');
    assert.match(JSON.stringify(payload), new RegExp(sentinel));
  });

  it('swallows a non-2xx OTLP delivery failure but warns so the drop is not silent', async () => {
    const warnings: Array<{ readonly message: string; readonly error: unknown }> = [];
    const fetchImpl: typeof fetch = async () =>
      new Response('forbidden: invalid api key', { status: 403, statusText: 'Forbidden' });
    const recorder = createObservabilityRecorder({
      now: () => new Date('2026-06-01T00:00:01.000Z'),
      warn: (message, error) => warnings.push({ message, error }),
      // A real HTTP drain whose endpoint returns 403 — exercises the full path:
      // non-2xx → drain.export throws → recorder catch → warn.
      otelDrains: [createOtelHttpDrain({ name: 'braintrust', url: 'https://otlp.example/v1/traces', fetchImpl })],
    });
    const sink = recorder.sinkFor({ endpoint: 'direct' });
    await sink?.onRequestStart?.({
      requestId: 'req_swallow',
      provider: 'openai',
      model: 'gpt-4o-mini',
      startedAt: '2026-06-01T00:00:00.000Z',
      requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false },
    });
    // Must not reject even though the drain throws.
    await sink?.onResponse?.({
      requestId: 'req_swallow',
      provider: 'openai',
      model: 'gpt-4o-mini',
      durationMs: 1000,
      finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });

    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!.message, /braintrust/);
    assert.match(warnings[0]!.message, /span dropped/);
    assert.ok(warnings[0]!.error instanceof Error);
    assert.match((warnings[0]!.error as Error).message, /403/);
  });

  it('exports the usage a failed call reported with its error', async () => {
    const otelBodies: OtelExportPayload[] = [];
    const recorder = createObservabilityRecorder({ otelDrains: [{ export(payload) { otelBodies.push(payload); } }] });
    const sink = recorder.sinkFor({ endpoint: 'responses', trajectoryId: 'traj_failed_usage' });
    await sink?.onRequestStart?.({
      requestId: 'req_failed_usage',
      provider: 'openai',
      model: 'gpt-4o-mini',
      startedAt: '2026-06-01T00:00:00.000Z',
      requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false },
    });
    await sink?.onError?.({
      requestId: 'req_failed_usage',
      provider: 'openai',
      model: 'gpt-4o-mini',
      data: { kind: 'Provider', subkind: 'ServerError', provider: 'openai', model: 'gpt-4o-mini', message: 'upstream gave up' },
      usage: { inputTokens: 40, outputTokens: 7, totalTokens: 47 },
    });

    const attrs = attrMap(spanAt(payloadAt(otelBodies)).attributes);
    assert.ok(attrs['error.type']?.stringValue, 'still exported as an error');
    assert.equal(attrs['gen_ai.usage.input_tokens']?.intValue, '40');
    assert.equal(attrs['gen_ai.usage.output_tokens']?.intValue, '7');
  });

  it('emits distinct span ids for retried attempts that share one request id', async () => {
    const otelBodies: OtelExportPayload[] = [];
    const recorder = createObservabilityRecorder({
      now: () => new Date('2026-06-01T00:00:05.000Z'),
      otelDrains: [
        {
          export(payload) {
            otelBodies.push(payload);
          },
        },
      ],
    });
    const sink = recorder.sinkFor({ endpoint: 'chat_completions', trajectoryId: 'traj_retry' });

    // Attempt 0 — the core reuses ONE requestId across retry attempts but mints
    // a fresh startedAt per route iteration; a span is exported per attempt.
    await sink?.onRequestStart?.({
      requestId: 'req_retry',
      provider: 'openai',
      model: 'gpt-4o-mini',
      startedAt: '2026-06-01T00:00:00.000Z',
      requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false },
    });
    await sink?.onError?.({
      requestId: 'req_retry',
      provider: 'openai',
      model: 'gpt-4o-mini',
      data: { kind: 'Provider', subkind: 'ServerError', provider: 'openai', model: 'gpt-4o-mini', statusCode: 503, message: 'overloaded' },
    });

    // Attempt 1 — same requestId, fresh startedAt, succeeds.
    await sink?.onRequestStart?.({
      requestId: 'req_retry',
      provider: 'openai',
      model: 'gpt-4o-mini',
      startedAt: '2026-06-01T00:00:01.000Z',
      requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false },
    });
    await sink?.onResponse?.({
      requestId: 'req_retry',
      provider: 'openai',
      model: 'gpt-4o-mini',
      durationMs: 1000,
      finishReason: 'stop',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });

    assert.equal(otelBodies.length, 2);
    const first = spanAt(payloadAt(otelBodies, 0));
    const second = spanAt(payloadAt(otelBodies, 1));
    // Same trace (shared trajectory), but a distinct span per attempt so the two
    // attempts don't collide on one span id.
    assert.equal(first.traceId, second.traceId);
    assert.notEqual(first.spanId, second.spanId);
  });

  it('fingerprints secrets without returning the original key', async () => {
    // Pin the install key so the assertion runs off a known salt (and
    // the suite never writes the developer's real `~/.tokedex`). Derivation
    // itself is covered in `../fingerprint-key.test.ts`.
    process.env.TOKEDEX_FINGERPRINT_KEY = 'observability-recorder-test-key';
    resetInstallFingerprintKeyForTests();
    try {
      const fp = await fingerprintSecret('sk-secret-value');
      assert.match(fp, /^key_[a-f0-9]{16}$/);
      assert.equal(fp.includes('secret'), false);
      // Never the unsalted digest — that is offline-verifiable against a candidate key.
      const unsalted = createHash('sha256').update('sk-secret-value').digest('hex').slice(0, 16);
      assert.notEqual(fp, `key_${unsalted}`);
    } finally {
      delete process.env.TOKEDEX_FINGERPRINT_KEY;
      resetInstallFingerprintKeyForTests();
    }
  });
});

describe('usage attribution in exported spans', () => {

  async function exported(context: ObservabilityRequestContext): Promise<Record<string, any>> {
    const bodies: OtelExportPayload[] = [];
    const recorder = createObservabilityRecorder({ now: () => new Date('2026-06-01T00:00:01.000Z'), otelDrains: [{ export: (payload) => void bodies.push(payload) }] });
    const sink = recorder.sinkFor(context);
    await sink?.onRequestStart?.({
      requestId: 'req_attr', provider: 'openai', model: 'gpt-4o-mini', startedAt: '2026-06-01T00:00:00.000Z',
      requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false },
    });
    await sink?.onResponse?.({ requestId: 'req_attr', provider: 'openai', model: 'gpt-4o-mini', durationMs: 5, finishReason: 'stop' });
    return attrMap(spanAt(payloadAt(bodies)).attributes);
  }

  it('exports the attribution the request context carries, and leaves out an owner the key has none of', async () => {
    const attrs = await exported({ endpoint: 'chat_completions', keyLabel: '01J9ZX0000000000000000KEYA', attribution: { keyId: '01J9ZX0000000000000000KEYA', workspaceId: 'ws_01J9ZX0000000000000000WS01', principalKind: 'none' } });
    assert.equal(attrs['tokedex.key.id']?.stringValue, '01J9ZX0000000000000000KEYA');
    assert.equal(attrs['tokedex.user.id'], undefined);
    assert.equal(attrs['tokedex.workspace.id']?.stringValue, 'ws_01J9ZX0000000000000000WS01');
    assert.equal(attrs['tokedex.principal.kind']?.stringValue, 'none');
    assert.equal(attrs['tokedex.key.hash'], undefined, 'no fingerprint beside the key id');
  });

});

// An EXPLICIT per-request opt-out means opt out of recording entirely —
// no span either. The gate is on an explicit `false`, not on "not true", so the
// library/direct lane (which never sets `traceEnabled`) is untouched.
describe('per-request opt-out gates the sink, not just the observer', () => {
  const recorder = createObservabilityRecorder({ otelDrains: [] });

  it('traceEnabled false → no sink AND no observer (nothing is recorded)', () => {
    const context: ObservabilityRequestContext = { endpoint: 'chat_completions', traceEnabled: false };
    assert.equal(recorder.sinkFor(context), undefined, 'no metadata span for an opted-out request');
    assert.equal(recorder.observerFor?.(context), undefined);
  });

  it('traceEnabled undefined → a sink but no observer (SDK-lane regression guard)', () => {
    const context: ObservabilityRequestContext = { endpoint: 'direct' };
    assert.notEqual(recorder.sinkFor(context), undefined, 'the direct/library lane keeps metadata-only recording');
    assert.equal(recorder.observerFor?.(context), undefined, 'observation still needs an explicit opt-in');
  });

});

// The shared cross-language golden for the request surface. `traceEnabled` is
// resolved by the gateway (see app.ts / default-on.test.ts); here we prove the
// recorder's two gates produce the golden's `recordSpan` / `recordTimeline`.
describe('observability/request-opt-out.json conformance vectors', () => {
  const vectors = JSON.parse(readFileSync(REQUEST_OPT_OUT_VECTOR_URL, 'utf8')) as RequestOptOutVector;
  const recorder = createObservabilityRecorder({ otelDrains: [] });


  for (const testCase of vectors.cases) {
    it(`case ${testCase.name}`, () => {
      // Replay the case's REQUEST INPUTS through the real resolution — never the
      // golden's own `expected.traceEnabled`, which would be circular: the
      // committed vector was computed by this very code at export time, so only
      // a replay can catch a resolver regression against a stale golden.
      const decision = resolveRequestTrace(
        {
          trace: testCase.headers['x-tokedex-trace'],
          traceEnabled: testCase.headers['x-tokedex-trace-enabled'],
          traceText: testCase.headers['x-tokedex-trace-text'],
        },
        testCase.traceByDefault,
        testCase.globalEnabled
      );
      assert.equal(decision.traceEnabled, testCase.expected.traceEnabled, `${testCase.name}: traceEnabled`);
      // Global OFF suppresses the recorder wholesale in the gateway, exactly as
      // the per-request opt-out suppresses its sink/observer.
      const context: ObservabilityRequestContext = {
        endpoint: 'chat_completions',
        traceEnabled: decision.traceEnabled,
      };
      const recordSpan = testCase.globalEnabled && recorder.sinkFor(context) !== undefined;
      const recordTimeline = testCase.globalEnabled && recorder.observerFor?.(context) !== undefined;
      assert.equal(recordSpan, testCase.expected.recordSpan, `${testCase.name}: recordSpan`);
      assert.equal(recordTimeline, testCase.expected.recordTimeline, `${testCase.name}: recordTimeline`);
      const captureText = recordSpan && decision.captureText && testCase.serverTextCapture === true;
      assert.equal(captureText, testCase.expected.captureText, `${testCase.name}: captureText`);
    });
  }


  it('every declared token drives the header resolver', () => {
    // The golden's truthy/falsy arrays are a contract, not decoration:
    // each token must actually flip the
    // resolver through both header spellings and the two-state text header.
    for (const token of vectors.truthy) {
      for (const spelling of ['trace', 'traceEnabled'] as const) {
        const headers = { trace: undefined, traceEnabled: undefined, traceText: undefined, [spelling]: token };
        assert.equal(
          resolveRequestTrace(headers, false, true).traceEnabled,
          true,
          `truthy token ${token} must opt in via ${spelling}`
        );
      }
      const viaText = resolveRequestTrace({ trace: undefined, traceEnabled: undefined, traceText: token }, true, true);
      assert.equal(viaText.captureText, true, `truthy token ${token} must arm text capture`);
    }
    for (const token of vectors.falsy) {
      for (const spelling of ['trace', 'traceEnabled'] as const) {
        const headers = { trace: undefined, traceEnabled: undefined, traceText: undefined, [spelling]: token };
        assert.equal(
          resolveRequestTrace(headers, true, true).traceEnabled,
          false,
          `falsy token ${token} must opt out via ${spelling}`
        );
      }
      // The text header is two-state: a falsy token is simply not truthy.
      const viaText = resolveRequestTrace({ trace: undefined, traceEnabled: undefined, traceText: token }, true, true);
      assert.equal(viaText.captureText, false, `falsy token ${token} must not arm text capture`);
    }
  });
});

function spanAt(body: OtelExportPayload): Record<string, any> {
  const resource = body.resourceSpans[0];
  assert.ok(resource !== undefined);
  const scope = resource.scopeSpans[0];
  assert.ok(scope !== undefined);
  const span = scope.spans[0];
  assert.ok(span !== undefined);
  return span as Record<string, any>;
}

function payloadAt(bodies: ReadonlyArray<OtelExportPayload>, index = 0): OtelExportPayload {
  const body = bodies[index];
  assert.ok(body !== undefined);
  return body;
}

function resourceAttributesAt(body: OtelExportPayload): ReadonlyArray<Record<string, any>> {
  const resource = body.resourceSpans[0];
  assert.ok(resource !== undefined);
  return resource.resource.attributes as ReadonlyArray<Record<string, any>>;
}

function attrMap(attributes: ReadonlyArray<Record<string, any>>): Record<string, any> {
  return Object.fromEntries(attributes.map((attribute) => [attribute.key, attribute.value]));
}

function arrayAttr(value: any): ReadonlyArray<string | number | boolean> {
  const values = value?.arrayValue?.values;
  assert.ok(Array.isArray(values));
  return values.map((item) => item.stringValue ?? item.intValue ?? item.doubleValue ?? item.boolValue);
}


describe('span cost', () => {
  const usage = { inputTokens: 100, outputTokens: 50, totalTokens: 150, cachedInputTokens: 20, cacheCreationInputTokens: 10 };
  const start = { requestId: 'r', provider: 'openai', model: 'gpt', startedAt: '2026-06-01T00:00:00.000Z', requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false } };
  const spanCost = async (pricing: ObservabilityPricing | undefined, providerCostUsd?: number) => {
    const bodies: OtelExportPayload[] = [];
    const recorder = createObservabilityRecorder({ otelDrains: [{ name: 'test', export: (payload) => { bodies.push(payload); } }] });
    const context = { endpoint: 'chat_completions' as const, traceEnabled: true, ...(pricing === undefined ? {} : { pricing }) };
    const sink = recorder.sinkFor(context);
    const observer = recorder.observerFor?.(context);
    await sink?.onRequestStart?.(start);
    if (providerCostUsd !== undefined) {
      observer?.({
        requestId: 'r', providerName: 'synthetic', model: 'gpt', attempt: 0, routeIndex: 0, at: '2026-06-01T00:00:00.500Z', stage: 'completion', durationMs: 1,
        response: {
          id: 'r', provider: 'synthetic', model: 'gpt', text: 'ok', assistant: { role: 'assistant', content: 'ok', toolCalls: [] }, toolCalls: [], finishReason: 'stop',
          usage, providerMetadata: { synthetic: { cost: providerCostUsd } },
        },
      });
    }
    await sink?.onResponse?.({ requestId: 'r', provider: 'openai', model: 'gpt', durationMs: 1, finishReason: 'stop', usage });
    const attributes = attrMap(spanAt(payloadAt(bodies)).attributes);
    return { cost: attributes['tokedex.cost.usd']?.doubleValue, unpriced: attributes['tokedex.cost.unpriced_models']?.arrayValue?.values.map((value: { readonly stringValue?: string }) => value.stringValue) };
  };





  it('prices every billed attempt\'s unattributed cache writes at the request\'s TTL, and the hosted calls on the last attempt, as the ledger does', async () => {
    const pricer = createPricer({ catalogue: catalogueOf([
      { providerApiId: 'openai-chat', upstreamModelId: 'gpt', prices: { input: 1, output: 1, cacheWrite: 2, cacheWriteLong: 4, toolCalls: { web_search: '0.01' } } },
      { providerApiId: 'openai-chat', upstreamModelId: 'gpt-dear', prices: { input: 3, output: 3, cacheWrite: 6, cacheWriteLong: 12, toolCalls: { web_search: '0.05' } } },
    ]) });
    const attempt = (model: string): BilledAttempt => ({ model, usage: { inputTokens: 10, cacheCreationInputTokens: 4, outputTokens: 10 } });
    const pricing = (ttl: number | undefined): ObservabilityPricing => ({
      pricer, settledAt: () => PRICED_AT, key: () => ({ provider: 'openai', providerApiId: 'openai-chat', model: 'gpt' }),
      billedAttempts: () => [attempt('gpt'), attempt('gpt-dear')], hostedCalls: () => ({ web_search: 2 }), cacheTtlSeconds: () => ttl,
    });
    // Each attempt: 6 uncached in, 4 written, 10 out. Two searches at the last attempt's $0.05.
    assert.deepEqual(await spanCost(pricing(3600)), { cost: ((6 + 4 * 4 + 10 + 6 * 3 + 4 * 12 + 10 * 3) * 1_000 + 100_000_000) / 1e9, unpriced: undefined });
    assert.deepEqual(await spanCost(pricing(undefined)), { cost: ((6 + 4 * 2 + 10 + 6 * 3 + 4 * 6 + 10 * 3) * 1_000 + 100_000_000) / 1e9, unpriced: undefined });
  });

  it('prices the call from what it was dispatched on: at that deployment\'s own price for the model it serves, and at no deployment\'s for another', async () => {
    // A million tokens cost $7 in and $13 out on the deployment; the catalogue lists $2 and $8 for its model and $1 and $3 for the other.
    const own = { input: '7', output: '13' };
    const pricer = createPricer({
      deploymentPrices: new Map([['dep-near', { input: own, card: compilePriceCard(own), source: 'deployment' as const, version: 'deployment:test' }]]),
      catalogue: catalogueOf([
        { providerApiId: 'openai-chat', upstreamModelId: 'gpt', prices: { input: 2, output: 8 } },
        { providerApiId: 'openai-chat', upstreamModelId: 'gpt-other', prices: { input: 1, output: 3 } },
      ]),
    });
    const dispatched: PriceKey = { provider: 'openai', providerApiId: 'openai-chat', model: 'gpt', deploymentId: 'dep-near' };
    const served = (model: string, dispatchedKey?: PriceKey): ObservabilityPricing => ({
      pricer, settledAt: () => PRICED_AT, key: () => ({ provider: 'openai', providerApiId: 'openai-chat', model }),
      ...(dispatchedKey === undefined ? {} : { dispatchedKey: () => dispatchedKey }),
    });
    assert.deepEqual(await spanCost(served('gpt', dispatched)), { cost: (100 * 7 + 50 * 13) / 1_000_000, unpriced: undefined });
    assert.deepEqual(await spanCost(served('gpt-other', dispatched)), { cost: (100 * 1 + 50 * 3) / 1_000_000, unpriced: undefined });
    assert.deepEqual(await spanCost(served('gpt')), { cost: (100 * 2 + 50 * 8) / 1_000_000, unpriced: undefined }, 'by its own key when nothing says what it was dispatched on');
  });

  it('records no cost without pricing, and never the cost a provider reports', async () => {
    assert.deepEqual(await spanCost(undefined), { cost: undefined, unpriced: undefined });
    assert.deepEqual(await spanCost(undefined, 0.25), { cost: undefined, unpriced: undefined });
    assert.deepEqual(await spanCost(cataloguePricing('gpt', { input: '2', output: '8' }), 0.25), { cost: (100 * 2 + 50 * 8) / 1_000_000, unpriced: undefined });
  });
});
