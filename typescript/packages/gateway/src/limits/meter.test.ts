// The meter over synthetic lifecycle events, in both shapes the gateway feeds
// it: each attempt settled once under `<requestId>:<seq>`, by what it cost.

import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { RouterError, type LifecycleObserver, type RouterErrorData, type RouterLifecycleEvent } from '@tokedex/core';
import { parseProviderJsonResponse } from '@tokedex/core/provider-utils';
import { assertSpendSettlementShape, type SpendSettlement } from '@tokedex/ports';
import { FREE_PRICE, compilePriceCard, type PriceCardInput } from '@tokedex/provider-configuration/pricing';
import { createPricer, priceKeyId } from '../pricing/pricer.js';
import type { Pricer, ResolvedPrice } from '../pricing/types.js';
import { dispatchedInput } from './dispatched-input.js';
import { createRequestMeter, DEFAULT_UNREPORTED_OUTPUT_TOKENS, usageDetailOf } from './meter.js';
import type { MeterPlan, ProviderFallbackTarget } from './port.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { largestOutputCeiling } from './limits.fixtures.js';

const PRICE = { input: '1000', output: '2000' };
const pricer: Pricer = { prices: () => [{ input: PRICE, card: compilePriceCard(PRICE), source: 'catalogue', version: 'catalogue:test' }] };

/** `outputBound` is the most output the request allowed: its max_tokens. */
function harness(inputEstimate = 10, outputBound = 5, prices: Pricer = pricer) {
  const settled: SpendSettlement[] = [];
  const meter = createRequestMeter({
    requestId: 'req-1',
    admittedAt: 1_000,
    scopes: [{ kind: 'key', id: 'K' }, { kind: 'org', id: 'org_default' }],
    pricer: prices,
    settle: (entry) => settled.push(entry),
    now: () => 2_000,
    inputEstimate: () => inputEstimate,
    outputBound: () => outputBound,
    warn: () => undefined,
  });
  return { meter, settled, observer: meter.observer() };
}

const base = { providerName: 'openai', model: 'gpt-test', attempt: 0, routeIndex: 0, requestId: 'core-1', at: '2026-09-29T00:00:00.000Z' } as const;
const route = { provider: { name: 'openai' }, model: 'gpt-test', deploymentId: 'dep-1' } as never;

function chat(observer: LifecycleObserver<RouterLifecycleEvent>, events: readonly Record<string, unknown>[]): void {
  for (const event of events) observer({ ...base, ...event } as unknown as RouterLifecycleEvent);
}

const refused: RouterErrorData = { kind: 'Provider', subkind: 'ServiceUnavailable', provider: 'openai', model: 'gpt-test', message: 'overloaded', statusCode: 503 };
const dropped: RouterErrorData = { kind: 'Network', subkind: 'Timeout', provider: 'openai', model: 'gpt-test', message: 'timed out' };

