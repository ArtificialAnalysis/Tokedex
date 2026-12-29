import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { SpanKind } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { cataloguePricing } from '../pricing/catalogue-prices.fixtures.js';
import { gatewayOtelSdkEnvConfigFromEnv } from './env.js';
import { createManagedOpenTelemetryRecorder } from './otel-sdk.js';
import type { OtelExportPayload } from './otel.js';

describe('OpenTelemetry SDK recorder', () => {
  it('exports tokedex calls through the OpenTelemetry SDK', async () => {
    const exporter = new InMemorySpanExporter();
    // A parallel HTTP-style capture drain on the SAME recorder/events lets us
    // assert the SDK span carries the SAME (tokedex-derived) span id the OTLP
    // payload form uses — i.e. the `tokedex` trace-id source correlates rather
    // than minting a fresh random span id (and parenting to a phantom).
    const otelBodies: OtelExportPayload[] = [];
    const recorder = createManagedOpenTelemetryRecorder({
      exporter,
      spanProcessor: 'simple',
      serverTextCapture: true,
      serviceName: 'tokedex-sdk-test',
      resourceAttributes: { 'project.name': 'sdk-demo' },
      now: () => new Date('2026-06-01T00:00:01.000Z'),
      otelDrains: [
        {
          export(payload) {
            otelBodies.push(payload);
          },
        },
      ],
    });
    const context = {
      endpoint: 'chat_completions' as const,
      agentName: 'fast',
      trajectoryId: 'traj_sdk',
      traceId: '0123456789abcdef0123456789abcdef',
      projectName: 'SDK project',
      traceEnabled: true,
      captureText: true,
      tags: ['sdk'],
      pricing: cataloguePricing('gpt-4o-mini', { input: '0.15', output: '0.6' }),
    };

    const sink = recorder.sinkFor(context);
    const observer = recorder.observerFor?.(context);
    // Real core firing order: the pre-submit OBSERVER fires before the sink's
    // onRequestStart.
    observer?.({
      requestId: 'req_sdk',
      providerName: 'openai',
      model: 'gpt-4o-mini',
      attempt: 0,
      routeIndex: 0,
      at: '2026-06-01T00:00:00.100Z',
      stage: 'pre-submit',
      request: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'captured sdk prompt' }] },
    });
    await sink?.onRequestStart?.({
      requestId: 'req_sdk',
      provider: 'openai',
      model: 'gpt-4o-mini',
      startedAt: '2026-06-01T00:00:00.000Z',
      requestSummary: { messageCount: 1, hasTools: false, hasImages: false, hasReasoning: false },
    });
    observer?.({
      requestId: 'req_sdk',
      providerName: 'openai',
      model: 'gpt-4o-mini',
      attempt: 0,
      routeIndex: 0,
      at: '2026-06-01T00:00:00.900Z',
      stage: 'completion',
      durationMs: 1000,
      response: {
        id: 'chatcmpl_sdk',
        provider: 'openai',
        model: 'gpt-4o-mini',
        text: 'captured sdk answer',
        assistant: { role: 'assistant', content: 'captured sdk answer', toolCalls: [] },
        toolCalls: [],
        finishReason: 'stop',
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      },
    });
    await sink?.onResponse?.({
      requestId: 'req_sdk',
      provider: 'openai',
      model: 'gpt-4o-mini',
      durationMs: 1000,
      finishReason: 'stop',
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    });
    await recorder.forceFlush();

    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 1);
    const span = spans[0]!;
    assert.equal(span.name, 'llm openai/gpt-4o-mini');
    assert.equal(span.kind, SpanKind.CLIENT);
    assert.equal(span.spanContext().traceId, '0123456789abcdef0123456789abcdef');
    // The exported span's OWN span id must be the tokedex-derived id (the same
    // id the OTLP payload form carries) — not a fresh random SDK id — and it must
    // be a real root span, not parented to a phantom of itself.
    const payloadSpan = otelBodies[0]?.resourceSpans[0]?.scopeSpans[0]?.spans[0];
    assert.ok(payloadSpan !== undefined);
    assert.equal(span.spanContext().spanId, payloadSpan.spanId);
    assert.equal(span.parentSpanContext?.spanId, undefined);
    assert.equal(span.attributes['gen_ai.provider.name'], 'openai');
    assert.equal(span.attributes['gen_ai.usage.input_tokens'], 100);
    assert.equal(span.attributes['gen_ai.usage.output_tokens'], 50);
    assert.equal(span.attributes['gen_ai.usage.total_tokens'], 150);
    assert.equal(span.attributes['gen_ai.system'], 'openai');
    assert.equal(span.attributes['openinference.span.kind'], undefined);
    assert.equal(span.attributes['llm.system'], undefined);
    assert.equal(span.attributes['tokedex.cost.usd'], 0.000045);
    assert.match(String(span.attributes['gen_ai.input.messages']), /captured sdk prompt/);
    assert.match(String(span.attributes['gen_ai.output.messages']), /captured sdk answer/);
    assert.deepEqual(
      span.events.map((event) => event.name),
      ['tokedex.pre-submit', 'tokedex.completion']
    );
    assert.equal(span.resource.attributes['service.name'], 'tokedex-sdk-test');
    assert.equal(span.resource.attributes['project.name'], 'sdk-demo');

    await recorder.shutdown();
  });

  it('exports providerless gateway outcomes as server spans', async () => {
    const exporter = new InMemorySpanExporter();
    const recorder = createManagedOpenTelemetryRecorder({ exporter, spanProcessor: 'simple' });
    await recorder.recordGatewayRequestOutcome?.(
      { endpoint: 'direct', traceEnabled: true, captureText: false },
      {
        kind: 'gateway_request_outcome', requestId: 'outcome-sdk-request', trajectoryId: 'outcome-sdk-trajectory',
        endpoint: 'direct', startedAt: '2026-06-01T00:00:00.000Z', endedAt: '2026-06-01T00:00:00.100Z',
        status: 404, code: 'not_found', type: 'compiled_gateway',
      }
    );
    await recorder.forceFlush();
    const span = exporter.getFinishedSpans()[0]!;
    assert.equal(span.kind, SpanKind.SERVER);
    assert.equal(span.attributes['tokedex.span.kind'], 'gateway_request_outcome');
    assert.equal(span.attributes['gen_ai.provider.name'], undefined);
    await recorder.shutdown();
  });


  it('adds the console ingest token only to SDK exports derived from the console URL', () => {
    const consoleConfig = gatewayOtelSdkEnvConfigFromEnv({
      TOKEDEX_OTEL_MODE: 'sdk',
      TOKEDEX_CONSOLE_URL: 'http://console.test',
      TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN: 'sdk-token',
    });
    assert.equal(consoleConfig.serviceName, 'tokedex-gateway');
    assert.equal(consoleConfig.otlpUrl, 'http://console.test/v1/traces');
    assert.equal(consoleConfig.otlpHeaders?.['x-tokedex-console-otlp-ingest-token'], 'sdk-token');

    const genericConfig = gatewayOtelSdkEnvConfigFromEnv({
      TOKEDEX_OTEL_MODE: 'sdk',
      TOKEDEX_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector.test/v1/traces',
      TOKEDEX_CONSOLE_URL: 'http://console.test',
      TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN: 'must-not-leak',
    });
    assert.equal(genericConfig.otlpUrl, 'http://collector.test/v1/traces');
    assert.equal(genericConfig.otlpHeaders?.['x-tokedex-console-otlp-ingest-token'], undefined);
  });
});
