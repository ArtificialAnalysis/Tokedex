import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { FidelityError, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { ConfigurationError, type CanonicalRequestContext } from '@tokedex/core';
import { createCompiledOpenAiResponsesClient } from './index.js';
import { promptCacheAffinity, staticRequestAuthorizer } from '@tokedex/core/provider-utils';

const policy = {
  deploymentModel: 'gpt-5.6-luna',
  origin: 'https://router.test',
  nativeOperationId: 'openai.responses.create' as const,
  requestContractId: 'openai.responses.request.v1' as const,
  behaviorContractId: 'behavior.openai.responses.explicit-cache-breakpoints.v1' as const,
  mode: 'explicit' as const,
  ttl: '30m' as const,
  placements: ['message.input_text', 'message.input_image', 'function_call_output.input_text'] as const,
  maxBreakpoints: 4,
};

function context(providerProfileId = 'openai:responses'): CanonicalRequestContext {
  return {
    signal: new AbortController().signal,
    promptCacheScope: 'fixture-owner',
    fidelity: { policy: 'strict', providerProfileId, fidelity: 'native', degradations: [] },
  };
}

const response = {
  id: 'resp_cache', model: 'gpt-5.6-luna', created_at: 1, status: 'completed',
  output: [{ type: 'message', id: 'msg_cache', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
};

const markedRequest: CanonicalResponseRequest = {
  model: 'gpt-5.6-luna',
  promptCache: { key: 'codex-session', mode: 'explicit', ttl: '30m' },
  input: [{
    type: 'message', role: 'user', content: [{
      type: 'input_text', text: 'cached', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' },
    }],
  }],
};

describe('compiled OpenAI Responses explicit cache breakpoints', () => {
  it('validates final buffered and streaming requests before lazy credential or fetch', async () => {
    let resolverCalls = 0;
    let fetchCalls = 0;
    const provider = createCompiledOpenAiResponsesClient(policy, {
      authorize: staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => { resolverCalls += 1; return 'sk-compiled'; }),
      baseUrl: 'https://router.test',
      fetch: async (_input, init) => {
        fetchCalls += 1;
        assert.equal(init?.body, JSON.stringify({
          model: 'gpt-5.6-luna',
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'cached', prompt_cache_breakpoint: { mode: 'explicit' } }] }],
          prompt_cache_key: await promptCacheAffinity('openai', markedRequest.model, 'fixture-owner', 'codex-session'),
          prompt_cache_options: { mode: 'explicit', ttl: '30m' },
          stream: false,
        }));
        return new Response(JSON.stringify(response), { headers: { 'content-type': 'application/json' } });
      },
    }, () => {});

    await provider.invoke!(markedRequest, context());
    assert.equal(resolverCalls, 1);
    assert.equal(fetchCalls, 1);

    const invalid = { ...markedRequest, promptCache: { mode: 'explicit', ttl: '5m' } } as const;
    assert.throws(() => provider.analyzeRequest!(invalid), FidelityError);
    await assert.rejects(provider.invoke!(invalid, context()), FidelityError);
    await assert.rejects(async () => {
      for await (const _event of provider.streamEvents!(invalid, context())) {
        // Validation must reject before an event or upstream dispatch.
      }
    }, FidelityError);
    await assert.rejects(provider.invoke!({
      ...markedRequest,
      extensions: { 'openai.responses': { prompt_cache_options: { mode: 'explicit', ttl: '30m' } } },
    }, context()), FidelityError);
    const wrongModel = { ...markedRequest, model: 'gpt-5.6-luna-tampered' } as const;
    assert.throws(() => provider.analyzeRequest!(wrongModel), ConfigurationError);
    await assert.rejects(provider.invoke!(wrongModel, context()), ConfigurationError);
    assert.equal(resolverCalls, 1);
    assert.equal(fetchCalls, 1);
  });

  it('preserves an image marker and refuses assistant, function-output image and fifth markers before credentials', async () => {
    let resolverCalls = 0;
    let fetchCalls = 0;
    const image = { type: 'input_image', source: { type: 'url', url: 'https://image.test/cache.png' }, promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' } } as const;
    const request: CanonicalResponseRequest = { ...markedRequest, input: [{ type: 'message', role: 'user', content: [image] }] };
    const provider = createCompiledOpenAiResponsesClient(policy, {
      authorize: staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => { resolverCalls += 1; return 'sk-compiled'; }),
      baseUrl: 'https://router.test',
      fetch: async (_input, init) => {
        fetchCalls += 1;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        assert.deepEqual(body['input'], [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: image.source.url, prompt_cache_breakpoint: { mode: 'explicit' } }] }]);
        if (body['stream'] !== true) return Response.json(response);
        return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', sequence_number: 0, response })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
      },
    }, () => {});
    await provider.invoke!(request, context());
    for await (const _event of provider.streamEvents!(request, context())) { /* Drain the provider stream. */ }
    for (const input of [
      [{ type: 'message', role: 'assistant', assistantMessageId: 'am_cache', content: [{ type: 'output_text', text: 'unhonoured', annotations: [], extensions: { 'openai.responses': { prompt_cache_breakpoint: { mode: 'explicit' } } } }] }],
      [{ type: 'function_call_output', callId: 'call_1', output: [image] }],
      [{ type: 'message', role: 'user', content: Array.from({ length: 5 }, () => image) }],
    ] as const) {
      const invalid = { ...request, input };
      assert.throws(() => provider.analyzeRequest!(invalid), FidelityError);
      await assert.rejects(provider.invoke!(invalid, context()), FidelityError);
      await assert.rejects(async () => { for await (const _event of provider.streamEvents!(invalid, context())) { /* Must reject before transport. */ } }, FidelityError);
    }
    assert.equal(fetchCalls, 2);
    assert.equal(resolverCalls, 2);
  });


  it('keeps a compiled Responses client on its selected operation before credentials', async () => {
    let resolverCalls = 0;
    let fetchCalls = 0;
    const provider = createCompiledOpenAiResponsesClient(policy, {
      authorize: staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => { resolverCalls += 1; return 'sk-compiled'; }),
      baseUrl: 'https://router.test',
      fetch: async () => { fetchCalls += 1; return new Response(); },
    }, () => {});
    await assert.rejects(provider.chat({ model: 'gpt-5.6-luna', messages: [{ role: 'user', content: 'legacy' }] }, { signal: new AbortController().signal }), ConfigurationError);
    await assert.rejects(async () => {
      for await (const _delta of provider.stream!({ model: 'gpt-5.6-luna', messages: [{ role: 'user', content: 'legacy' }] }, { signal: new AbortController().signal })) {
        // The route must reject before stream construction reaches transport.
      }
    }, ConfigurationError);
    assert.equal(resolverCalls, 0);
    assert.equal(fetchCalls, 0);
  });


  it('rejects a mismatched compiled target origin before resolving credentials', () => {
    let resolverCalls = 0;
    assert.throws(
      () => createCompiledOpenAiResponsesClient(policy, {
        authorize: staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => { resolverCalls += 1; return 'sk-unused'; }),
        baseUrl: 'https://wrong-origin.test',
      }, () => {}),
      ConfigurationError,
    );
    assert.equal(resolverCalls, 0);
  });
});
