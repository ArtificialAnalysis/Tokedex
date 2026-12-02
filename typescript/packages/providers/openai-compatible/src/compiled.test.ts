import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'vitest';

import { ConfigurationError, ProviderError, type CanonicalRequestContext, type ProviderClient } from '@tokedex/core';
import type { CanonicalResponseRequest, InputItem, ModelStreamEvent, OutputItem } from '@tokedex/core/ir';
import { createCompiledOpenAiCompatibleClient } from './index.js';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';

// The trusted Chat Completions client for OpenAI-compatible hosts, and the
// wire differences between hosts that it must absorb or refuse.

interface Call {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

function client(respond: (call: Call) => Response, baseUrl = 'https://api.x.ai'): { readonly provider: ProviderClient; readonly calls: Call[] } {
  const calls: Call[] = [];
  const provider = createCompiledOpenAiCompatibleClient({
    requestGuard: () => {},
    providerId: 'xai',
    operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [{ behaviorContractId: 'behavior.chat.image-input.v1' }] },
    baseUrl,
    authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'xai-test-key'),
    fetch: async (input, init) => {
      const call = {
        url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        headers: init?.headers as Record<string, string>,
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      };
      calls.push(call);
      return respond(call);
    },
  });
  return { provider, calls };
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function sse(chunks: readonly unknown[]): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function completion(message: Record<string, unknown>, usage: Record<string, unknown> = { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 }): Record<string, unknown> {
  return {
    id: 'chatcmpl-host', object: 'chat.completion', created: 1, model: 'host-model',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', ...message } }],
    usage,
  };
}

function chunk(delta: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'chatcmpl-host', object: 'chat.completion.chunk', created: 1, model: 'host-model', choices: [{ index: 0, delta, finish_reason: null }], ...extra };
}

function finish(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'chatcmpl-host', object: 'chat.completion.chunk', created: 1, model: 'host-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...extra };
}

function context(provider: ProviderClient): CanonicalRequestContext {
  return {
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
  };
}

const REQUEST: CanonicalResponseRequest = { model: 'host-model', input: 'Hi' };

async function outputOf(provider: ProviderClient, request = REQUEST): Promise<readonly OutputItem[]> {
  const result = await provider.invoke!(request, context(provider));
  return result.responses[0]!.output;
}

async function streamed(provider: ProviderClient): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of provider.streamEvents!({ ...REQUEST, stream: true }, context(provider))) events.push(event);
  return events;
}

function reasoningOf(output: readonly OutputItem[]): string[] {
  return output.flatMap((item) => item.type === 'reasoning' ? [item.content.map((part) => part.text).join('')] : []);
}

