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
import { createProviderUsageChannel, createStreamClock, type MeterPlan, type ProviderFallbackTarget } from './port.js';
import { ANTHROPIC_MESSAGES_PROFILE, createAnthropicStreamDecoder } from '@tokedex/codecs/anthropic';
import { GEMINI_PROFILE, createGeminiStreamDecoder } from '@tokedex/codecs/google';
import { createResponsesStreamDecoder, OPENAI_RESPONSES_PROFILE } from '@tokedex/codecs/responses';
import type { ModelStreamEvent } from '@tokedex/core/ir';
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
const route = { provider: { name: 'openai' }, model: 'gpt-test', deploymentId: 'dep-1' };
const testCutPolicy = { outputTokensPerSecond: 200, stopBoundMs: 750, relayLagBoundMs: 0 };
// Four times testCutPolicy's 200 tok/s over the unseen window and its 750 ms stop bound.
const unseen = (from: number, cutAt: number) => Math.ceil(800 * (cutAt - from + 750) / 1_000);

function chat(observer: LifecycleObserver<RouterLifecycleEvent>, events: readonly Record<string, unknown>[]): void {
  for (const event of events) observer({ ...base, ...event } as unknown as RouterLifecycleEvent);
}

const refused: RouterErrorData = { kind: 'Provider', subkind: 'ServiceUnavailable', provider: 'openai', model: 'gpt-test', message: 'overloaded', statusCode: 503 };
const dropped: RouterErrorData = { kind: 'Network', subkind: 'Timeout', provider: 'openai', model: 'gpt-test', message: 'timed out' };

