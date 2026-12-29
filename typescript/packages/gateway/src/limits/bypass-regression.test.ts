// The budget-bypass regression suite: every way a competitor's budgets have
// been walked around, tried against the gateway. Each case names the behaviour
// it holds, not the report that found it.
//
// Prices are set by override at $1,000,000 per million tokens, a dollar a
// token, so each upstream answer (5 in, 2 out) costs exactly $7 and a budget's
// arithmetic reads plainly.

import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { NANO_USD_PER_USD, type EntityId } from '../access/contract/index.js';
import { MASTER } from '../access/access.fixtures.js';
import { createObservabilityRecorder } from '../observability/observability-recorder.js';
import type { OtelExportRecord } from '../observability/otel.js';
import { DEFAULT_UNREPORTED_CONTEXT_TOKENS, REFERENCED_IMAGE_INPUT_TOKENS } from './dispatched-input.js';
import { effectiveRates, flatEndpoint, installedMetadataWith, perCallNano, scheduledMetadata, tokenNano } from '../pricing/catalogue-prices.fixtures.js';
import { MASTER_KEY, MEMBER, OWNER, T0, cacheTtlModel, limitsHarness, mintPlaygroundKey, namedFallbackModels, pricedModelOn, widenedFallbackTargets, type LimitsHarness, type UpstreamRequest } from './limits.fixtures.js';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import type { DeploymentPriceInputs } from '../pricing/pricer.js';

const DOLLAR = '1000000';
const usd = (value: number) => Math.round(value * NANO_USD_PER_USD);
const COST = usd(7);

async function spentOn(harness: LimitsHarness, keyId: string): Promise<number> {
  return harness.ledger.spent({ kind: 'key', id: keyId }, 'total', harness.now);
}