describe('compiled OpenAI-compatible client', () => {
  it('posts exact reasoning and tool-result replay through the reviewed host convention', async () => {
    for (const withReasoning of [true, false]) {
      const bodies: Record<string, unknown>[] = [];
      const provider = createCompiledOpenAiCompatibleClient({
        requestGuard: () => {},
        providerId: 'zai', baseUrl: 'https://api.z.ai', authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'test-placeholder'),
        reviewedHost: true,
        operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] },
        fetch: async (_input, init) => {
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return json(completion({ content: 'done' }));
        },
      });
      await outputOf(provider, {
        model: 'host-model', maxOutputTokens: 42,
        input: [
          { type: 'message', role: 'user', content: 'Look up the value' },
          ...(withReasoning ? [{ type: 'reasoning', assistantMessageId: 'a1', content: [{ type: 'reasoning_text', text: 'Need lookup' }], summary: [] } as InputItem] : []),
          { type: 'function_call', assistantMessageId: 'a1', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{"key":"value"}' },
          { type: 'function_call_output', callId: 'call_1', output: 'found' },
        ],
      });
      assert.deepEqual(bodies, [{
        model: 'host-model', max_tokens: 42, stream: false,
        messages: [
          { role: 'user', content: 'Look up the value' },
          { role: 'assistant', content: null, ...(withReasoning ? { reasoning_content: 'Need lookup' } : {}), tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"key":"value"}' } }] },
          { role: 'tool', tool_call_id: 'call_1', content: 'found' },
        ],
      }]);
    }
  });



  it('posts Chat Completions under the reviewed origin with bearer auth', async () => {
    for (const [origin, url] of [
      ['https://api.x.ai', 'https://api.x.ai/v1/chat/completions'],
      ['https://api.fireworks.ai/inference', 'https://api.fireworks.ai/inference/v1/chat/completions'],
    ] as const) {
      const { provider, calls } = client(() => json(completion({ content: 'ok' })), origin);
      await outputOf(provider);
      assert.equal(calls[0]?.url, url);
      assert.equal(calls[0]?.headers['Authorization'], 'Bearer xai-test-key');
      assert.equal(calls[0]?.body['model'], 'host-model');
    }
  });

  it('sends no Authorization header for a host that takes no credential', async () => {
    const calls: Record<string, string>[] = [];
    const provider = createCompiledOpenAiCompatibleClient({
      requestGuard: () => {},
      providerId: 'operator',
      operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] },
      baseUrl: 'http://127.0.0.1:8000',
      authorize: async (request) => request.headers,
      fetch: async (_input, init) => {
        calls.push(init?.headers as Record<string, string>);
        return json(completion({ content: 'ok' }));
      },
    });
    await outputOf(provider);
    assert.equal(calls.length, 1);
    assert.equal('Authorization' in (calls[0] ?? {}), false);
  });

  it('reads reasoning from either carrier and replays it through reasoning_content', async () => {
    for (const carrier of ['reasoning', 'reasoning_content']) {
      const { provider } = client(() => json(completion({ content: 'answer', [carrier]: 'thought' })));
      assert.deepEqual(reasoningOf(await outputOf(provider)), ['thought'], carrier);
    }
    const { provider, calls } = client(() => json(completion({ content: 'ok' })));
    await outputOf(provider, {
      model: 'host-model',
      input: [
        { type: 'message', role: 'user', content: 'Hi' },
        { type: 'reasoning', assistantMessageId: 'a1', content: [{ type: 'reasoning_text', text: 'thought' }], summary: [] },
        { type: 'message', role: 'assistant', assistantMessageId: 'a1', content: [{ type: 'output_text', text: 'answer', annotations: [] }] },
        { type: 'message', role: 'user', content: 'Again' },
      ],
    });
    const assistant = (calls[0]?.body['messages'] as Record<string, unknown>[])[1];
    assert.equal(assistant?.['reasoning_content'], 'thought');
    assert.equal('reasoning' in (assistant ?? {}), false);
  });

  it('takes equal reasoning aliases once and refuses divergent ones, buffered and streamed', async () => {
    const same = client(() => json(completion({ content: 'answer', reasoning: 'thought', reasoning_content: 'thought' })));
    assert.deepEqual(reasoningOf(await outputOf(same.provider)), ['thought']);
    const divergent = client(() => json(completion({ content: 'answer', reasoning: 'thought', reasoning_content: 'other' })));
    await assert.rejects(outputOf(divergent.provider), (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true);

    const sameStream = client(() => sse([chunk({ role: 'assistant', reasoning: 'thou', reasoning_content: 'thou' }), chunk({ reasoning: 'ght', reasoning_content: 'ght' }), chunk({ content: 'answer' }), finish()]));
    const deltas = (await streamed(sameStream.provider)).flatMap(({ event }) => event.type === 'response.reasoning_text.delta' ? [event.delta] : []);
    assert.equal(deltas.join(''), 'thought');
    const divergentStream = client(() => sse([chunk({ role: 'assistant', reasoning: 'thought', reasoning_content: 'other' }), finish()]));
    await assert.rejects(streamed(divergentStream.provider), (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true);
  });

  it('keeps an explicit empty assistant content apart from a null one through replay', async () => {
    for (const content of ['', null]) {
      const toolTurn = completion({
        content,
        reasoning_content: 'look it up',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
      });
      const first = client(() => json({ ...toolTurn, choices: [{ ...(toolTurn['choices'] as Record<string, unknown>[])[0], finish_reason: 'tool_calls' }] }));
      const output = await outputOf(first.provider, { ...REQUEST, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }] });
      assert.equal(output.some((item) => item.type === 'message'), content === '', `content ${JSON.stringify(content)}`);

      const replay = client(() => json(completion({ content: 'done' })));
      await outputOf(replay.provider, {
        model: 'host-model',
        tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
        input: [
          { type: 'message', role: 'user', content: 'Hi' },
          ...output.map((item) => {
            const { id: _id, idSource: _idSource, status: _status, ...input } = item as OutputItem & { readonly status?: unknown };
            return input as InputItem;
          }),
          { type: 'function_call_output', callId: 'call_1', output: 'result' },
        ],
      });
      const assistant = (replay.calls[0]?.body['messages'] as Record<string, unknown>[])[1];
      assert.equal(assistant?.['content'], content, `content ${JSON.stringify(content)} replays as it arrived`);
      assert.equal(assistant?.['reasoning_content'], 'look it up');
    }
  });

  it('counts reasoning tokens whether the host reports them inside or outside completion_tokens, and refuses arithmetic that fits neither', async () => {
    for (const [label, usage, outputTokens] of [
      ['outside', { prompt_tokens: 10, completion_tokens: 5, total_tokens: 25, completion_tokens_details: { reasoning_tokens: 10 } }, 15],
      ['inside', { prompt_tokens: 10, completion_tokens: 15, total_tokens: 25, completion_tokens_details: { reasoning_tokens: 10 } }, 15],
      ['no details', { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: null, completion_tokens_details: null }, 5],
    ] as const) {
      const { provider } = client(() => json(completion({ content: 'ok' }, usage)));
      const result = await provider.invoke!(REQUEST, context(provider));
      assert.equal(result.responses[0]?.usage?.outputTokens, outputTokens, label);
      assert.equal(result.responses[0]?.usage?.totalTokens, 10 + outputTokens, label);
    }
    const inconsistent = client(() => json(completion({ content: 'ok' }, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 99, completion_tokens_details: { reasoning_tokens: 10 } })));
    await assert.rejects(inconsistent.provider.invoke!(REQUEST, context(inconsistent.provider)), (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true);
  });


});

