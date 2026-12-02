// One id per request, minted by the gateway: the stdout log line, the
// response's request-id headers, every spend settlement (`<requestId>:<seq>`)
// and the stored span all carry the same one, and a span with no trajectory
// of its own is filed under it.

import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { createInMemoryObservabilityStore, type StoredCall } from '@tokedex/ports';
import type { RequestLogEntry } from '../logging/logger.js';
import { createObservabilityRecorder, type GatewayObservability } from '../observability/observability-recorder.js';
import { createEmbeddedStoreDrain } from '../observability/store/drain.js';
import { ENV, USAGE, limitsHarness, type LimitsHarness } from './limits.fixtures.js';
import { NANO_USD_PER_USD } from '../access/contract/index.js';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { selectGroup, traits } from '../../../provider-configuration/src/catalogue-traits.fixtures.js';

const DOLLAR = '1000000';
const usd = (value: number) => Math.round(value * NANO_USD_PER_USD);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const encoder = new TextEncoder();

const GOOGLE_STREAM = `data: ${JSON.stringify({
  responseId: 'g1', modelVersion: 'upstream',
  candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hi there' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: USAGE.input, candidatesTokenCount: USAGE.output, totalTokenCount: USAGE.input + USAGE.output },
})}\n\n`;

async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

/** A harness that logs each request's line and stores its spans, flushed by hand. */
async function observedHarness(options: Parameters<typeof limitsHarness>[0] = {}): Promise<{
  readonly harness: LimitsHarness;
  readonly logs: readonly RequestLogEntry[];
  spans(): Promise<readonly StoredCall[]>;
}> {
  const logs: RequestLogEntry[] = [];
  const store = createInMemoryObservabilityStore();
  const drain = createEmbeddedStoreDrain(store, { masterCapture: false, flushIntervalMs: 3_600_000, warn: () => undefined });
  const observability: GatewayObservability = createObservabilityRecorder({ otelDrains: [drain.drain], warn: () => undefined });
  const harness = await limitsHarness({ ...options, observability, logger: (entry) => logs.push(entry) });
  return {
    harness,
    logs,
    spans: async () => {
      await settle();
      drain.flush();
      await drain.settled();
      return store.calls();
    },
  };
}

/** The id the response carries, the same under all three of its names. */
function requestIdOf(response: Response): string {
  const requestId = response.headers.get('x-tokedex-request-id') ?? '';
  assert.match(requestId, UUID);
  assert.deepEqual([response.headers.get('x-request-id'), response.headers.get('request-id')], [requestId, requestId]);
  return requestId;
}

describe('one request id per request', () => {
  const wire = 'google';

  for (const stream of [false, true]) {
    it(`ties the log line, the response, every settlement and the stored span together (stream=${stream})`, async () => {
      const { harness, logs, spans } = await observedHarness();
      await harness.price(DOLLAR);
      const { token } = await harness.key();
      if (stream) harness.upstream.answer = () => new Response(encoder.encode(GOOGLE_STREAM), { headers: { 'content-type': 'text/event-stream' } });
      const response = await harness.request(wire, token, { stream });
      assert.equal(response.status, 200, await response.clone().text());
      if (stream) assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/u);
      await response.arrayBuffer();
      const stored = await spans();
      const requestId = requestIdOf(response);

      assert.deepEqual(logs.map((entry) => [entry.id, entry.status]), [[requestId, 200]]);
      const settled = await harness.settlements();
      assert.deepEqual(settled.map((entry) => [entry.settlementId, entry.requestId, entry.costNanoUsd]), [[`${requestId}:1`, requestId, usd(USAGE.input + USAGE.output)]]);
      assert.deepEqual(stored.map((span) => [span.kind ?? 'provider_call', span.requestId, span.trajectoryId]), [['provider_call', requestId, requestId]], 'with no x-tokedex-trajectory-id the trace is the request\'s own');
    });
  }

  it('a client\'s trajectory id files the span under its key\'s session, and no inbound request id is adopted', async () => {
    const { harness, logs, spans } = await observedHarness();
    await harness.price(DOLLAR);
    const { token } = await harness.key();
    const response = await harness.request(wire, token, {}, {
      'x-tokedex-trajectory-id': 'trajectory-1', 'x-request-id': 'client-1', 'request-id': 'client-2', 'x-tokedex-request-id': 'client-3', 'x-client-request-id': 'client-4',
    });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    const stored = await spans();
    const requestId = requestIdOf(response);
    assert.deepEqual(logs.map((entry) => entry.id), [requestId]);
    assert.deepEqual((await harness.settlements()).map((entry) => entry.settlementId), [`${requestId}:1`]);
    assert.deepEqual(stored.map((span) => [span.requestId, span.sessionSource, span.clientTrajectoryId]), [[requestId, 'header', 'trajectory-1']]);
    assert.match(stored[0]!.trajectoryId, /^ses_/);
  });

  it('a limit refusal settles nothing, and its response, log line and stored outcome share one id', async () => {
    const { harness, logs, spans } = await observedHarness();
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: usd(1) });
    const served = await harness.request(wire, token);
    assert.equal(served.status, 200);
    await served.arrayBuffer();
    const refused = await harness.request(wire, token);
    assert.equal(refused.status, 402);
    await refused.arrayBuffer();
    const stored = await spans();
    const [servedId, refusedId] = [requestIdOf(served), requestIdOf(refused)];
    assert.notEqual(servedId, refusedId);

    assert.deepEqual(logs.map((entry) => [entry.id, entry.status]), [[servedId, 200], [refusedId, 402]]);
    assert.deepEqual((await harness.settlements()).map((entry) => entry.settlementId), [`${servedId}:1`], 'the refused request settles nothing');
    const outcome = stored.find((span) => span.kind === 'gateway_request_outcome');
    assert.deepEqual([outcome?.requestId, outcome?.trajectoryId], [refusedId, refusedId], 'the refusal row is the request\'s, and its own trace');
  });

  it('a failover settles each attempt under the one id, in attempt order', async () => {
    const catalogue = testCatalogue();
    const { group, deployments } = selectGroup(catalogue, traits.crossHost, traits.priced);
    const baseEnv = { ...ENV, ...Object.fromEntries(deployments.map((deployment, index) => [deployment.credentialResolverRef.reference, `fixture-host-key-${index}`])) };
    const { harness, logs, spans } = await observedHarness({ baseEnv });
    const { token } = await harness.key();
    harness.upstream.answer = (_url, call) => {
      if (call === 1) return Response.json({ error: { message: 'fixture unavailable' } }, { status: 503 });
      return Response.json({
        id: 'fixture-completion', object: 'chat.completion', created: 1, model: deployments[1]!.upstreamModelId,
        choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: USAGE.input, completion_tokens: USAGE.output, total_tokens: USAGE.input + USAGE.output },
      });
    };
    const response = await harness.request('chat', token, { model: group.publicModelId });
    assert.equal(response.status, 200, await response.clone().text());
    await response.arrayBuffer();
    await spans();
    const requestId = requestIdOf(response);
    assert.equal(harness.upstream.calls, 2);
    assert.deepEqual(logs.map((entry) => entry.id), [requestId]);
    const settled = await harness.settlements();
    assert.deepEqual(settled.map((entry) => [entry.settlementId, entry.requestId, entry.pricing]), [
      [`${requestId}:1`, requestId, 'none'],
      [`${requestId}:2`, requestId, 'priced'],
    ]);
  });
});
