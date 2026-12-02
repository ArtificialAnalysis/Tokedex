import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { RouterLifecycleEvent, Sink } from '@tokedex/core';
import type { CanonicalResponse } from '@tokedex/core/ir';
import type { SpendSettlement } from '@tokedex/ports';
import { compilePriceCard, type PriceCardInput } from '@tokedex/provider-configuration/pricing';
import { createCompiledRequestObservation, type CompiledRequestObservation } from './observability.js';
import { createRequestMeter } from '../limits/meter.js';
import type { MeterPlan } from '../limits/port.js';
import { createObservabilityRecorder, type ObservabilityPricing } from '../observability/observability-recorder.js';
import type { OtelCallExport } from '../observability/otel.js';
import { toStoredCall } from '../observability/store/ingest.js';
import { createSettlementClock } from '../pricing/price-usage.js';
import type { Pricer, ResolvedPrice } from '../pricing/types.js';

const base = { requestId: 'req_1', providerName: 'openai', model: 'gpt-x', protocol: 'responses', attempt: 0, routeIndex: 0 } as const;

function event(stage: string, extra: Record<string, unknown> = {}): RouterLifecycleEvent {
  return { ...base, at: '2026-06-01T00:00:00.000Z', stage, ...extra } as unknown as RouterLifecycleEvent;
}

const preSubmit = event('pre-submit', { request: { model: 'gpt-x', input: [] } });
const canonicalPreSubmit = event('pre-submit', { protocol: 'responses', request: { model: 'gpt-x', input: [] } });

function response(status: CanonicalResponse['status'], extra: Partial<CanonicalResponse> = {}): CanonicalResponse {
  return { id: 'resp_1', object: 'response', provider: 'openai', model: 'gpt-x', createdAt: 0, status, output: [], ...extra };
}

function recording() {
  const calls: string[] = [];
  const errors: unknown[] = [];
  const usages: unknown[] = [];
  const sink: Sink = {
    onResponse: () => void calls.push('response'),
    onError: (value) => {
      calls.push('error');
      errors.push(value.data);
      usages.push(value.usage);
    },
    onStreamEnd: () => void calls.push('stream-end'),
  };
  const traced: string[] = [];
  return { calls, errors, usages, sink, traced, trace: (value: RouterLifecycleEvent) => void traced.push(value.stage) };
}

