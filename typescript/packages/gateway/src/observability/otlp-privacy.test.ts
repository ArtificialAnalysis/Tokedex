import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { chat, createRouter, type LifecycleEvent } from '@tokedex/core';
import { openAiCompatible } from '@tokedex/openai-compatible';
import { createObservabilityRecorder } from './observability-recorder.js';
import { createOtelHttpDrain, type OtelExportPayload } from './otel.js';

// What an external OTLP drain may receive. Prompt and response text, and an
// upstream error's prose, go out only when the server switch AND the request's
// `x-tokedex-trace-text` are both on, as the public docs promise; a collector that
// stops answering never holds requests or memory.

const PROMPT = 'OTLP_PROMPT_SENTINEL';
const UPSTREAM = 'OTLP_UPSTREAM_SENTINEL';

function capturing(): { readonly bodies: OtelExportPayload[]; readonly drain: { export(payload: OtelExportPayload): void } } {
  const bodies: OtelExportPayload[] = [];
  return { bodies, drain: { export: (payload) => void bodies.push(payload) } };
}

async function recordPrompt(recorder: ReturnType<typeof createObservabilityRecorder>): Promise<void> {
  const context = { endpoint: 'direct' as const, traceEnabled: true, captureText: true };
  const sink = recorder.sinkFor(context);
  const event: LifecycleEvent = {
    requestId: 'req_text',
    providerName: 'openai',
    model: 'gpt-4o-mini',
    attempt: 0,
    routeIndex: 0,
    at: '2026-06-01T00:00:00.000Z',
    stage: 'pre-submit',
    request: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: PROMPT }] },
  };
  recorder.observerFor?.(context)?.(event);
  await sink?.onRequestStart?.({
    requestId: 'req_text',
    provider: 'openai',
    model: 'gpt-4o-mini',
    startedAt: '2026-06-01T00:00:00.000Z',
    requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false },
  });
  await sink?.onResponse?.({ requestId: 'req_text', provider: 'openai', model: 'gpt-4o-mini', durationMs: 5, finishReason: 'stop' });
}

const rateLimited: typeof fetch = async () =>
  new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded', type: 'rate_limit_error', message: `slow down: ${UPSTREAM}` } }), {
    status: 429,
    headers: { 'Content-Type': 'application/json' },
  });

async function recordUpstreamError(recorder: ReturnType<typeof createObservabilityRecorder>): Promise<void> {
  const context = { endpoint: 'direct' as const, traceEnabled: true, captureText: true };
  const sink = recorder.sinkFor(context);
  const observer = recorder.observerFor?.(context);
  const router = createRouter({
    routes: [{ provider: openAiCompatible({ baseUrl: 'https://provider.invalid', fetch: rateLimited }), model: 'test-model' }],
    sinks: sink === undefined ? [] : [sink],
    observers: observer === undefined ? [] : [observer],
    retries: { maxAttempts: 1 },
  });
  await assert.rejects(chat(router, 'hi'));
}

function attributes(payload: OtelExportPayload): Record<string, unknown> {
  const span = payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
  return Object.fromEntries(span.attributes.map((attribute) => [attribute.key, attribute.value.stringValue ?? attribute.value.boolValue]));
}

describe('OTLP export carries text only with the server switch and the request opt-in', () => {
  it('leaves a prompt out when only the request opted in', async () => {
    const { bodies, drain } = capturing();
    await recordPrompt(createObservabilityRecorder({ otelDrains: [drain] }));
    assert.equal(bodies.length, 1);
    assert.equal(JSON.stringify(bodies).includes(PROMPT), false);
    assert.equal(attributes(bodies[0]!)['tokedex.capture_text'], false);
  });

  it('exports the prompt when the server switch is on too', async () => {
    const { bodies, drain } = capturing();
    await recordPrompt(createObservabilityRecorder({ otelDrains: [drain], serverTextCapture: true }));
    assert.equal(JSON.stringify(bodies).includes(PROMPT), true);
    assert.equal(attributes(bodies[0]!)['tokedex.capture_text'], true);
  });


  it("exports an upstream error's code and type, never its prose, without capture", async () => {
    const { bodies, drain } = capturing();
    await recordUpstreamError(createObservabilityRecorder({ otelDrains: [drain] }));
    const json = JSON.stringify(bodies);
    assert.equal(json.includes(UPSTREAM), false, 'no upstream message or body in the span, its status or its events');
    const attrs = attributes(bodies[0]!);
    assert.equal(attrs['error.type'], 'rate_limit_exceeded');
    assert.equal(attrs['error.message'], undefined);
    assert.equal(bodies[0]!.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.status.message, 'rate_limit_exceeded');
  });

});

describe('an OTLP HTTP drain is bounded', () => {
  const payload = { resourceSpans: [] } as unknown as OtelExportPayload;
  // A collector that accepts the connection and never answers.
  const hung: typeof fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    });


  it('cancels an accepted export\'s body, so a collector that stalls it holds nothing open', async () => {
    let cancelled = false;
    const stalled: typeof fetch = async () => new Response(new ReadableStream({ cancel: () => { cancelled = true; } }), { status: 200 });
    const drain = createOtelHttpDrain({ url: 'https://collector.invalid/v1/traces', fetchImpl: stalled });
    await drain.export(payload, undefined as never);
    assert.equal(cancelled, true);
  });

  it('drops spans past its in-flight limit and reports the drops at most once a minute', async () => {
    let clock = 0;
    const drain = createOtelHttpDrain({ url: 'https://collector.invalid/v1/traces', fetchImpl: hung, timeoutMs: 60_000, maxInFlight: 1, now: () => clock });
    const first = Promise.resolve(drain.export(payload, undefined as never)).catch(() => undefined);
    await assert.rejects(Promise.resolve(drain.export(payload, undefined as never)), /1 exports in flight; dropped 1 span$/);
    // Within the minute a drop is silent.
    await drain.export(payload, undefined as never);
    clock = 60_000;
    await assert.rejects(Promise.resolve(drain.export(payload, undefined as never)), /dropped 2 spans$/);
    void first;
  });
});
