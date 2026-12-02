import assert from 'node:assert/strict';
import { test } from 'vitest';
import { BadRequestError, ConfigurationError, NetworkError, extractRouterErrorData } from '../errors.js';
import type { CanonicalRequestContext, ProviderClient } from '../provider.js';
import type { ChatResponse } from '../types.js';
import { withProviderErrorOwner } from './provider-error-owner.js';

const chat = { model: 'fixture-model', messages: [{ role: 'user', content: 'Hello' }] } as const;
const canonical = { model: 'fixture-model', input: 'Hello' };
const context: CanonicalRequestContext = {
  signal: new AbortController().signal,
  fidelity: { policy: 'strict', providerProfileId: 'fixture-profile', fidelity: 'native', degradations: [] },
};
const chatContext = { signal: context.signal, fidelity: 'strict' as const };

test('owned failures keep their typed data on every callable and streamed method, with the original receiver', async () => {
  for (const failure of [
    new BadRequestError({ kind: 'Provider', subkind: 'BadRequest', provider: 'protocol', model: 'fixture-model', message: 'rejected', statusCode: 400 }),
    new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: 'protocol', model: 'fixture-model', message: 'timed out' }),
    new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'invalid' }),
    new Error('unknown failure'),
    { unknown: 'non-error failure' },
  ]) {
    let cleaned = 0;
    const check = (receiver: ProviderClient, request: unknown, ctx: unknown) => {
      assert.equal(receiver, client);
      assert.ok(request === chat || request === canonical);
      assert.equal(ctx, request === chat ? chatContext : context);
    };
    const client: ProviderClient = {
      name: 'fixture', capabilities: new Set(),
      async chat(request, ctx) { check(this, request, ctx); throw failure; },
      async invoke(request, ctx) { check(this, request, ctx); throw failure; },
      async countInputTokens(request, ctx) { check(this, request, ctx); throw failure; },
      async *stream(request, ctx) { check(this, request, ctx); try { throw failure; } finally { cleaned++; } },
      async *streamEvents(request, ctx) { check(this, request, ctx); try { throw failure; } finally { cleaned++; } },
    };
    const wrapped = withProviderErrorOwner(client, 'operator');
    const drain = async (events: AsyncIterable<unknown>) => { for await (const _event of events) { /* drain */ } };
    const before = extractRouterErrorData(failure);
    const expected = (error: unknown) => {
      if (before?.kind === 'Provider' || before?.kind === 'Network') {
        assert.ok(error instanceof failure.constructor);
        assert.deepEqual(extractRouterErrorData(error), { ...before, provider: 'operator' });
      } else {
        assert.equal(error, failure);
      }
      return true;
    };
    await assert.rejects(wrapped.chat(chat, chatContext), expected);
    await assert.rejects(wrapped.invoke!(canonical, context), expected);
    await assert.rejects(wrapped.countInputTokens!(canonical, context), expected);
    await assert.rejects(drain(wrapped.stream!(chat, chatContext)), expected);
    await assert.rejects(drain(wrapped.streamEvents!(canonical, context)), expected);
    assert.equal(cleaned, 2);
  }
});

test('stream delegation closes upstream on early return and preserves successful values', async () => {
  let cleaned = 0;
  const response: ChatResponse = { id: 'fixture-response', provider: 'operator', model: 'fixture-model', text: 'ready', assistant: null,
    toolCalls: [], finishReason: 'stop', usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } };
  const delta = { text: 'ready' };
  const invocation = { responses: [], coordinates: [] };
  const client: ProviderClient = {
    name: 'fixture', capabilities: new Set(),
    async chat() { assert.equal(this, client); return response; },
    async invoke() { assert.equal(this, client); return invocation; },
    async countInputTokens() { assert.equal(this, client); return 7; },
    async *stream() { assert.equal(this, client); try { yield delta; yield { text: 'unread' }; } finally { cleaned++; } },
  };
  const wrapped = withProviderErrorOwner(client, 'operator');
  assert.equal(await wrapped.chat(chat, chatContext), response);
  assert.equal(await wrapped.invoke!(canonical, context), invocation);
  assert.equal(await wrapped.countInputTokens!(canonical, context), 7);
  for await (const value of wrapped.stream!(chat, chatContext)) { assert.equal(value, delta); break; }
  assert.equal(cleaned, 1);
  assert.equal(Object.hasOwn(wrapped, 'streamEvents'), false);
  assert.equal(Object.hasOwn(wrapped, 'close'), false);
});