describe('compiled request observation', () => {

  it('keeps the usage a response reported before its provider marked it failed', () => {
    const { calls, usages, sink, trace } = recording();
    const observation = createCompiledRequestObservation([sink], trace);
    observation.observer(preSubmit);
    observation.completeResponse(response('failed', { usage: { inputTokens: 40, outputTokens: 7, totalTokens: 47, inputTokensDetails: { cachedTokens: 30 } } }));
    assert.deepEqual(calls, ['error']);
    assert.deepEqual(usages, [{ inputTokens: 40, outputTokens: 7, totalTokens: 47, cachedInputTokens: 30 }]);
  });



  it('stops passing events to the trace observer after the terminal, while sinks still hear the stream end', () => {
    const { calls, sink, traced, trace } = recording();
    const observation = createCompiledRequestObservation([sink], trace);
    observation.observer(preSubmit);
    observation.observer(event('stream-start'));
    observation.completeResponse(response('completed'));
    // Core's trailing events arrive after the response.completed packet.
    observation.observer(event('stream-end'));
    observation.observer(event('completion', { result: {} }));
    // The one completion the trace holds is the terminal's own.
    assert.deepEqual(traced, ['pre-submit', 'stream-start', 'completion']);
    assert.deepEqual(calls, ['response', 'stream-end']);
    // A failover's next attempt is observed again.
    observation.observer(preSubmit);
    assert.deepEqual(traced, ['pre-submit', 'stream-start', 'completion', 'pre-submit']);
  });

  it('passes a retry and the next attempt\'s route to the trace observer after an attempt fails', () => {
    const { traced, trace } = recording();
    const observation = createCompiledRequestObservation([], trace);
    observation.observer(preSubmit);
    observation.observer(event('error', { error: { kind: 'Provider', subkind: 'RateLimit' }, durationMs: 5 }));
    observation.observer(event('retry-attempt', { error: {}, backoffMs: 0 }));
    observation.observer(event('route-select', { route: { provider: { name: 'other' }, model: 'm' } }));
    observation.observer(preSubmit);
    assert.deepEqual(traced, ['pre-submit', 'error', 'retry-attempt', 'route-select', 'pre-submit']);
  });

  it('records a streamed response\'s tool calls and, under capture, the response, as a buffered one is recorded', async () => {
    for (const captureText of [false, true]) {
      const exported: OtelCallExport[] = [];
      const recorder = createObservabilityRecorder({ serverTextCapture: true, otelDrains: [{ export: (_payload, call) => void (call !== undefined && 'start' in call ? exported.push(call) : undefined) }] });
      const context = { endpoint: 'responses' as const, trajectoryId: 'traj_stream_tools', traceEnabled: true, captureText };
      const observation = createCompiledRequestObservation([recorder.sinkFor(context)!], recorder.observerFor!(context));
      const lookup = { type: 'function_call', id: 'fc_1', status: 'completed', callId: 'call_1', callIdSource: 'provider', name: 'qa_lookup', arguments: '{}' } as const;
      observation.observer(canonicalPreSubmit);
      observation.observer(event('stream-start', { protocol: 'responses' }));
      observation.completeResponse(response('completed', { output: [lookup] as never, usage: { inputTokens: 17, outputTokens: 3, totalTokens: 20 } }));
      // Core's stream end and completion arrive after the terminal packet.
      observation.observer(event('stream-end', { protocol: 'responses' }));
      observation.observer(event('completion', { protocol: 'responses', result: { responses: [], coordinates: [] }, durationMs: 1 }));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(exported.length, 1, `capture ${captureText}`);
      const stored = toStoredCall(exported[0]!, { masterCapture: true });
      assert.deepEqual([stored.toolCalls, stored.toolCallNames], [1, ['qa_lookup']], `capture ${captureText}`);
      assert.equal(stored.responseJson === null, !captureText, `capture ${captureText}`);
    }
  });
});

