import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ConfigurationError, ProviderError, createRouter, respond, type CanonicalRequestContext, type ProviderClient } from '@tokedex/core';
import { FidelityError, type CanonicalResponseRequest, type InputItem } from '@tokedex/core/ir';
import { createCompiledOpenAiCompatibleClient, OPENAI_COMPATIBLE_HOSTS, openAiCompatible, xai, type OpenAiCompatibleHost, type OpenAiCompatibleOptions } from './index.js';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';
import { decodeChatSdkRequest, decodeRequest as decodeChatWire, withChatPublicIngress } from '@tokedex/codecs/openai-chat';

interface Call {
  readonly url: string;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

function hostClient(providerId: string, baseUrl: string, reviewedHost = true, imageInput = false): { readonly provider: ProviderClient; readonly calls: Call[] } {
  const calls: Call[] = [];
  const provider = createCompiledOpenAiCompatibleClient({
    requestGuard: () => {},
    providerId,
    operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [{ behaviorContractId: 'behavior.chat.image-input.v1' }] },
    baseUrl,
    authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'test-key'),
    reviewedHost,
    imageInput,
    fetch: async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: String(input), headers: new Headers(init?.headers), body });
      if (body['stream'] === true) {
        return new Response(
          `data: ${JSON.stringify({ id: 'chatcmpl-host', object: 'chat.completion.chunk', created: 1, model: 'host-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return new Response(JSON.stringify({
        id: 'chatcmpl-host', object: 'chat.completion', created: 1, model: 'host-model',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
        usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  return { provider, calls };
}

// Invented account identifiers that satisfy each templated host's slot pattern.
// Each slot name's fixtures; a row takes the first its own grammar admits (Cloudflare's account is hex, Snowflake's org-account).
const SLOT_FIXTURES: Readonly<Record<string, readonly string[]>> = { account: ['0123456789abcdef0123456789abcdef', 'fixture-account'], resource: ['fixture-resource'], instance: ['fixture-workspace'], region: ['us-west-2'] };

function resolvedOrigin(host: OpenAiCompatibleHost): string {
  return host.origin.replace(/\{([a-z][a-z0-9-]*)\}/gu, (_, name: string) => {
    const value = SLOT_FIXTURES[name]?.find((candidate) => new RegExp(host.slots?.[name]?.pattern ?? '^$', 'u').test(candidate));
    assert.ok(value !== undefined, `${host.providerId}: no fixture for {${name}}`);
    return value;
  });
}

const REPLAY: CanonicalResponseRequest = {
  model: 'host-model',
  input: [
    { type: 'message', role: 'user', content: 'Hi' },
    { type: 'reasoning', assistantMessageId: 'a1', content: [{ type: 'reasoning_text', text: 'thought' }], summary: [] },
    { type: 'message', role: 'assistant', assistantMessageId: 'a1', content: [{ type: 'output_text', text: 'answer', annotations: [] }] },
    { type: 'message', role: 'user', content: 'Again' },
  ],
};

async function send(provider: ProviderClient, request: CanonicalResponseRequest = { model: 'host-model', input: 'Hi' }): Promise<void> {
  const context: CanonicalRequestContext = {
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
  };
  await provider.invoke!(request, context);
}

describe('OpenAI-compatible host rows', () => {
  it('a reviewed host alone cannot enable server search, and unrequested metadata stays inert', async () => {
    const request: CanonicalResponseRequest = { model: 'host-model', input: 'Hi', tools: [{ type: 'web_search' }] };
    const host = OPENAI_COMPATIBLE_HOSTS.find((row) => 'webSearchTool' in row && row.webSearchTool === 'web_search');
    assert.ok(host);
    const standalone = openAiCompatible({ reviewedHost: host.providerId, baseUrl: host.origin, apiKey: 'test-key' });
    assert.equal(standalone.analyzeRequest?.(request, 'best_effort').fidelity, 'unsupported');

    const provider = createCompiledOpenAiCompatibleClient({
      requestGuard: () => {},
      providerId: host.providerId, baseUrl: host.origin, reviewedHost: true,
      authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'test-key'),
      operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] },
      fetch: async () => Response.json({
        id: 'chatcmpl', model: 'host-model', created: 1,
        choices: [{ index: 0, finish_reason: 'stop', message: {
          role: 'assistant', content: 'https://example.org',
          annotations: [{ type: 'url_citation', url: 'https://example.org', title: 'Example' }],
        } }],
      }),
    });
    const context: CanonicalRequestContext = {
      signal: new AbortController().signal,
      fidelity: { policy: 'best_effort', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
    };
    const ordinary = await provider.invoke!({ model: request.model, input: request.input }, context);
    assert.deepEqual(ordinary.responses[0]?.output.map((item) => item.type), ['message']);
    const withSearch = await provider.invoke!(request, context);
    assert.deepEqual(withSearch.responses[0]?.output.map((item) => item.type), ['web_search_call', 'message']);
  });

  it('refuses a reviewed host\'s refused stop and none tool choice in provider options before dispatch, strict and best effort', async () => {
    const bodies: Record<string, unknown>[] = [];
    const meta = openAiCompatible({
      reviewedHost: 'meta', baseUrl: 'https://api.meta.ai', apiKey: 'test-key',
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }] }), { headers: { 'content-type': 'application/json' } });
      },
    });
    const router = createRouter({ routes: [{ provider: meta, model: 'host-model' }] });
    const tools = [{ type: 'function' as const, name: 'lookup', parameters: { type: 'object', properties: {} } }];
    for (const fidelity of ['strict', 'best_effort'] as const) {
      // The host's own bag, and the OpenAI bag the encoder falls back to when the host has none.
      for (const namespace of ['meta', 'openai']) {
        for (const [field, values] of [['stop', { stop: ['SYNTHETIC_MARKER'] }], ['tool_choice', { tool_choice: 'none' }]] as const) {
          const refused = await respond(router, { model: 'host-model', input: 'Hi', tools, fidelity, providerOptions: { other: { [namespace]: values } } })
            .then(() => undefined, (error: unknown) => error);
          assert.ok(refused instanceof FidelityError, `${fidelity} ${namespace}.${field}: ${String(refused)}`);
          assert.ok(refused.issues.some((issue) => issue.path === `$.providerOptions.other.${namespace}.${field}`), `${fidelity} ${namespace}.${field}`);
        }
      }
    }
    assert.equal(bodies.length, 0);
    // Without them the same options are sent.
    await respond(router, { model: 'host-model', input: 'Hi', tools, providerOptions: { other: { meta: { tool_choice: 'auto' } } } });
    assert.equal(bodies[0]?.['tool_choice'], 'auto');
    assert.equal(Object.hasOwn(bodies[0]!, 'stop'), false);
  });










  it('decodes StepFun reasoning and replays it with the reviewed assistant carrier and output cap', async () => {
    const bodies: Record<string, unknown>[] = [];
    const provider = createCompiledOpenAiCompatibleClient({
      requestGuard: () => {}, providerId: 'stepfun', baseUrl: 'https://api.stepfun.ai',
      authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'test-key'), reviewedHost: true,
      operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] },
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({
          id: 'synthetic-stepfun', object: 'chat.completion', created: 1, model: 'host-model',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'answer', reasoning: 'thought' } }],
          usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
        });
      },
    });
    const context: CanonicalRequestContext = {
      signal: new AbortController().signal,
      fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
    };
    const [response] = (await provider.invoke!({ model: 'host-model', input: 'Hi' }, context)).responses;
    assert.ok(response !== undefined);
    assert.deepEqual(response.output.flatMap((item) => item.type === 'reasoning' ? item.content.map((part) => part.text) : []), ['thought']);
    await send(provider, { model: 'host-model', input: [{ type: 'message', role: 'user', content: 'Hi' }, ...response.output, { type: 'message', role: 'user', content: 'Again' }], maxOutputTokens: 4096 });
    const body = bodies[1]!;
    assert.equal(body['max_tokens'], 4096);
    assert.equal(body['max_completion_tokens'], undefined);
    const assistant = (body['messages'] as Record<string, unknown>[]).find((message) => message['role'] === 'assistant');
    assert.equal(assistant?.['reasoning_content'], 'thought');
    assert.equal(assistant?.['reasoning'], undefined);
  });

  it('admits Xiaomi catalogue authority with Bearer authentication and reasoning replay', async () => {
    assert.deepEqual(OPENAI_COMPATIBLE_HOSTS.find((host) => host.providerId === 'xiaomi'), {
      providerId: 'xiaomi', displayName: 'Xiaomi', catalogueAdmission: true,
      webSearchTool: 'web_search',
      origin: 'https://api.xiaomimimo.com', pathPrefix: '/v1',
      credential: 'XIAOMI_API_KEY', reasoningReplayField: 'reasoning_content', maxTokensField: 'max_tokens',
      mediaInput: { audio: 'input-audio-data-url', video: 'video-url' },
    });
    const { provider, calls } = hostClient('xiaomi', 'https://api.xiaomimimo.com');
    await send(provider, REPLAY);
    assert.equal(calls[0]?.url, 'https://api.xiaomimimo.com/v1/chat/completions');
    assert.equal(calls[0]?.headers.get('authorization'), 'Bearer test-key');
    const assistant = (calls[0]?.body['messages'] as Record<string, unknown>[])[1];
    assert.equal(assistant?.['reasoning_content'], 'thought');
  });


  it('admits Wafer catalogue authority with Bearer authentication and reasoning replay', async () => {
    assert.deepEqual(OPENAI_COMPATIBLE_HOSTS.find((host) => host.providerId === 'wafer'), {
      providerId: 'wafer', displayName: 'Wafer', catalogueAdmission: true, origin: 'https://pass.wafer.ai', pathPrefix: '/v1',
      credential: 'WAFER_API_KEY', instructionsRole: 'system', systemMessages: 'merge-leading', reasoningReplayField: 'reasoning_content',
    });
    const { provider, calls } = hostClient('wafer', 'https://pass.wafer.ai');
    await send(provider, REPLAY);
    assert.equal(calls[0]?.url, 'https://pass.wafer.ai/v1/chat/completions');
    assert.deepEqual(Object.fromEntries(calls[0]!.headers), {
      authorization: 'Bearer test-key', 'content-type': 'application/json',
    });
    const assistant = (calls[0]?.body['messages'] as Record<string, unknown>[])[1];
    assert.equal(assistant?.['reasoning_content'], 'thought');
    assert.equal(assistant?.['reasoning'], undefined);
  });


  it('sends Wafer one leading system turn and preserves the instruction order', async () => {
    for (const instructions of [undefined, 'Be brief.']) {
      const { provider, calls } = hostClient('wafer', 'https://pass.wafer.ai');
      await send(provider, {
        model: 'host-model', ...(instructions === undefined ? {} : { instructions }),
        input: [{ type: 'message', role: 'developer', content: 'Use the tools.' }, { type: 'message', role: 'user', content: 'Hi' }],
      });
      assert.deepEqual(calls[0]?.body['messages'], [
        { role: 'system', content: instructions === undefined ? 'Use the tools.' : 'Be brief.\n\nUse the tools.' },
        { role: 'user', content: 'Hi' },
      ]);
    }
  });

  it('admits DigitalOcean catalogue authority with Bearer authentication and reasoning replay', async () => {
    assert.deepEqual(OPENAI_COMPATIBLE_HOSTS.find((host) => host.providerId === 'digitalocean'), {
      providerId: 'digitalocean', displayName: 'DigitalOcean', catalogueAdmission: true, origin: 'https://inference.do-ai.run', pathPrefix: '/v1',
      webSearchTool: 'orchestrated',
      credential: 'DIGITALOCEAN_API_KEY', promptCacheKeyBody: true, reasoningReplayField: 'reasoning_content',
    });
    const { provider, calls } = hostClient('digitalocean', 'https://inference.do-ai.run');
    await send(provider, { ...REPLAY, maxOutputTokens: 20 });
    assert.equal(calls[0]?.url, 'https://inference.do-ai.run/v1/chat/completions');
    assert.deepEqual(Object.fromEntries(calls[0]!.headers), {
      authorization: 'Bearer test-key', 'content-type': 'application/json',
    });
    assert.equal(calls[0]?.body['max_completion_tokens'], 20);
    assert.equal(Object.hasOwn(calls[0]!.body, 'max_tokens'), false);
    const assistant = (calls[0]?.body['messages'] as Record<string, unknown>[])[1];
    assert.equal(assistant?.['reasoning_content'], 'thought');
    assert.equal(assistant?.['reasoning'], undefined);
  });

  it('sends a named tool choice to Moonshot alone as required, and to every other host as named', async () => {
    assert.deepEqual(OPENAI_COMPATIBLE_HOSTS.filter((host: OpenAiCompatibleHost) => host.namedToolChoiceAsRequired !== undefined).map((host) => host.providerId), ['kimi']);
    const tool = (name: string) => ({ type: 'function' as const, name, parameters: { type: 'object', properties: {} } });
    const request: CanonicalResponseRequest = { model: 'host-model', input: 'Hi', tools: [tool('get_weather'), tool('get_time')], toolChoice: { type: 'function', name: 'get_time' } };
    for (const [providerId, reviewedHost, expected] of [
      ['kimi', true, { tools: ['get_time'], tool_choice: 'required' }],
      // An operator-declared host is not reviewed, so it keeps the named choice.
      ['kimi', false, { tools: ['get_weather', 'get_time'], tool_choice: { type: 'function', function: { name: 'get_time' } } }],
      ['xai', true, { tools: ['get_weather', 'get_time'], tool_choice: { type: 'function', function: { name: 'get_time' } } }],
    ] as const) {
      for (const stream of [false, true]) {
        const { provider, calls } = hostClient(providerId, 'https://host.example', reviewedHost);
        await send(provider, { ...request, stream });
        const body = calls[0]!.body;
        assert.deepEqual({ tools: (body['tools'] as { function: { name: string } }[]).map((entry) => entry.function.name), tool_choice: body['tool_choice'] }, expected, `${providerId} reviewed=${reviewedHost} stream=${stream}`);
      }
    }
  });

  it('passes a Moonshot file URL through to the reviewed host that reads it, and refuses it before any other host is called', async () => {
    const request: CanonicalResponseRequest = { model: 'host-model', input: [{ type: 'message', role: 'user', content: [
      { type: 'input_image', source: { type: 'url', url: 'ms://uploaded-image' } }, { type: 'input_text', text: 'Describe it.' },
    ] }] };
    const kimi = hostClient('kimi', 'https://host.example', true, true);
    await send(kimi.provider, request);
    assert.deepEqual((kimi.calls[0]!.body['messages'] as { content: unknown[] }[])[0]!.content[0], { type: 'image_url', image_url: { url: 'ms://uploaded-image' } });
    // An operator-declared host of the same id is not the reviewed host.
    for (const [providerId, reviewedHost] of [['kimi', false], ['fireworks', true]] as const) {
      const other = hostClient(providerId, 'https://host.example', reviewedHost, true);
      await assert.rejects(send(other.provider, request), `${providerId} reviewed=${reviewedHost}`);
      assert.equal(other.calls.length, 0);
    }
  });

  describe('the SDK factory', () => {
    const tool = (name: string) => ({ type: 'function' as const, name, parameters: { type: 'object', properties: {} } });
    const named: CanonicalResponseRequest = { model: 'host-model', input: 'Hi', tools: [tool('get_weather'), tool('get_time')], toolChoice: { type: 'function', name: 'get_time' } };
    const sdkClient = (opts: Omit<OpenAiCompatibleOptions, 'fetch' | 'apiKey'>) => {
      const bodies: Record<string, unknown>[] = [];
      const provider = openAiCompatible({
        ...opts,
        apiKey: 'test-key',
        capabilities: ['toolCalling'],
        fetch: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return new Response(JSON.stringify({
            id: 'chatcmpl-host', object: 'chat.completion', created: 1, model: 'host-model',
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      });
      return { provider, bodies };
    };
    const choice = (body: Record<string, unknown> | undefined) => ({
      tools: (body?.['tools'] as { function: { name: string } }[]).map((entry) => entry.function.name),
      tool_choice: body?.['tool_choice'],
    });

    it('follows a reviewed host named by reviewedHost, on the canonical and legacy paths, and discloses it', async () => {
      const { provider, bodies } = sdkClient({ reviewedHost: 'kimi', baseUrl: 'https://api.moonshot.ai' });
      assert.equal(provider.name, 'kimi');
      assert.deepEqual(provider.analyzeRequest?.(named, 'strict').issues?.map((issue) => issue.code), ['provider.openai_compatible.named_tool_choice_as_required']);
      await send(provider, named);
      await provider.chat({
        model: 'host-model', messages: [{ role: 'user', content: 'Hi' }], toolChoice: { type: 'tool', name: 'get_time' },
        tools: ['get_weather', 'get_time'].map((name) => ({ name, description: name, parameters: undefined as never, jsonSchema: { type: 'object', properties: {} } })),
      }, { signal: new AbortController().signal });
      for (const body of bodies) assert.deepEqual(choice(body), { tools: ['get_time'], tool_choice: 'required' });
      assert.equal(bodies.length, 2);
    });


    it("sends a reviewed host to its own path, and xai() follows xAI's row", async () => {
      const urls: string[] = [];
      const recorded = (url: unknown) => { urls.push(String(url)); return Promise.resolve(new Response(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] }), { headers: { 'content-type': 'application/json' } })); };
      const deepinfra = openAiCompatible({ reviewedHost: 'deepinfra', baseUrl: 'https://api.deepinfra.com/', apiKey: 'test-key', fetch: recorded });
      await send(deepinfra);
      assert.deepEqual(urls, ['https://api.deepinfra.com/v1/openai/chat/completions']);
      const xaiProvider = xai({ apiKey: 'test-key', fetch: recorded });
      const encrypted: CanonicalResponseRequest = { model: 'host-model', input: 'Hi', include: ['reasoning.encrypted_content'] };
      assert.equal(xaiProvider.analyzeRequest?.(encrypted, 'strict').issues?.some((issue) => issue.fidelity === 'unsupported'), false);
      assert.equal(openAiCompatible({ name: 'xai', baseUrl: 'https://api.x.ai', apiKey: 'test-key' }).analyzeRequest?.(encrypted, 'strict').issues?.some((issue) => issue.fidelity === 'unsupported'), false);
      // The SDK has no compiled admission to report a custom tool's
      // approximation, nor an owner key to scope a cache-key header.
      const custom: CanonicalResponseRequest = { model: 'grok', input: 'Hi', tools: [{ type: 'custom', name: 'patch' }] };
      assert.equal(xaiProvider.analyzeRequest?.(custom, 'strict').issues?.some((issue) => issue.fidelity === 'unsupported'), true);
      const cached = xaiProvider.analyzeRequest?.({ model: 'grok', input: 'Hi', promptCache: { key: 'conversation-1' } }, 'strict');
      assert.deepEqual(cached?.issues?.map(({ code, fidelity }) => ({ code, fidelity })), [{ code: 'provider.degradation.openai.prompt_cache_hint_omitted', fidelity: 'unsupported' }]);
    });

    it('a generic SDK Chat host discloses the encrypted include and sends no include upstream', async () => {
      const { provider, bodies } = sdkClient({ name: 'operator', baseUrl: 'https://host.example' });
      const request: CanonicalResponseRequest = { model: 'host-model', input: 'Hi', include: ['reasoning.encrypted_content'] };
      const analysis = provider.analyzeRequest!(request, 'strict');
      assert.equal(analysis.fidelity, 'native');
      assert.deepEqual(analysis.issues.map(({ code, path }) => [code, path]), [
        ['provider.openai_compatible.reasoning_not_encrypted', '$.include'],
      ]);
      await send(provider, request);
      assert.equal(bodies.length, 1);
      assert.equal('include' in bodies[0]!, false);
    });

    it('refuses a reviewedHost that is not reviewed, or that is given another origin or path', () => {
      for (const opts of [
        { reviewedHost: 'moonshot' as never, baseUrl: 'https://api.moonshot.ai' },
        { reviewedHost: 'kimi', baseUrl: 'https://proxy.example' },
        { reviewedHost: 'kimi', baseUrl: 'https://api.moonshot.ai', pathPrefix: '/v2' },
        { reviewedHost: 'kimi', baseUrl: 'https://api.moonshot.ai', nativeTransport: {} as never },
      ] satisfies OpenAiCompatibleOptions[]) {
        assert.throws(() => openAiCompatible(opts), ConfigurationError, JSON.stringify(opts));
      }
    });
  });

  // Moonshot puts usage in choices[0].usage on its finish chunk, and adds a
  // top-level usage chunk only when the request asks for include_usage.
  for (const includeUsage of [undefined, false] as const) {
    it(`records Moonshot streamed usage once with include_usage ${String(includeUsage)}`, async () => {
      // The choice usage shape of a live Moonshot chunk.
      const usage = { prompt_tokens: 90, completion_tokens: 65, total_tokens: 155, completion_tokens_details: { reasoning_tokens: 49 }, prompt_tokens_details: { cache_write_tokens: 0 } };
      const chunks = [
        { choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'Thought' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { content: 'READY' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop', usage }] },
        ...(includeUsage === false ? [] : [{ choices: [], usage }]),
      ].map((chunk) => `data: ${JSON.stringify({ id: 'chatcmpl-kimi', object: 'chat.completion.chunk', created: 1, model: 'host-model', ...chunk })}\n\n`);
      const bodies: Record<string, unknown>[] = [];
      const provider = createCompiledOpenAiCompatibleClient({
        providerId: 'kimi', baseUrl: 'https://api.moonshot.ai', authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'test-key'), reviewedHost: true,
        requestGuard: () => {},
        operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] },
        fetch: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return new Response([...chunks, 'data: [DONE]\n\n'].join(''), { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const context: CanonicalRequestContext = {
        signal: new AbortController().signal,
        fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
      };
      const request: CanonicalResponseRequest = { model: 'host-model', input: 'Hi', stream: true, ...(includeUsage === false ? { streamOptions: { includeUsage } } : {}) };
      let completed = false;
      for await (const { event } of provider.streamEvents!(request, context)) {
        if (event.type !== 'response.completed') continue;
        completed = true;
        assert.equal(event.response.usage?.inputTokens, 90);
        assert.equal(event.response.usage?.outputTokens, 65);
        assert.equal(event.response.usage?.outputTokensDetails?.reasoningTokens, 49);
        assert.deepEqual(event.response.output.flatMap((item) => item.type === 'reasoning' ? item.content.map((part) => part.text) : []), ['Thought']);
      }
      assert.equal(completed, true);
      assert.deepEqual(bodies[0]?.['stream_options'], { include_usage: includeUsage ?? true });
    });
  }

  // Public AI's include_usage chunk keeps one choice with an empty delta,
  // where most hosts send `choices: []`.
  it('records Public AI streamed usage from a final chunk that keeps an empty choice', async () => {
    // The usage shape of a live Public AI final chunk.
    const usage = { prompt_tokens: 66, completion_tokens: 3, total_tokens: 69, completion_tokens_details: { reasoning_tokens: 0 }, prompt_tokens_details: { cached_tokens: 48 } };
    const chunks = [
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'READY' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [{ index: 0, delta: {} }], usage },
    ].map((chunk) => `data: ${JSON.stringify({ id: 'chatcmpl-public', object: 'chat.completion.chunk', created: 1, model: 'host-model', ...chunk })}\n\n`);
    const provider = createCompiledOpenAiCompatibleClient({
      providerId: 'public-ai', baseUrl: 'https://api.publicai.co', authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'test-key'), reviewedHost: true,
      requestGuard: () => {},
      operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] },
      fetch: async () => new Response([...chunks, 'data: [DONE]\n\n'].join(''), { headers: { 'content-type': 'text/event-stream' } }),
    });
    const context: CanonicalRequestContext = {
      signal: new AbortController().signal,
      fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
    };
    const completed = [];
    for await (const { event } of provider.streamEvents!({ model: 'host-model', input: 'Hi', stream: true }, context)) {
      if (event.type === 'response.completed') completed.push(event.response);
    }
    assert.equal(completed.length, 1);
    assert.equal(completed[0]?.usage?.inputTokens, 66);
    assert.equal(completed[0]?.usage?.outputTokens, 3);
    assert.deepEqual(completed[0]?.output.flatMap((item) => item.type !== 'message' ? [] : typeof item.content === 'string' ? [item.content] : item.content.map((part) => part.type === 'output_text' ? part.text : '')), ['READY']);
  });

  for (const ending of ['[DONE]', 'close'] as const) {
    it(`reports an invalid choice-only usage as an invalid upstream response at ${ending}`, async () => {
      const usage = { prompt_tokens: 90, completion_tokens: 65, total_tokens: 999 };
      const chunks = [
        { choices: [{ index: 0, delta: { content: 'READY' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop', usage }] },
      ].map((chunk) => `data: ${JSON.stringify({ id: 'chatcmpl-kimi', object: 'chat.completion.chunk', created: 1, model: 'host-model', ...chunk })}\n\n`);
      const provider = createCompiledOpenAiCompatibleClient({
        providerId: 'kimi', baseUrl: 'https://api.moonshot.ai', authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'test-key'), reviewedHost: true,
        requestGuard: () => {},
        operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] },
        fetch: async () => new Response([...chunks, ...(ending === '[DONE]' ? ['data: [DONE]\n\n'] : [])].join(''), { headers: { 'content-type': 'text/event-stream' } }),
      });
      const context: CanonicalRequestContext = {
        signal: new AbortController().signal,
        fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
      };
      const request: CanonicalResponseRequest = { model: 'host-model', input: 'Hi', stream: true, streamOptions: { includeUsage: false } };
      await assert.rejects(async () => {
        for await (const _ of provider.streamEvents!(request, context)) { /* drain */ }
      }, (error: unknown) => error instanceof ProviderError && error.data.invalidResponse === true);
    });
  }



  it('names each Provider and credential once, with an origin and path prefix that join cleanly', () => {
    assert.equal(new Set(OPENAI_COMPATIBLE_HOSTS.map((host) => host.providerId)).size, OPENAI_COMPATIBLE_HOSTS.length);
    assert.equal(new Set(OPENAI_COMPATIBLE_HOSTS.map((host) => host.credential)).size, OPENAI_COMPATIBLE_HOSTS.length);
    for (const host of OPENAI_COMPATIBLE_HOSTS) {
      assert.match(host.origin, /^https:\/\/[^/]+(\/[^/]+)*$/u, host.providerId);
      assert.match(host.pathPrefix, /^(\/[^/]+)+$/u, host.providerId);
    }
  });


  it('templates only the origin of an account-scoped host, with one environment reference per slot', () => {
    const scoped = (OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[]).filter((host) => host.slots !== undefined || host.slotResolverRefs !== undefined || host.origin.includes('{'));
    assert.deepEqual(scoped.map((host) => host.providerId), ['cloudflare', 'azure', 'databricks', 'amazon-bedrock', 'snowflake']);
    for (const host of scoped) {
      const named = [...host.origin.matchAll(/\{([a-z][a-z0-9-]*)\}/gu)].map((match) => match[1]).sort();
      assert.deepEqual(Object.keys(host.slots ?? {}).sort(), named, host.providerId);
      assert.deepEqual(Object.keys(host.slotResolverRefs ?? {}).sort(), named, host.providerId);
      for (const ref of Object.values(host.slotResolverRefs ?? {})) assert.match(ref.reference, /^[A-Z][A-Z0-9_]{2,127}$/u, host.providerId);
      assert.equal(host.pathPrefix.includes('{'), false, host.providerId);
      assert.match(resolvedOrigin(host), /^https:\/\/[^{}]+$/u, host.providerId);
    }
  });


  it("replays reasoning in each reviewed host's reasoning field, or in Mistral's thinking chunk", async () => {
    for (const host of OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[]) {
      const { provider, calls } = hostClient(host.providerId, host.origin);
      await send(provider, REPLAY);
      const assistant = (calls[0]?.body['messages'] as Record<string, unknown>[])[1] ?? {};
      if (host.reasoningReplayField === 'thinking-chunk') {
        assert.deepEqual(assistant, { role: 'assistant', content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'thought' }] }, { type: 'text', text: 'answer' }] }, host.providerId);
        continue;
      }
      assert.equal(assistant[host.reasoningReplayField], 'thought', host.providerId);
      assert.deepEqual(Object.keys(assistant).filter((key) => key.startsWith('reasoning')), [host.reasoningReplayField], host.providerId);
    }
  });
});

// Bodies as DeepInfra returned them in the 2026-10-16 probe (ids shortened).
describe('DeepInfra', () => {
  const row = OPENAI_COMPATIBLE_HOSTS.find((host) => host.providerId === 'deepinfra');

  it('posts under /v1/openai with DEEPINFRA_API_KEY and replays reasoning_content', () => {
    assert.deepEqual(row, {
      providerId: 'deepinfra', displayName: 'DeepInfra', catalogueAdmission: true, origin: 'https://api.deepinfra.com', pathPrefix: '/v1/openai',
      credential: 'DEEPINFRA_API_KEY', promptCacheKeyBody: true, reasoningReplayField: 'reasoning_content', mediaInput: { audio: 'input-audio' },
      systemMessages: 'merge-leading',
    });
  });


  for (const [label, message, usage, expected] of [
    [
      'a cached DeepSeek V4.1 Flash answer with null message fields',
      { role: 'assistant', content: 'yes', reasoning_content: null, name: null, tool_calls: null },
      { prompt_tokens: 3965, total_tokens: 3967, completion_tokens: 2, estimated_cost: 3.4468e-05, prompt_tokens_details: { cached_tokens: 3840, cache_write_tokens: null }, completion_tokens_details: { reasoning_tokens: 0 } },
      { inputTokens: 3965, cachedTokens: 3840, outputTokens: 2, reasoningTokens: 0, reasoning: [] },
    ],
    [
      'a Qwen3.8 Flash answer counting reasoning inside completion_tokens',
      { role: 'assistant', content: 'ok', reasoning_content: 'The user wants one word.', name: null, tool_calls: null },
      { prompt_tokens: 68, total_tokens: 105, completion_tokens: 37, estimated_cost: 2.1818e-05, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: null }, completion_tokens_details: { reasoning_tokens: 34, text_tokens: 37 } },
      { inputTokens: 68, cachedTokens: 0, outputTokens: 37, reasoningTokens: 34, reasoning: ['The user wants one word.'] },
    ],
  ] as const) {
  }
});

describe('CoreWeave', () => {
  it('pins the Chat-only transport without optional conventions', async () => {
    assert.deepEqual(OPENAI_COMPATIBLE_HOSTS.find((host) => String(host.providerId) === 'coreweave'), {
      providerId: 'coreweave', displayName: 'CoreWeave', catalogueAdmission: true, origin: 'https://api.inference.wandb.ai',
      pathPrefix: '/v1', credential: 'COREWEAVE_API_KEY', instructionsRole: 'system', reasoningReplayField: 'reasoning_content',
    });
    const { provider, calls } = hostClient('coreweave', 'https://api.inference.wandb.ai');
    await send(provider, { ...REPLAY, maxOutputTokens: 17 });
    assert.equal(calls[0]?.url, 'https://api.inference.wandb.ai/v1/chat/completions');
    assert.deepEqual(Object.fromEntries(calls[0]!.headers), {
      authorization: 'Bearer test-key', 'content-type': 'application/json',
    });
    assert.equal(calls[0]?.body['max_completion_tokens'], 17);
    assert.equal(calls[0]?.body['max_tokens'], undefined);
    const assistant = (calls[0]?.body['messages'] as Record<string, unknown>[])[1]!;
    assert.equal(assistant['reasoning_content'], 'thought');
    assert.equal(assistant['reasoning'], undefined);
  });

  it('decodes reasoning deltas and terminal empty-choices usage through the public client', async () => {
    const chunks = [
      { choices: [{ index: 0, delta: { role: 'assistant', reasoning: 'Thought' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21, completion_tokens_details: { reasoning_tokens: 5 } } },
    ].map((chunk) => `data: ${JSON.stringify({ id: 'chatcmpl-host', object: 'chat.completion.chunk', created: 1, model: 'host-model', ...chunk })}\n\n`);
    const provider = createCompiledOpenAiCompatibleClient({
      providerId: 'coreweave', baseUrl: 'https://api.inference.wandb.ai', authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'test-key'), reviewedHost: true,
      requestGuard: () => {},
      operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] },
      fetch: async () => new Response([...chunks, 'data: [DONE]\n\n'].join(''), { headers: { 'content-type': 'text/event-stream' } }),
    });
    const context: CanonicalRequestContext = {
      signal: new AbortController().signal,
      fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
    };
    let completed = false;
    for await (const { event } of provider.streamEvents!({ model: 'host-model', input: 'Hi', stream: true }, context)) {
      if (event.type !== 'response.completed') continue;
      completed = true;
      assert.equal(event.response.usage?.inputTokens, 12);
      assert.equal(event.response.usage?.outputTokens, 9);
      assert.equal(event.response.usage?.outputTokensDetails?.reasoningTokens, 5);
      assert.deepEqual(event.response.output.flatMap((item) => item.type === 'reasoning' ? item.content.map((part) => part.text) : []), ['Thought']);
      assert.deepEqual(event.response.output.flatMap((item) => item.type === 'message' && typeof item.content !== 'string' ? item.content.flatMap((part) => part.type === 'output_text' ? [part.text] : []) : []), ['ok']);
    }
    assert.equal(completed, true);
  });
});

describe('Baseten', () => {

  // Usage as Baseten returned it for Muse Spark Open in the 2026-11-02 record run: the
  // prediction counts sum to more than completion_tokens although no prediction was sent.
  const usage = { prompt_tokens: 15167, completion_tokens: 137, total_tokens: 15304,
    prompt_tokens_details: { audio_tokens: 0, cached_tokens: 0 },
    completion_tokens_details: { accepted_prediction_tokens: 98, audio_tokens: 0, reasoning_tokens: 54, rejected_prediction_tokens: 168 } };
  const client = (providerId: string) => createCompiledOpenAiCompatibleClient({
    requestGuard: () => {},
    providerId, baseUrl: 'https://host.example', authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'test-key'), reviewedHost: true,
    operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] },
    fetch: async (_input, init) => (JSON.parse(String(init?.body)) as { stream?: boolean }).stream === true
      ? new Response([
        `data: ${JSON.stringify({ id: 'chatcmpl-b', object: 'chat.completion.chunk', created: 1, model: 'host-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })}\n\n`,
        `data: ${JSON.stringify({ id: 'chatcmpl-b', object: 'chat.completion.chunk', created: 1, model: 'host-model', choices: [], usage })}\n\n`,
        'data: [DONE]\n\n',
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      : new Response(JSON.stringify({ id: 'chatcmpl-b', object: 'chat.completion', created: 1, model: 'host-model',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  const usageOf = async (providerId: string, stream: boolean) => {
    const provider = client(providerId);
    const context: CanonicalRequestContext = { signal: new AbortController().signal,
      fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] } };
    const request = { model: 'host-model', input: 'Hi', stream };
    if (!stream) return (await provider.invoke!(request, context)).responses[0]?.usage;
    let completed: { usage?: unknown } | undefined;
    for await (const { event } of provider.streamEvents!(request, context)) if (event.type === 'response.completed') completed = event.response as never;
    if (completed === undefined) throw new Error('stream did not complete');
    return completed.usage;
  };

  for (const stream of [false, true]) {
    it(`reads usage without its prediction counts, ${stream ? 'streamed' : 'buffered'}`, async () => {
      assert.deepEqual(await usageOf('baseten', stream),
        { inputTokens: 15167, outputTokens: 137, totalTokens: 15304, inputTokensDetails: { cachedTokens: 0 }, outputTokensDetails: { reasoningTokens: 54, answerTokens: 83 } });
      // A host whose prediction counts are Predicted Outputs still refuses the same usage.
      await assert.rejects(usageOf('deepinfra', stream), (error: { data?: { invalidResponse?: boolean } }) => error.data?.invalidResponse === true);
    });
  }
});

describe('Together', () => {
  it('admits catalogue authority with the Chat-only wire, instructions as system', async () => {
    assert.deepEqual(OPENAI_COMPATIBLE_HOSTS.find((host) => String(host.providerId) === 'togetherai'), {
      providerId: 'togetherai', displayName: 'Together', catalogueAdmission: true, origin: 'https://api.together.ai',
      pathPrefix: '/v1', credential: 'TOGETHERAI_API_KEY', promptCacheKeyBody: true, instructionsRole: 'system',
      reasoningReplayField: 'reasoning_content',
    });
    const { provider, calls } = hostClient('togetherai', 'https://api.together.ai');
    await send(provider, { ...REPLAY, maxOutputTokens: 17 });
    assert.equal(calls[0]?.url, 'https://api.together.ai/v1/chat/completions');
    assert.deepEqual(Object.fromEntries(calls[0]!.headers), {
      authorization: 'Bearer test-key', 'content-type': 'application/json',
    });
    assert.equal(calls[0]?.body['max_completion_tokens'], 17);
    assert.equal(calls[0]?.body['max_tokens'], undefined);
    const assistant = (calls[0]?.body['messages'] as Record<string, unknown>[])[1]!;
    assert.equal(assistant['reasoning_content'], 'thought');
    assert.equal(assistant['reasoning'], undefined);
  });
});

// Nebius documents both cap fields; the SiliconFlow, Parasail and GMI Cloud Chat references name only
// `max_tokens`.
for (const { providerId, displayName, origin, credential, capField, catalogueAdmission } of [
  { providerId: 'nebius', displayName: 'Nebius', origin: 'https://api.tokenfactory.nebius.com', credential: 'NEBIUS_API_KEY', capField: 'max_completion_tokens', catalogueAdmission: true },
  { providerId: 'siliconflow', displayName: 'SiliconFlow', origin: 'https://api.siliconflow.com', credential: 'SILICONFLOW_API_KEY', capField: 'max_tokens', catalogueAdmission: true },
  { providerId: 'parasail', displayName: 'Parasail', origin: 'https://api.parasail.io', credential: 'PARASAIL_API_KEY', capField: 'max_tokens', catalogueAdmission: true },
  { providerId: 'gmi', displayName: 'GMI Cloud', origin: 'https://api.gmi-serving.com', credential: 'GMI_API_KEY', capField: 'max_tokens', catalogueAdmission: true },
] as const) {
  describe(displayName, () => {
    it(`pins the Chat wire, catalogue admission ${catalogueAdmission}`, async () => {
      assert.deepEqual(OPENAI_COMPATIBLE_HOSTS.find((host) => String(host.providerId) === providerId), {
        providerId, displayName, catalogueAdmission, origin, pathPrefix: '/v1', credential,
        ...(providerId === 'nebius' || providerId === 'parasail' || providerId === 'siliconflow' ? { instructionsRole: 'system' } : {}),
        ...(providerId === 'siliconflow' ? { systemMessages: 'merge-leading' } : {}),
        reasoningReplayField: 'reasoning_content', ...(capField === 'max_tokens' ? { maxTokensField: capField } : {}),
      });
      const { provider, calls } = hostClient(providerId, origin);
      await send(provider, { ...REPLAY, maxOutputTokens: 17 });
      assert.equal(calls[0]?.url, `${origin}/v1/chat/completions`);
      assert.deepEqual(Object.fromEntries(calls[0]!.headers), {
        authorization: 'Bearer test-key', 'content-type': 'application/json',
      });
      const otherCap = capField === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
      assert.equal(calls[0]?.body[capField], 17);
      assert.equal(calls[0]?.body[otherCap], undefined);
      assert.equal(calls[0]?.body['chat_template_kwargs'], undefined);
      const assistant = (calls[0]?.body['messages'] as Record<string, unknown>[])[1]!;
      assert.equal(assistant['reasoning_content'], 'thought');
      assert.equal(assistant['reasoning'], undefined);
    });
  });
}

// Both hosts honour either cap field, so both keep the default. Both ignore a `developer` message on
// DeepSeek V4.1 Flash 1214, so instructions go out as a system message.
for (const { providerId, displayName, origin, credential } of [
  { providerId: 'makora', displayName: 'Makora', origin: 'https://inference.makora.com', credential: 'MAKORA_API_KEY' },
  { providerId: 'crusoe', displayName: 'Crusoe', origin: 'https://managed-inference-api-proxy.crusoecloud.com', credential: 'CRUSOE_API_KEY' },
] as const) {
  describe(displayName, () => {
    it('pins the admitted Chat wire', async () => {
      assert.deepEqual(OPENAI_COMPATIBLE_HOSTS.find((host) => String(host.providerId) === providerId), {
        providerId, displayName, catalogueAdmission: true, origin, pathPrefix: '/v1', credential,
        instructionsRole: 'system', reasoningReplayField: 'reasoning_content',
      });
      const { provider, calls } = hostClient(providerId, origin);
      await send(provider, { ...REPLAY, maxOutputTokens: 17 });
      assert.equal(calls[0]?.url, `${origin}/v1/chat/completions`);
      assert.deepEqual(Object.fromEntries(calls[0]!.headers), {
        authorization: 'Bearer test-key', 'content-type': 'application/json',
      });
      assert.equal(calls[0]?.body['max_completion_tokens'], 17);
      assert.equal(calls[0]?.body['max_tokens'], undefined);
      assert.equal(calls[0]?.body['chat_template_kwargs'], undefined);
      const assistant = (calls[0]?.body['messages'] as Record<string, unknown>[])[1]!;
      assert.equal(assistant['reasoning_content'], 'thought');
      assert.equal(assistant['reasoning'], undefined);
      await send(provider, { ...REPLAY, instructions: 'Be brief.' });
      assert.deepEqual((calls[1]?.body['messages'] as Record<string, unknown>[])[0], { role: 'system', content: 'Be brief.' });
    });
  });
}

// Public self-serve hosts, each pinned to its Chat reference: the cap field it documents (`max_tokens` only when
// that is the sole documented field) and the assistant field its reasoning comes back in.
for (const row of [
  { providerId: 'bitdeer', displayName: 'Bitdeer', origin: 'https://api-inference.bitdeer.ai', pathPrefix: '/v1', credential: 'BITDEER_API_KEY', capField: 'max_completion_tokens', replayField: 'reasoning_content' },
  { providerId: 'cerebras', displayName: 'Cerebras', origin: 'https://api.cerebras.ai', pathPrefix: '/v1', credential: 'CEREBRAS_API_KEY', capField: 'max_completion_tokens', replayField: 'reasoning' },
  { providerId: 'celeris', displayName: 'Celeris', origin: 'https://inference.celeris.ai', pathPrefix: '/celeris-1/v1', credential: 'CELERIS_API_KEY', capField: 'max_tokens', replayField: 'reasoning' },
  { providerId: 'groq', displayName: 'Groq', origin: 'https://api.groq.com', pathPrefix: '/openai/v1', credential: 'GROQ_API_KEY', capField: 'max_completion_tokens', replayField: 'reasoning' },
  { providerId: 'multiverse-computing', displayName: 'Multiverse Computing', origin: 'https://api.compactif.ai', pathPrefix: '/v1', credential: 'COMPACTIFAI_API_KEY', capField: 'max_completion_tokens', replayField: 'reasoning' },
  { providerId: 'sambanova', displayName: 'SambaNova', origin: 'https://api.sambanova.ai', pathPrefix: '/v1', credential: 'SAMBANOVA_API_KEY', capField: 'max_completion_tokens', replayField: 'reasoning_content' },
  { providerId: 'scaleway', displayName: 'Scaleway', origin: 'https://api.scaleway.ai', pathPrefix: '/v1', credential: 'SCW_SECRET_KEY', capField: 'max_completion_tokens', replayField: 'reasoning_content' },
  { providerId: 'public-ai', displayName: 'Public AI', origin: 'https://api.publicai.co', pathPrefix: '/v1', credential: 'PUBLIC_AI_API_KEY', capField: 'max_tokens', replayField: 'reasoning_content' },
  { providerId: 'thinking-machines', displayName: 'Thinking Machines', origin: 'https://tinker.thinkingmachines.dev', pathPrefix: '/services/tinker-prod/oai/api/v1', credential: 'TINKER_API_KEY', capField: 'max_completion_tokens', replayField: 'reasoning_content', instructionsRole: 'system' },
  { providerId: 'agnes-ng', displayName: 'Agnes AI', origin: 'https://apihub.agnes-ai.com', pathPrefix: '/v1', credential: 'AGNES_API_KEY', capField: 'max_tokens', replayField: 'reasoning_content' },
  { providerId: 'arcee', displayName: 'Arcee', origin: 'https://api.arcee.ai', pathPrefix: '/api/v1', credential: 'ARCEE_API_KEY', capField: 'max_tokens', replayField: 'reasoning_content' },
  { providerId: 'friendli-ai', displayName: 'FriendliAI', origin: 'https://api.friendli.ai', pathPrefix: '/serverless/v1', credential: 'FRIENDLI_AI_API_KEY', capField: 'max_tokens', replayField: 'reasoning_content' },
  { providerId: 'hyperbolic', displayName: 'Hyperbolic', origin: 'https://api.hyperbolic.ai', pathPrefix: '/inference/v1', credential: 'HYPERBOLIC_API_KEY', capField: 'max_tokens', replayField: 'reasoning_content' },
  { providerId: 'inco', displayName: 'Inco', origin: 'https://api.inco.ai', pathPrefix: '/v1', credential: 'INCO_API_KEY', capField: 'max_tokens', replayField: 'reasoning_content' },
  { providerId: 'tencent', displayName: 'Tencent', origin: 'https://tokenhub-intl.tencentcloudmaas.com', pathPrefix: '/v1', credential: 'TENCENT_API_KEY', capField: 'max_tokens', replayField: 'reasoning_content' },
  { providerId: 'liquid-ai', displayName: 'Liquid AI', origin: 'https://api.liquid.ai', pathPrefix: '/openai/v1', credential: 'LIQUID_API_KEY', capField: 'max_tokens', replayField: 'reasoning_content' },
  { providerId: 'meta', displayName: 'Meta', origin: 'https://api.meta.ai', pathPrefix: '/v1', credential: 'META_API_KEY', capField: 'max_completion_tokens', replayField: 'reasoning_content', stopRefused: true, noneToolChoiceRefused: true },
  { providerId: 'modular', displayName: 'Modular', origin: 'https://api.modular.com', pathPrefix: '/v1', credential: 'MODULAR_API_KEY', capField: 'max_tokens', replayField: 'reasoning_content' },
  { providerId: 'reka-ai', displayName: 'Reka AI', origin: 'https://api.reka.ai', pathPrefix: '/v1', credential: 'REKA_API_KEY', capField: 'max_tokens', replayField: 'reasoning_content' },
  { providerId: 'sarvam', displayName: 'Sarvam AI', origin: 'https://api.sarvam.ai', pathPrefix: '/v1', credential: 'SARVAM_API_KEY', capField: 'max_tokens', replayField: 'reasoning_content', stringMessageContent: true, instructionsRole: 'system' },
  { providerId: 'upstage', displayName: 'Upstage', origin: 'https://api.upstage.ai', pathPrefix: '/v1', credential: 'UPSTAGE_API_KEY', capField: 'max_tokens', replayField: 'reasoning', instructionsRole: 'system' },
  { providerId: 'verda', displayName: 'Verda', origin: 'https://inference.verda.com', pathPrefix: '/v1', credential: 'VERDA_API_KEY', capField: 'max_tokens', replayField: 'reasoning_content' },
] as const) {
  const { providerId, displayName, origin, pathPrefix, credential, capField, replayField } = row;
  describe(displayName, () => {
    it('pins the public Chat wire', async () => {
      assert.deepEqual(OPENAI_COMPATIBLE_HOSTS.find((host) => String(host.providerId) === providerId), {
        providerId, displayName, catalogueAdmission: true, origin, pathPrefix, credential,
        ...('instructionsRole' in row ? { instructionsRole: row.instructionsRole } : {}),
        reasoningReplayField: replayField, ...(capField === 'max_tokens' ? { maxTokensField: capField } : {}),
        ...('stringMessageContent' in row ? { stringMessageContent: row.stringMessageContent } : {}),
        ...('stopRefused' in row ? { stopRefused: row.stopRefused } : {}),
        ...('noneToolChoiceRefused' in row ? { noneToolChoiceRefused: row.noneToolChoiceRefused } : {}),
      });
      const { provider, calls } = hostClient(providerId, origin);
      await send(provider, { ...REPLAY, maxOutputTokens: 17 });
      assert.equal(calls[0]?.url, `${origin}${pathPrefix}/chat/completions`);
      assert.deepEqual(Object.fromEntries(calls[0]!.headers), {
        authorization: 'Bearer test-key', 'content-type': 'application/json',
      });
      assert.equal(calls[0]?.body[capField], 17);
      assert.equal(calls[0]?.body[capField === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens'], undefined);
      const assistant = (calls[0]?.body['messages'] as Record<string, unknown>[])[1]!;
      assert.equal(assistant[replayField], 'thought');
      assert.equal(assistant[replayField === 'reasoning' ? 'reasoning_content' : 'reasoning'], undefined);
    });
  });
}

// Account-scoped hosts: the catalogue's tenant slots fill the origin before the client sees it.
describe('Account-scoped hosts', () => {
  it('leaves wrangler its own CLOUDFLARE_* auth names', () => {
    const wranglerAuth = /^CLOUDFLARE_(?:API_TOKEN|API_KEY|EMAIL|ACCOUNT_ID)$/u;
    for (const host of OPENAI_COMPATIBLE_HOSTS) {
      const references = [host.credential, ...('slotResolverRefs' in host ? Object.values(host.slotResolverRefs).map((ref) => ref.reference) : [])];
      for (const reference of references) assert.doesNotMatch(reference, wranglerAuth, `${host.providerId} reads ${reference}`);
    }
  });




  it('pins Bedrock Mantle on its regional /v1 Chat route, signed with Bedrock-only AWS names', async () => {
    assert.deepEqual(OPENAI_COMPATIBLE_HOSTS.find((host) => String(host.providerId) === 'amazon-bedrock'), {
      providerId: 'amazon-bedrock', databaseHostSlug: 'amazon_bedrock', displayName: 'Amazon Bedrock', catalogueAdmission: true,
      origin: 'https://bedrock-mantle.{region}.api.aws', pathPrefix: '/v1', credential: 'AWS_BEDROCK_SECRET_ACCESS_KEY',
      authProfile: { type: 'aws-sigv4', service: 'bedrock-mantle', accessKeyIdReference: 'AWS_BEDROCK_ACCESS_KEY_ID', sessionTokenReference: 'AWS_BEDROCK_SESSION_TOKEN', bearerTokenReference: 'AWS_BEDROCK_API_KEY' },
      instructionsRole: 'system',
      reasoningReplayField: 'reasoning',
      slots: { region: { kind: 'host-label', pattern: '^[a-z]{2}(?:-[a-z]+){1,2}-[0-9]{1,2}$' } },
      slotResolverRefs: { region: { kind: 'environment', reference: 'AWS_BEDROCK_REGION' } },
    });
    const pattern = new RegExp((OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[]).find((host) => host.providerId === 'amazon-bedrock')!.slots!['region']!.pattern, 'u');
    for (const region of ['us-east-1', 'eu-central-2', 'us-gov-west-1', 'ap-southeast-5']) assert.match(region, pattern);
    for (const region of ['US-EAST-1', 'us-east', 'evil.example', 'us-east-1.evil', '']) assert.doesNotMatch(region, pattern);
    const { provider, calls } = hostClient('amazon-bedrock', 'https://bedrock-mantle.us-west-2.api.aws');
    await send(provider, { ...REPLAY, maxOutputTokens: 17 });
    assert.equal(calls[0]?.url, 'https://bedrock-mantle.us-west-2.api.aws/v1/chat/completions');
    assert.equal(calls[0]?.body['max_completion_tokens'], 17);
    // Mantle returns gpt-oss reasoning as `message.reasoning` and reads it back from there.
    assert.equal((calls[0]?.body['messages'] as Record<string, unknown>[])[1]?.['reasoning'], 'thought');
  });

  it('refuses a signing host on the bearer-key client, so its secret is never a bearer token', () => {
    assert.throws(() => openAiCompatible({ reviewedHost: 'amazon-bedrock', baseUrl: 'https://bedrock-mantle.{region}.api.aws', apiKey: 'fixture-secret' }),
      (error: unknown) => error instanceof ConfigurationError && /signs its requests/u.test(error.message));
  });
});

// Bodies follow the shapes of Model Studio's OpenAI-compatible Chat reference; ids, text and counts are invented.
describe('Alibaba Cloud Model Studio', () => {
  const origin = 'https://dashscope-intl.aliyuncs.com';
  const context = (provider: ProviderClient): CanonicalRequestContext => ({
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
  });
  const client = (body: string, contentType: string) => {
    const calls: Record<string, unknown>[] = [];
    const provider = createCompiledOpenAiCompatibleClient({
      requestGuard: () => {},
      providerId: 'alibaba', baseUrl: origin, authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'test-key'), reviewedHost: true,
      operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] },
      fetch: async (_input, init) => {
        calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(body, { status: 200, headers: { 'content-type': contentType } });
      },
    });
    return { provider, calls };
  };
  const reasoningOf = (output: readonly { type: string; content?: unknown }[]) =>
    output.flatMap((item) => item.type === 'reasoning' ? [(item.content as { text: string }[]).map((part) => part.text).join('')] : []);
  const textOf = (output: readonly { type: string; content?: unknown }[]) =>
    output.flatMap((item) => item.type === 'message' && Array.isArray(item.content)
      ? (item.content as { type: string; text?: string }[]).flatMap((part) => part.type === 'output_text' ? [part.text] : [])
      : []);

  it('pins the transport-only Chat wire under /compatible-mode/v1', async () => {
    assert.deepEqual(OPENAI_COMPATIBLE_HOSTS.find((host) => String(host.providerId) === 'alibaba'), {
      providerId: 'alibaba', databaseHostSlug: 'alibaba_cloud', displayName: 'Alibaba Cloud Model Studio', catalogueAdmission: true, origin,
      pathPrefix: '/compatible-mode/v1', credential: 'DASHSCOPE_API_KEY', instructionsRole: 'system', reasoningReplayField: 'reasoning_content',
      requiredToolChoiceRequiresReasoningOff: true, maxTokensDoesNotBoundReasoning: true,
    });
    const { provider, calls } = hostClient('alibaba', origin);
    await send(provider, { ...REPLAY, maxOutputTokens: 17, reasoning: { effort: 'low' } });
    assert.equal(calls[0]?.url, 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions');
    assert.deepEqual(Object.fromEntries(calls[0]!.headers), {
      authorization: 'Bearer test-key', 'content-type': 'application/json',
    });
    const body = calls[0]!.body;
    assert.equal(body['max_completion_tokens'], 17);
    assert.equal(Object.hasOwn(body, 'max_tokens'), false);
    assert.equal(body['reasoning_effort'], 'low');
    for (const field of ['enable_thinking', 'thinking_budget', 'chat_template_kwargs']) assert.equal(Object.hasOwn(body, field), false, field);
    const assistant = (body['messages'] as Record<string, unknown>[])[1]!;
    assert.equal(assistant['role'], 'assistant');
    assert.equal(assistant['reasoning_content'], 'thought');
    assert.doesNotMatch(JSON.stringify(assistant['content']), /thought/u);
  });

  describe('the output cap', () => {
    const drain = async (provider: ProviderClient, request: CanonicalResponseRequest) => {
      if (request.stream !== true) return send(provider, request);
      for await (const _ of provider.streamEvents!(request, context(provider))) { /* drain */ }
    };
    const capOf = (body: Record<string, unknown>) => ({ max_completion_tokens: body['max_completion_tokens'], max_tokens: Object.hasOwn(body, 'max_tokens') });
    const refusal = (path: string) => (error: unknown) => error instanceof FidelityError && error.phase === 'request'
      && error.issues.some((issue) => issue.code === 'provider.constraint.openai_compatible.max_tokens_does_not_bound_reasoning'
        && issue.path === path && issue.fidelity === 'unsupported' && /max_completion_tokens/u.test(issue.reason ?? ''));


    it('sends an inbound Chat max_tokens, decoded as the gateway Chat codec does, as max_completion_tokens', async () => {
      const wire = { model: 'host-model', messages: [{ role: 'user', content: 'Hi' }], max_tokens: 16 };
      const decoded = decodeChatWire(wire);
      assert.equal(decoded.providerParams, undefined);
      const request = withChatPublicIngress(decodeChatSdkRequest(decoded.request), decoded.rawRequest);
      assert.equal(request.maxOutputTokens, 16);
      const { provider, calls } = hostClient('alibaba', origin);
      await send(provider, request);
      assert.deepEqual(capOf(calls[0]!.body), { max_completion_tokens: 16, max_tokens: false });
    });

    it('refuses a passthrough max_tokens before anything is sent, with or without a canonical cap, on both lanes', async () => {
      for (const namespace of ['alibaba', 'openai']) {
        for (const maxOutputTokens of [undefined, 16]) {
          for (const stream of [false, true]) {
            const { provider, calls } = hostClient('alibaba', origin);
            const request: CanonicalResponseRequest = { model: 'host-model', input: 'Hi', stream,
              ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }), providerOptions: { other: { [namespace]: { max_tokens: 16 } } } };
            const label = JSON.stringify({ namespace, maxOutputTokens, stream });
            await assert.rejects(drain(provider, request), refusal(`$.providerOptions.other.${namespace}.max_tokens`), label);
            assert.equal(calls.length, 0, label);
          }
        }
      }
      const calls: unknown[] = [];
      const sdk = openAiCompatible({ reviewedHost: 'alibaba', baseUrl: origin, apiKey: 'test-key',
        fetch: async () => { calls.push(1); return Response.json({}); } });
      await assert.rejects(sdk.chat({ model: 'host-model', messages: [{ role: 'user', content: 'Hi' }], providerOptions: { alibaba: { max_tokens: 16 } } },
        { signal: new AbortController().signal }), (error: unknown) => error instanceof ConfigurationError
        && error.data.subkind === 'UnsupportedRequest' && refusal('$.providerOptions.other.alibaba.max_tokens')(error.data.cause));
      assert.equal(calls.length, 0);
    });

    it('still sends other passthrough options to this host, and a passthrough max_tokens to hosts without the rule', async () => {
      const own = hostClient('alibaba', origin);
      await send(own.provider, { model: 'host-model', input: 'Hi', maxOutputTokens: 16, providerOptions: { other: { alibaba: { fixture_option: 1 } } } });
      assert.equal(own.calls[0]!.body['fixture_option'], 1);
      assert.deepEqual(capOf(own.calls[0]!.body), { max_completion_tokens: 16, max_tokens: false });
      for (const [providerId, reviewedHost] of [['deepseek', true], ['alibaba', false]] as const) {
        const { provider, calls } = hostClient(providerId, 'https://host.example', reviewedHost);
        await send(provider, { model: 'host-model', input: 'Hi', providerOptions: { other: { [providerId]: { max_tokens: 16 } } } });
        assert.equal(calls[0]!.body['max_tokens'], 16, `${providerId} reviewed=${reviewedHost}`);
      }
    });
  });

  describe('a forced tool choice while thinking', () => {
    const fn = (name: string) => ({ type: 'function' as const, name, parameters: { type: 'object', properties: {} } });
    const tools = [fn('fixture_a'), fn('fixture_b'), { type: 'custom' as const, name: 'fixture_c' }];
    const forced = ['required', { type: 'function', name: 'fixture_b' }, { type: 'custom', name: 'fixture_c' }] as const;
    const refusal = (error: unknown) => error instanceof FidelityError && error.phase === 'request'
      && error.issues.some((issue) => issue.code === 'provider.constraint.openai_compatible.required_tool_choice_while_thinking'
        && issue.path === '$.toolChoice' && issue.fidelity === 'unsupported' && /reasoning effort "none"/u.test(issue.reason ?? ''));

    it('is refused before anything is sent unless reasoning effort is none', async () => {
      for (const toolChoice of ['required'] as const) {
        for (const reasoning of [undefined, { effort: 'low' as const }, { effort: 'xhigh' as const }, { effort: 'minimal' as const }]) {
          for (const stream of [false, true]) {
            const { provider, calls } = hostClient('alibaba', origin);
            const request: CanonicalResponseRequest = { model: 'host-model', input: 'Hi', tools, toolChoice, stream, ...(reasoning === undefined ? {} : { reasoning }) };
            const label = JSON.stringify({ toolChoice, reasoning, stream });
            await assert.rejects(stream
              ? (async () => { for await (const _ of provider.streamEvents!(request, context(provider))) { /* drain */ } })()
              : send(provider, request), refusal, label);
            assert.equal(calls.length, 0, label);
          }
        }
      }
    });


    it('is sent as asked, tools intact, when the caller turns thinking off with effort none', async () => {
      const wire = ['required', { type: 'function', function: { name: 'fixture_b' } }, { type: 'function', function: { name: 'fixture_c' } }];
      for (const [index, toolChoice] of forced.entries()) {
        const { provider, calls } = hostClient('alibaba', origin);
        await send(provider, { model: 'host-model', input: 'Hi', tools, toolChoice, reasoning: { effort: 'none' } });
        const body = calls[0]!.body;
        assert.deepEqual(body['tool_choice'], wire[index]);
        assert.equal(body['reasoning_effort'], 'none');
        assert.deepEqual((body['tools'] as { function: { name: string } }[]).map((tool) => tool.function.name), ['fixture_a', 'fixture_b', 'fixture_c']);
      }
    });

    it('leaves auto and none choices alone while thinking, and hosts without the rule unchanged', async () => {
      for (const toolChoice of ['auto', 'none'] as const) {
        const { provider, calls } = hostClient('alibaba', origin);
        await send(provider, { model: 'host-model', input: 'Hi', tools, toolChoice, reasoning: { effort: 'xhigh' } });
        assert.equal(calls[0]!.body['tool_choice'], toolChoice);
        assert.equal(calls[0]!.body['reasoning_effort'], 'xhigh');
      }
      for (const [providerId, reviewedHost] of [['deepseek', true], ['alibaba', false]] as const) {
        const { provider, calls } = hostClient(providerId, 'https://host.example', reviewedHost);
        await send(provider, { model: 'host-model', input: 'Hi', tools: [fn('fixture_a')], toolChoice: 'required' });
        assert.equal(calls[0]!.body['tool_choice'], 'required', `${providerId} reviewed=${reviewedHost}`);
        assert.equal(Object.hasOwn(calls[0]!.body, 'reasoning_effort'), false);
      }
    });

    it('refuses the SDK factory\'s streamed parallel required call with effort omitted, and sends it under effort none', async () => {
      const calls: Record<string, unknown>[] = [];
      const provider = openAiCompatible({
        reviewedHost: 'alibaba', baseUrl: origin, apiKey: 'test-key', capabilities: ['toolCalling', 'reasoning'],
        fetch: async (_input, init) => {
          calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          const chunk = { id: 'chatcmpl-synthetic', object: 'chat.completion.chunk', created: 1, model: 'host-model',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] };
          return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const request: CanonicalResponseRequest = { model: 'host-model', input: 'Hi', tools: [fn('fixture_a'), fn('fixture_b')], toolChoice: 'required',
        parallelToolCalls: true, stream: true, streamOptions: { includeUsage: true }, maxOutputTokens: 64 };
      const drain = async (value: CanonicalResponseRequest) => { for await (const _ of provider.streamEvents!(value, context(provider))) { /* drain */ } };
      await assert.rejects(drain(request), refusal);
      assert.equal(calls.length, 0);
      await drain({ ...request, reasoning: { effort: 'none' } });
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!['tool_choice'], 'required');
      assert.equal(calls[0]!['reasoning_effort'], 'none');
    });
  });

  it('serves an operator key through the SDK factory on the canonical and Chat lanes', async () => {
    const calls: Call[] = [];
    const provider = openAiCompatible({
      // The Chat lane replays reasoning only to a client that declares it.
      reviewedHost: 'alibaba', baseUrl: origin, apiKey: 'test-key', capabilities: ['reasoning'],
      fetch: async (input, init) => {
        calls.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return Response.json({
          id: 'chatcmpl-synthetic', object: 'chat.completion', created: 1, model: 'host-model',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
        });
      },
    });
    assert.equal(provider.name, 'alibaba');
    await send(provider, REPLAY);
    await provider.chat({
      model: 'host-model',
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'answer', reasoning: 'thought' },
        { role: 'user', content: 'Again' },
      ],
    }, { signal: new AbortController().signal });
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.url, 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions');
      assert.equal(call.headers.get('authorization'), 'Bearer test-key');
      const assistant = (call.body['messages'] as Record<string, unknown>[])[1]!;
      assert.equal(assistant['reasoning_content'], 'thought');
      assert.equal(assistant['content'], 'answer');
    }
  });

  it('decodes a buffered answer with its reasoning, cached prompt tokens and reasoning tokens', async () => {
    const { provider } = client(JSON.stringify({
      id: 'chatcmpl-synthetic', object: 'chat.completion', created: 1, model: 'host-model', system_fingerprint: null,
      choices: [{ index: 0, message: { role: 'assistant', content: 'Fixture answer.', reasoning_content: 'Fixture thought.' }, finish_reason: 'stop', logprobs: null }],
      usage: { prompt_tokens: 41, completion_tokens: 23, total_tokens: 64, prompt_tokens_details: { cached_tokens: 32 }, completion_tokens_details: { reasoning_tokens: 19 } },
    }), 'application/json');
    const [response] = (await provider.invoke!({ model: 'host-model', input: 'Hi' }, context(provider))).responses;
    assert.ok(response !== undefined);
    assert.equal(response.usage?.inputTokens, 41);
    assert.equal(response.usage?.inputTokensDetails?.cachedTokens, 32);
    assert.equal(response.usage?.outputTokens, 23);
    assert.equal(response.usage?.outputTokensDetails?.reasoningTokens, 19);
    assert.deepEqual(reasoningOf(response.output), ['Fixture thought.']);
    assert.deepEqual(textOf(response.output), ['Fixture answer.']);
  });

});