describe('the spend meter', () => {


  it('charges a failover\'s refused or unreached attempt nothing, estimates a dropped one, and settles each once', () => {
    const { observer, settled, meter } = harness();
    const unreached: RouterErrorData = { kind: 'Network', subkind: 'ConnectionRefused', provider: 'openai', model: 'gpt-test', message: 'refused' };
    chat(observer, [
      { stage: 'pre-submit', request: {} },
      { stage: 'error', durationMs: 1, error: refused },
      { stage: 'pre-submit', request: {}, attempt: 1 },
      { stage: 'error', durationMs: 1, error: unreached },
      { stage: 'pre-submit', request: {}, attempt: 2 },
      { stage: 'error', durationMs: 1, error: dropped },
      { stage: 'pre-submit', request: {}, routeIndex: 1 },
      { stage: 'completion', durationMs: 5, response: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } },
      // A trailing terminal for an attempt already settled changes nothing.
      { stage: 'error', durationMs: 1, error: dropped },
    ]);
    meter.finish();
    assert.deepEqual(settled.map((entry) => [entry.settlementId, entry.pricing, entry.costNanoUsd, entry.usage]), [
      ['req-1:1', 'none', 0, undefined],
      ['req-1:2', 'none', 0, undefined],
      // A timed-out call may have run to its end upstream: the input and all 5 tokens it allowed.
      ['req-1:3', 'estimated', 20_000_000, { inputTokens: 10, outputTokens: 5 }],
      ['req-1:4', 'priced', 3_000_000, { inputTokens: 1, outputTokens: 1 }],
    ]);
  });



  it('keeps an unpriced usage\'s cache writes by TTL and hosted tool calls beside its token sums', () => {
    assert.deepEqual(usageDetailOf({ inputTokens: 5, outputTokens: 1, cacheCreationInputTokens: 4, cacheCreationByTtl: [{ ttlSeconds: 3600, tokens: 4 }], toolCalls: { web_search: 2, file_search: 0 } }, false),
      { cacheCreationByTtl: [{ ttlSeconds: 3600, tokens: 4 }], toolCalls: { web_search: 2 } });
    assert.deepEqual(usageDetailOf({ inputTokens: 5, outputTokens: 1 }, true), { estimated: true });
    assert.equal(usageDetailOf({ inputTokens: 5, outputTokens: 1 }, false), undefined);
  });

  it('charges a stream cancelled before its usage frame what it allowed, and never less than what streamed', () => {
    for (const [bound, output] of [[50, 50], [2, 12]] as const) {
      const { observer, settled, meter } = harness(10, bound);
      chat(observer, [
        { stage: 'pre-submit', request: {} },
        { stage: 'stream-start' },
        { stage: 'chunk', delta: { text: 'abcdefgh' } },
        { stage: 'chunk', delta: { reasoning: 'ijkl' } },
      ]);
      assert.equal(settled.length, 0, 'nothing is settled while the attempt is open');
      meter.finish();
      meter.finish();
      assert.deepEqual(settled.map((entry) => [entry.pricing, entry.usage, entry.costNanoUsd]), [['estimated', { inputTokens: 10, outputTokens: output }, 10_000_000 + output * 2_000_000]]);
    }
  });

  it('estimates UTF-8 streamed output in both lifecycle shapes', () => {
    for (const canonical of [false, true]) {
      const { observer, settled, meter } = harness(10, 1);
      const events = canonical ? [
        { stage: 'pre-submit', request: {}, protocol: 'responses' },
        { stage: 'chunk', protocol: 'responses', event: { event: { type: 'response.output_text.delta', delta: '你🌍' } } },
        { stage: 'chunk', protocol: 'responses', event: { event: { type: 'response.function_call_arguments.delta', delta: '{}' } } },
      ] : [
        { stage: 'pre-submit', request: {} },
        { stage: 'chunk', delta: { text: '你🌍', toolCallDelta: { argumentsChunk: '{}' } } },
      ];
      chat(observer, events);
      meter.finish();
      meter.finish();
      assert.deepEqual(settled.map((entry) => [entry.pricing, entry.usage]), [['estimated', { inputTokens: 10, outputTokens: 9 }]]);
    }
  });

  it('charges an attempt without usage the max_tokens it was sent, else the output its own deployment declares, each failover attempt its own, and a provider fallback\'s targets what each was sent', () => {
    const ceilings = new Map([['dep-large', 64_000], ['dep-small', 3]]);
    const on = (deploymentId: string) => ({ stage: 'route-select', route: { provider: { name: 'openai' }, model: 'gpt-test', deploymentId } });
    const run = (outputBound: number | undefined, providerFallbacks?: readonly ProviderFallbackTarget[], dispatched = 'dep-large') => {
      const settled: SpendSettlement[] = [];
      const meter = createRequestMeter({
        requestId: 'req-8', admittedAt: 0, scopes: [{ kind: 'org', id: 'org_default' }], pricer, settle: (entry) => settled.push(entry),
        now: () => 0, inputEstimate: () => 10, outputBound: () => outputBound, warn: () => undefined,
      });
      const plan = { outputCeiling: (deploymentId: string) => ceilings.get(deploymentId), ...(providerFallbacks === undefined ? {} : { providerFallbacks }) };
      const attempts = providerFallbacks === undefined ? ['dep-large', 'dep-small', 'dep-open'] : [dispatched];
      chat(meter.observer(plan), attempts.flatMap((deploymentId, routeIndex) => [
        on(deploymentId),
        { stage: 'pre-submit', request: {}, routeIndex },
        ...(routeIndex === attempts.length - 1 ? [] : [{ stage: 'error', durationMs: 1, error: dropped }]),
      ]));
      meter.finish();
      return settled.map((entry) => [entry.settlementId, entry.model, entry.pricing, entry.usage?.outputTokens, entry.costNanoUsd]);
    };
    const charged = (output: number) => 10 * 1_000_000 + output * 2_000_000;
    // A request naming no output limit: each attempt its own deployment's
    // ceiling, and the default only on the one that declares none.
    assert.deepEqual(run(undefined), [
      ['req-8:1', 'gpt-test', 'estimated', 64_000, charged(64_000)],
      ['req-8:2', 'gpt-test', 'estimated', 3, charged(3)],
      ['req-8:3', 'gpt-test', 'estimated', DEFAULT_UNREPORTED_OUTPUT_TOKENS, charged(DEFAULT_UNREPORTED_OUTPUT_TOKENS)],
    ]);
    // One naming 32,000 is sent that by every attempt, a deployment declaring
    // less included, so each may produce it.
    assert.deepEqual(run(32_000).map((row) => row[3]), [32_000, 32_000, 32_000]);
    // A provider fallback's target is held to what its upstream was sent: its
    // own max_tokens, else the request's, else the maximum resolved for the
    // dispatched model, which is that deployment's ceiling.
    assert.deepEqual(run(undefined, [{ model: 'gpt-fallback', maxTokens: undefined }]).map((row) => [row[0], row[1], row[3]]), [
      ['req-8:1.1', 'gpt-test', 64_000],
      ['req-8:1.2', 'gpt-fallback', 64_000],
    ]);
    assert.deepEqual(run(32_000, [{ model: 'gpt-fallback', maxTokens: 32_000 }, { model: 'gpt-other', maxTokens: 1_000 }]).map((row) => [row[0], row[1], row[3]]), [
      ['req-8:1.1', 'gpt-test', 32_000],
      ['req-8:1.2', 'gpt-fallback', 32_000],
      ['req-8:1.3', 'gpt-other', 1_000],
    ]);
    // The default only where the dispatched deployment declares no ceiling.
    assert.deepEqual(run(undefined, [{ model: undefined, maxTokens: undefined }], 'dep-open').map((row) => [row[0], row[2], row[3]]), [
      ['req-8:1.1', 'estimated', DEFAULT_UNREPORTED_OUTPUT_TOKENS],
      ['req-8:1.2', 'unpriced', DEFAULT_UNREPORTED_OUTPUT_TOKENS],
    ]);
  });

  it('holds a provider fallback\'s target to the max_tokens it was sent, whatever the dispatched attempt streamed', () => {
    const settled: SpendSettlement[] = [];
    const meter = createRequestMeter({
      requestId: 'req-9', admittedAt: 0, scopes: [{ kind: 'org', id: 'org_default' }], pricer, settle: (entry) => settled.push(entry),
      now: () => 0, inputEstimate: () => 10, outputBound: () => 8, warn: () => undefined,
    });
    chat(meter.observer({ providerFallbacks: [{ model: 'gpt-fallback', maxTokens: 8 }] }), [
      { stage: 'route-select', route },
      { stage: 'pre-submit', request: {} },
      { stage: 'stream-start' },
      { stage: 'chunk', delta: { text: 'x'.repeat(64) } },
    ]);
    meter.finish();
    // 64 bytes estimate 64 tokens: the dispatched attempt is charged at least
    // that, and the target, which may never have run, only the 8 it allowed.
    assert.deepEqual(settled.map((entry) => [entry.settlementId, entry.model, entry.usage?.outputTokens]), [
      ['req-9:1.1', 'gpt-test', 64],
      ['req-9:1.2', 'gpt-fallback', 8],
    ]);
  });

  it('bounds an attempt whose request and deployment name no output limit by the largest ceiling its authority declares, and never below the policy bound', () => {
    const run = (plan: MeterPlan) => {
      const settled: SpendSettlement[] = [];
      const meter = createRequestMeter({
        requestId: 'req-10', admittedAt: 0, scopes: [{ kind: 'org', id: 'org_default' }], pricer, settle: (entry) => settled.push(entry),
        now: () => 0, inputEstimate: () => 10, outputBound: () => undefined, warn: () => undefined,
      });
      chat(meter.observer({ outputCeiling: () => undefined, providerFallbacks: [{ model: 'gpt-fallback', maxTokens: undefined }], ...plan }), [
        { stage: 'route-select', route: { provider: { name: 'openai' }, model: 'gpt-test', deploymentId: 'dep-open' } },
        { stage: 'pre-submit', request: {} },
      ]);
      meter.finish();
      return settled.map((entry) => entry.usage?.outputTokens);
    };
    // The dispatched attempt and the fallback target it inherits from, at the test catalogue's largest ceiling and one above it.
    const largest = largestOutputCeiling(defaultTestAuthority());
    for (const ceiling of [largest, largest + 1]) assert.deepEqual(run({ largestOutputCeiling: ceiling }), [ceiling, ceiling], String(ceiling));
    assert.deepEqual(run({}), [DEFAULT_UNREPORTED_OUTPUT_TOKENS, DEFAULT_UNREPORTED_OUTPUT_TOKENS], 'no ceiling declared anywhere');
    // A smaller largest ceiling, from a refresh or an embedder's authority, never charges less than the policy.
    const below = DEFAULT_UNREPORTED_OUTPUT_TOKENS - 1;
    assert.deepEqual(run({ largestOutputCeiling: below }), [DEFAULT_UNREPORTED_OUTPUT_TOKENS, DEFAULT_UNREPORTED_OUTPUT_TOKENS], String(below));
  });

  it('estimates a 2xx whose body it could not read: the provider served, and billed, the call', async () => {
    // As the shared provider helper reports one: an invalid response, and no status, since the HTTP exchange succeeded.
    const thrown = await parseProviderJsonResponse(new Response('{"id":"resp_1","output":[', { status: 200, headers: { 'content-type': 'application/json' } }), 'openai', 'gpt-test')
      .then(() => undefined, (error: unknown) => error);
    assert.ok(thrown instanceof RouterError, 'sanity: a truncated body does not parse');
    const error = thrown.data;
    assert.deepEqual([error.kind, error.kind === 'Provider' && error.invalidResponse, error.kind === 'Provider' ? error.statusCode : 'n/a'], ['Provider', true, undefined]);
    const { observer, settled, meter } = harness();
    chat(observer, [{ stage: 'pre-submit', request: {} }, { stage: 'error', durationMs: 1, error }]);
    meter.finish();
    assert.deepEqual(settled.map((entry) => [entry.pricing, entry.costNanoUsd, entry.usage]), [['estimated', 20_000_000, { inputTokens: 10, outputTokens: 5 }]]);
  });

  it('estimates an invalid response whatever status it carries, where the same status alone is a refusal that costs nothing', () => {
    const settle = (error: RouterErrorData) => {
      const { observer, settled, meter } = harness();
      chat(observer, [{ stage: 'pre-submit', request: {} }, { stage: 'error', durationMs: 1, error }]);
      meter.finish();
      return settled.map((entry) => [entry.pricing, entry.costNanoUsd]);
    };
    for (const statusCode of [401, 502]) {
      const invalid: RouterErrorData = { kind: 'Provider', subkind: 'ServerError', provider: 'openai', model: 'gpt-test', message: 'malformed', statusCode, invalidResponse: true };
      assert.deepEqual(settle(invalid), [['estimated', 20_000_000]], `an invalid response with status ${statusCode}`);
    }
    assert.deepEqual(settle({ kind: 'Provider', subkind: 'ServiceUnavailable', provider: 'openai', model: 'gpt-test', message: 'overloaded', statusCode: 502 }), [['none', 0]]);
  });


  it('charges a non-stream call its client abandoned all the output it allowed: it runs on upstream', () => {
    const { observer, settled, meter } = harness(10, 100);
    chat(observer, [{ stage: 'pre-submit', request: {} }]);
    meter.finish();
    assert.deepEqual(settled.map((entry) => [entry.pricing, entry.usage]), [['estimated', { inputTokens: 10, outputTokens: 100 }]]);
  });

  it('reads a legacy completion\'s usage from the canonical result it carries, never from a zero-filled projection', () => {
    // The bridge zero-fills the projection of a usage the provider never reported.
    const zeroFilled = { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
    const cases = [
      { event: { response: zeroFilled, result: { responses: [{ usage: null }] } }, expected: ['estimated', { inputTokens: 10, outputTokens: 5 }] },
      { event: { response: zeroFilled }, expected: ['estimated', { inputTokens: 10, outputTokens: 5 }] },
      { event: { response: zeroFilled, result: { responses: [{ usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } }] } }, expected: ['priced', { inputTokens: 7, outputTokens: 3 }] },
    ];
    for (const { event, expected } of cases) {
      const { observer, settled } = harness();
      chat(observer, [{ stage: 'pre-submit', request: {} }, { stage: 'completion', durationMs: 5, ...event }]);
      assert.deepEqual(settled.map((entry) => [entry.pricing, entry.usage]), [expected], JSON.stringify(event));
      assert.ok((settled[0]?.costNanoUsd ?? 0) > 0);
    }
  });

  it('reads a canonical stream\'s usage from its terminal event, and ignores anything after finish', () => {
    const { observer, settled, meter } = harness();
    const canonical = (event: Record<string, unknown>) => ({ ...event, protocol: 'responses' });
    chat(observer, [
      canonical({ stage: 'pre-submit', request: {} }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.output_text.delta', delta: 'hello' } } }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.completed', response: { usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, outputTokensDetails: { reasoningTokens: 1 } } } } } }),
      canonical({ stage: 'completion', durationMs: 5, result: { responses: [{}] } }),
    ]);
    meter.finish();
    chat(observer, [canonical({ stage: 'pre-submit', request: {} })]);
    meter.finish();
    assert.deepEqual(settled.map((entry) => [entry.pricing, entry.usage]), [['priced', { inputTokens: 3, outputTokens: 2, reasoningOutputTokens: 1 }]]);
  });

  it('charges an attempt without usage the input it dispatched, replayed history included, never just the body', () => {
    const history = [{ type: 'message', role: 'user', content: 'h'.repeat(40_000) }];
    const canonical = (event: Record<string, unknown>) => ({ ...event, protocol: 'responses' });
    // The canonical request carries the history the gateway replayed into it.
    const { observer, settled, meter } = harness(10, 5);
    chat(observer, [canonical({ stage: 'pre-submit', request: { model: 'm', input: [...history, { type: 'message', role: 'user', content: 'go on' }] } })]);
    meter.finish();
    assert.ok((settled[0]?.usage?.inputTokens ?? 0) >= 40_000, JSON.stringify(settled[0]?.usage));
  });

  it('keeps the input a provider reported as its stream opened, whatever else an estimate would say', () => {
    const { observer, settled, meter } = harness(10, 5);
    const canonical = (event: Record<string, unknown>) => ({ ...event, protocol: 'responses' });
    chat(observer, [
      canonical({ stage: 'pre-submit', request: { input: 'x'.repeat(4_000) } }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.created', response: { usage: { inputTokens: 2_500, outputTokens: 1, totalTokens: 2_501, inputTokensDetails: { cachedTokens: 2_000 } } } } } }),
    ]);
    meter.finish();
    assert.deepEqual(settled.map((entry) => [entry.pricing, entry.usage]), [['estimated', { inputTokens: 2_500, outputTokens: 5, cachedInputTokens: 2_000 }]]);
  });

  it('prices a cache write at the longest TTL its request named, since no usage report says which it was', () => {
    const CACHED = { input: '1000', output: '2000', cacheWrite: '1250', cacheWriteLong: '2000' };
    const cachePricer: Pricer = { prices: () => [{ input: CACHED, card: compilePriceCard(CACHED), source: 'catalogue', version: 'catalogue:test' }] };
    const requestFor = (ttl: string | undefined) => {
      const breakpoint = ttl === undefined ? {} : { promptCacheBreakpoint: { type: 'prompt_cache_breakpoint', ...(ttl === '' ? {} : { ttl }) } };
      return { messages: [{ role: 'user', content: [{ type: 'text', text: 'abcd', ...breakpoint }] }] };
    };
    const cost = (ttl: string | undefined, usage: Record<string, number> | undefined) => {
      const settled: SpendSettlement[] = [];
      const meter = createRequestMeter({
        requestId: 'req-4', admittedAt: 0, scopes: [{ kind: 'org', id: 'org_default' }], pricer: cachePricer, settle: (entry) => settled.push(entry),
        now: () => 0, inputEstimate: () => 1, outputBound: () => 0, warn: () => undefined,
      });
      chat(meter.observer(), [
        { stage: 'pre-submit', request: requestFor(ttl) },
        ...(usage === undefined ? [] : [{ stage: 'completion', durationMs: 1, response: { usage } }]),
      ]);
      meter.finish();
      return settled[0]?.costNanoUsd;
    };
    const written = { inputTokens: 100, outputTokens: 0, totalTokens: 100, cacheCreationInputTokens: 100 };
    assert.equal(cost('1h', written), 200_000_000, 'an hour\'s write: 100 tokens at 2x input');
    assert.equal(cost('5m', written), 125_000_000, 'five minutes\': 1.25x');
    assert.equal(cost('', written), 125_000_000, 'no TTL named is the provider\'s five minutes');
    assert.equal(cost(undefined, { inputTokens: 100, outputTokens: 0, totalTokens: 100 }), 100_000_000, 'no write, no uplift');
    // Without usage, a request that placed a breakpoint may have written all it sent.
    assert.equal(cost('1h', undefined), dispatchedInput(requestFor('1h')).tokens * 2_000_000);
  });

  it('charges hosted tool calls per call: those its result records, and at least one of each tool an unfinished attempt allowed', () => {
    const SEARCH = { input: '1000', output: '2000', toolCalls: { web_search: '0.01' } };
    const searchPricer: Pricer = { prices: () => [{ input: SEARCH, card: compilePriceCard(SEARCH), source: 'catalogue', version: 'catalogue:test' }] };
    const run = (events: readonly Record<string, unknown>[]) => {
      const settled: SpendSettlement[] = [];
      const meter = createRequestMeter({
        requestId: 'req-5', admittedAt: 0, scopes: [{ kind: 'org', id: 'org_default' }], pricer: searchPricer, settle: (entry) => settled.push(entry),
        now: () => 0, inputEstimate: () => 0, outputBound: () => 0, hostedTools: () => ['web_search'], warn: () => undefined,
      });
      chat(meter.observer(), events);
      meter.finish();
      return settled[0]?.costNanoUsd;
    };
    const search = (id: string) => ({ type: 'web_search_call', id, status: 'completed' });
    // Three searches in the legacy completion's canonical result: $0.03 beside one token each way.
    assert.equal(run([
      { stage: 'pre-submit', request: {} },
      { stage: 'completion', durationMs: 1, response: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }, result: { responses: [{ output: [search('a'), search('b'), search('c')], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }] } },
    ]), 3_000_000 + 30_000_000);
    // Cut off before anything was seen: the one search the request allowed.
    assert.equal(run([{ stage: 'pre-submit', request: {} }]), 10_000_000);
    // A search model searches on every call and records it nowhere: one each attempt.
    const searched: SpendSettlement[] = [];
    const recorded = createRequestMeter({
      requestId: 'req-7', admittedAt: 0, scopes: [{ kind: 'org', id: 'org_default' }], pricer: searchPricer, settle: (entry) => searched.push(entry),
      now: () => 0, inputEstimate: () => 0, outputBound: () => 0, hostedTools: () => ['web_search'], hostedToolsEveryCall: () => ['web_search'], warn: () => undefined,
    });
    chat(recorded.observer(), [{ stage: 'pre-submit', request: {} }, { stage: 'completion', durationMs: 1, response: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } }]);
    assert.equal(searched[0]?.costNanoUsd, 3_000_000 + 10_000_000);
    // A canonical stream announcing two (one twice) before it was cut off.
    const canonical = (event: Record<string, unknown>) => ({ ...event, protocol: 'responses' });
    assert.equal(run([
      canonical({ stage: 'pre-submit', request: {} }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.output_item.added', item: search('a') } } }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.output_item.done', item: search('a') } } }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.output_item.done', item: search('b') } } }),
    ]), 20_000_000);
  });

  it('charges each Google Search or Maps query a Gemini response ran as a web search, once however often a stream repeats it', () => {
    const SEARCH = { input: '1000', output: '2000', toolCalls: { web_search: '0.014' } };
    const searchPricer: Pricer = { prices: () => [{ input: SEARCH, card: compilePriceCard(SEARCH), source: 'catalogue', version: 'catalogue:test' }] };
    const run = (events: readonly Record<string, unknown>[]) => {
      const settled: SpendSettlement[] = [];
      const meter = createRequestMeter({
        requestId: 'req-gemini', admittedAt: 0, scopes: [{ kind: 'org', id: 'org_default' }], pricer: searchPricer, settle: (entry) => settled.push(entry),
        now: () => 0, inputEstimate: () => 0, outputBound: () => 0, hostedTools: () => ['web_search'], warn: () => undefined,
      });
      chat(meter.observer(), events);
      meter.finish();
      return settled[0]?.costNanoUsd;
    };
    const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    const grounded = (queries: readonly string[]) => ({
      id: 'resp_grounded', output: [], usage, extensions: { 'google.gemini': { groundingMetadata: { webSearchQueries: queries } } },
    });
    const tokens = 3_000_000;
    // Two queries listed in the buffered result's grounding metadata: $0.028.
    assert.equal(run([
      { stage: 'pre-submit', request: {} },
      { stage: 'completion', durationMs: 1, response: { usage }, result: { responses: [grounded(['a', 'b'])] } },
    ]), tokens + 28_000_000);
    // Grounding with no queries ran no search.
    assert.equal(run([
      { stage: 'pre-submit', request: {} },
      { stage: 'completion', durationMs: 1, response: { usage }, result: { responses: [grounded([])] } },
    ]), tokens);
    // A canonical stream whose terminal response is seen twice: three queries, once.
    const canonical = (event: Record<string, unknown>) => ({ ...event, protocol: 'responses' });
    const completed = canonical({ stage: 'chunk', event: { event: { type: 'response.completed', response: grounded(['a', 'b', 'c']) } } });
    assert.equal(run([canonical({ stage: 'pre-submit', request: {} }), completed, completed]), tokens + 42_000_000);
    // With server-side invocations on, each search is a toolCall Part listing its queries.
    const toolCall = { type: 'opaque', id: 'item_1', dialect: 'google.gemini', nativeType: 'toolCall', assistantMessageId: 'msg_1', data: { toolCall: { toolType: 'GOOGLE_SEARCH_WEB', args: { queries: ['a', 'b'] }, id: 'call_1' } } };
    assert.equal(run([
      { stage: 'pre-submit', request: {} },
      { stage: 'completion', durationMs: 1, response: { usage }, result: { responses: [{ id: 'resp_called', output: [toolCall], usage }] } },
    ]), tokens + 28_000_000);
    // A stream cut off after two such calls ran three queries: each counts as it arrives, not the one-search fallback.
    const second = { ...toolCall, id: 'item_2', data: { toolCall: { toolType: 'GOOGLE_MAPS', args: { queries: ['c'] }, id: 'call_2' } } };
    assert.equal(run([
      canonical({ stage: 'pre-submit', request: {} }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.output_item.added', item: toolCall } } }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.output_item.done', item: toolCall } } }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.output_item.done', item: second } } }),
    ]), 42_000_000);
    // Its terminal response, seen too, charges the calls once, not again beside a grounding list naming the same queries.
    const both = { id: 'resp_both', output: [toolCall, second], usage, extensions: { 'google.gemini': { groundingMetadata: { webSearchQueries: ['a', 'b', 'c'] } } } };
    assert.equal(run([
      canonical({ stage: 'pre-submit', request: {} }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.output_item.done', item: toolCall } } }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.output_item.done', item: second } } }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.completed', response: both } } }),
    ]), tokens + 42_000_000);
  });

  it('records a provider-named model the spend store could not keep as it came in a form it keeps', () => {
    const settledModel = (model: string) => {
      const { observer, settled } = harness();
      chat(observer, [
        { stage: 'pre-submit', request: {}, model },
        { stage: 'completion', durationMs: 5, response: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } },
      ]);
      assert.equal(settled.length, 1);
      assertSpendSettlementShape(settled[0]!);
      return settled[0]!.model;
    };
    assert.equal(settledModel('gpt\u0000-\uD800x'), 'gpt-\uFFFDx', 'a NUL dropped, half a surrogate pair replaced');
    assert.equal(settledModel(`${'m'.repeat(255)}\u{1F600}tail`), 'm'.repeat(255), 'cut to 256 code units, never inside a pair');
    assert.equal(settledModel(`${'m'.repeat(254)}\u{1F600}tail`), `${'m'.repeat(254)}\u{1F600}`);
    assert.equal(settledModel('\u0000'), undefined, 'nothing left: a model nobody named');
    assert.equal(settledModel('gpt-test'), 'gpt-test');
  });

  it('prices by the key a plan names for the attempt', () => {
    const settled: SpendSettlement[] = [];
    const sealed: Pricer = { prices: (key) => (key.model === 'sealed-model' ? [{ input: PRICE, card: compilePriceCard(PRICE), source: 'catalogue', version: 'catalogue:sealed' }] : []) };
    const meter = createRequestMeter({
      requestId: 'req-2', admittedAt: 0, scopes: [{ kind: 'org', id: 'org_default' }], pricer: sealed, settle: (entry) => settled.push(entry),
      now: () => 0, inputEstimate: () => 0, outputBound: () => 0, warn: () => undefined,
    });
    const observer = meter.observer({
      keyFor: (event) => (event.stage === 'route-select' ? { provider: 'google', model: 'sealed-model' } : undefined),
    });
    chat(observer, [
      { stage: 'route-select', route },
      { stage: 'pre-submit', request: {} },
      { stage: 'completion', durationMs: 1, response: { usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } } },
    ]);
    assert.deepEqual(settled.map((entry) => [entry.provider, entry.model, entry.priceSource, entry.priceVersion, entry.costNanoUsd]), [['google', 'sealed-model', 'catalogue', 'catalogue:sealed', 1_000_000]]);
  });
});

