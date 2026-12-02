import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createObservabilityRecorder } from './observability-recorder.js';
import type { OtelBatchRequestOutcome, OtelExportPayload } from './otel.js';

test('Batch metadata exports through OTLP without canonical usage, raw captures, or download completion claims', async () => {
  const payloads: OtelExportPayload[] = [];
  const recorder = createObservabilityRecorder({ otelDrains: [{ export(payload, inference) {
    assert.equal(inference, undefined);
    payloads.push(payload);
  } }] });
  const outcome: OtelBatchRequestOutcome = {
    kind: 'batch_request_outcome', requestId: 'request', trajectoryId: 'trajectory', operation: 'results',
    startedAt: '2026-01-01T00:00:00.000Z', responseStartedAt: '2026-01-01T00:00:01.000Z',
    status: 200, cancelled: false, model: 'fixture-model', provider: 'fixture-provider', deploymentId: 'fixture-deployment',
  };
  await recorder.recordBatchRequestOutcome?.({ endpoint: 'direct', traceEnabled: true, captureText: true }, outcome);
  const span = payloads[0]?.resourceSpans[0]?.scopeSpans[0]?.spans[0];
  assert.ok(span);
  assert.equal(span.name, 'tokedex.batch.results');
  assert.equal(span.status.code, 1);
  const encoded = JSON.stringify(span.attributes);
  assert.match(encoded, /response_started/u);
  assert.match(encoded, /batch_request_outcome/u);
  assert.doesNotMatch(encoded, /tokens|cost|originalRequest|originalResponse/u);
  await recorder.recordBatchRequestOutcome?.({ endpoint: 'direct', traceEnabled: false }, outcome);
  assert.equal(payloads.length, 1);
});