describe('DeepInfra streams', () => {
  const chunk = (choices: unknown[], usage?: unknown) => `data: ${JSON.stringify({
    id: 'chatcmpl-stream', object: 'chat.completion.chunk', created: 1, model: 'host-model', choices, ...(usage === undefined ? {} : { usage }),
  })}\n\n`;
  const usage = { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21, estimated_cost: 1e-6, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: null }, completion_tokens_details: { reasoning_tokens: 5 } };
  const deltas = [
    chunk([{ index: 0, delta: { role: 'assistant', content: '', reasoning_content: 'Think' }, finish_reason: null }]),
    chunk([{ index: 0, delta: { reasoning_content: 'ing.' }, finish_reason: null }]),
    chunk([{ index: 0, delta: { content: 'ok' }, finish_reason: null }]),
  ];
  // DeepSeek and GLM send usage on its own chunk with empty choices; Qwen puts it on the finish chunk.
  for (const [label, tail] of [
    ['usage on a separate empty-choices chunk', [chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]), chunk([], usage)]],
    ['usage on the finish chunk', [chunk([{ index: 0, delta: {}, finish_reason: 'stop' }], usage)]],
  ] as const) {
    it(`reads reasoning_content deltas and ${label}`, async () => {
      const provider = createCompiledOpenAiCompatibleClient({
        requestGuard: () => {},
        providerId: 'deepinfra', baseUrl: 'https://api.deepinfra.com', authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'test-key'), reviewedHost: true,
        operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [{ behaviorContractId: 'behavior.chat.image-input.v1' }] },
        fetch: async () => new Response([...deltas, ...tail, 'data: [DONE]\n\n'].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      });
      const context: CanonicalRequestContext = {
        signal: new AbortController().signal,
        fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
      };
      let completed: { usage?: { inputTokens?: number; outputTokens?: number; outputTokensDetails?: { reasoningTokens?: number } }; output: { type: string; content?: { text?: string }[] }[] } | undefined;
      for await (const { event } of provider.streamEvents!({ model: 'host-model', input: 'Hi', stream: true }, context)) {
        if (event.type === 'response.completed') completed = event.response as never;
      }
      assert.equal(completed?.usage?.inputTokens, 12);
      assert.equal(completed?.usage?.outputTokens, 9);
      assert.equal(completed?.usage?.outputTokensDetails?.reasoningTokens, 5);
      assert.deepEqual(
        completed?.output.flatMap((item) => item.type === 'reasoning' ? [(item.content ?? []).map((part) => part.text).join('')] : []),
        ['Thinking.'],
      );
    });
  }
});