const resolved = (source: ResolvedPrice['source'], version: string, input: PriceCardInput): ResolvedPrice => ({ input, card: compilePriceCard(input), source, version });
const iso = (ms: number): string => new Date(ms).toISOString();

describe('the spend meter: the instant an attempt is priced at', () => {
  // A token costs 1,000,000 nano in and 2,000,000 out before the boundary, 3,000,000 in and 7,000,000 out from it on.
  const BOUNDARY = Date.UTC(2026, 9, 1);
  const before = resolved('catalogue', 'catalogue:before', PRICE);
  const after = resolved('catalogue', 'catalogue:after', { input: '3000', output: '7000' });
  const dated: Pricer = { prices: (_key, facts) => [facts.at < BOUNDARY ? before : after] };
  const ADMITTED = BOUNDARY - 10_000;
  const SETTLED = BOUNDARY + 60_000;

  /** Admitted before the boundary and settling after it: 10 tokens in, at most 5 out. */
  function datedHarness(plan?: MeterPlan, admittedAt = ADMITTED, now = () => SETTLED) {
    const settled: SpendSettlement[] = [];
    const warnings: string[] = [];
    const meter = createRequestMeter({
      requestId: 'req-d', admittedAt, scopes: [{ kind: 'org', id: 'org_default' }], pricer: dated, settle: (entry) => settled.push(entry),
      now, inputEstimate: () => 10, outputBound: () => 5, warn: (message) => warnings.push(message),
    });
    return { meter, settled, warnings, observer: meter.observer(plan) };
  }
  const priced = (settled: readonly SpendSettlement[]) => settled.map((entry) => [entry.settlementId, entry.pricing, entry.costNanoUsd, entry.priceVersion]);

  it('holds the terminal instant without an observation clock until trailing completion', () => {
    let now = BOUNDARY - 1;
    let reads = 0;
    const { observer, settled } = datedHarness(undefined, ADMITTED, () => { reads++; return now; });
    const response = { usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } };
    chat(observer, [
      { stage: 'pre-submit', protocol: 'responses', request: {}, at: iso(ADMITTED) },
      { stage: 'chunk', protocol: 'responses', event: { event: { type: 'response.completed', response } } },
    ]);
    assert.equal(reads, 1);
    now = SETTLED;
    chat(observer, [{ stage: 'completion', protocol: 'responses', result: { responses: [response] }, durationMs: 60_001 }]);
    assert.deepEqual(priced(settled), [['req-d:1', 'priced', 120_000_000, 'catalogue:before']]);
    assert.equal(settled[0]?.settledAt, BOUNDARY - 1);
    assert.equal(reads, 1);
  });

  it('does not settle on a legacy usage-bearing chunk', () => {
    let now = BOUNDARY - 1;
    const { observer, settled } = datedHarness(undefined, ADMITTED, () => now);
    const usage = { inputTokens: 100, outputTokens: 10, totalTokens: 110 };
    chat(observer, [{ stage: 'pre-submit', request: {} }, { stage: 'chunk', delta: { usage } }]);
    now = SETTLED;
    chat(observer, [{ stage: 'completion', durationMs: 60_001, response: { usage } }]);
    assert.deepEqual(priced(settled), [['req-d:1', 'priced', 370_000_000, 'catalogue:after']]);
    assert.equal(settled[0]?.settledAt, SETTLED);
  });

  it('prices an attempt at settlement rather than dispatch', () => {
    const { observer, settled } = datedHarness();
    chat(observer, [
      { stage: 'pre-submit', request: {}, at: iso(BOUNDARY - 1) },
      { stage: 'completion', durationMs: 60_001, at: iso(SETTLED), response: { usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } } },
    ]);
    // 100 × 3,000,000 + 10 × 7,000,000; dispatch pricing would charge 120,000,000.
    assert.deepEqual(priced(settled), [['req-d:1', 'priced', 370_000_000, 'catalogue:after']]);
    assert.deepEqual([settled[0]?.admittedAt, settled[0]?.settledAt], [ADMITTED, SETTLED], 'settledAt is still when it settled');
  });

  it('prices a cancelled attempt\'s bound at settlement', () => {
    const { observer, settled, meter } = datedHarness();
    chat(observer, [{ stage: 'pre-submit', request: {}, at: iso(BOUNDARY - 1) }]);
    meter.finish();
    // 10 × 3,000,000 + 5 × 7,000,000.
    assert.deepEqual(priced(settled), [['req-d:1', 'estimated', 65_000_000, 'catalogue:after']]);
  });


  it('prices provider-billed attempts and fallback bounds at one settlement reading per call', () => {
    const billedAt = (settledAt: number) => {
      let now = settledAt;
      const billed = datedHarness({ billedAttempts: () => [{ model: 'lark-2', usage: { inputTokens: 1, outputTokens: 1 } }, { model: 'lark-2-mini', usage: { inputTokens: 2, outputTokens: 3 } }] }, ADMITTED, () => now++);
      chat(billed.observer, [
        { stage: 'pre-submit', request: {}, at: iso(ADMITTED) },
        { stage: 'completion', durationMs: 1, at: iso(SETTLED), response: { usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } }, result: { responses: [{ usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } }] } },
      ]);
      assert.equal(now, settledAt + 1);
      assert.deepEqual(billed.settled.map((entry) => entry.settledAt), [settledAt, settledAt]);
      return priced(billed.settled);
    };
    // 1 + 2 and 2 + 6 million; 10 and 27 million at the later price.
    assert.deepEqual(billedAt(BOUNDARY - 1), [['req-d:1.1', 'priced', 3_000_000, 'catalogue:before'], ['req-d:1.2', 'priced', 8_000_000, 'catalogue:before']]);
    // Settled at the boundary: 3 + 7 and 6 + 21 million.
    assert.deepEqual(billedAt(BOUNDARY), [['req-d:1.1', 'priced', 10_000_000, 'catalogue:after'], ['req-d:1.2', 'priced', 27_000_000, 'catalogue:after']]);

    const cutAt = (settledAt: number) => {
      let now = settledAt;
      const cut = datedHarness({ providerFallbacks: [{ model: 'lark-2-mini', maxTokens: 4 }] }, ADMITTED, () => now++);
      chat(cut.observer, [{ stage: 'pre-submit', request: {}, at: iso(ADMITTED) }]);
      cut.meter.finish();
      assert.equal(now, settledAt + 1);
      assert.deepEqual(cut.settled.map((entry) => entry.settledAt), [settledAt, settledAt]);
      return priced(cut.settled);
    };
    // The dispatched model's 10 in and 5 out, then the target's 10 in and the 4 it was sent.
    assert.deepEqual(cutAt(BOUNDARY - 1), [['req-d:1.1', 'estimated', 20_000_000, 'catalogue:before'], ['req-d:1.2', 'estimated', 18_000_000, 'catalogue:before']]);
    // The same at the later price: 30 + 35 million, then 30 + 28.
    assert.deepEqual(cutAt(BOUNDARY), [['req-d:1.1', 'estimated', 65_000_000, 'catalogue:after'], ['req-d:1.2', 'estimated', 58_000_000, 'catalogue:after']]);
  });

  it('does not use an unreadable dispatch timestamp to choose a price', () => {
    for (const admittedAt of [ADMITTED, BOUNDARY]) {
      const { observer, settled, warnings } = datedHarness(undefined, admittedAt);
      chat(observer, [
        { stage: 'pre-submit', request: {}, at: 'not a time' },
        { stage: 'completion', durationMs: 1, response: { usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } } },
      ]);
      assert.deepEqual(priced(settled), [['req-d:1', 'priced', 370_000_000, 'catalogue:after']]);
      assert.deepEqual(warnings, []);
    }
  });
});