describe('compiled request observation: a span costs what the ledger charges', () => {
  const BOUNDARY = Date.UTC(2026, 9, 1);
  const ENDED = BOUNDARY + 60_000;
  const iso = (ms: number): string => new Date(ms).toISOString();
  const resolved = (source: ResolvedPrice['source'], version: string, input: PriceCardInput): ResolvedPrice => ({ input, card: compilePriceCard(input), source, version });
  const usage = { inputTokens: 100, outputTokens: 10, totalTokens: 110 };
  const lark = { providerName: 'acme', model: 'lark-2' };
  const sent = (at: number) => event('pre-submit', { ...lark, at: iso(at), request: { model: 'lark-2', input: [] } });
  const result = { responses: [response('completed', { provider: 'acme', model: 'lark-2', usage })], coordinates: [] };

  /**
   * The spend meter and the span recorder over one request as the gateway
   * composes them: each lifecycle event goes to both, and both settle after
   * the boundary, at `ENDED`.
   */
  function metered(pricer: Pricer, pricing: Omit<ObservabilityPricing, 'pricer' | 'settledAt'> = {}, plan?: MeterPlan, now = () => ENDED, observationEnabled = true) {
    const settlementClock = createSettlementClock(now);
    const settled: SpendSettlement[] = [];
    const meter = createRequestMeter({
      requestId: 'req_1', admittedAt: BOUNDARY - 10_000, scopes: [{ kind: 'org', id: 'org_default' }], pricer, settle: (entry) => settled.push(entry),
      now: () => ENDED, inputEstimate: () => 10, outputBound: () => 5, warn: () => undefined,
    });
    const exported: OtelCallExport[] = [];
    const recorder = createObservabilityRecorder({ now: () => new Date(ENDED), otelDrains: [{ export: (_payload, call) => void (call !== undefined && 'start' in call ? exported.push(call) : undefined) }] });
    const holder: { observation?: CompiledRequestObservation } = {};
    const context = { endpoint: 'responses' as const, traceEnabled: true, pricing: { pricer, settledAt: () => holder.observation?.settledAt(), ...pricing } };
    const observation = createCompiledRequestObservation([recorder.sinkFor(context)!], recorder.observerFor!(context), settlementClock);
    holder.observation = observation;
    const charge = meter.observer({ ...plan, settlementClock });
    return {
      settled,
      observation,
      finish: () => meter.finish(),
      endedAt: () => exported.map((call) => call.terminal.endedAt),
      observe(...events: readonly RouterLifecycleEvent[]) {
        for (const each of events) {
          charge(each);
          if (observationEnabled) observation.observer(each);
        }
      },
      /** The cost on each span that ended with one, in nano-USD. */
      async spanCosts(): Promise<readonly number[]> {
        await new Promise((resolve) => setImmediate(resolve));
        return exported.flatMap((call) => {
          const costUsd = (call.terminal as { readonly costUsd?: number }).costUsd;
          return costUsd === undefined ? [] : [Math.round(costUsd * 1_000_000_000)];
        });
      },
    };
  }

  // A token costs 2,000 nano in and 5,000 out before the boundary, 3,000 in and 11,000 out from it on.
  const dated: Pricer = {
    prices: (_key, facts) => [facts.at < BOUNDARY ? resolved('catalogue', 'catalogue:before', { input: '2', output: '5' }) : resolved('catalogue', 'catalogue:after', { input: '3', output: '11' })],
  };

  for (const status of ['completed', 'incomplete', 'failed'] as const) for (const trailing of ['completion', 'error', 'cancel'] as const) {
    it(`holds the ${status} stream terminal instant across trailing ${trailing}, regardless of observation`, async () => {
      for (const enabled of [true, false]) {
        let now = BOUNDARY - 1;
        const request = metered(dated, {}, undefined, () => now, enabled);
        const terminal = response(status, { provider: 'acme', model: 'lark-2', usage });
        request.observe(sent(BOUNDARY - 10), event('stream-start'));
        request.observe(event('chunk', { event: { event: { type: `response.${status}`, response: terminal } } }));
        if (enabled) request.observation.completeResponse(terminal);
        now = ENDED;
        if (trailing === 'completion') request.observe(event('completion', { result: { responses: [terminal], coordinates: [] }, durationMs: 60_001 }));
        else if (trailing === 'error') request.observe(event('error', { error: { kind: 'Network', subkind: 'Abort', message: 'after terminal' }, durationMs: 60_001 }));
        else if (enabled) request.observation.cancel();
        request.finish();
        // 100 × 2,000 + 10 × 5,000 at the terminal, not 410,000 at trailing completion.
        assert.deepEqual(request.settled.map((entry) => [entry.costNanoUsd, entry.priceVersion, entry.settledAt]), [[250_000, 'catalogue:before', BOUNDARY - 1]], `observation ${enabled}`);
        assert.deepEqual(await request.spanCosts(), enabled ? [250_000] : []);
        assert.deepEqual(request.endedAt(), enabled ? [iso(BOUNDARY - 1)] : []);
      }
    });
  }


  it('does not settle on a usage-bearing nonterminal response', async () => {
    for (const enabled of [true, false]) {
      let now = BOUNDARY - 1;
      const request = metered(dated, {}, undefined, () => now, enabled);
      request.observe(sent(now), event('stream-start'), event('chunk', { event: { event: { type: 'response.in_progress', response: response('in_progress', { usage }) } } }));
      now = ENDED;
      request.observe(event('completion', { result, durationMs: 60_001 }));
      if (enabled) request.observation.complete(result as never);
      assert.deepEqual(request.settled.map((entry) => [entry.costNanoUsd, entry.priceVersion, entry.settledAt]), [[410_000, 'catalogue:after', ENDED]]);
      assert.deepEqual(await request.spanCosts(), enabled ? [410_000] : []);
    }
  });

  for (const observationFirst of [false, true]) {
    it(`captures once when ${observationFirst ? 'observation' : 'meter'} settles first`, async () => {
      let reads = 0;
      const request = metered(dated, {}, undefined, () => ENDED + reads++);
      request.observe(sent(BOUNDARY - 1));
      assert.equal(reads, 0);
      if (observationFirst) request.observation.completeResponse(result.responses[0]!);
      request.observe(event('completion', { ...lark, at: iso(ENDED), result, durationMs: 60_001 }));
      if (!observationFirst) request.observation.complete(result as never);
      assert.deepEqual(await request.spanCosts(), [410_000]);
      assert.deepEqual(request.settled.map((entry) => [entry.costNanoUsd, entry.settledAt]), [[410_000, ENDED]]);
      assert.deepEqual(request.endedAt(), [iso(ENDED)]);
      assert.equal(reads, 1);
    });
  }

  for (const terminal of ['error', 'cancel'] as const) {
    it(`shares the gateway settlement instant for a billable ${terminal}`, async () => {
      let reads = 0;
      const request = metered(dated, {}, undefined, () => ENDED + reads++);
      request.observe(sent(BOUNDARY - 1));
      if (terminal === 'cancel') request.observation.cancel();
      else request.observe(event('error', { ...lark, error: { kind: 'Network', subkind: 'Other', message: 'synthetic drop' }, durationMs: 60_001 }));
      request.finish();
      // The dispatched keys and model total 16 bytes, above the 10-token floor: 16 × 3,000 + 5 × 11,000.
      assert.deepEqual(await request.spanCosts(), []);
      assert.deepEqual(request.settled.map((entry) => [entry.pricing, entry.costNanoUsd, entry.settledAt]), [['estimated', 103_000, ENDED]]);
      assert.deepEqual(request.endedAt(), [iso(ENDED)]);
      assert.equal(reads, 1);
    });
  }

  it('costs an attempt dispatched before a price boundary and ended after it at the settlement price, in the span and the settlement alike', async () => {
    const request = metered(dated);
    request.observe(sent(BOUNDARY - 1), event('completion', { ...lark, at: iso(ENDED), result, durationMs: 60_001 }));
    request.observation.complete(result as never);
    // 100 × 3,000 + 10 × 11,000; dispatch pricing would charge only 250,000.
    assert.deepEqual(request.settled.map((entry) => [entry.costNanoUsd, entry.priceVersion]), [[410_000, 'catalogue:after']]);
    assert.deepEqual(await request.spanCosts(), [410_000]);
  });


  it('records no settlement instant before completion, and resets it for each attempt', () => {
    let now = BOUNDARY;
    const observation = createCompiledRequestObservation([], undefined, createSettlementClock(() => now++));
    assert.equal(observation.settledAt(), undefined);
    observation.observer(sent(BOUNDARY - 1));
    assert.equal(observation.settledAt(), undefined);
    observation.complete(result as never);
    assert.equal(observation.settledAt(), BOUNDARY);
    observation.observer(sent(BOUNDARY + 7));
    assert.equal(observation.settledAt(), undefined);
    observation.cancel();
    assert.equal(observation.settledAt(), BOUNDARY + 1);
  });

  it('names the deployment each attempt was dispatched on by the route selected just before it, and none for an attempt no selection preceded', () => {
    const observation = createCompiledRequestObservation([], undefined);
    const selected = (deploymentId: string) => event('route-select', { ...lark, route: { provider: { name: 'acme' }, model: 'lark-2', deploymentId } });
    assert.equal(observation.dispatchedDeploymentId(), undefined);
    observation.observer(selected('dep-near'));
    assert.equal(observation.dispatchedDeploymentId(), undefined, 'not dispatched yet');
    observation.observer(sent(BOUNDARY - 1));
    assert.equal(observation.dispatchedDeploymentId(), 'dep-near');
    observation.observer(selected('dep-far'));
    assert.equal(observation.dispatchedDeploymentId(), 'dep-near', 'still the latest attempt\'s');
    observation.observer(sent(BOUNDARY));
    assert.equal(observation.dispatchedDeploymentId(), 'dep-far');
    observation.observer(sent(BOUNDARY + 1));
    assert.equal(observation.dispatchedDeploymentId(), undefined, 'a selection names only the attempt that follows it');
  });

  it('prices at settlement even when a dispatch timestamp is unreadable', async () => {
    const request = metered(dated);
    request.observe(event('pre-submit', { ...lark, at: 'not a time', request: { model: 'lark-2', input: [] } }));
    request.observation.complete(result as never);
    assert.deepEqual(await request.spanCosts(), [410_000]);
  });



});