describe('reviewed and operator-declared compiled hosts', () => {
  const request = (overrides: Partial<CanonicalResponseRequest>): CanonicalResponseRequest => ({ model: 'host-model', input: 'Hi', ...overrides });
  const custom = request({ tools: [{ type: 'custom', name: 'apply_patch', description: 'Apply a patch' }] });
  const encrypted = request({ include: ['reasoning.encrypted_content'] });
  const cached = request({ promptCache: { key: 'conversation-1' } });
  const host = (reviewedHost?: boolean) => createCompiledOpenAiCompatibleClient({
    requestGuard: () => {},
    providerId: 'operator',
    operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] },
    baseUrl: 'https://host.example',
    authorize: async (request) => request.headers,
    ...(reviewedHost === undefined ? {} : { reviewedHost }),
  });

  it('an operator-declared host still refuses a custom tool and a cache hint', () => {
    const operator = host();
    assert.equal(operator.analyzeRequest?.(custom, 'strict').fidelity, 'unsupported');
    assert.equal(operator.analyzeRequest?.(custom, 'best_effort').fidelity, 'unsupported');
    const hint = operator.analyzeRequest?.(cached, 'best_effort');
    assert.equal(hint?.fidelity, 'unsupported');
    assert.deepEqual(hint?.issues.map(({ code, path }) => [code, path]), [[undefined, '$.promptCache']]);
  });

  it('reviewed and operator-declared Chat hosts disclose encrypted reasoning requests without an opt in', () => {
    for (const reviewedHost of [undefined, false, true]) for (const policy of ['strict', 'best_effort'] as const) {
      const analysis = host(reviewedHost).analyzeRequest!(encrypted, policy);
      assert.equal(analysis.fidelity, 'native');
      assert.deepEqual(analysis.degradations, []);
      assert.deepEqual(analysis.issues.map(({ code, path, fidelity }) => [code, path, fidelity]), [
        ['provider.openai_compatible.reasoning_not_encrypted', '$.include', 'native'],
      ]);
    }
  });

  it('a reviewed host drops a prompt-cache hint at best effort, reported, and refuses it under strict by its code', () => {
    const reviewed = host(true);
    const strict = reviewed.analyzeRequest?.(cached, 'strict');
    assert.equal(strict?.fidelity, 'unsupported');
    assert.deepEqual(strict?.issues.map(({ code, path }) => [code, path]), [['provider.degradation.openai.prompt_cache_hint_omitted', '$.promptCache']]);
    const dropped = reviewed.analyzeRequest?.(cached, 'best_effort');
    assert.deepEqual(dropped?.degradations.map(({ code, path, action }) => [code, path, action]), [['provider.degradation.openai.prompt_cache_hint_omitted', '$.promptCache', 'omit']]);
    assert.deepEqual(dropped?.issues, []);
  });

  // The value a reviewed host is sent for a prompt-cache key, worked out
  // independently of the client: SHA-256 over the version, provider, upstream
  // model, scope and key, each as its length and then its UTF-16 code units.
  const affinity = (provider: string, model: string, scope: string, key: string): string => {
    const hash = createHash('sha256');
    for (const part of ['prompt-cache-affinity.v1', provider, model, scope, key]) {
      const units = Buffer.from(part, 'utf16le').swap16();
      const length = Buffer.alloc(4);
      length.writeUInt32BE(part.length);
      hash.update(length).update(units);
    }
    return hash.digest('hex');
  };
  const scoped = (provider: ProviderClient, promptCacheScope?: string, policy: 'strict' | 'best_effort' = 'strict'): CanonicalRequestContext => ({
    signal: new AbortController().signal,
    fidelity: { policy, providerProfileId: provider.profile?.id ?? '', fidelity: policy === 'strict' ? 'native' : 'lossy_transform', degradations: [] },
    ...(promptCacheScope === undefined ? {} : { promptCacheScope }),
  });

  // The header names are the ones xAI's, Fireworks' and Baseten's documentation gives.
  for (const [providerId, header] of [['xai', 'x-grok-conv-id'], ['fireworks', 'x-session-affinity'], ['baseten', 'x-session-affinity']] as const) {
    const reviewed = (respond: () => Response) => {
      const calls: Call[] = [];
      const provider = createCompiledOpenAiCompatibleClient({
        requestGuard: () => {},
        providerId, baseUrl: 'https://host.example', reviewedHost: true,
        operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [{ behaviorContractId: 'behavior.chat.image-input.v1' }] },
        authorize: async (request) => request.headers,
        fetch: async (_input, init) => {
          calls.push({ url: '', headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
          return respond();
        },
      });
      return { provider, calls };
    };
    const answer = () => json(completion({ content: 'Hello' }));

    it(`${providerId} is sent a scoped digest of a prompt-cache key in ${header}, buffered and streamed, under strict`, async () => {
      const buffered = reviewed(answer);
      assert.equal(buffered.provider.analyzeRequest?.(cached, 'strict').fidelity, 'native');
      assert.deepEqual(buffered.provider.analyzeRequest?.(cached, 'strict').issues, []);
      await buffered.provider.invoke!(cached, scoped(buffered.provider, 'scope-a'));
      assert.equal(buffered.calls[0]?.body['model'], 'host-model');
      assert.equal(buffered.calls[0]?.headers[header], affinity(providerId, 'host-model', 'scope-a', 'conversation-1'));
      assert.equal(Object.keys(buffered.calls[0]?.body ?? {}).some((name) => name.startsWith('prompt_cache')), false);

      const stream = reviewed(() => sse([chunk({ content: 'Hello' }), finish({ usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } })]));
      for await (const event of stream.provider.streamEvents!({ ...cached, stream: true }, scoped(stream.provider, 'scope-a'))) void event;
      assert.equal(stream.calls[0]?.headers[header], affinity(providerId, 'host-model', 'scope-a', 'conversation-1'));
      assert.equal(Object.keys(stream.calls[0]?.body ?? {}).some((name) => name.startsWith('prompt_cache')), false);
    });

    it(`${providerId}: the same key gives the same ${header} within a scope and a different one in another scope or on another model`, async () => {
      const { provider, calls } = reviewed(answer);
      const sent = async (scope: string, overrides: Partial<CanonicalResponseRequest> = {}) => {
        await provider.invoke!(request({ promptCache: { key: 'conversation-1' }, ...overrides }), scoped(provider, scope));
        return calls.at(-1)?.headers[header];
      };
      const first = await sent('scope-a');
      assert.equal(await sent('scope-a'), first);
      const others = [await sent('scope-b'), await sent('scope-a', { model: 'other-model' }), await sent('scope-a', { promptCache: { key: 'conversation-2' } })];
      assert.equal(new Set([first, ...others]).size, 4);
      // A scope and key that only join to the same text still differ.
      assert.notEqual(await sent('a', { promptCache: { key: 'bc' } }), await sent('ab', { promptCache: { key: 'c' } }));
      // Unpaired surrogates are different strings and must stay different:
      // UTF-8 would turn each into the same replacement character.
      const odd = [String.fromCharCode(0xd800), String.fromCharCode(0xd801), String.fromCharCode(0xfffd)];
      const byScope = [];
      for (const scope of odd) byScope.push(await sent(scope));
      assert.equal(new Set(byScope).size, 3);
      const byKey = [];
      for (const key of odd) byKey.push(await sent('scope-a', { promptCache: { key } }));
      assert.equal(new Set(byKey).size, 3);
      for (const value of [...byScope, ...byKey]) assert.match(value ?? '', /^[0-9a-f]{64}$/u);
    });

    it(`${providerId} is never sent a prompt-cache key without a scope: the call fails before any request, buffered and streamed`, async () => {
      const { provider, calls } = reviewed(answer);
      const unscoped = (error: unknown): boolean => error instanceof ConfigurationError && error.data.subkind === 'InvalidConfig' && /without a cache scope/u.test(error.message);
      await assert.rejects(provider.invoke!(cached, scoped(provider)), unscoped);
      await assert.rejects(async () => { for await (const event of provider.streamEvents!({ ...cached, stream: true }, scoped(provider))) void event; }, unscoped);
      assert.equal(calls.length, 0);
      await provider.invoke!(request({}), scoped(provider));
      assert.equal(calls.length, 1, 'a request with no key needs no scope');
    });

    it(`${providerId} is sent no ${header} without a key, and a header-safe one for a key no header could hold`, async () => {
      const { provider, calls } = reviewed(answer);
      await provider.invoke!(request({}), scoped(provider, 'scope-a'));
      assert.deepEqual(Object.keys(calls[0]?.headers ?? {}).filter((name) => name.toLowerCase() === header), []);

      const awkward = ' 会話\r\n1 ';
      await provider.invoke!(request({ promptCache: { key: awkward } }), scoped(provider, ' 範囲\r\n'));
      assert.equal(calls[1]?.headers[header], affinity(providerId, 'host-model', ' 範囲\r\n', awkward));
      assert.match(calls[1]?.headers[header] ?? '', /^[0-9a-f]{64}$/u);
      assert.doesNotThrow(() => new Headers(calls[1]?.headers));
    });

  }



  it('a reviewed host carries both, the request for encrypted reasoning disclosed', () => {
    const reviewed = host(true);
    assert.equal(reviewed.analyzeRequest?.(custom, 'strict').fidelity, 'native');
    const disclosed = reviewed.analyzeRequest?.(encrypted, 'strict');
    assert.equal(disclosed?.fidelity, 'native');
    assert.deepEqual(disclosed?.issues.map(({ code }) => code), ['provider.openai_compatible.reasoning_not_encrypted']);
  });
});