describe('the spend meter: a deployment\'s own price', () => {
  // Per token, in and out: 7 and 13 million nano on one deployment, 5 and 11 on the other, 3 and 17 by the model's override, 2 and 19 by the smaller model's.
  const pricer = createPricer({
    deploymentPrices: new Map([
      ['dep-near', resolved('deployment', 'deployment:near', { input: '7000', output: '13000' })],
      ['dep-far', resolved('deployment', 'deployment:far', { input: '5000', output: '11000' })],
      ['dep-free', resolved('deployment', 'deployment:free', FREE_PRICE)],
    ]),
    overrides: new Map([
      [priceKeyId('acme', 'lark-2'), resolved('override', 'override:lark', { input: '3000', output: '17000' })],
      [priceKeyId('acme', 'lark-2-mini'), resolved('override', 'override:mini', { input: '2000', output: '19000' })],
    ]),
  });
  const on = (deploymentId?: string) => ({ stage: 'route-select', route: { provider: { name: 'acme' }, model: 'lark-2', ...(deploymentId === undefined ? {} : { deploymentId }) } });
  const sent = { stage: 'pre-submit', request: {}, providerName: 'acme', model: 'lark-2' };
  const done = { stage: 'completion', durationMs: 1, response: { usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } }, result: { responses: [{ usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } }] } };
  // The key as the gateway's plan names it: the deployment's sealed provider, ProviderApi and upstream model.
  const keyFor: NonNullable<MeterPlan['keyFor']> = (event) => (event.stage === 'route-select' && event.route.deploymentId !== undefined ? { provider: 'acme', providerApiId: 'acme-chat', model: 'lark-2' } : undefined);

  /** 10 tokens in, at most 1 out. */
  function deploymentHarness(plan: MeterPlan = {}) {
    const settled: SpendSettlement[] = [];
    const meter = createRequestMeter({
      requestId: 'req-p', admittedAt: 0, scopes: [{ kind: 'org', id: 'org_default' }], pricer, settle: (entry) => settled.push(entry),
      now: () => 0, inputEstimate: () => 10, outputBound: () => 1, warn: () => undefined,
    });
    return { meter, settled, observer: meter.observer({ keyFor, ...plan }) };
  }
  const priced = (settled: readonly SpendSettlement[]) => settled.map((entry) => [entry.settlementId, entry.model, entry.deploymentId, entry.pricing, entry.costNanoUsd, entry.priceSource, entry.priceVersion]);


  it('charges a free deployment nothing, as priced', () => {
    const { observer, settled } = deploymentHarness();
    chat(observer, [on('dep-free'), sent, done]);
    assert.deepEqual(priced(settled), [['req-p:1', 'lark-2', 'dep-free', 'priced', 0, 'deployment', 'deployment:free']]);
  });


  it('prices the usage a call reported at the model its plan says served, never the dispatched deployment\'s own price, completed or cut off after its terminal frame', () => {
    const usage = { inputTokens: 10, outputTokens: 1, totalTokens: 11 };
    const reply = { model: 'lark-2-mini', output: [], usage };
    const completion = { stage: 'completion', durationMs: 1, response: { usage }, result: { responses: [reply] } };
    const canonical = (event: Record<string, unknown>) => ({ ...event, protocol: 'responses' });
    const terminal = canonical({ stage: 'chunk', event: { event: { type: 'response.completed', response: reply } } });
    const asked: unknown[] = [];
    const servedModel: NonNullable<MeterPlan['servedModel']> = (response, dispatched) => {
      asked.push([response.model, dispatched]);
      return 'lark-2-mini';
    };
    // 10 × 2 + 19 million by the smaller model's override: 83 had it kept the dispatched deployment's price, 47 at the dispatched model's override.
    const atServed = [['req-p:1', 'lark-2-mini', undefined, 'priced', 39_000_000, 'override', 'override:mini']];
    const completed = deploymentHarness({ servedModel });
    chat(completed.observer, [on('dep-near'), sent, completion]);
    assert.deepEqual(priced(completed.settled), atServed);
    assert.deepEqual(asked, [['lark-2-mini', { provider: 'acme', providerApiId: 'acme-chat', model: 'lark-2', deploymentId: 'dep-near' }]]);
    const cut = deploymentHarness({ servedModel });
    chat(cut.observer, [on('dep-near'), canonical(sent), terminal]);
    cut.meter.finish();
    assert.deepEqual(priced(cut.settled), atServed);

    // The dispatched model served: its deployment's own price, as before.
    const own = deploymentHarness({ servedModel: () => undefined });
    chat(own.observer, [on('dep-near'), sent, completion]);
    assert.deepEqual(priced(own.settled), [['req-p:1', 'lark-2', 'dep-near', 'priced', 83_000_000, 'deployment', 'deployment:near']]);

    // The attempts a response bills are each priced at their own model, and nothing else is asked.
    asked.length = 0;
    const billed = deploymentHarness({ servedModel, billedAttempts: () => [{ model: 'lark-2', usage }, { model: 'lark-2-mini', usage }] });
    chat(billed.observer, [on('dep-near'), sent, completion]);
    assert.deepEqual(priced(billed.settled).map((entry) => [entry[0], entry[1], entry[4]]), [['req-p:1.1', 'lark-2', 83_000_000], ['req-p:1.2', 'lark-2-mini', 39_000_000]]);
    // A call that reported no usage is priced at the dispatched model: its bound, or nothing for one the provider refused.
    // The plan is not asked which model served, even when a response came back without a usage.
    const unreported = deploymentHarness({ servedModel });
    chat(unreported.observer, [on('dep-near'), sent]);
    unreported.meter.finish();
    const refusal = deploymentHarness({ servedModel });
    chat(refusal.observer, [on('dep-near'), sent, { stage: 'error', durationMs: 1, error: { kind: 'Provider', subkind: 'ServiceUnavailable', provider: 'acme', model: 'lark-2', message: 'overloaded', statusCode: 503 } }]);
    const usageless = deploymentHarness({ servedModel });
    chat(usageless.observer, [on('dep-near'), sent, { stage: 'completion', durationMs: 1, response: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }, result: { responses: [{ ...reply, usage: null }] } }]);
    // The bound is 10 tokens in and 1 out: 10 × 7 + 13 million on the dispatched deployment, 39 had it gone to the smaller model.
    assert.deepEqual([priced(unreported.settled), priced(refusal.settled), priced(usageless.settled)], [
      [['req-p:1', 'lark-2', 'dep-near', 'estimated', 83_000_000, 'deployment', 'deployment:near']],
      [['req-p:1', 'lark-2', 'dep-near', 'none', 0, undefined, undefined]],
      [['req-p:1', 'lark-2', 'dep-near', 'estimated', 83_000_000, 'deployment', 'deployment:near']],
    ]);
    assert.deepEqual(asked, []);
  });
});