// Bodies as DeepSeek returned them in the 2026-10-16 probe (ids and reasoning shortened).
describe('DeepSeek', () => {
  const row = OPENAI_COMPATIBLE_HOSTS.find((host) => host.providerId === 'deepseek');
  const context = (provider: ProviderClient): CanonicalRequestContext => ({
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
  });
  const client = (body: string, contentType: string) => createCompiledOpenAiCompatibleClient({
    requestGuard: () => {},
    providerId: 'deepseek', baseUrl: 'https://api.deepseek.com', authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'test-key'), reviewedHost: true,
    operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] },
    fetch: async () => new Response(body, { status: 200, headers: { 'content-type': contentType } }),
  });

  it('posts under /v1 with DEEPSEEK_API_KEY, replays reasoning_content and sends no cache-key header', () => {
    assert.deepEqual(row, {
      providerId: 'deepseek', displayName: 'DeepSeek', catalogueAdmission: true, origin: 'https://api.deepseek.com', pathPrefix: '/v1',
      webSearchTool: 'deepseek_web_search',
      credential: 'DEEPSEEK_API_KEY', reasoningReplayField: 'reasoning_content', maxTokensField: 'max_tokens',
    });
  });

  // The probe saw max_completion_tokens: 20 ignored (a long answer) and max_tokens: 20 honoured.
  const cappedRequest = { model: 'host-model', input: 'Hi', maxOutputTokens: 137 };
  const cappedChat = { model: 'host-model', messages: [{ role: 'user' as const, content: 'Hi' }], maxOutputTokens: 137 };
  const capCalls = {
    chat: async (provider: ProviderClient) => { await provider.chat(cappedChat, { signal: context(provider).signal }); },
    stream: async (provider: ProviderClient) => { for await (const _ of provider.stream!(cappedChat, { signal: context(provider).signal })); },
    invoke: async (provider: ProviderClient) => { await send(provider, cappedRequest); },
    streamEvents: async (provider: ProviderClient) => { for await (const _ of provider.streamEvents!({ ...cappedRequest, stream: true }, context(provider))); },
  };
  const cappedHosts: readonly Pick<OpenAiCompatibleHost, 'providerId' | 'origin' | 'maxTokensField'>[] = [...OPENAI_COMPATIBLE_HOSTS, { providerId: 'operator', origin: 'https://host.example' }];
  for (const host of cappedHosts) {
    for (const method of ['chat', 'stream', 'invoke', 'streamEvents'] as const) {
      it(`writes the caller's output cap for ${host.providerId} ${method}`, async () => {
        const { provider, calls } = hostClient(host.providerId, host.origin);
        await capCalls[method](provider);
        const caps = Object.fromEntries(Object.entries(calls[0]?.body ?? {}).filter(([key]) => key.startsWith('max_')));
        const capField = host.maxTokensField ?? 'max_completion_tokens';
        assert.deepEqual(caps, { [capField]: 137 }, `${host.providerId} ${method}`);
        assert.equal(calls[0]?.body['stream'], method === 'stream' || method === 'streamEvents');
      });
    }
  }

  for (const [label, message, usage, expected] of [
    [
      'a V4 Pro answer counting reasoning inside completion_tokens',
      { role: 'assistant', content: 'ok', reasoning_content: 'They want one word.' },
      { prompt_tokens: 90, completion_tokens: 38, total_tokens: 128, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 36 }, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 90 },
      { inputTokens: 90, cachedTokens: 0, outputTokens: 38, reasoningTokens: 36, reasoning: ['They want one word.'] },
    ],
    [
      'a cache hit reported as both prompt_cache_hit_tokens and cached_tokens',
      { role: 'assistant', content: 'yes' },
      { prompt_tokens: 3964, completion_tokens: 1, total_tokens: 3965, prompt_tokens_details: { cached_tokens: 3840 }, prompt_cache_hit_tokens: 3840, prompt_cache_miss_tokens: 124 },
      { inputTokens: 3964, cachedTokens: 3840, outputTokens: 1, reasoningTokens: 0, reasoning: [] },
    ],
  ] as const) {
    it(`decodes ${label}`, async () => {
      const provider = client(JSON.stringify({
        id: 'probe', object: 'chat.completion', created: 1792145059, model: 'host-model', system_fingerprint: 'fp',
        choices: [{ index: 0, message, logprobs: null, finish_reason: 'stop' }], usage,
      }), 'application/json');
      const [response] = (await provider.invoke!({ model: 'host-model', input: 'Hi' }, context(provider))).responses;
      assert.equal(response?.usage?.inputTokens, expected.inputTokens);
      assert.equal(response?.usage?.inputTokensDetails?.cachedTokens ?? 0, expected.cachedTokens);
      assert.equal(response?.usage?.outputTokens, expected.outputTokens);
      assert.equal(response?.usage?.outputTokensDetails?.reasoningTokens ?? 0, expected.reasoningTokens);
      assert.deepEqual(
        response?.output.flatMap((item) => item.type === 'reasoning' ? [item.content.map((part) => part.text).join('')] : []),
        expected.reasoning,
      );
    });
  }

  it('reads a stream with usage: null on every chunk and the full usage on the finish chunk', async () => {
    const chunk = (delta: unknown, finish: string | null, usage: unknown) => `data: ${JSON.stringify({
      id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'host-model', system_fingerprint: 'fp',
      choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }], usage,
    })}\n\n`;
    const body = [
      chunk({ role: 'assistant', content: null, reasoning_content: '' }, null, null),
      chunk({ content: null, reasoning_content: 'Think' }, null, null),
      chunk({ content: null, reasoning_content: 'ing.' }, null, null),
      chunk({ content: '391', reasoning_content: null }, null, null),
      chunk({ content: '', reasoning_content: null }, 'stop', {
        prompt_tokens: 96, completion_tokens: 106, total_tokens: 202, prompt_tokens_details: { cached_tokens: 0 },
        completion_tokens_details: { reasoning_tokens: 68 }, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 96,
      }),
      'data: [DONE]\n\n',
    ].join('');
    const provider = client(body, 'text/event-stream');
    let completed: { usage?: { inputTokens?: number; outputTokens?: number; outputTokensDetails?: { reasoningTokens?: number } }; output: { type: string; content?: { text?: string }[] }[] } | undefined;
    for await (const { event } of provider.streamEvents!({ model: 'host-model', input: 'Hi', stream: true }, context(provider))) {
      if (event.type === 'response.completed') completed = event.response as never;
    }
    assert.equal(completed?.usage?.inputTokens, 96);
    assert.equal(completed?.usage?.outputTokens, 106);
    assert.equal(completed?.usage?.outputTokensDetails?.reasoningTokens, 68);
    assert.deepEqual(
      completed?.output.flatMap((item) => item.type === 'reasoning' ? [(item.content ?? []).map((part) => part.text).join('')] : []),
      ['Thinking.'],
    );
    assert.deepEqual(
      completed?.output.flatMap((item) => item.type === 'message' ? [(item.content ?? []).map((part) => part.text).join('')] : []),
      ['391'],
    );
  });
});