describe('the plain reasoning envelope', () => {
  const PREFIX = 'tokedex.plain-reasoning.v1:';
  const host = (reviewedHost: boolean, respond: (call: Call) => Response) => {
    const calls: Call[] = [];
    const provider = createCompiledOpenAiCompatibleClient({
      requestGuard: () => {},
      providerId: reviewedHost ? 'xai' : 'operator',
      operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [{ behaviorContractId: 'behavior.chat.image-input.v1' }] },
      baseUrl: 'https://host.example',
      authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'host-test-key'),
      reviewedHost,
      fetch: async (input, init) => {
        const call = { url: String(input), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) as Record<string, unknown> };
        calls.push(call);
        return respond(call);
      },
    });
    return { provider, calls };
  };
  const encrypted: CanonicalResponseRequest = { ...REQUEST, include: ['reasoning.encrypted_content'] };
  const reasoningOf = (output: readonly OutputItem[]) => output.find((item) => item.type === 'reasoning') as Extract<OutputItem, { type: 'reasoning' }> | undefined;


  it('a reviewed host replays an envelope as reasoning_content, refuses a mismatched echo, and an operator host refuses the envelope', async () => {
    const answer = () => json(completion({ content: 'done' }));
    const envelope = reasoningOf(await outputOf(host(true, () => json(completion({ content: 'hi', reasoning_content: 'plan: list files' }))).provider, encrypted))!.encryptedContent!;
    const echo = (item: Partial<Extract<InputItem, { type: 'reasoning' }>>): CanonicalResponseRequest => ({
      ...encrypted,
      input: [
        { type: 'message', role: 'user', content: 'Hi' },
        { type: 'reasoning', id: 'rs_1', assistantMessageId: 'msg_1', content: [], summary: [], encryptedContent: envelope, providerState: [{ type: 'openai.reasoning', itemId: 'rs_1', encryptedContent: envelope }], ...item } as InputItem,
        { type: 'message', role: 'assistant', assistantMessageId: 'msg_1', content: 'hi' },
        { type: 'message', role: 'user', content: 'Go on' },
      ],
    });
    const reviewed = host(true, answer);
    await reviewed.provider.invoke!(echo({}), context(reviewed.provider));
    assert.deepEqual((reviewed.calls[0]?.body['messages'] as Record<string, unknown>[])[1], { role: 'assistant', content: 'hi', reasoning_content: 'plan: list files' });
    assert.equal(reviewed.provider.analyzeRequest?.(echo({ content: [{ type: 'reasoning_text', text: 'plan: list files' }] }), 'strict').fidelity, 'native');
    for (const policy of ['strict', 'best_effort'] as const) {
      const mismatch = reviewed.provider.analyzeRequest?.(echo({ content: [{ type: 'reasoning_text', text: 'plan: delete files' }] }), policy);
      assert.equal(mismatch?.fidelity, 'unsupported', policy);
      assert.deepEqual(mismatch?.issues.filter(({ fidelity }) => fidelity === 'unsupported').map(({ path }) => path), ['$.input[1].encryptedContent'], policy);
    }
    // Without the include the envelope is not replayed.
    assert.equal(reviewed.provider.analyzeRequest?.({ ...REQUEST, input: echo({}).input }, 'best_effort').fidelity, 'unsupported');
    // An operator host refuses the envelope item, whatever else it refuses.
    const operator = host(false, answer).provider.analyzeRequest?.(echo({}), 'best_effort');
    assert.ok(operator?.issues.some(({ path, fidelity }) => path === '$.input[1]' && fidelity === 'unsupported'));
  });
});