async function status(response: Promise<Response>): Promise<number> {
  const answered = await response;
  await answered.arrayBuffer();
  return answered.status;
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

/** A Chat model on the OpenAI Chat wire, and the upstream identity its price is keyed by. */
const CHAT_MODEL = pricedModelOn('openai.chat-completions', 'openai.chat-completions');
const CHAT = { model: CHAT_MODEL.model, key: { provider: CHAT_MODEL.provider, model: CHAT_MODEL.upstream } } as const;

/** A Responses model on the OpenAI Responses wire whose card charges web search a fee above zero, so the fee cases can tell it from none. */
const SEARCHING_MODEL = pricedModelOn('openai.responses', 'openai.responses',
  { label: 'a web search fee above zero', test: (prices) => prices.toolCalls.web_search !== undefined && perCallNano(prices.toolCalls.web_search) > 0 });
const SEARCHING = { model: SEARCHING_MODEL.model, key: { provider: SEARCHING_MODEL.provider, model: SEARCHING_MODEL.upstream } } as const;
const SEARCH_NANO = perCallNano(SEARCHING_MODEL.prices.toolCalls.web_search!);
const searchTokensNano = (input: number, output: number) => {
  const rates = effectiveRates(SEARCHING_MODEL.prices, input);
  return tokenNano([input, rates.input], [output, rates.output]);
};

const encoder = new TextEncoder();

/** An OpenAI stream that sends its usage frame only when `usage` is set, as upstreams do for `include_usage`. */
function chatStream(usage: boolean): Response {
  const frame = (body: Record<string, unknown>) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'upstream', ...body })}\n\n`;
  const text = frame({ choices: [{ index: 0, delta: { role: 'assistant', content: 'hi there' }, finish_reason: null }] })
    + frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    + (usage ? frame({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) : '')
    + 'data: [DONE]\n\n';
  return new Response(encoder.encode(text), { headers: { 'content-type': 'text/event-stream' } });
}

function usagelessCompletion(): Response {
  return Response.json({ id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'upstream', choices: [{ index: 0, message: { role: 'assistant', content: 'hi there' }, finish_reason: 'stop' }] });
}

/** An answer that says `hi there` and leaves out what it used, buffered or streamed. */
function usagelessAnswer(wire: 'messages' | 'google' | 'responses', model: string, stream: boolean): Response {
  const text = 'hi there';
  const message = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  const claude = { id: 'msg_1', type: 'message', role: 'assistant', model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null };
  const whole = { messages: claude, google: { candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }], modelVersion: model },
    responses: { id: 'resp_1', object: 'response', created_at: 1, model, status: 'completed', output: [message] } }[wire];
  if (!stream) return Response.json(whole);
  const events: readonly Readonly<Record<string, unknown>>[] = { google: [{ ...whole }],
    messages: [
      { type: 'message_start', message: { ...claude, content: [], stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } }, { type: 'message_stop' }],
    responses: [
      { type: 'response.created', response: { ...whole, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text, logprobs: [] },
      { type: 'response.output_text.done', item_id: 'msg_1', output_index: 0, content_index: 0, text, logprobs: [] },
      { type: 'response.content_part.done', item_id: 'msg_1', output_index: 0, content_index: 0, part: message.content[0] },
      { type: 'response.output_item.done', output_index: 0, item: message }, { type: 'response.completed', response: whole },
    ].map((event, index) => ({ ...event, sequence_number: index })) }[wire];
  return new Response(encoder.encode(events.map((event) => `${typeof event['type'] === 'string' ? `event: ${event['type']}\n` : ''}data: ${JSON.stringify(event)}\n\n`).join('')), { headers: { 'content-type': 'text/event-stream' } });
}

function streamOptions(body: unknown): unknown {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['stream_options'] : undefined;
}

/** The cost of each span the gateway recorded, as its terminal reported it. */
function spanCosts(): { readonly observability: ReturnType<typeof createObservabilityRecorder>; terminals(): readonly { readonly costUsd?: number; readonly unpricedModels?: readonly string[] }[] } {
  const calls: OtelExportRecord[] = [];
  const observability = createObservabilityRecorder({ otelDrains: [{ name: 'capture', export: (_payload, call) => { if (call !== undefined) calls.push(call); } }] });
  return { observability, terminals: () => calls.flatMap((call) => ('terminal' in call ? [call.terminal as { readonly costUsd?: number; readonly unpricedModels?: readonly string[] }] : [])) };
}

describe('budget bypasses stay closed', () => {
  const wire = 'google';

  it('prices only providers inside key authority while preserving unknown-price and spent-budget refusals', async () => {
    const compiled = defaultTestAuthority().authority.input as CompiledProviderConfiguration;
    const group = compiled.deploymentGroups.find((entry) => entry.clientDialectId === 'openai.chat-completions'
      && new Set(entry.deploymentIds.map((id) => compiled.deployments.find((deployment) => deployment.deploymentId === id)!.providerId)).size > 1);
    assert.ok(group, 'the invented catalogue has a multi-provider Chat group');
    const deployments = compiled.deployments.filter((deployment) => group.deploymentIds.includes(deployment.deploymentId));
    const selected = deployments[0]!.providerId;
    const forbidden = deployments.filter((deployment) => deployment.providerId !== selected);
    const harness = await limitsHarness({ modelMetadata: installedMetadataWith(() => []) });
    const scoped = await harness.key({ allowedProviders: [selected] });
    const all = await harness.key();
    const ask = (token: string) => harness.request('chat', token, { model: group.publicModelId });
    for (const deployment of deployments.filter((entry) => entry.providerId === selected)) {
      await harness.price(DOLLAR, { provider: selected, model: deployment.upstreamModelId });
    }
    await harness.budget({ target: { kind: 'key', id: scoped.keyId }, window: 'day', limitNanoUsd: usd(100) });
    await harness.budget({ target: { kind: 'key', id: all.keyId }, window: 'day', limitNanoUsd: usd(100) });
    const contacted: string[] = [];
    harness.upstream.answer = (url) => { contacted.push(url); return undefined; };
    const served = await ask(scoped.token);
    assert.equal(served.status, 200, await served.clone().text());
    await served.arrayBuffer();
    assert.equal(served.headers.get('x-tokedex-provider'), selected);
    const refused = await ask(all.token);
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as { error: { code: string } }).error.code, 'price_unavailable', 'All still checks the unpriced eligible provider');
    assert.equal(contacted.length, 1, 'ordinary unknown-price refusal never dispatches');
    for (const deployment of forbidden) await harness.price(DOLLAR, { provider: deployment.providerId, model: deployment.upstreamModelId });
    assert.equal(await status(ask(scoped.token)), 200, 'pricing the forbidden provider cannot change admission');
    assert.ok(contacted.every((url) => !forbidden.some((deployment) => url.startsWith(deployment.providerApiOrigin))), 'the forbidden transport is never contacted');
    await harness.budget({ target: { kind: 'workspace', id: OWNER }, window: 'day', limitNanoUsd: 1 });
    assert.equal(await status(ask(scoped.token)), 402, 'provider scope cannot bypass an exhausted budget');
    assert.equal(contacted.length, 2);
  });

  it('a workspace budget binds a key that has no budget of its own', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { token } = await harness.key();
    await harness.budget({ target: { kind: 'workspace', id: OWNER }, window: 'month', limitNanoUsd: usd(10) });
    assert.equal(await status(harness.request(wire, token)), 200);
    assert.equal(await status(harness.request(wire, token)), 200, 'admitted while $7 of $10 is spent');
    assert.equal(await status(harness.request(wire, token)), 402, 'refused once the workspace budget is spent');
    assert.equal(harness.upstream.calls, 2, 'the refused request never reached the provider');
  });

  it('an org budget binds every key', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const first = await harness.key();
    const second = await harness.key({ owner: { kind: 'none', userId: null, workspaceId: null } });
    await harness.budget({ target: { kind: 'org' }, window: 'day', limitNanoUsd: usd(7) });
    assert.equal(await status(harness.request(wire, first.token)), 200);
    assert.equal(await status(harness.request(wire, second.token)), 402, 'another key, unowned, is still the org\'s');
  });

  it('stacks: a spent workspace budget refuses a key whose own budget has room', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(100) });
    await harness.budget({ target: { kind: 'workspace', id: OWNER }, window: 'month', limitNanoUsd: usd(5) });
    assert.equal(await status(harness.request(wire, token)), 200);
    const refused = await harness.request(wire, token);
    assert.equal(refused.status, 402);
    assert.match(await refused.text(), /the workspace budget/);
    const view = harness.gate.evaluate({ limitSubject: harness.holder.current().keys.get(keyId)!.limitSubject });
    assert.deepEqual(view.map((budget) => [budget.scope.kind, budget.exhausted]).sort(), [['key', false], ['workspace', true]]);
  });

  it('rotating the key keeps its spend', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(7) });
    assert.equal(await status(harness.request(wire, token)), 200);
    const rotated = await harness.service.mutate(MASTER, {
      action: 'inference_key.rotate', resource: { type: 'inference_key', id: keyId }, plan: (tx) => tx.keys.rotate(keyId, { grace: 'now' }),
    });
    assert.equal(await status(harness.request(wire, rotated.token)), 402, 'the new secret is the same key, and its spend');
  });

  it('deleting, re-creating or editing a budget never resets spend', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key();
    const budgetId = await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(7) });
    assert.equal(await status(harness.request(wire, token)), 200);
    assert.equal(await status(harness.request(wire, token)), 402);
    await harness.service.mutate(MASTER, { action: 'budget.delete', resource: { type: 'budget', id: budgetId }, plan: (tx) => tx.budgets.remove(budgetId as EntityId<'bud'>) });
    assert.equal(await status(harness.request(wire, token)), 200, 'no budget binds');
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(10) });
    assert.equal(await status(harness.request(wire, token)), 402, 're-created, it sees the $14 already spent this month');
    assert.equal(await spentOn(harness, keyId), 2 * COST);
  });

  it('a new lifetime budget counts from its creation, and a later one keeps that baseline', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { keyId, token } = await harness.key();
    assert.equal(await status(harness.request(wire, token)), 200);
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'total', limitNanoUsd: usd(8) });
    assert.equal(await status(harness.request(wire, token)), 200, 'the $7 before the budget existed is not held against it');
    assert.equal(await status(harness.request(wire, token)), 200);
    assert.equal(await status(harness.request(wire, token)), 402);
  });

  it('tracing off, per request or for the whole gateway, still meters and still refuses', async () => {
    for (const observabilityEnabled of [true, false]) {
      const harness = await limitsHarness({ observabilityEnabled });
      await harness.price(DOLLAR);
      const { keyId, token } = await harness.key();
      await harness.budget({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: usd(7) });
      const optOut = { 'x-tokedex-trace': 'false', 'x-tokedex-trace-enabled': 'false' };
      assert.equal(await status(harness.request(wire, token, {}, optOut)), 200);
      assert.equal(await spentOn(harness, keyId), COST, `observability ${observabilityEnabled ? 'on, trace opted out' : 'off'}`);
      assert.equal(await status(harness.request(wire, token, {}, optOut)), 402);
    }
  });

  it('neither the master key nor an admin management key reaches /v1, so neither can spend around a budget', async () => {
    const harness = await limitsHarness();
    await harness.budget({ target: { kind: 'org' }, window: 'day', limitNanoUsd: usd(1) });
    const admin = await harness.service.mutate(MASTER, {
      action: 'management_key.create',
      resource: { type: 'management_key', id: 'pending' },
      plan: (tx) => tx.keys.create({ type: 'management', name: 'admin', owner: { kind: 'none', userId: null, workspaceId: null }, expiresAt: null, preset: 'admin' }),
    });
    assert.equal(await status(harness.request(wire, MASTER_KEY)), 401);
    assert.equal(await status(harness.request(wire, admin.token!)), 401);
    assert.equal(harness.upstream.calls, 0);
  });

  it('every attempt is settled once, under the gateway-minted id its response returns, whatever the client sends', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { token } = await harness.key();
    const spoof = { 'x-tokedex-trace-id': 'req-0001', 'x-request-id': 'req-0001:1', 'request-id': 'req-0001:1', 'x-tokedex-request-id': 'req-0001', 'x-tokedex-trajectory-id': 'req-0001' };
    const requestIds: string[] = [];
    for (let sent = 0; sent < 2; sent += 1) {
      const response = await harness.request(wire, token, {}, spoof);
      assert.equal(response.status, 200);
      await response.arrayBuffer();
      requestIds.push(response.headers.get('x-tokedex-request-id') ?? '');
    }
    assert.equal(new Set(requestIds).size, 2, 'each request has an id of its own');
    for (const requestId of requestIds) assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u, 'minted by the gateway, never the spoofed one');
    const settled = await harness.settlements();
    assert.deepEqual(settled.map((entry) => entry.settlementId), requestIds.map((requestId) => `${requestId}:1`));
    assert.deepEqual(settled.map((entry) => [entry.pricing, entry.costNanoUsd, entry.provider, entry.model]), [
      ['priced', COST, harness.model.provider, harness.model.upstream],
      ['priced', COST, harness.model.provider, harness.model.upstream],
    ]);
    // The key's chain, then the model the request named, in the key's workspace and across the organisation.
    assert.deepEqual(settled[0]?.scopes, [
      { kind: 'key', id: settled[0]!.scopes[0]!.id },
      { kind: 'workspace', id: OWNER },
      { kind: 'org', id: 'org_default' },
      { kind: 'model', id: `${OWNER}:${harness.model.model}` },
      { kind: 'model', id: `org_default:${harness.model.model}` },
    ]);
  });

  it('a stream that opts out of its usage frame is still priced from the usage its upstream is asked for', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR, CHAT.key);
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: 1 });
    const asked: unknown[] = [];
    harness.upstream.answer = (_url, _call, request) => {
      asked.push(streamOptions(request.body));
      return chatStream((streamOptions(request.body) as { include_usage?: unknown } | undefined)?.include_usage === true);
    };
    const response = await harness.request('chat', token, { model: CHAT.model, stream: true, stream_options: { include_usage: false } });
    assert.equal(response.status, 200);
    await response.text();
    await settle();
    assert.deepEqual(asked, [{ include_usage: true }]);
    const [settled] = await harness.settlements();
    assert.deepEqual([settled?.pricing, settled?.costNanoUsd, settled?.usage], ['priced', COST, { inputTokens: 5, outputTokens: 2 }]);
    assert.equal(await status(harness.request('chat', token, { model: CHAT.model })), 402, 'and the budget it spent is closed');
  });

  it('a call whose upstream reports no usage is charged the most it allowed, never nothing', async () => {
    for (const stream of [false, true]) {
      const harness = await limitsHarness();
      await harness.price(DOLLAR, CHAT.key);
      const { keyId, token } = await harness.key();
      // Room for the 12 tokens of output the pre-check prices, not for the input on top.
      await harness.budget({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: usd(20) });
      // An upstream that ignores `include_usage`, or a non-stream answer without `usage`.
      harness.upstream.answer = () => (stream ? chatStream(false) : usagelessCompletion());
      const response = await harness.request('chat', token, { model: CHAT.model, max_tokens: 10, max_completion_tokens: 12, stream });
      assert.equal(response.status, 200);
      await response.text();
      await settle();
      const [settled] = await harness.settlements();
      assert.equal(settled?.pricing, 'estimated', `stream: ${String(stream)}`);
      assert.equal(settled?.usage?.outputTokens, 12, 'the larger of the two output limits the request named');
      assert.ok((settled?.usage?.inputTokens ?? 0) > 0);
      assert.equal(settled?.costNanoUsd, usd((settled.usage.inputTokens ?? 0) + 12));
      assert.equal(await status(harness.request('chat', token, { model: CHAT.model })), 402);
    }
  });

  for (const wire of ['messages', 'google', 'responses'] as const) {
    it(`an answer served without its usage is charged the most it allowed, and recorded as unknown (${wire})`, async () => {
      const dialect = { messages: 'anthropic.messages', google: 'google.generate-content', responses: 'openai.responses' }[wire];
      const served = pricedModelOn(dialect, dialect);
      for (const stream of [false, true]) {
        const recorded: { readonly usage?: unknown }[] = [];
        const harness = await limitsHarness({ observability: { sinkFor: () => ({ onResponse: (event) => { recorded.push(event); } }) } });
        await harness.price(DOLLAR, { provider: served.provider, model: served.upstream });
        const { keyId, token } = await harness.key();
        await harness.budget({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: usd(20) });
        harness.upstream.answer = () => usagelessAnswer(wire, served.upstream, stream);
        const response = wire === 'google'
          ? await harness.app.request(`/v1/models/${served.model}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`, {
            method: 'POST', headers: { 'x-goog-api-key': token, 'content-type': 'application/json' },
            body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 12 } }),
          })
          : await harness.request(wire, token, { model: served.model, stream, [wire === 'messages' ? 'max_tokens' : 'max_output_tokens']: 12 });
        assert.equal(response.status, 200);
        const body = await response.text();
        assert.ok(body.includes('hi there'), body);
        await settle();
        const [settled] = await harness.settlements();
        assert.deepEqual([settled?.pricing, settled?.usage?.outputTokens], ['estimated', 12], `stream: ${String(stream)}`);
        assert.equal(settled?.costNanoUsd, usd((settled?.usage?.inputTokens ?? 0) + 12));
        assert.deepEqual(recorded.map((event) => event.usage), [undefined], 'recorded as unknown, never 0');
      }
    });
  }

  it('a call its client abandons after dispatch is charged the most it allowed: it runs on upstream', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR, CHAT.key);
    const { keyId, token } = await harness.key();
    harness.upstream.answer = (_url, _call, request) => new Promise<Response>((_resolve, reject) => {
      request.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
    const client = new AbortController();
    const pending = Promise.resolve(harness.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: CHAT.model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 50 }),
      signal: client.signal,
    })).then((response) => response.arrayBuffer(), () => undefined);
    for (let waited = 0; harness.upstream.calls === 0 && waited < 2_000; waited += 5) await new Promise((resolve) => setTimeout(resolve, 5));
    client.abort();
    await pending;
    await settle();
    const settled = await harness.settlements();
    assert.deepEqual(settled.map((entry) => [entry.pricing, entry.usage?.outputTokens]), [['estimated', 50]]);
    assert.equal(await spentOn(harness, keyId), settled[0]?.costNanoUsd);
    assert.equal(harness.gate.inFlight(), 0);
  });

  for (const stream of [false, true]) for (const wire of ['chat', 'responses'] as const) {
    it(`a turn refused because its output never matched the schema is charged once, as the provider billed it (${wire}, ${stream ? 'streamed' : 'buffered'})`, async () => {
      const served = pricedModelOn(wire === 'chat' ? 'openai.chat-completions' : 'openai.responses', 'anthropic.messages');
      const harness = await limitsHarness();
      await harness.price(DOLLAR, { provider: served.provider, model: served.upstream });
      const { keyId, token } = await harness.key();
      const reply = { id: 'msg_1', type: 'message', role: 'assistant', model: served.upstream, content: [{ type: 'text', text: 'partial' }], stop_reason: 'schema_enforcement_failed', stop_sequence: null, stop_details: null, usage: { input_tokens: 5, output_tokens: 2 } };
      const events = [
        { type: 'message_start', message: { ...reply, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: reply.stop_reason, stop_sequence: null, stop_details: null }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ];
      harness.upstream.answer = () => stream
        ? new Response(encoder.encode(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')), { headers: { 'content-type': 'text/event-stream' } })
        : Response.json(reply);
      const answered = await harness.request(wire, token, { model: served.model, stream });
      assert.match(await answered.text(), /schema_enforcement_failed/u);
      assert.equal(answered.status, 200);
      await settle();
      assert.equal(harness.upstream.calls, 1, 'no retry and no other provider');
      assert.equal(await spentOn(harness, keyId), COST);
    });
  }

  it('a playground key is held to its creator\'s daily playground allowance, and charged to its creator', async () => {
    const harness = await limitsHarness();
    await harness.price('200000');
    const { keyId, token } = await mintPlaygroundKey(harness, 'ses_01J9ZX0000000000000000SES1');
    // $0.20 a token: $1.40 a call, so the $1 playground budget admits one.
    assert.equal(await status(harness.request(wire, token)), 200);
    assert.equal(await status(harness.request(wire, token)), 402);
    assert.equal(harness.ledger.spent({ kind: 'user', id: MEMBER }, 'total', harness.now), usd(1.4), 'the creator\'s chain is charged');
    assert.ok(harness.holder.current().limits.playgroundKeys.has(keyId));
  });

  it('a creator\'s playground keys share one allowance a day: minting a fresh key renews nothing', async () => {
    const harness = await limitsHarness();
    await harness.price('200000');
    const first = await mintPlaygroundKey(harness, 'ses_01J9ZX0000000000000000SES1');
    // $1.40 a call against the $1 a day.
    assert.equal(await status(harness.request(wire, first.token)), 200);
    assert.equal(await status(harness.request(wire, first.token)), 402);
    const second = await mintPlaygroundKey(harness, 'ses_01J9ZX0000000000000000SES2');
    assert.equal(await status(harness.request(wire, second.token)), 402, 'a fresh key, from another session too, draws on the spent allowance');
    assert.equal(harness.upstream.calls, 1);
    // A playground key lives an hour, so the next day's call comes from a fresh one.
    harness.now += 86_400_000;
    const tomorrow = await mintPlaygroundKey(harness, 'ses_01J9ZX0000000000000000SES3');
    assert.equal(await status(harness.request(wire, tomorrow.token)), 200, 'the allowance is a day\'s');
  });
});

// A hosted tool is billed per call beside the tokens: its calls are charged at
// the rate its price names, and a request that allows one no price covers is
// an unknown price, refused under a budget that refuses those.
describe('hosted tools are charged per call, or refused while unpriced', () => {
  function answeredWithSearches(searches: number): Response {
    const output: unknown[] = Array.from({ length: searches }, (_, index) => ({ type: 'web_search_call', id: `ws_${index}`, status: 'completed', action: { type: 'search', query: `q${index}` } }));
    output.push({ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'summary', annotations: [] }] });
    return Response.json({ id: 'resp_1', object: 'response', created_at: 1, model: 'upstream', status: 'completed', output, usage: { input_tokens: 20_000, output_tokens: 500, total_tokens: 20_500 } });
  }

  it('a native Responses call that searched is charged each search at the catalogue\'s rate', async () => {
    const harness = await limitsHarness();
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: usd(1) });
    harness.upstream.answer = () => answeredWithSearches(20);
    const response = await harness.request('responses', token, { model: SEARCHING.model, tools: [{ type: 'web_search' }], max_output_tokens: 1000 });
    assert.equal(response.status, 200, await response.text());
    await settle();
    const [settled] = await harness.settlements();
    // 20,000 tokens in and 500 out at the card's rates, and twenty searches at its per-call fee.
    assert.deepEqual([settled?.pricing, settled?.costNanoUsd], ['priced', searchTokensNano(20_000, 500) + 20 * SEARCH_NANO]);
  });

  for (const [stream, limited] of [[false, true], [true, true], [false, false], [true, false]] as const) {
    it(`a span costs the searches the ledger charged, beside the tokens (${stream ? 'streamed' : 'buffered'}, limits ${limited ? 'on' : 'off'})`, async () => {
      const spans = spanCosts();
      const harness = await limitsHarness({ observability: spans.observability, ...(limited ? {} : { limits: false }) });
      let token = MASTER_KEY;
      if (limited) {
        const key = await harness.key();
        token = key.token;
        await harness.budget({ target: { kind: 'key', id: key.keyId }, window: 'day', limitNanoUsd: usd(1) });
      }
      const answered = answeredWithSearches(2);
      if (stream) {
        const body = await answered.json() as { readonly output: readonly unknown[] };
        const frame = (event: Record<string, unknown>) => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`;
        const response = { ...body, status: 'in_progress', output: [] };
        const sse = [
          frame({ type: 'response.created', sequence_number: 0, response }),
          ...body.output.map((item, index) => frame({ type: 'response.output_item.done', sequence_number: index + 1, output_index: index, item })),
          frame({ type: 'response.completed', sequence_number: body.output.length + 1, response: body }),
        ].join('');
        harness.upstream.answer = () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
      } else {
        harness.upstream.answer = () => answered;
      }
      const response = await harness.request('responses', token, { model: SEARCHING.model, tools: [{ type: 'web_search' }], max_output_tokens: 1000, stream });
      assert.equal(response.status, 200);
      await response.text();
      await settle();
      const charged = searchTokensNano(20_000, 500) + 2 * SEARCH_NANO;
      assert.deepEqual((await harness.settlements()).map((entry) => entry.costNanoUsd), limited ? [charged] : []);
      assert.deepEqual(spans.terminals().map((terminal) => terminal.costUsd), [charged / NANO_USD_PER_USD]);
    });
  }

  it('a hosted tool no price covers is refused under a blocking budget, and charged per call once priced', async () => {
    const harness = await limitsHarness();
    // An override replaces the catalogue's card whole: this one prices tokens and no search.
    await harness.price('0.15', SEARCHING.key);
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: usd(10) });
    harness.upstream.answer = () => Response.json({
      id: 'resp_1', object: 'response', created_at: 1, model: 'upstream', status: 'completed',
      output: [
        { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'q' } },
        { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '1', annotations: [] }] },
      ],
      usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
    });
    const body = { model: SEARCHING.model, input: 'look it up', store: false, max_output_tokens: 50, tools: [{ type: 'web_search' }] };
    const refused = await harness.request('responses', token, body);
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as { error: { code: string } }).error.code, 'price_unavailable');
    assert.equal(harness.upstream.calls, 0, 'refused before dispatch');
    await harness.service.mutate(MASTER, {
      action: 'price_override.set',
      resource: { type: 'price_override', id: `${SEARCHING.key.provider}:${SEARCHING.key.model}` },
      plan: (tx) => tx.pricing.setPriceOverride({ ...SEARCHING.key, price: { input: '0.15', output: '0.15', toolCalls: { web_search: '0.03' } } }),
    });
    const served = await harness.request('responses', token, body);
    assert.equal(served.status, 200, await served.text());
    await settle();
    const [settled] = await harness.settlements();
    // Seven tokens at $0.15/M, 1,050 nano-USD; the search, $0.03.
    assert.deepEqual([settled?.pricing, settled?.costNanoUsd], ['priced', 30_001_050]);
  });
});