describe('the spend meter', () => {


  it('charges only the successful attempt after a bare HTTP 404', () => {
    const { observer, settled, meter } = harness();
    chat(observer, [
      { stage: 'pre-submit', request: {} },
      { stage: 'error', durationMs: 1, error: { ...refused, subkind: 'BadRequest', statusCode: 404, message: '' } },
      { stage: 'pre-submit', request: {}, routeIndex: 1 },
      { stage: 'completion', durationMs: 5, response: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } },
    ]);
    meter.finish();
    assert.deepEqual(settled.map(({ pricing, costNanoUsd }) => [pricing, costNanoUsd]), [['none', 0], ['priced', 3_000_000]]);
  });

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
    // Only a native search model searches every time. A translated Chat
    // request can instead run a client function without searching at all.
    const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    const completed = { stage: 'completion', durationMs: 1, response: { usage } };
    const translated = { stage: 'pre-submit', request: { tools: [{ type: 'web_search' }] } };
    assert.equal(run([{ stage: 'pre-submit', request: { web_search_options: {} } }, completed]), 3_000_000 + 10_000_000);
    assert.equal(run([translated, completed]), 3_000_000);
    assert.equal(run([translated, { ...completed, result: { responses: [{
      usage, extensions: { 'anthropic.messages': {} }, output: [{ ...search('failed'), status: 'failed' }],
    }] } }]), 3_000_000);
    assert.equal(run([translated, { ...completed, result: { responses: [{ usage, output: [search('ok')] }] } }]), 3_000_000 + 10_000_000);
    // A canonical stream announcing two (one twice) before it was cut off.
    const canonical = (event: Record<string, unknown>) => ({ ...event, protocol: 'responses' });
    assert.equal(run([
      canonical({ stage: 'pre-submit', request: {} }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.output_item.added', item: search('a') } } }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.output_item.done', item: search('a') } } }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.output_item.done', item: search('b') } } }),
    ]), 20_000_000);
  });

  it('charges the provider search total once across citations, choices and repeated stream terminals', () => {
    const input = { ...PRICE, toolCalls: { web_search: '0.005' } };
    const prices: Pricer = { prices: () => [{ input, card: compilePriceCard(input), source: 'catalogue', version: 'catalogue:test' }] };
    const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    const response = (count: unknown, ids = ['a']) => ({
      usage, output: ids.map((id) => ({ type: 'web_search_call', id, status: 'completed' })),
      extensions: { 'tokedex.usage': { web_search: count } },
    });
    const cost = (...events: Record<string, unknown>[]) => {
      const { meter, observer, settled } = harness(0, 0, prices);
      chat(observer, [{ stage: 'pre-submit', request: { tools: [{ type: 'web_search' }] } }, ...events]);
      meter.finish();
      return settled[0]?.costNanoUsd;
    };
    const completion = (count: unknown, ids?: string[]) => ({
      stage: 'completion', response: { usage }, result: { responses: [response(count, ids)] },
    });
    const tokens = 3_000_000;
    assert.equal(cost(completion(3)), tokens + 15_000_000);
    assert.equal(cost(completion(2, [])), tokens + 10_000_000);
    assert.equal(cost(completion(0)), tokens);
    for (const invalid of [undefined, null, '2', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.equal(cost(completion(invalid)), tokens + 5_000_000);
    const terminal = (id: string) => ({
      stage: 'chunk', protocol: 'responses', event: { event: { type: 'response.completed', response: response(3, [id]) } },
    });
    assert.equal(cost(terminal('a'), terminal('a'), terminal('b')), tokens + 15_000_000);
  });

  it('retains the search count and tokens for repricing when only token rates are known', () => {
    const { meter, observer, settled } = harness();
    const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
    const search = { type: 'web_search_call', id: 'search', status: 'completed' };
    chat(observer, [
      { stage: 'pre-submit', request: {} },
      { stage: 'completion', durationMs: 1, response: { usage }, result: { responses: [{ output: [search], usage }] } },
    ]);
    meter.finish();
    assert.equal(settled[0]?.pricing, 'unpriced');
    assert.deepEqual(settled[0]?.usage, { inputTokens: 10, outputTokens: 5 });
    assert.deepEqual(settled[0]?.usageDetail?.toolCalls, { web_search: 1 });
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
    // A translated call records two queries, both also in grounding. They cost
    // exactly two searches, even when a stream repeats the call.
    const translated = {
      type: 'web_search_call', id: 'translated', action: { type: 'search', query: 'a', queries: ['a', 'b'] },
      extensions: { 'google.gemini': { toolType: 'GOOGLE_SEARCH_WEB' } },
    };
    const translatedAnswer = { ...grounded(['a', 'b']), output: [translated] };
    assert.equal(run([
      canonical({ stage: 'pre-submit', request: {} }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.output_item.added', item: translated } } }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.output_item.done', item: translated } } }),
      canonical({ stage: 'chunk', event: { event: { type: 'response.completed', response: translatedAnswer } } }),
    ]), tokens + 28_000_000);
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

describe('the spend meter: a stream cut before its usage', () => {
  // A deployment that declares MiniMax-M4's ceiling, and a request that names no max_tokens.
  const CEILING = 524_288;
  function streamHarness(plan: Partial<MeterPlan> = {}, outputBound?: number) {
    const settled: SpendSettlement[] = [];
    let now = 0;
    const meter = createRequestMeter({
      requestId: 'req_mock_cut_stream', admittedAt: 0, scopes: [{ kind: 'key', id: 'K' }], pricer,
      settle: (entry) => settled.push(entry), now: () => now,
      inputEstimate: () => 10, outputBound: () => outputBound, warn: () => undefined,
    });
    // The wall clock stands still: a stream's window is timed by its own monotonic clock.
    const streamClock = createStreamClock(() => now);
    const observer = meter.observer({ streamed: true, streamClock, streamCutPolicyFor: () => testCutPolicy, signedCredentialOrigin: () => 'environment', reasoningEnabled: () => false, outputCeiling: () => CEILING, ...plan });
    const at = (ms: number, events: readonly Record<string, unknown>[]) => { now = ms; chat(observer, events); };
    const cut = (ms: number) => { now = ms; streamClock.cut(); meter.finish(); };
    /** The stream is cancelled at `ms`; cleanup runs until `after`, and only then is the meter finished. */
    const cutThenClean = (ms: number, after: number) => { now = ms; streamClock.cut(); now = after; meter.finish(); };
    // A priced estimate is marked by its pricing, as an attempt without usage is today.
    const charged = () => settled.map((entry) => [entry.pricing, entry.usage?.outputTokens]);
    at(0, [{ stage: 'route-select', route }, { stage: 'pre-submit', request: {} }]);
    return { at, cut, cutThenClean, charged, settled, observer };
  }
  const responses = (event: Record<string, unknown>) => ({ stage: 'chunk', protocol: 'responses', event: { event } });
  it('settles a cancelled Chat stream from the text and tool arguments it relayed, marked estimated', () => {
    const s = streamHarness();
    s.at(1_000, [{ stage: 'chunk', delta: { text: 'abcdefgh' } }]);
    s.at(1_500, [{ stage: 'chunk', delta: { toolCallDelta: { argumentsChunk: '{"a":1}' } } }]);
    s.cut(4_700);
    assert.deepEqual(s.charged(), [['estimated', 15 + unseen(1_500, 4_700)]]);
    assert.ok(15 + unseen(1_500, 4_700) < CEILING);
  });

  it('uses the timed estimate on cancellation and the full allowance on a break without a cancellation', () => {
    for (const ending of ['cancel', 'break'] as const) {
      const s = streamHarness({ reasoningEnabled: () => true });
      // Reasoning that streams as text is counted, so the window starts at the last relayed output.
      s.at(1_000, [responses({ type: 'response.reasoning_text.delta', delta: 'thinking' })]);
      s.at(2_000, [responses({ type: 'response.output_text.delta', delta: 'answer' }), responses({ type: 'response.custom_tool_call_input.delta', delta: 'run' })]);
      if (ending === 'cancel') s.cut(4_700);
      else s.at(4_700, [{ stage: 'error', durationMs: 1, error: dropped }]);
      assert.deepEqual(s.charged(), [['estimated', ending === 'cancel' ? 17 + unseen(2_000, 4_700) : CEILING]], ending);
    }
  });

  it('times visible reasoning followed by ciphertext carried only in the item replay state from dispatch', () => {
    const s = streamHarness({ reasoningEnabled: () => true });
    const item = { type: 'reasoning', id: 'rs_1', content: [], summary: [] };
    s.at(1_000, [responses({ type: 'response.output_item.added', item: { ...item, status: 'in_progress' } }),
      responses({ type: 'response.reasoning_text.delta', delta: 'step' })]);
    s.at(2_000, [responses({ type: 'response.output_item.done', item: {
      ...item, status: 'completed',
      providerState: [{ type: 'openai.reasoning', itemId: 'rs_1', encryptedContent: 'opaque' }],
    } })]);
    s.at(3_000, [responses({ type: 'response.output_item.added', item: { type: 'message', id: 'msg_1', status: 'in_progress', role: 'assistant', content: [] } }),
      responses({ type: 'response.output_text.delta', delta: 'ok' })]);
    s.cut(4_700);
    assert.deepEqual(s.charged(), [['estimated', 6 + unseen(0, 4_700)]]);
  });

  it('counts reasoning it did not see from the dispatch: a summary, an opaque state, or nothing streamed yet', () => {
    const hidden: readonly (readonly Record<string, unknown>[])[] = [
      [responses({ type: 'response.reasoning_summary_text.delta', delta: 'summary' })],
      [responses({ type: 'response.provider_replay_state.added', outputIndex: 0, itemId: 'rs_1', state: { type: 'anthropic.redacted_thinking', data: 'opaque' } })],
      [responses({ type: 'response.provider_replay_state.added', outputIndex: 0, itemId: 'rs_1', state: { type: 'openai.reasoning', itemId: 'rs_1', encryptedContent: 'opaque' } })],
      [],
    ];
    for (const events of hidden) {
      const s = streamHarness({ reasoningEnabled: () => true });
      s.at(3_000, [...events, responses({ type: 'response.output_text.delta', delta: 'ok' })]);
      s.cut(4_700);
      const relayed = events.length === 1 && JSON.stringify(events).includes('summary') ? 9 : 2;
      assert.deepEqual(s.charged(), [['estimated', relayed + unseen(0, 4_700)]], JSON.stringify(events));
    }
    // A reasoning model cancelled before anything streamed uses the whole window.
    const minimax = streamHarness({ reasoningEnabled: () => true });
    minimax.cut(4_700);
    assert.deepEqual(minimax.charged(), [['estimated', 4_360]]);
    // Some reasoning streamed as text, and more came only as a summary or a redacted block: still timed from the dispatch.
    for (const hiddenPart of [responses({ type: 'response.reasoning_summary_text.delta', delta: 'sum' }),
      responses({ type: 'response.provider_replay_state.added', outputIndex: 1, itemId: 'rs_2', state: { type: 'anthropic.redacted_thinking', data: 'opaque' } })]) {
      const mixed = streamHarness({ reasoningEnabled: () => true });
      mixed.at(1_000, [responses({ type: 'response.reasoning_text.delta', delta: 'step' }), hiddenPart]);
      mixed.at(3_000, [responses({ type: 'response.output_text.delta', delta: 'ok' })]);
      mixed.cut(4_700);
      const relayed = JSON.stringify(hiddenPart).includes('summary') ? 9 : 6;
      assert.deepEqual(mixed.charged(), [['estimated', relayed + unseen(0, 4_700)]], JSON.stringify(hiddenPart));
    }
    // MiniMax streams its visible signed thinking.
    const signed = streamHarness({ reasoningEnabled: () => true });
    signed.at(1_000, [responses({ type: 'response.reasoning_text.delta', delta: 'step' }),
      responses({ type: 'response.provider_replay_state.added', outputIndex: 0, itemId: 'rs_1', state: { type: 'minimax.thinking', signature: 'sig' } })]);
    signed.cut(4_700);
    assert.deepEqual(signed.charged(), [['estimated', 4 + unseen(1_000, 4_700)]]);
  });

  it('charges the unseen window at four times the AA output speed of the model', () => {
    const s = streamHarness({ streamCutPolicyFor: () => ({ outputTokensPerSecond: 50, stopBoundMs: 0, relayLagBoundMs: 0 }) });
    s.at(1_000, [{ stage: 'chunk', delta: { text: 'abc' } }]);
    s.cut(2_000);
    // Three relayed bytes, then one unseen second at 4 × 50 tok/s.
    assert.deepEqual(s.charged(), [['estimated', 3 + 200]]);
  });

  it('times a deployment that does not reason from its last relayed output, or its dispatch before any', () => {
    const quiet = streamHarness();
    quiet.cut(4_700);
    assert.deepEqual(quiet.charged(), [['estimated', unseen(0, 4_700)]]);
    const visible = streamHarness();
    visible.at(2_000, [{ stage: 'chunk', delta: { text: 'abc' } }]);
    visible.cut(4_700);
    assert.deepEqual(visible.charged(), [['estimated', 3 + unseen(2_000, 4_700)]]);
  });

  it('uses dispatch under unknown buffering and subtracts a reviewed relay lag when available', () => {
    for (const [policy, anchor] of [[{ outputTokensPerSecond: 200, stopBoundMs: 750 }, 0],
      [{ ...testCutPolicy, relayLagBoundMs: 800 }, 1_200]] as const) {
      const s = streamHarness({ streamCutPolicyFor: () => policy });
      s.at(2_000, [{ stage: 'chunk', delta: { text: 'abc' } }]);
      s.cut(4_700);
      assert.deepEqual(s.charged(), [['estimated', 3 + unseen(anchor, 4_700)]]);
    }
  });

  it.each([
    ['code_interpreter_call_code', 'value'],
    ['mcp_call_arguments', 'value'],
    ['function_call_arguments', 'value'],
    ['custom_tool_call_input', 'value'],
    ['refusal', 'refusal'],
    ['audio.transcript', 'transcript'],
  ])('counts %s deltas and only the extra bytes in complete payloads', (family, field) => {
    const base = { itemId: 'output', outputIndex: 0, contentIndex: 0 };
    const sendDelta = (s: ReturnType<typeof streamHarness>) => s.at(1_000, [
      responses({ ...base, type: `response.${family}.delta`, delta: 'é' }),
      responses({ ...base, type: `response.${family}.delta`, delta: 'x' }),
    ]);
    const partial = streamHarness();
    sendDelta(partial);
    partial.cut(1_000);
    assert.deepEqual(partial.charged(), [['estimated', 3 + unseen(1_000, 1_000)]]);
    for (const prefixSeen of [false, true]) {
      const whole = streamHarness();
      if (prefixSeen) sendDelta(whole);
      whole.at(1_000, [responses({ ...base, type: `response.${family}.done`, [field]: 'éx猫' })]);
      whole.cut(1_000);
      assert.deepEqual(whole.charged(), [['estimated', 6 + unseen(1_000, 1_000)]], String(prefixSeen));
    }
  });

  it('counts each refusal and audio transcript part once across deltas, part completion and item completion', () => {
    const s = streamHarness();
    const base = { itemId: 'output', outputIndex: 0 };
    const content = [{ type: 'refusal', refusal: 'no' }, { type: 'output_audio', transcript: 'hi' }];
    s.at(1_000, [responses({ ...base, type: 'response.refusal.delta', contentIndex: 0, delta: 'no' }),
      responses({ ...base, type: 'response.content_part.done', contentIndex: 1, part: content[1] }),
      responses({ ...base, type: 'response.output_item.done', item: { id: 'output', type: 'message', role: 'assistant', content } })]);
    s.cut(1_000);
    assert.deepEqual(s.charged(), [['estimated', 4 + unseen(1_000, 1_000)]]);
  });

  it('never charges more than the output the request allowed, or the ceiling without one', () => {
    const bounded = streamHarness({}, 100);
    bounded.at(1_000, [{ stage: 'chunk', delta: { text: 'x'.repeat(40) } }]);
    bounded.cut(4_700);
    assert.deepEqual(bounded.charged(), [['estimated', 100]]);
    const long = streamHarness({ reasoningEnabled: () => true });
    long.cut(1_000_000);
    assert.deepEqual(long.charged(), [['estimated', CEILING]]);
  });

  it('never charges less than it relayed, even past the output the request allowed', () => {
    const over = streamHarness({}, 32);
    over.at(1_000, [{ stage: 'chunk', delta: { text: 'x'.repeat(80) } }]);
    over.cut(4_700);
    assert.deepEqual(over.charged(), [['estimated', 80]]);
  });

  it('times the window by the stream clock at the cut, held before cleanup, and never below zero', () => {
    const held = streamHarness();
    held.at(1_000, [{ stage: 'chunk', delta: { text: 'abc' } }]);
    held.cutThenClean(4_700, 60_000);
    assert.deepEqual(held.charged(), [['estimated', 3 + unseen(1_000, 4_700)]]);
    // A cut read before the last output's instant still charges what was relayed and the grace.
    const behind = streamHarness();
    behind.at(15_000, [{ stage: 'chunk', delta: { text: 'abc' } }]);
    behind.cut(11_000);
    assert.deepEqual(behind.charged(), [['estimated', 3 + unseen(0, 0)]]);
  });

  it('keeps the ceiling for buffered calls, missing deployment facts and provider fallbacks', () => {
    const fallback: ProviderFallbackTarget = { model: 'gpt-test-mini', maxTokens: 4 };
    for (const plan of [{ streamed: false }, { streamCutPolicyFor: () => undefined }, { reasoningEnabled: () => undefined }, { providerFallbacks: [fallback] }] as const) {
      const s = streamHarness(plan);
      s.at(1_000, [{ stage: 'chunk', delta: { text: 'abc' } }]);
      s.cut(4_700);
      assert.equal(s.settled[0]?.usage?.outputTokens, CEILING, JSON.stringify(plan));
      assert.equal(s.settled[0]?.pricing, 'estimated');
    }
  });

  it('keeps the full allowance until an environment credential is proved at signing', () => {
    for (const origin of ['environment', 'global', 'workspace', undefined] as const) {
      const s = streamHarness({ signedCredentialOrigin: () => origin });
      s.cut(1_000);
      assert.deepEqual(s.charged(), [['estimated', origin === 'environment' ? unseen(0, 1_000) : CEILING]], origin);
    }
  });

  it('prices a usage the provider reported exactly as before, however the stream ended', () => {
    const usage = { inputTokens: 7, outputTokens: 3, totalTokens: 10 };
    const completed = streamHarness();
    completed.at(1_000, [{ stage: 'chunk', delta: { text: 'abc' } }, { stage: 'completion', durationMs: 1, response: { usage } }]);
    // A usage frame that arrived before the cut is the call's, not an estimate.
    const framed = streamHarness();
    framed.at(1_000, [{ stage: 'chunk', delta: { text: 'abc', usage } }]);
    framed.cut(4_700);
    for (const s of [completed, framed]) assert.deepEqual(s.settled.map((entry) => [entry.pricing, entry.usage]), [['priced', { inputTokens: 7, outputTokens: 3 }]]);
    // An input Anthropic's message_start reported is kept beside the relayed output.
    const opened = streamHarness();
    opened.at(500, [responses({ type: 'response.created', response: { id: 'r', status: 'in_progress', output: [], usage: { inputTokens: 42, outputTokens: 0, totalTokens: 42 } } })]);
    opened.at(1_000, [responses({ type: 'response.output_text.delta', delta: 'hi' })]);
    opened.cut(4_700);
    assert.equal(opened.settled[0]?.pricing, 'estimated');
    assert.equal(opened.settled[0]?.usage?.inputTokens, 42);
    assert.equal(opened.settled[0]?.usage?.outputTokens, 2 + unseen(1_000, 4_700));
  });
});

describe('the spend meter: a cut stream, through the real decoders', () => {
  const CEILING = 524_288;
  function decoded(protocol: 'messages' | 'responses' | 'google', plan: Partial<MeterPlan> = {}, outputBound?: number, origin: 'anthropic' | 'minimax' = 'anthropic', hasProfile = true) {
    const settled: SpendSettlement[] = [];
    let now = 0;
    const meter = createRequestMeter({
      requestId: 'req_mock_decoded', admittedAt: 0, scopes: [{ kind: 'key', id: 'K' }], pricer,
      settle: (entry) => settled.push(entry), now: () => 0,
      inputEstimate: () => 10, outputBound: () => outputBound, warn: () => undefined,
    });
    const streamClock = createStreamClock(() => now);
    const providerUsage = createProviderUsageChannel();
    const observer = meter.observer({ streamed: true, streamClock, providerUsage, streamCutPolicyFor: () => testCutPolicy, signedCredentialOrigin: () => 'environment', reasoningEnabled: () => true, outputCeiling: () => CEILING, ...plan });
    const selected = protocol === 'google' && hasProfile ? { ...route, provider: { ...route.provider, profile: GEMINI_PROFILE } } : route;
    chat(observer, [{ stage: 'route-select', route: selected }, { stage: 'pre-submit', request: {}, protocol }]);
    const anthropic = createAnthropicStreamDecoder({ profile: ANTHROPIC_MESSAGES_PROFILE, publicResponseIdFor: () => 'resp_public' }, origin, { onUsage: providerUsage.report });
    const responses = createResponsesStreamDecoder({ profile: OPENAI_RESPONSES_PROFILE, publicResponseIdFor: () => 'resp_public' });
    const gemini = createGeminiStreamDecoder({ profile: GEMINI_PROFILE, publicResponseIdFor: () => 'resp_public' });
    const relay = (events: readonly ModelStreamEvent[]) => chat(observer, events.map((event) => ({ stage: 'chunk', protocol, event })));
    return {
      /** Native Anthropic frames at `ms`, as the provider sent them. */
      messages: (ms: number, frames: readonly Record<string, unknown>[]) => { now = ms; for (const frame of frames) relay(anthropic.decode(String(frame['type']), frame)); },
      /** Native Responses frames at `ms`. */
      responses: (ms: number, frames: readonly Record<string, unknown>[]) => { now = ms; for (const frame of frames) relay(responses.decode(frame)); },
      google: (ms: number, part: Record<string, unknown>) => { now = ms; relay(gemini.decode({ responseId: 'native', modelVersion: 'fixture-model', candidates: [{ content: { role: 'model', parts: [part] } }] })); },
      cut: (ms: number) => { now = ms; streamClock.cut(); meter.finish(); },
      output: () => settled.map((entry) => [entry.pricing, entry.usage?.outputTokens]),
      settled,
    };
  }
  const messageStart = { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 1 } } };
  const block = (index: number, content_block: Record<string, unknown>) => ({ type: 'content_block_start', index, content_block });
  const delta = (index: number, value: Record<string, unknown>) => ({ type: 'content_block_delta', index, delta: value });
  const stop = (index: number) => ({ type: 'content_block_stop', index });
  const responseCreated = { type: 'response.created', sequence_number: 0, response: { id: 'resp_1', object: 'response', status: 'in_progress', model: 'gpt-test', output: [], created_at: 1 } };

  it('times reasoning from the dispatch when Anthropic redacts part of it, though other thinking streamed', () => {
    const s = decoded('messages');
    s.messages(1_000, [messageStart, block(0, { type: 'thinking', thinking: '', signature: '' }), delta(0, { type: 'thinking_delta', thinking: 'step' }), delta(0, { type: 'signature_delta', signature: 'sig' }), stop(0)]);
    s.messages(2_000, [block(1, { type: 'redacted_thinking', data: 'opaque' }), stop(1)]);
    s.messages(5_000, [block(2, { type: 'text', text: '' }), delta(2, { type: 'text_delta', text: 'answer!!' })]);
    s.cut(5_000);
    // The dispatch is the anchor even though the provider also streamed thinking text.
    assert.deepEqual(s.output(), [['estimated', 12 + unseen(0, 5_000)]]);
  });

  it('uses dispatch for signed Anthropic summaries and the last output for signed MiniMax thinking', () => {
    for (const origin of ['anthropic', 'minimax'] as const) {
      const s = decoded('messages', {}, undefined, origin);
      s.messages(1_000, [messageStart, block(0, { type: 'thinking', thinking: '', signature: '' }), delta(0, { type: 'thinking_delta', thinking: 'step' }), delta(0, { type: 'signature_delta', signature: 'sig' }), stop(0)]);
      s.messages(5_000, [block(1, { type: 'text', text: '' }), delta(1, { type: 'text_delta', text: 'answer!!' })]);
      s.cut(5_000);
      assert.deepEqual(s.output(), [['estimated', 12 + unseen(origin === 'anthropic' ? 0 : 5_000, 5_000)]], origin);
    }
  });

  it('times an open Anthropic thinking block from dispatch before the signature arrives', () => {
    const s = decoded('messages');
    s.messages(3_000, [messageStart, block(0, { type: 'thinking', thinking: '', signature: '' }), delta(0, { type: 'thinking_delta', thinking: 'step' })]);
    s.cut(5_000);
    assert.deepEqual(s.output(), [['estimated', 4 + unseen(0, 5_000)]]);
  });

  it('times Gemini thought summaries from dispatch with or without a thought signature', () => {
    for (const signature of [undefined, 'c2ln']) {
      const s = decoded('google', {}, undefined, 'anthropic', signature === undefined);
      s.google(1_000, { text: 'step', thought: true });
      s.google(5_000, { text: 'answer!!', thoughtSignature: signature });
      s.cut(5_000);
      assert.deepEqual(s.output(), [['estimated', 12 + unseen(0, 5_000)]], String(signature));
    }
  });

  it('times reasoning from the dispatch when a Responses reasoning item carries encrypted content or a summary, though some streamed as text', () => {
    for (const reasoning of [{ summary: [], encrypted_content: 'opaque' }, { summary: [{ type: 'summary_text', text: 'brief' }] }]) {
      const s = decoded('responses');
      s.responses(1_000, [responseCreated, { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { type: 'reasoning', id: 'rs_1', status: 'in_progress', summary: [] } },
        { type: 'response.reasoning_text.delta', sequence_number: 2, item_id: 'rs_1', output_index: 0, content_index: 0, delta: 'step' },
        { type: 'response.output_item.done', sequence_number: 3, output_index: 0, item: { type: 'reasoning', id: 'rs_1', status: 'completed', ...reasoning } }]);
      s.responses(5_000, [{ type: 'response.output_item.added', sequence_number: 4, output_index: 1, item: { type: 'message', id: 'msg_1', status: 'in_progress', role: 'assistant', content: [] } },
        { type: 'response.output_text.delta', sequence_number: 5, item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'answer!!', logprobs: [] }]);
      s.cut(5_000);
      // The 12 visible bytes are charged alongside the window from dispatch.
      assert.deepEqual(s.output(), [['estimated', 12 + unseen(0, 5_000)]], JSON.stringify(reasoning));
    }
  });

  it('counts tool input a Responses item carries whole, and input already streamed as deltas once', () => {
    for (const streamedFirst of [false, true]) {
      const s = decoded('responses', { reasoningEnabled: () => false });
      const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"city":"Paris"}' };
      s.responses(1_000, [responseCreated, { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...call, status: 'in_progress', arguments: '' } },
        ...(streamedFirst ? [{ type: 'response.function_call_arguments.delta', sequence_number: 2, item_id: 'fc_1', output_index: 0, delta: '{"city":"Paris"}' }] : []),
        { type: 'response.output_item.done', sequence_number: 3, output_index: 0, item: { ...call, status: 'completed' } },
        // A second item still open, so the cut is not in the tail after every item is done.
        { type: 'response.output_item.added', sequence_number: 4, output_index: 1, item: { type: 'message', id: 'msg_1', status: 'in_progress', role: 'assistant', content: [] } }]);
      s.cut(1_000);
      assert.deepEqual(s.output(), [['estimated', 16 + unseen(1_000, 1_000)]], String(streamedFirst));
    }
  });

  it('keeps all 80 bytes of Responses tool arguments carried only on item done against a 32-token request bound', () => {
    const s = decoded('responses', { streamCutPolicyFor: () => undefined, reasoningEnabled: () => false }, 32);
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup' };
    s.responses(1_000, [responseCreated,
      { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...call, status: 'in_progress', arguments: '' } },
      { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: { ...call, status: 'completed', arguments: JSON.stringify({ x: 'x'.repeat(72) }) } },
    ]);
    s.cut(1_000);
    assert.deepEqual(s.output(), [['estimated', 80]]);
  });

  it('keeps the old allowance on the tail where Anthropic has counted usage it has not yet sent', () => {
    const tail = decoded('messages', { reasoningEnabled: () => false });
    tail.messages(1_000, [messageStart, block(0, { type: 'text', text: '' }), delta(0, { type: 'text_delta', text: 'done' }), stop(0)]);
    tail.cut(1_000);
    assert.deepEqual(tail.output(), [['estimated', CEILING]]);
    // Cut while its text block is still open, the same stream is timed.
    const open = decoded('messages', { reasoningEnabled: () => false });
    open.messages(1_000, [messageStart, block(0, { type: 'text', text: '' }), delta(0, { type: 'text_delta', text: 'done' })]);
    open.cut(1_000);
    assert.deepEqual(open.output(), [['estimated', 4 + unseen(1_000, 1_000)]]);
  });

  it('prices final Anthropic usage on an empty turn cut before message_stop', () => {
    const s = decoded('messages', { streamCutPolicyFor: () => undefined });
    s.messages(0, [messageStart]);
    s.messages(1_000, [{ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 23_000 } }]);
    s.cut(1_000);
    assert.deepEqual(s.settled.map((entry) => [entry.pricing, entry.usage]), [['priced', { inputTokens: 7, outputTokens: 23_000 }]]);
  });

  it('estimates an empty Anthropic pause_turn cut before message_stop', () => {
    const s = decoded('messages');
    s.messages(0, [messageStart]);
    s.messages(1_000, [{ type: 'message_delta', delta: { stop_reason: 'pause_turn', stop_sequence: null }, usage: { output_tokens: 0 } }]);
    s.cut(1_000);
    assert.deepEqual(s.settled.map((entry) => [entry.pricing, entry.usage]), [['estimated', { inputTokens: 7, outputTokens: unseen(0, 1_000) }]]);
  });

  it('estimates an empty Anthropic turn cut after a nonterminal usage update', () => {
    const s = decoded('messages');
    s.messages(0, [messageStart]);
    s.messages(1_000, [{ type: 'message_delta', delta: { stop_reason: null, stop_sequence: null }, usage: { output_tokens: 1 } }]);
    s.cut(1_000);
    assert.deepEqual(s.output(), [['estimated', unseen(0, 1_000)]]);
  });

  it('keeps the allowances for provider fallbacks when an Anthropic usage update lacks the terminal response', () => {
    const s = decoded('messages', { providerFallbacks: [{ model: 'fallback-test', maxTokens: 32 }] });
    s.messages(0, [messageStart]);
    s.messages(1_000, [{ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 23_000 } }]);
    s.cut(1_000);
    assert.deepEqual(s.output(), [['estimated', CEILING], ['estimated', 32]]);
  });
});