// Mistral is transport-only: the row serves an operator's own key, and no
// reviewed catalogue authority admits its models.
describe('Hosts that refuse the developer role', () => {
  it('send instructions and developer input as system, and every other host as developer', async () => {
    const request: CanonicalResponseRequest = {
      model: 'host-model', instructions: 'Be brief.',
      input: [{ type: 'message', role: 'developer', content: 'Use the tools.' }, { type: 'message', role: 'user', content: 'Hi' }],
    };
    for (const host of (OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[]).filter((row) => row.catalogueAdmission && row.providerId !== 'mistral')) {
      const { provider, calls } = hostClient(host.providerId, host.origin);
      await send(provider, request);
      const roles = (calls[0]?.body['messages'] as { role: string }[]).map((message) => message.role);
      const instructionsRole = host.instructionsRole ?? 'developer';
      assert.deepEqual(roles, host.systemMessages === undefined ? [instructionsRole, instructionsRole, 'user'] : ['system', 'user'], host.providerId);
    }
  });
});

describe('Mistral', () => {
  const ORIGIN = 'https://api.mistral.ai';
  const think = (...texts: string[]) => ({ type: 'thinking', thinking: texts.map((text) => ({ type: 'text', text })) });
  const context = (provider: ProviderClient): CanonicalRequestContext => ({
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
  });
  const sse = (chunks: readonly Record<string, unknown>[]) => [...chunks.map((chunk) => `data: ${JSON.stringify({ id: 'cmpl-mistral', object: 'chat.completion.chunk', created: 1, model: 'host-model', ...chunk })}\n\n`), 'data: [DONE]\n\n'].join('');
  const client = (responses: readonly Response[]) => {
    const calls: Call[] = [];
    const provider = createCompiledOpenAiCompatibleClient({
      requestGuard: () => {},
      providerId: 'mistral', baseUrl: ORIGIN, reviewedHost: true,
      authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => 'test-key'),
      operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] },
      fetch: async (input, init) => {
        calls.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        const response = responses[calls.length - 1];
        if (response === undefined) throw new Error('unexpected request');
        return response;
      },
    });
    return { provider, calls };
  };

  it('pins the transport-only Chat wire with no reasoning field', () => {
    assert.deepEqual(OPENAI_COMPATIBLE_HOSTS.find((host) => String(host.providerId) === 'mistral'), {
      providerId: 'mistral', displayName: 'Mistral', catalogueAdmission: true, origin: ORIGIN, pathPrefix: '/v1',
      credential: 'MISTRAL_API_KEY', reasoningReplayField: 'thinking-chunk', maxTokensField: 'max_tokens', instructionsRole: 'system',
      seedField: 'random_seed', omitStreamOptions: true, thinkingChunks: true, nativeFinishReasons: { model_length: 'length', error: 'error' },
      objectCallArguments: true, requestFields: [
        'model', 'temperature', 'top_p', 'max_tokens', 'stream', 'stop', 'random_seed', 'metadata', 'messages', 'response_format',
        'tools', 'tool_choice', 'presence_penalty', 'frequency_penalty', 'min_tokens', 'repetition_penalty', 'top_k', 'logprobs',
        'top_logprobs', 'prompt_logprobs', 'top_prompt_logprobs', 'n', 'prediction', 'parallel_tool_calls', 'reasoning_effort',
        'prompt_mode', 'guardrails', 'prompt_cache_key', 'service_tier', 'safe_prompt',
      ],
    });
    // These hosts have deployments that refuse the `developer` role, or answer without following it.
    assert.deepEqual(OPENAI_COMPATIBLE_HOSTS.filter((host: OpenAiCompatibleHost) => host.instructionsRole !== undefined).map((host) => host.providerId), [
      'novita', 'coreweave', 'kimi', 'togetherai', 'wafer', 'nebius', 'siliconflow', 'mistral', 'parasail', 'makora', 'crusoe', 'alibaba', 'thinking-machines', 'sarvam', 'upstage', 'amazon-bedrock',
    ]);
    for (const capability of ['seedField', 'omitStreamOptions', 'thinkingChunks', 'nativeFinishReasons', 'objectCallArguments', 'requestFields'] as const) {
      assert.deepEqual(OPENAI_COMPATIBLE_HOSTS.filter((host: OpenAiCompatibleHost) => host[capability] !== undefined).map((host) => host.providerId), ['mistral'], capability);
    }
    assert.deepEqual(OPENAI_COMPATIBLE_HOSTS.filter((host: OpenAiCompatibleHost) => host.reasoningReplayField === 'thinking-chunk').map((host) => host.providerId), ['mistral']);
  });

  it('decodes a buffered thinking turn with an object tool call, then replays its thinking chunk over SSE', async () => {
    const { provider, calls } = client([
      new Response(JSON.stringify({
        id: 'cmpl-1', object: 'chat.completion', created: 1, model: 'host-model',
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: [think('Need ', 'lookup')], tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: { key: 'value' } } }] } }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      }), { headers: { 'content-type': 'application/json' } }),
      new Response(sse([
        { choices: [{ index: 0, delta: { role: 'assistant', content: [{ ...think('Got '), closed: false }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'it' }], closed: true }, { type: 'text', text: 'It is ' }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { content: 'found.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 9, total_tokens: 39 } },
      ]), { headers: { 'content-type': 'text/event-stream' } }),
    ]);
    const tools = [{ type: 'function' as const, name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } } } }];
    const first: CanonicalResponseRequest = { model: 'mistral-large-fixture', instructions: 'Be brief.', input: [{ type: 'message', role: 'user', content: 'Look up the value' }], tools, maxOutputTokens: 64, seed: 3, reasoning: { effort: 'high' } };
    const [turn] = (await provider.invoke!(first, context(provider))).responses;
    assert.deepEqual(turn?.output.map((item) => item.type === 'reasoning' ? item.content.map((part) => part.text) : item.type === 'function_call' ? [item.name, item.arguments] : [item.type]), [['Need lookup'], ['lookup', '{"key":"value"}']]);
    assert.equal(turn?.termination?.reason, 'tool_calls');
    assert.equal(turn?.usage?.inputTokens, 11);
    assert.equal(calls[0]?.url, `${ORIGIN}/v1/chat/completions`);
    assert.equal(calls[0]?.headers.get('authorization'), 'Bearer test-key');
    assert.deepEqual(calls[0]?.body, {
      model: 'mistral-large-fixture', stream: false, max_tokens: 64, reasoning_effort: 'high', random_seed: 3,
      messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Look up the value' }],
      tools: [{ type: 'function', function: { name: 'lookup', parameters: tools[0]!.parameters } }],
    });

    const second: CanonicalResponseRequest = { ...first, stream: true, input: [...first.input as InputItem[], ...turn!.output as InputItem[], { type: 'function_call_output', callId: 'call_1', output: 'found' }] };
    const events = [];
    for await (const { event } of provider.streamEvents!(second, context(provider))) events.push(event);
    assert.equal(calls[1]?.url, `${ORIGIN}/v1/chat/completions`);
    assert.equal(calls[1]?.body['stream'], true);
    assert.equal(Object.hasOwn(calls[1]!.body, 'stream_options'), false);
    assert.deepEqual((calls[1]?.body['messages'] as unknown[]).slice(2), [
      { role: 'assistant', content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'Need lookup' }] }], tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"key":"value"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'found' },
    ]);
    assert.equal(JSON.stringify(calls[1]?.body).includes('reasoning_content'), false);
    const completed = events.at(-1);
    assert.equal(completed?.type, 'response.completed');
    const response = completed !== undefined && 'response' in completed ? completed.response : undefined;
    assert.deepEqual(response?.output.map((item) => item.type === 'reasoning' ? `r:${item.content.map((part) => part.text).join('')}` : item.type === 'message' && typeof item.content !== 'string' ? `t:${item.content.map((part) => part.type === 'output_text' ? part.text : '').join('')}` : item.type), ['r:Got it', 't:It is found.']);
    assert.equal(response?.usage?.inputTokens, 30);
  });

  it('refuses a field Mistral has no place for before any fetch', async () => {
    for (const request of [{ user: 'end-user-1' }, { logitBias: { '42': 5 } }] as const) {
      for (const stream of [false, true]) {
        const { provider, calls } = client([]);
        const canonical: CanonicalResponseRequest = { model: 'host-model', input: 'Hi', stream, ...request };
        await assert.rejects(async () => {
          if (stream) for await (const _ of provider.streamEvents!(canonical, context(provider))) { /* drain */ }
          else await provider.invoke!(canonical, context(provider));
        });
        assert.equal(calls.length, 0);
      }
    }
  });

  it('serves the SDK factory at its reviewed origin with the same conventions', async () => {
    const bodies: Record<string, unknown>[] = [];
    const urls: string[] = [];
    const provider = openAiCompatible({
      reviewedHost: 'mistral', baseUrl: ORIGIN, apiKey: 'test-key',
      fetch: async (url, init) => {
        urls.push(String(url));
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, finish_reason: 'model_length', message: { role: 'assistant', content: [think('t'), { type: 'text', text: 'cut' }] } }] }), { headers: { 'content-type': 'application/json' } });
      },
    });
    const [response] = (await provider.invoke!({ model: 'host-model', instructions: 'Be brief.', input: REPLAY.input, seed: 1 }, context(provider))).responses;
    assert.deepEqual(urls, [`${ORIGIN}/v1/chat/completions`]);
    assert.deepEqual(bodies[0]?.['messages'], [
      { role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Hi' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'thought' }] }, { type: 'text', text: 'answer' }] },
      { role: 'user', content: 'Again' },
    ]);
    assert.equal(bodies[0]?.['random_seed'], 1);
    assert.deepEqual(response?.termination, { reason: 'length', nativeReason: 'model_length' });
  });

  it('fails a turn Mistral ends with finish_reason error as a retryable upstream error', async () => {
    const failed = { index: 0, finish_reason: 'error', message: { role: 'assistant', content: 'partial' } };
    const { provider } = client([
      new Response(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'host-model', choices: [failed] }), { headers: { 'content-type': 'application/json' } }),
      new Response(sse([
        { choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'error' }] },
      ]), { headers: { 'content-type': 'text/event-stream' } }),
    ]);
    const upstream = (error: unknown) => error instanceof ProviderError && error.data.kind === 'Provider' && error.data.subkind === 'ServerError'
      && error.data.invalidResponse !== true && /upstream ended the turn with an error/u.test(error.message);
    await assert.rejects(provider.invoke!({ model: 'host-model', input: 'Hi' }, context(provider)), upstream);
    const types: string[] = [];
    await assert.rejects(async () => {
      for await (const event of provider.streamEvents!({ model: 'host-model', input: 'Hi', stream: true }, context(provider))) types.push(event.event.type);
    }, upstream);
    assert.equal(types.includes('response.failed'), false);
  });

  it('gives a generic client merely named mistral the generic wire', async () => {
    const send = async (name: string, content: unknown) => {
      const bodies: Record<string, unknown>[] = [];
      const provider = openAiCompatible({
        name, baseUrl: 'https://compatible.test/v1', apiKey: 'test-key',
        fetch: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return new Response(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] }), { headers: { 'content-type': 'application/json' } });
        },
      });
      const outcome = await provider.invoke!({ model: 'host-model', instructions: 'Be brief.', input: REPLAY.input, seed: 1 }, context(provider)).then(() => 'decoded', (error: unknown) => String(error));
      return { body: bodies[0], outcome };
    };
    const named = await send('mistral', 'ok');
    const other = await send('compatible-fixture', 'ok');
    assert.deepEqual(named.body, other.body);
    assert.equal(named.body?.['seed'], 1);
    assert.equal(named.body?.['random_seed'], undefined);
    assert.equal(named.outcome, 'decoded');
    assert.match((await send('mistral', [think('t'), { type: 'text', text: 'a' }])).outcome, /malformed canonical response/u);
  });
});