// An attempt that ends without a usage report is charged the input it sent
// upstream, not the body its client sent: a continuation's replayed history,
// the state a native continuation makes the provider read, and what a URL
// makes it fetch. A dollar a token, so a charge reads as a token count.
describe('an abandoned call is charged the input it sent upstream', () => {
  const HISTORY = 'x'.repeat(40_000);

  /** Answers the next upstream call with nothing, until its request is aborted. */
  function hold(harness: LimitsHarness): { readonly bytes: () => number } {
    let bytes = 0;
    harness.upstream.answer = (_url, _call, request) => {
      bytes = JSON.stringify(request.body).length;
      return new Promise<Response>((_resolve, reject) => {
        request.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
    };
    return { bytes: () => bytes };
  }

  /** Sends a Responses request and walks away once the upstream has it. */
  async function abandon(harness: LimitsHarness, token: string, body: Record<string, unknown>): Promise<void> {
    const calls = harness.upstream.calls;
    const client = new AbortController();
    const pending = Promise.resolve(harness.app.request('/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ max_output_tokens: 16, ...body }),
      signal: client.signal,
    })).then((response) => response.arrayBuffer(), () => undefined);
    for (let waited = 0; harness.upstream.calls === calls && waited < 2_000; waited += 5) await new Promise((resolve) => setTimeout(resolve, 5));
    client.abort();
    await pending;
    await settle();
  }

  async function lastSettlement(harness: LimitsHarness): Promise<{ readonly pricing: string; readonly input: number }> {
    const last = (await harness.settlements()).at(-1)!;
    return { pricing: last.pricing, input: last.usage?.inputTokens ?? 0 };
  }

  it('a continuation abandoned mid-call is charged the history it replayed', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR);
    const { token } = await harness.key();
    const first = await harness.request('responses', token, { model: harness.model.model, input: HISTORY, store: true });
    assert.equal(first.status, 200, await first.clone().text());
    const { id } = (await first.json()) as { readonly id: string };
    await settle();
    const upstream = hold(harness);
    await abandon(harness, token, { model: harness.model.model, input: 'go on', previous_response_id: id, stream: true });
    assert.ok(upstream.bytes() > HISTORY.length, 'the upstream was sent the whole conversation');
    const charged = await lastSettlement(harness);
    assert.equal(charged.pricing, 'estimated');
    assert.ok(charged.input >= HISTORY.length / 4, `charged ${charged.input} input tokens for ${upstream.bytes()} bytes sent`);
  });

  it('a native continuation abandoned mid-call is charged a whole context: the provider holds what it reads', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR, SEARCHING.key);
    const { token } = await harness.key();
    harness.upstream.answer = () => Response.json({
      id: 'resp_native_1', object: 'response', created_at: 1, model: 'upstream', status: 'completed',
      output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hello', annotations: [] }] }],
      usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
    });
    const first = await harness.request('responses', token, { model: SEARCHING.model, input: 'hi', store: true });
    assert.equal(first.status, 200, await first.clone().text());
    const { id } = (await first.json()) as { readonly id: string };
    await settle();
    const upstream = hold(harness);
    await abandon(harness, token, { model: SEARCHING.model, input: 'go on', previous_response_id: id });
    assert.ok(upstream.bytes() < 1_000, 'the upstream was sent only its own handle');
    const charged = await lastSettlement(harness);
    assert.deepEqual([charged.pricing, charged.input], ['estimated', DEFAULT_UNREPORTED_CONTEXT_TOKENS]);
  });

  it('a cut-off stream that ran hosted searches is charged the searches it announced', async () => {
    const harness = await limitsHarness();
    const { token } = await harness.key();
    const frame = (event: Record<string, unknown>) => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`;
    const searches = Array.from({ length: 5 }, (_, index) => frame({ type: 'response.output_item.done', sequence_number: index + 1, output_index: index, item: { type: 'web_search_call', id: `ws_${index}`, status: 'completed', action: { type: 'search', query: `q${index}` } } }));
    harness.upstream.answer = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame({ type: 'response.created', sequence_number: 0, response: { id: 'resp_1', object: 'response', created_at: 1, model: 'upstream', status: 'in_progress', output: [] } }) + searches.join('')));
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
    const response = await harness.request('responses', token, { model: SEARCHING.model, tools: [{ type: 'web_search' }], max_output_tokens: 10, stream: true });
    assert.equal(response.status, 200);
    // The client reads until the last search reaches it, then walks away before any usage.
    const reader = response.body!.getReader();
    let seen = '';
    for (let read = 0; read < 50 && !seen.includes('ws_4'); read += 1) seen += new TextDecoder().decode((await reader.read()).value);
    assert.ok(seen.includes('ws_4'), seen);
    await reader.cancel();
    await settle();
    const [settled] = await harness.settlements();
    // Five searches at the card's per-call fee, beside the tokens the estimate prices.
    assert.equal(settled?.costNanoUsd, searchTokensNano(settled!.usage!.inputTokens!, settled!.usage!.outputTokens!) + 5 * SEARCH_NANO);
  });

  it('an image the provider fetches by URL is charged as an image, not as the bytes of its URL', async () => {
    const harness = await limitsHarness();
    await harness.price(DOLLAR, SEARCHING.key);
    const { token } = await harness.key();
    hold(harness);
    await abandon(harness, token, { model: SEARCHING.model, input: [{ role: 'user', content: [{ type: 'input_text', text: 'what is this?' }, { type: 'input_image', image_url: 'https://example.test/huge.png' }] }] });
    const charged = await lastSettlement(harness);
    assert.equal(charged.pricing, 'estimated');
    assert.ok(charged.input >= REFERENCED_IMAGE_INPUT_TOKENS, `charged ${charged.input} input tokens`);
  });
});

describe('a span prices cache writes at the TTL the ledger charges', () => {
  // 6,000 tokens in, 4,000 written to the cache and 500 out, at the card's rates.
  const { model, prices } = cacheTtlModel(10_000);
  for (const limited of [true, false]) {
    it(`a write no report gives a TTL costs the longest one the request named (limits ${limited ? 'on' : 'off'})`, async () => {
      for (const ttl of ['5m', '1h'] as const) {
        const spans = spanCosts();
        const harness = await limitsHarness({ observability: spans.observability, ...(limited ? {} : { limits: false }) });
        harness.upstream.answer = () => Response.json({ id: 'msg_1', type: 'message', role: 'assistant', model: 'upstream', content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 6000, cache_creation_input_tokens: 4000, cache_read_input_tokens: 0, output_tokens: 500 } });
        let token = MASTER_KEY;
        if (limited) {
          const key = await harness.key();
          token = key.token;
          await harness.budget({ target: { kind: 'key', id: key.keyId }, window: 'day', limitNanoUsd: usd(1) });
        }
        const messages = [{ role: 'user', content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral', ttl } }] }];
        assert.equal(await status(harness.request('messages', token, { model, max_tokens: 1000, messages })), 200);
        await settle();
        const rates = effectiveRates(prices, 10_000);
        const charged = tokenNano([6000, rates.input], [4000, ttl === '1h' ? rates.cacheWriteLong : rates.cacheWrite], [500, rates.output]);
        assert.deepEqual((await harness.settlements()).map((entry) => entry.costNanoUsd), limited ? [charged] : [], ttl);
        assert.deepEqual(spans.terminals().map((terminal) => terminal.costUsd), [charged / NANO_USD_PER_USD], ttl);
      }
    });
  }
});

describe('limits bypass: provider-managed fallbacks (compiled gateway)', () => {
  const { primary, target } = namedFallbackModels();
  /** The model a client asks for, and the name Anthropic bills it under. */
  const PRIMARY = primary.model;
  const BILLED = primary.upstream;
  const PUBLIC_TARGET = target.model;
  const TARGET = target.upstream;
  const ANTHROPIC_MESSAGE = { id: 'msg_fb', type: 'message', role: 'assistant', model: BILLED, content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 5, output_tokens: 2 } };
  const ask = (harness: LimitsHarness, token: string, extra: Record<string, unknown>) =>
    harness.request('messages', token, { model: PRIMARY, ...extra }, { 'anthropic-beta': 'server-side-fallback-2026-07-01' });
  const answering = (harness: LimitsHarness) => {
    harness.upstream.answer = () => Response.json(ANTHROPIC_MESSAGE);
  };

  it('treats the provider\'s own fallback choice as an unknown price under a budget that blocks them', async () => {
    const harness = await limitsHarness();
    answering(harness);
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(100) });
    assert.equal((await ask(harness, token, {})).status, 200, 'the primary alone is priced and served');
    const calls = harness.upstream.calls;
    for (const controls of [{ fallbacks: 'default' }, { fallback_credit_token: 'fixture-credit' }]) {
      const refused = await ask(harness, token, controls);
      assert.equal(refused.status, 403, JSON.stringify(controls));
      assert.equal((await refused.json() as { error: { type: string } }).error.type, 'permission_error');
    }
    assert.equal(harness.upstream.calls, calls, 'refused before dispatch');
  });

  it('prices each named fallback target, so an unpriced one is refused as asking for it directly is', async () => {
    const harness = await limitsHarness({ modelMetadata: installedMetadataWith((endpoints) => endpoints.filter((entry) => !target.endpointIds.includes(entry.endpointId))) });
    answering(harness);
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(100) });
    const direct = await ask(harness, token, { model: PUBLIC_TARGET });
    assert.equal(direct.status, 403, await direct.clone().text());
    const viaFallback = await ask(harness, token, { fallbacks: [{ model: TARGET }] });
    assert.equal(viaFallback.status, 403, await viaFallback.clone().text());
    assert.match(await viaFallback.text(), /price/u);
    assert.equal(harness.upstream.calls, 0);
  });

  const iteration = (type: string, model: string | null, input: number, output: number) => ({
    input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, type, model,
  });

  /**
   * A turn Anthropic served from `target` after the primary refused it, as it
   * records one: both attempts billed in `usage.iterations` (the primary's 5
   * in and 2 out, the target's 9 in and 7 out), the top-level usage only the
   * target's. `first` is the model the primary's attempt is recorded under:
   * null when the provider leaves it unnamed.
   *
   * `reported` is what else says the target served. `iterations`: those, and
   * the boundary block. The rest carry no iterations: `boundary`, the
   * boundary block before any output; `late`, the boundary block after the
   * primary's first output, so a stream opens under the primary's name;
   * `none`, only the model the reply names, as a turn that never ran on the
   * primary is reported.
   *
   * `via` are the models the turn passed through between the primary and
   * `target`, each handoff its own boundary block.
   */
  function handoffTurn(target: string, first: string | null = BILLED, reported: 'iterations' | 'boundary' | 'late' | 'none' = 'iterations', via: readonly string[] = []): (request: UpstreamRequest) => Response {
    const iterations = [iteration('message', first, 5, 2), iteration('fallback_message', target, 9, 7)];
    const billed = reported === 'iterations' ? { iterations } : {};
    const usage = {
      input_tokens: 9, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      ...billed, output_tokens: 7, output_tokens_details: { thinking_tokens: 0 }, service_tier: 'standard', inference_geo: 'global',
    };
    const hops = [BILLED, ...via, target];
    const boundaries = hops.slice(1).map((to, hop) => ({ type: 'fallback', from: { model: hops[hop] }, to: { model: to }, trigger: { type: 'refusal', category: 'reasoning_extraction' } }));
    const said = { type: 'text', text: 'hi' };
    const content = reported === 'none' ? [said] : reported === 'late' ? [{ type: 'text', text: 'h' }, ...boundaries, said] : [...boundaries, said];
    const message = { model: target, id: 'msg_handoff', type: 'message', role: 'assistant', content, container: null, stop_reason: 'end_turn', stop_sequence: null, stop_details: null, usage, diagnostics: null };
    const { iterations: _streamedLater, output_tokens_details: _details, ...startUsage } = { iterations, ...usage };
    const frames: readonly Record<string, unknown>[] = [
      { type: 'message_start', message: { ...message, model: reported === 'late' ? BILLED : target, content: [], stop_reason: null, stop_details: null, usage: { ...startUsage, output_tokens: 1 } } },
      ...content.flatMap((block, index): Record<string, unknown>[] => ('text' in block
        ? [{ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } }, { type: 'content_block_stop', index }]
        : [{ type: 'content_block_start', index, content_block: block }, { type: 'content_block_stop', index }])),
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null, stop_details: null, container: null }, usage: { input_tokens: 9, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 7, output_tokens_details: usage.output_tokens_details, ...billed } },
      { type: 'message_stop' },
    ];
    const sse = frames.map((frame) => `event: ${String(frame['type'])}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
    return (request) => ((request.body as { readonly stream?: unknown } | undefined)?.stream === true
      ? new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
      : Response.json(message));
  }

  /** The primary priced at $1 a token and the fallback target at $3, unless told otherwise. */
  const repriced = (primaryRate = DOLLAR, targetRate = '3000000') => installedMetadataWith((endpoints) => [
    ...endpoints.filter((entry) => !primary.endpointIds.includes(entry.endpointId) && !target.endpointIds.includes(entry.endpointId)),
    ...primary.endpointIds.map((id) => flatEndpoint(id, primaryRate)),
    ...target.endpointIds.map((id) => flatEndpoint(id, targetRate)),
  ]);

  /** A model the provider's default policy may choose that nothing prices. */
  const UNPRICED = 'fixture-provider-chosen';

  /**
   * One `fallbacks: 'default'` turn through the app, answered by `turn`: what
   * it settled, what its key spent and what its span cost. The key's budget
   * allows unknown prices, as the provider's own choice needs, unless
   * `budget` is false and the key has none.
   */
  async function defaultFallbackTurn(stream: boolean, turn: (request: UpstreamRequest) => Response, options: { readonly modelMetadata?: ReturnType<typeof repriced>; readonly deploymentPrices?: DeploymentPriceInputs; readonly budget?: boolean } = {}): Promise<unknown> {
    const spans = spanCosts();
    const harness = await limitsHarness({ modelMetadata: options.modelMetadata ?? repriced(), observability: spans.observability, ...(options.deploymentPrices === undefined ? {} : { deploymentPrices: options.deploymentPrices }) });
    harness.upstream.answer = (_url, _call, request) => turn(request);
    const { keyId, token } = await harness.key();
    if (options.budget !== false) await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(1_000), unknownPrice: 'allow' });
    assert.equal(await status(ask(harness, token, { stream, fallbacks: 'default' })), 200);
    await settle();
    return {
      ledger: (await harness.settlements()).map((entry) => [entry.settlementId.replace(/^.*:/u, ''), entry.model, entry.pricing, entry.costNanoUsd, entry.priceSource, entry.deploymentId !== undefined, entry.usage?.inputTokens, entry.usage?.outputTokens]),
      ledgerUsd: await spentOn(harness, keyId) / NANO_USD_PER_USD,
      span: spans.terminals().map((terminal) => [terminal.costUsd, terminal.unpricedModels]),
    };
  }

  for (const stream of [false, true]) {
    it(`charges each attempt a named fallback billed at its own model's price, in the ledger and the span (${stream ? 'streamed' : 'buffered'})`, async () => {
      // The fallback target costs three times the primary: $1 a token against $3.
      const spans = spanCosts();
      const harness = await limitsHarness({ modelMetadata: repriced(), observability: spans.observability });
      harness.upstream.answer = (_url, _call, request) => handoffTurn(TARGET)(request);
      const { keyId, token } = await harness.key();
      await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(1_000) });
      assert.equal(await status(ask(harness, token, { stream, fallbacks: [{ model: TARGET }] })), 200);
      await settle();
      const settled = await harness.settlements();
      assert.deepEqual(settled.map((entry) => [entry.settlementId.replace(/^.*:/u, ''), entry.model, entry.pricing, entry.costNanoUsd, entry.usage?.inputTokens, entry.usage?.outputTokens]), [
        ['1.1', BILLED, 'priced', usd(7), 5, 2],
        ['1.2', TARGET, 'priced', usd(48), 9, 7],
      ]);
      assert.ok(settled[0]?.deploymentId !== undefined && settled[1]?.deploymentId === undefined, 'only the primary was served by the dispatched deployment');
      assert.equal(await spentOn(harness, keyId), usd(55), 'not the served attempt alone at the primary\'s price ($16)');
      assert.deepEqual(spans.terminals().map((terminal) => [terminal.costUsd, terminal.unpricedModels]), [[55, undefined]]);
    });

    it(`charges each attempt a named fallback billed the price in effect at settlement, in the ledger and the span (${stream ? 'streamed' : 'buffered'})`, async () => {
      // The primary costs $1 a token until the boundary and $2 from it, the fallback target $3 and then $5.
      const BOUNDARY = T0 + 60_000;
      const perToken = (until: string, from: string) => [{ input: until, output: until }, { from: BOUNDARY, input: from, output: from }];
      const metadata = scheduledMetadata({
        ...Object.fromEntries(primary.endpointIds.map((id) => [id, perToken(DOLLAR, '2000000')])),
        ...Object.fromEntries(target.endpointIds.map((id) => [id, perToken('3000000', '5000000')])),
      });
      const version = (start: string) => `catalogue:${metadata.priceLedgerDigest}@${start}`;
      let settledAt = BOUNDARY - 1;
      const spans = spanCosts();
      const harness = await limitsHarness({ modelMetadata: metadata, observability: spans.observability });
      harness.upstream.answer = (_url, _call, request) => { harness.now = settledAt; return handoffTurn(TARGET)(request); };
      const { keyId, token } = await harness.key();
      await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(1_000) });
      assert.equal(await status(ask(harness, token, { stream, fallbacks: [{ model: TARGET }] })), 200);
      // Admitted before the boundary like the first, but settled at it.
      settledAt = BOUNDARY;
      assert.equal(await status(ask(harness, token, { stream, fallbacks: [{ model: TARGET }] })), 200);
      await settle();
      assert.deepEqual((await harness.settlements()).map((entry) => entry.settledAt), [BOUNDARY - 1, BOUNDARY - 1, BOUNDARY, BOUNDARY]);
      // The primary's 5 in and 2 out and the target's 9 in and 7 out: 7 × $1 and 16 × $3, then 7 × $2 and 16 × $5.
      assert.deepEqual((await harness.settlements()).map((entry) => [entry.model, entry.pricing, entry.costNanoUsd, entry.priceVersion]), [
        [BILLED, 'priced', usd(7), version('unknown')],
        [TARGET, 'priced', usd(48), version('unknown')],
        [BILLED, 'priced', usd(14), version('2026-09-29T12:01:00.000Z')],
        [TARGET, 'priced', usd(80), version('2026-09-29T12:01:00.000Z')],
      ]);
      assert.deepEqual(spans.terminals().map((terminal) => [terminal.costUsd, terminal.unpricedModels]), [[55, undefined], [94, undefined]]);
    });

    it(`charges a named fallback's attempts alike in the ledger and the span when a deployment has its own price, which covers only what was billed at the dispatched deployment's model (${stream ? 'streamed' : 'buffered'})`, async () => {
      const compiled = defaultTestAuthority().authority.input as CompiledProviderConfiguration;
      /** Every deployment on these endpoints at its own price of `usdPerToken` a token. */
      const priced = (endpointIds: readonly string[], usdPerToken: number): DeploymentPriceInputs => {
        const own = { input: { input: `${usdPerToken}000000`, output: `${usdPerToken}000000` }, version: `deployment:${usdPerToken}` };
        return new Map(compiled.deployments.filter((deployment) => endpointIds.includes(deployment.endpointId)).map((deployment) => [deployment.deploymentId, own]));
      };
      const rows = [
        // The primary's deployments at $2 a token: its 5 in and 2 out cost $14, the target's 9 in and 7 out still $48.
        { deploymentPrices: priced(primary.endpointIds, 2), attempts: [[BILLED, usd(14), 'deployment'], [TARGET, usd(48), 'catalogue']], total: 62 },
        // Only the target's deployments at $5 a token: the call was dispatched on the primary's, so nothing billed within it takes that price.
        { deploymentPrices: priced(target.endpointIds, 5), attempts: [[BILLED, usd(7), 'catalogue'], [TARGET, usd(48), 'catalogue']], total: 55 },
      ] as const;
      const charged: unknown[] = [];
      for (const { deploymentPrices } of rows) {
        assert.ok(deploymentPrices.size > 0);
        const spans = spanCosts();
        const harness = await limitsHarness({ modelMetadata: repriced(), observability: spans.observability, deploymentPrices });
        harness.upstream.answer = (_url, _call, request) => handoffTurn(TARGET)(request);
        const { keyId, token } = await harness.key();
        await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(1_000) });
        assert.equal(await status(ask(harness, token, { stream, fallbacks: [{ model: TARGET }] })), 200);
        await settle();
        charged.push({
          attempts: (await harness.settlements()).map((entry) => [entry.model, entry.costNanoUsd, entry.priceSource]),
          ledgerUsd: await spentOn(harness, keyId) / NANO_USD_PER_USD,
          spanUsd: spans.terminals().map((terminal) => terminal.costUsd),
        });
      }
      assert.deepEqual(charged, rows.map(({ attempts, total }) => ({ attempts, ledgerUsd: total, spanUsd: [total] })));
    });

    it(`charges an attempt a named fallback left unnamed at the dispatched model's price, in the ledger and the span alike (${stream ? 'streamed' : 'buffered'})`, async () => {
      // The unnamed attempt's 5 in and 2 out at the primary's $1 a token, never the target's $3 ($21): $7, and the target's 9 in and 7 out $48.
      const spans = spanCosts();
      const harness = await limitsHarness({ modelMetadata: repriced(), observability: spans.observability });
      harness.upstream.answer = (_url, _call, request) => handoffTurn(TARGET, null)(request);
      const { keyId, token } = await harness.key();
      await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(1_000) });
      assert.equal(await status(ask(harness, token, { stream, fallbacks: [{ model: TARGET }] })), 200);
      await settle();
      assert.deepEqual((await harness.settlements()).map((entry) => [entry.model, entry.pricing, entry.costNanoUsd]), [[BILLED, 'priced', usd(7)], [TARGET, 'priced', usd(48)]]);
      assert.equal(await spentOn(harness, keyId), usd(55));
      assert.deepEqual(spans.terminals().map((terminal) => [terminal.costUsd, terminal.unpricedModels]), [[55, undefined]]);
    });

    // A reply that carries no `usage.iterations` reports one usage, the 9 in and 7 out of the model that served.
    const unreported = [
      ['a boundary block before any output', 'boundary'],
      ['a boundary block after the primary\'s first output', 'late'],
      ['only the model the reply names', 'none'],
    ] as const;
    for (const [what, reported] of unreported) {
      it(`charges a turn a named fallback target served the target's price, in the ledger and the span alike, when the reply bills no attempts and says so by ${what} (${stream ? 'streamed' : 'buffered'})`, async () => {
        // 16 tokens at the target's $3: $48, never the primary's $1 ($16).
        const spans = spanCosts();
        const harness = await limitsHarness({ modelMetadata: repriced(), observability: spans.observability });
        harness.upstream.answer = (_url, _call, request) => handoffTurn(TARGET, BILLED, reported)(request);
        const { keyId, token } = await harness.key();
        await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(1_000) });
        assert.equal(await status(ask(harness, token, { stream, fallbacks: [{ model: TARGET }] })), 200);
        await settle();
        const settled = await harness.settlements();
        assert.deepEqual(
          { ledger: settled.map((entry) => [entry.settlementId.replace(/^.*:/u, ''), entry.model, entry.pricing, entry.costNanoUsd, entry.priceSource, entry.deploymentId, entry.usage?.inputTokens, entry.usage?.outputTokens]), ledgerUsd: await spentOn(harness, keyId) / NANO_USD_PER_USD, span: spans.terminals().map((terminal) => [terminal.costUsd, terminal.unpricedModels]) },
          { ledger: [['1', TARGET, 'priced', usd(48), 'catalogue', undefined, 9, 7]], ledgerUsd: 48, span: [[48, undefined]] },
        );
      });
    }

    // A request naming two targets, answered by the first, by the second, and by the second after the turn passed through
    // the first: neither the order they are named in nor the first handoff says which one served.
    for (const [label, serves, usdPerToken, reported, via] of [
      ['the second', 1, 5, 'boundary', []],
      ['the first', 0, 3, 'boundary', []],
      ['the second, reached through the first', 1, 5, 'late', [0]],
    ] as const) {
      it(`charges a turn that names two fallback targets the price of the one that served, ${label}, in the ledger and the span alike, when the reply bills no attempts (${stream ? 'streamed' : 'buffered'})`, async () => {
        // The catalogue names one target for the primary, so this case serves the authority that names every target its ceiling admits.
        const { installed, targets } = widenedFallbackTargets();
        const [first, second] = targets;
        assert.ok(first !== undefined && second !== undefined, 'the widened domain names two priced fallback targets on the primary\'s provider API');
        assert.equal(first.model, PUBLIC_TARGET);
        const served = targets[serves]!;
        // The primary at $1 a token, the first target at $3 and the second at $5: the serving target's 9 in and 7 out are
        // 16 tokens, $48 at the first's price and $80 at the second's, and $16 at the primary's.
        const spans = spanCosts();
        const harness = await limitsHarness({
          installed,
          observability: spans.observability,
          modelMetadata: installedMetadataWith((endpoints) => [
            ...endpoints.filter((entry) => ![primary, first, second].some((model) => model.endpointIds.includes(entry.endpointId))),
            ...primary.endpointIds.map((id) => flatEndpoint(id, DOLLAR)),
            ...first.endpointIds.map((id) => flatEndpoint(id, '3000000')),
            ...second.endpointIds.map((id) => flatEndpoint(id, '5000000')),
          ]),
        });
        harness.upstream.answer = (_url, _call, request) => handoffTurn(served.upstream, BILLED, reported, via.map((index) => targets[index]!.upstream))(request);
        const { keyId, token } = await harness.key();
        await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(1_000) });
        const answered = await ask(harness, token, { stream, fallbacks: [{ model: first.upstream }, { model: second.upstream }] });
        await answered.arrayBuffer();
        await settle();
        const settled = await harness.settlements();
        assert.deepEqual(
          {
            status: answered.status,
            served: answered.headers.get('x-tokedex-model'),
            ledger: settled.map((entry) => [entry.settlementId.replace(/^.*:/u, ''), entry.model, entry.pricing, entry.costNanoUsd, entry.priceSource, entry.deploymentId, entry.usage?.inputTokens, entry.usage?.outputTokens]),
            ledgerUsd: await spentOn(harness, keyId) / NANO_USD_PER_USD,
            span: spans.terminals().map((terminal) => [terminal.costUsd, terminal.unpricedModels]),
          },
          // A stream's headers leave before the model that served is known, so only a buffered reply discloses it there.
          { status: 200, served: stream ? null : served.upstream, ledger: [['1', served.upstream, 'priced', usd(16 * usdPerToken), 'catalogue', undefined, 9, 7]], ledgerUsd: 16 * usdPerToken, span: [[16 * usdPerToken, undefined]] },
        );
      });
    }

    it(`never charges a named fallback target's tokens a deployment's own price when the reply bills no attempts: not the dispatched deployment's, not the target's (${stream ? 'streamed' : 'buffered'})`, async () => {
      const compiled = defaultTestAuthority().authority.input as CompiledProviderConfiguration;
      const priced = (endpointIds: readonly string[], usdPerToken: number): DeploymentPriceInputs => {
        const own = { input: { input: `${usdPerToken}000000`, output: `${usdPerToken}000000` }, version: `deployment:${usdPerToken}` };
        return new Map(compiled.deployments.filter((deployment) => endpointIds.includes(deployment.endpointId)).map((deployment) => [deployment.deploymentId, own]));
      };
      // The target's 16 tokens at its catalogue $3 are $48 either way: at the primary's deployments' own $2 they would be $32,
      // and at the target's deployments' own $5, which the call was not dispatched on, $80.
      const charged: unknown[] = [];
      for (const deploymentPrices of [priced(primary.endpointIds, 2), priced(target.endpointIds, 5)]) {
        assert.ok(deploymentPrices.size > 0);
        const spans = spanCosts();
        const harness = await limitsHarness({ modelMetadata: repriced(), observability: spans.observability, deploymentPrices });
        harness.upstream.answer = (_url, _call, request) => handoffTurn(TARGET, BILLED, 'boundary')(request);
        const { keyId, token } = await harness.key();
        await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(1_000) });
        assert.equal(await status(ask(harness, token, { stream, fallbacks: [{ model: TARGET }] })), 200);
        await settle();
        charged.push({
          attempts: (await harness.settlements()).map((entry) => [entry.model, entry.costNanoUsd, entry.priceSource, entry.deploymentId]),
          ledgerUsd: await spentOn(harness, keyId) / NANO_USD_PER_USD,
          spanUsd: spans.terminals().map((terminal) => terminal.costUsd),
        });
      }
      const expected = { attempts: [[TARGET, usd(48), 'catalogue', undefined]], ledgerUsd: 48, spanUsd: [48] };
      assert.deepEqual(charged, [expected, expected]);
    });

    it(`settles a turn served by a named fallback target nothing prices as unpriced, and its span carries no cost, when the reply bills no attempts (${stream ? 'streamed' : 'buffered'})`, async () => {
      // The primary at $1 a token and the target with no price: the target's 16 tokens are never charged the primary's $16.
      const spans = spanCosts();
      const harness = await limitsHarness({
        observability: spans.observability,
        modelMetadata: installedMetadataWith((endpoints) => [
          ...endpoints.filter((entry) => !primary.endpointIds.includes(entry.endpointId) && !target.endpointIds.includes(entry.endpointId)),
          ...primary.endpointIds.map((id) => flatEndpoint(id, DOLLAR)),
        ]),
      });
      harness.upstream.answer = (_url, _call, request) => handoffTurn(TARGET, BILLED, 'boundary')(request);
      const { keyId, token } = await harness.key();
      await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(1_000), unknownPrice: 'allow' });
      assert.equal(await status(ask(harness, token, { stream, fallbacks: [{ model: TARGET }] })), 200);
      await settle();
      assert.deepEqual(
        { ledger: (await harness.settlements()).map((entry) => [entry.model, entry.pricing, entry.costNanoUsd, entry.deploymentId]), ledgerUsd: await spentOn(harness, keyId) / NANO_USD_PER_USD, span: spans.terminals().map((terminal) => [terminal.costUsd, terminal.unpricedModels]) },
        { ledger: [[TARGET, 'unpriced', 0, undefined]], ledgerUsd: 0, span: [[undefined, undefined]] },
      );
    });

    it(`keeps a turn the dispatched model served at the dispatched deployment's own price, whatever model the reply names, in the ledger and the span alike (${stream ? 'streamed' : 'buffered'})`, async () => {
      const compiled = defaultTestAuthority().authority.input as CompiledProviderConfiguration;
      const own = { input: { input: '2000000', output: '2000000' }, version: 'deployment:2' };
      const deploymentPrices: DeploymentPriceInputs = new Map(compiled.deployments.filter((deployment) => primary.endpointIds.includes(deployment.endpointId)).map((deployment) => [deployment.deploymentId, own]));
      assert.ok(deploymentPrices.size > 0);
      const rows = [
        // A fallback was named and did not run: the reply names the primary.
        { names: BILLED, extra: { fallbacks: [{ model: TARGET }] } },
        // No fallback was named, and a provider may name the model it served under a dated id: no price is read for that string.
        { names: `${BILLED}-20990101`, extra: {} },
        // Nor is the target's price, when the reply names a model the request never named as a fallback.
        { names: TARGET, extra: {} },
      ];
      const charged: unknown[] = [];
      for (const { names, extra } of rows) {
        const spans = spanCosts();
        const harness = await limitsHarness({ modelMetadata: repriced(), observability: spans.observability, deploymentPrices });
        harness.upstream.answer = (_url, _call, request) => handoffTurn(names, BILLED, 'none')(request);
        const { keyId, token } = await harness.key();
        await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(1_000) });
        assert.equal(await status(ask(harness, token, { stream, ...extra })), 200, names);
        await settle();
        const settled = await harness.settlements();
        charged.push({
          attempts: settled.map((entry) => [entry.settlementId.replace(/^.*:/u, ''), entry.model, entry.pricing, entry.costNanoUsd, entry.priceSource, entry.deploymentId !== undefined]),
          ledgerUsd: await spentOn(harness, keyId) / NANO_USD_PER_USD,
          span: spans.terminals().map((terminal) => [terminal.costUsd, terminal.unpricedModels]),
        });
      }
      // 16 tokens at the deployment's own $2: $32, never the catalogue's $1 ($16) or the target's $3 ($48).
      const expected = { attempts: [['1', BILLED, 'priced', usd(32), 'deployment', true]], ledgerUsd: 32, span: [[32, undefined]] };
      assert.deepEqual(charged, rows.map(() => expected));
    });

    it(`settles a default fallback served by a model it cannot price as unpriced, after the primary's priced attempt (${stream ? 'streamed' : 'buffered'})`, async () => {
      const unknown = 'claude-provider-selected-fixture';
      const spans = spanCosts();
      const harness = await limitsHarness({ observability: spans.observability });
      harness.upstream.answer = (_url, _call, request) => handoffTurn(unknown)(request);
      const blocked = await harness.key();
      await harness.budget({ target: { kind: 'key', id: blocked.keyId }, window: 'month', limitNanoUsd: usd(100) });
      assert.equal(await status(ask(harness, blocked.token, { stream, fallbacks: 'default' })), 403, 'a budget that blocks unknown prices refuses it before dispatch');
      assert.equal(harness.upstream.calls, 0);
      const allowed = await harness.key();
      await harness.budget({ target: { kind: 'key', id: allowed.keyId }, window: 'month', limitNanoUsd: usd(100), unknownPrice: 'allow' });
      assert.equal(await status(ask(harness, allowed.token, { stream, fallbacks: 'default' })), 200);
      await settle();
      const settled = await harness.settlements();
      // The primary at its card's rates.
      const primaryRates = effectiveRates(primary.prices, 5);
      const primaryNano = tokenNano([5, primaryRates.input], [2, primaryRates.output]);
      assert.deepEqual(settled.map((entry) => [entry.settlementId.replace(/^.*:/u, ''), entry.model, entry.pricing, entry.costNanoUsd]), [
        ['1.1', BILLED, 'priced', primaryNano],
        ['1.2', unknown, 'unpriced', 0],
      ]);
      assert.equal(await spentOn(harness, allowed.keyId), primaryNano);
      assert.deepEqual(spans.terminals().map((terminal) => [terminal.costUsd, terminal.unpricedModels]), [[undefined, [unknown]]], 'no partial sum');
    });

    // A default fallback names no target, so only a boundary block says which model the provider handed the turn to.
    // Each reply below bills no attempts and reports one usage: the 9 in and 7 out of the model that served, 16 tokens.
    it(`charges a turn a default fallback's boundary block hands to another model that model's price, dearer or cheaper than the primary's, in the ledger and the span alike (${stream ? 'streamed' : 'buffered'})`, async () => {
      const compiled = defaultTestAuthority().authority.input as CompiledProviderConfiguration;
      const own = { input: { input: '2000000', output: '2000000' }, version: 'deployment:2' };
      const deploymentPrices: DeploymentPriceInputs = new Map(compiled.deployments.filter((deployment) => primary.endpointIds.includes(deployment.endpointId)).map((deployment) => [deployment.deploymentId, own]));
      assert.ok(deploymentPrices.size > 0);
      const rows = [
        // Dearer: 16 tokens at the served model's $3 are $48, never the primary's $1 ($16).
        { turn: handoffTurn(TARGET, BILLED, 'boundary'), options: {}, usdCharged: 48 },
        // The same when the boundary block follows the primary's first output.
        { turn: handoffTurn(TARGET, BILLED, 'late'), options: {}, usdCharged: 48 },
        // Cheaper: the primary at $3 and the served model at $1, so $16, never $48.
        { turn: handoffTurn(TARGET, BILLED, 'boundary'), options: { modelMetadata: repriced('3000000', DOLLAR) }, usdCharged: 16 },
        // The primary's deployments at their own $2 a token, which covers only the primary's model: still $48, never $32.
        { turn: handoffTurn(TARGET, BILLED, 'boundary'), options: { deploymentPrices }, usdCharged: 48 },
      ];
      const charged: unknown[] = [];
      for (const { turn, options } of rows) charged.push(await defaultFallbackTurn(stream, turn, options));
      assert.deepEqual(charged, rows.map(({ usdCharged }) => ({ ledger: [['1', TARGET, 'priced', usd(usdCharged), 'catalogue', false, 9, 7]], ledgerUsd: usdCharged, span: [[usdCharged, undefined]] })));
    });

    it(`settles a turn a default fallback's boundary block hands to a model nothing prices as unpriced, and its span carries no cost (${stream ? 'streamed' : 'buffered'})`, async () => {
      // Never the primary's $1 a token ($16). A key with no budget settles the same as one whose budget allows unknown prices.
      const charged: unknown[] = [];
      for (const budget of [true, false]) charged.push(await defaultFallbackTurn(stream, handoffTurn(UNPRICED, BILLED, 'boundary'), { budget }));
      const expected = { ledger: [['1', UNPRICED, 'unpriced', 0, undefined, false, 9, 7]], ledgerUsd: 0, span: [[undefined, undefined]] };
      assert.deepEqual(charged, [expected, expected]);
    });

    it(`refuses a default fallback before dispatch under a budget that blocks unknown prices: no upstream call, no settlement and no span (${stream ? 'streamed' : 'buffered'})`, async () => {
      const spans = spanCosts();
      const harness = await limitsHarness({ modelMetadata: repriced(), observability: spans.observability });
      // Were the request dispatched, a priced model would serve it and it would settle.
      harness.upstream.answer = (_url, _call, request) => handoffTurn(TARGET, BILLED, 'boundary')(request);
      const { keyId, token } = await harness.key();
      await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(1_000) });
      const refused = await ask(harness, token, { stream, fallbacks: 'default' });
      assert.equal(refused.status, 403);
      assert.equal((await refused.json() as { error: { code: string } }).error.code, 'price_unavailable');
      await settle();
      assert.deepEqual({ calls: harness.upstream.calls, ledger: await harness.settlements(), ledgerUsd: await spentOn(harness, keyId), spans: spans.terminals() }, { calls: 0, ledger: [], ledgerUsd: 0, spans: [] });
    });

    it(`charges a default fallback that hands off more than once at the model its last boundary block names (${stream ? 'streamed' : 'buffered'})`, async () => {
      const rows = [
        // Through a model nothing prices to one at $3 a token: $48.
        { turn: handoffTurn(TARGET, BILLED, 'late', [UNPRICED]), expected: { ledger: [['1', TARGET, 'priced', usd(48), 'catalogue', false, 9, 7]], ledgerUsd: 48, span: [[48, undefined]] } },
        // Through the $3 model to one nothing prices: unpriced, never $48.
        { turn: handoffTurn(UNPRICED, BILLED, 'late', [TARGET]), expected: { ledger: [['1', UNPRICED, 'unpriced', 0, undefined, false, 9, 7]], ledgerUsd: 0, span: [[undefined, undefined]] } },
        // Through the $3 model and back to the primary at $1: $16 on the dispatched deployment, never $48.
        { turn: handoffTurn(BILLED, BILLED, 'late', [TARGET]), expected: { ledger: [['1', BILLED, 'priced', usd(16), 'catalogue', true, 9, 7]], ledgerUsd: 16, span: [[16, undefined]] } },
      ];
      const charged: unknown[] = [];
      for (const { turn } of rows) charged.push(await defaultFallbackTurn(stream, turn));
      assert.deepEqual(charged, rows.map(({ expected }) => expected));
    });

    it(`keeps a default fallback turn with no boundary block at the dispatched model's price in the ledger, whatever model the reply names, while its span follows that name (${stream ? 'streamed' : 'buffered'})`, async () => {
      // 16 tokens at the primary's $1: $16 in the ledger, on the dispatched deployment.
      const ledger = [['1', BILLED, 'priced', usd(16), 'catalogue', true, 9, 7]];
      const rows = [
        // The reply names a model priced at $3 a token: the span prices the 16 tokens there, $48.
        { names: TARGET, span: [[48, undefined]] },
        // It names a model nothing prices: the span carries no cost.
        { names: UNPRICED, span: [[undefined, undefined]] },
        // The primary served: $16 in both.
        { names: BILLED, span: [[16, undefined]] },
      ];
      const charged: unknown[] = [];
      for (const { names } of rows) charged.push(await defaultFallbackTurn(stream, handoffTurn(names, BILLED, 'none')));
      assert.deepEqual(charged, rows.map(({ span }) => ({ ledger, ledgerUsd: 16, span })));
    });
  }

  /**
   * An upstream that takes a fallback turn and never finishes it: streamed,
   * it opens the stream on the primary and sends nothing more, so the
   * iterations that say what Anthropic billed never arrive.
   */
  function stalled(harness: LimitsHarness): void {
    harness.upstream.answer = (_url, _call, request) => {
      if ((request.body as { readonly stream?: unknown } | undefined)?.stream !== true) {
        return new Promise<Response>((_resolve, reject) => {
          request.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        });
      }
      const start = { type: 'message_start', message: { id: 'msg_cut', type: 'message', role: 'assistant', model: BILLED, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 9, output_tokens: 1 } } };
      let sent = false;
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) return new Promise<void>(() => undefined);
          sent = true;
          controller.enqueue(encoder.encode(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`));
          return undefined;
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    };
  }

  /** Sends a Messages request with `fallbacks` and walks away once the upstream has it, dropping any stream it began. */
  async function cutOff(harness: LimitsHarness, token: string, body: Record<string, unknown>): Promise<void> {
    const client = new AbortController();
    const pending = Promise.resolve(harness.app.request('/v1/messages', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'anthropic-beta': 'server-side-fallback-2026-07-01' },
      body: JSON.stringify({ model: PRIMARY, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], ...body }),
      signal: client.signal,
    })).catch(() => undefined);
    for (let waited = 0; harness.upstream.calls === 0 && waited < 2_000; waited += 5) await new Promise((resolve) => setTimeout(resolve, 5));
    await settle();
    client.abort();
    await (await pending)?.body?.cancel().catch(() => undefined);
    await settle();
  }

  for (const stream of [false, true]) {
    it(`charges a fallback turn cut off before Anthropic reports what it billed the bound of every attempt it may have made (${stream ? 'streamed' : 'buffered'})`, async () => {
      const named = await limitsHarness({ modelMetadata: repriced() });
      stalled(named);
      const charged = await named.key();
      await named.budget({ target: { kind: 'key', id: charged.keyId }, window: 'month', limitNanoUsd: usd(1_000_000) });
      await cutOff(named, charged.token, { stream, fallbacks: [{ model: TARGET }] });
      const settled = await named.settlements();
      assert.deepEqual(settled.map((entry) => [entry.settlementId.replace(/^.*:/u, ''), entry.model, entry.pricing]), [
        ['1.1', BILLED, 'estimated'],
        ['1.2', TARGET, 'estimated'],
      ]);
      const bound = settled[0]!.usage!;
      assert.ok((bound.outputTokens ?? 0) >= 16, JSON.stringify(bound));
      assert.deepEqual(settled[1]?.usage, bound, 'each attempt is charged the same bound');
      const tokens = (bound.inputTokens ?? 0) + (bound.outputTokens ?? 0);
      // $1 a token on the primary, $3 on the target: not the primary's bound alone.
      assert.deepEqual(settled.map((entry) => entry.costNanoUsd), [usd(tokens), usd(3 * tokens)]);
      assert.equal(await spentOn(named, charged.keyId), usd(4 * tokens));
      // A target that states its own max_tokens is sent that, and held to it.
      named.upstream.calls = 0;
      await cutOff(named, charged.token, { stream, fallbacks: [{ model: TARGET, max_tokens: 8 }] });
      const earlier = new Set(settled.map((entry) => entry.settlementId));
      const own = (await named.settlements()).filter((entry) => !earlier.has(entry.settlementId)).sort((left, right) => (left.settlementId < right.settlementId ? -1 : 1));
      assert.deepEqual(own.map((entry) => [entry.settlementId.replace(/^.*:/u, ''), entry.model, entry.usage?.outputTokens]), [['1.1', BILLED, bound.outputTokens], ['1.2', TARGET, 8]]);
      // One that states a maximum of 0 is sent 0, and charged no output.
      named.upstream.calls = 0;
      const before = new Set((await named.settlements()).map((entry) => entry.settlementId));
      await cutOff(named, charged.token, { stream, fallbacks: [{ model: TARGET, max_tokens: 0 }] });
      const none = (await named.settlements()).filter((entry) => !before.has(entry.settlementId)).sort((left, right) => (left.settlementId < right.settlementId ? -1 : 1));
      assert.deepEqual(none.map((entry) => [entry.settlementId.replace(/^.*:/u, ''), entry.model, entry.usage?.outputTokens]), [['1.1', BILLED, bound.outputTokens], ['1.2', TARGET, 0]]);

      const chosen = await limitsHarness();
      stalled(chosen);
      const allowed = await chosen.key();
      await chosen.budget({ target: { kind: 'key', id: allowed.keyId }, window: 'month', limitNanoUsd: usd(100), unknownPrice: 'allow' });
      await cutOff(chosen, allowed.token, { stream, fallbacks: 'default' });
      assert.deepEqual((await chosen.settlements()).map((entry) => [entry.settlementId.replace(/^.*:/u, ''), entry.model, entry.pricing, entry.costNanoUsd > 0]), [
        ['1.1', BILLED, 'estimated', true],
        ['1.2', undefined, 'unpriced', false],
      ]);
    });
  }

  // A default fallback's boundary block names the model as a named target's does.
  for (const [policy, fallbacks, unknownPrice] of [
    ['a named fallback target', [{ model: TARGET }], 'block'],
    ['a default fallback\'s choice', 'default', 'allow'],
  ] as const) {
    it(`charges a streamed turn ${policy} served the target's price when its client leaves after the upstream's last frame, and its span carries no cost`, async () => {
      // The upstream sends the whole turn, which bills no attempts, and never closes: the gateway has read the turn's usage when the client leaves.
      const spans = spanCosts();
      const harness = await limitsHarness({ modelMetadata: repriced(), observability: spans.observability });
      let readToItsEnd = (): void => undefined;
      const upstreamRead = new Promise<boolean>((resolve) => { readToItsEnd = () => resolve(true); });
      harness.upstream.answer = (_url, _call, request) => {
        const sent = handoffTurn(TARGET, BILLED, 'boundary')(request).body!.getReader();
        return new Response(new ReadableStream<Uint8Array>({
          async pull(controller) {
            const next = await sent.read();
            if (!next.done) return controller.enqueue(next.value);
            readToItsEnd();
            return new Promise<void>(() => undefined);
          },
        }), { headers: { 'content-type': 'text/event-stream' } });
      };
      const { keyId, token } = await harness.key();
      await harness.budget({ target: { kind: 'key', id: keyId }, window: 'month', limitNanoUsd: usd(1_000), unknownPrice });
      const response = await ask(harness, token, { stream: true, fallbacks });
      assert.equal(response.status, 200);
      // The client reads as the gateway sends, so the gateway reads on.
      const reader = response.body!.getReader();
      const reading = (async () => { while (!(await reader.read()).done); })().catch(() => undefined);
      let waiting: ReturnType<typeof setTimeout> | undefined;
      const readInTime = await Promise.race([upstreamRead, new Promise<boolean>((resolve) => { waiting = setTimeout(() => resolve(false), 2_000); })]);
      clearTimeout(waiting);
      assert.equal(readInTime, true, 'the gateway read every frame the upstream sent');
      await settle();
      await reader.cancel().catch(() => undefined);
      await reading;
      await settle();
      // The 9 in and 7 out the last frame reported, at the target's $3 a token: $48, never the primary's $16. A cancelled call's span reports no cost.
      assert.deepEqual(
        { ledger: (await harness.settlements()).map((entry) => [entry.settlementId.replace(/^.*:/u, ''), entry.model, entry.pricing, entry.costNanoUsd, entry.deploymentId, entry.usage?.inputTokens, entry.usage?.outputTokens]), ledgerUsd: await spentOn(harness, keyId) / NANO_USD_PER_USD, span: spans.terminals().map((terminal) => [terminal.costUsd, terminal.unpricedModels]) },
        { ledger: [['1', TARGET, 'priced', usd(48), undefined, 9, 7]], ledgerUsd: 48, span: [[undefined, undefined]] },
      );
    });
  }

  it('pre-checks the largest output a fallback target allows, not only the request\'s own', async () => {
    const harness = await limitsHarness();
    answering(harness);
    const { keyId, token } = await harness.key();
    await harness.budget({ target: { kind: 'key', id: keyId }, window: 'day', limitNanoUsd: usd(0.01) });
    const refused = await ask(harness, token, { max_tokens: 16, fallbacks: [{ model: TARGET, max_tokens: 1_000_000 }] });
    assert.equal(refused.status, 402, await refused.clone().text());
    assert.equal(harness.upstream.calls, 0);
  });
});
