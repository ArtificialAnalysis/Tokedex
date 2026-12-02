import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, it } from 'vitest';

import {
  ConfigurationError,
  NetworkError,
  ProviderError,
  type ChatDelta,
  type ChatRequest,
} from '@tokedex/core';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { openai } from './index.js';

const request: ChatRequest = {
  model: 'gpt-4o-mini',
  messages: [{ role: 'user', content: 'Hi' }],
};

const chatResponse = {
  id: 'chatcmpl-sdk-transport',
  object: 'chat.completion',
  model: 'gpt-4o-mini',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hello' } }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

const originalSdkEnvironment = {
  apiKey: process.env.OPENAI_API_KEY,
  adminKey: process.env.OPENAI_ADMIN_KEY,
  baseUrl: process.env.OPENAI_BASE_URL,
  customHeaders: process.env.OPENAI_CUSTOM_HEADERS,
  logLevel: process.env.OPENAI_LOG,
  organization: process.env.OPENAI_ORG_ID,
  project: process.env.OPENAI_PROJECT_ID,
  webhookSecret: process.env.OPENAI_WEBHOOK_SECRET,
};

afterEach(() => {
  restoreEnvironmentVariable('OPENAI_API_KEY', originalSdkEnvironment.apiKey);
  restoreEnvironmentVariable('OPENAI_ADMIN_KEY', originalSdkEnvironment.adminKey);
  restoreEnvironmentVariable('OPENAI_BASE_URL', originalSdkEnvironment.baseUrl);
  restoreEnvironmentVariable('OPENAI_CUSTOM_HEADERS', originalSdkEnvironment.customHeaders);
  restoreEnvironmentVariable('OPENAI_LOG', originalSdkEnvironment.logLevel);
  restoreEnvironmentVariable('OPENAI_ORG_ID', originalSdkEnvironment.organization);
  restoreEnvironmentVariable('OPENAI_PROJECT_ID', originalSdkEnvironment.project);
  restoreEnvironmentVariable('OPENAI_WEBHOOK_SECRET', originalSdkEnvironment.webhookSecret);
});

describe('official OpenAI SDK transport boundary', () => {

  it('keeps Responses on its direct transport while preserving the canonical wire body', async () => {
    const controller = new AbortController();
    let nativeCalls = 0;
    const provider = openai({
      apiKey: 'sk-responses',
      baseUrl: 'https://router.test',
      fetch: async (input, init) => {
        nativeCalls += 1;
        assert.equal(input, 'https://router.test/v1/responses');
        assert.equal(init?.method, 'POST');
        assert.equal(init?.redirect, 'manual');
        assert.equal(init?.body, JSON.stringify({ model: 'gpt-5', input: 'question', stream: false }));
        assert.equal(init?.signal, controller.signal);
        return jsonResponse({
          id: 'resp_sdk_transport',
          model: 'gpt-5',
          created_at: 1,
          status: 'completed',
          output: [{
            type: 'message',
            id: 'msg_sdk_transport',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'answer', annotations: [] }],
          }],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        });
      },
    });
    const canonicalRequest: CanonicalResponseRequest = { model: 'gpt-5', input: 'question' };

    const result = await provider.invoke!(canonicalRequest, {
      signal: controller.signal,
      fidelity: {
        policy: 'strict',
        providerProfileId: provider.profile?.id ?? '',
        fidelity: 'native',
        degradations: [],
      },
    });

    assert.equal(result.responses[0]?.output[0]?.type, 'message');
    assert.equal(nativeCalls, 1);
  });

  it('keeps a redirect at the router-owned transport boundary and never follows it', async () => {
    let nativeCalls = 0;
    const provider = openai({
      apiKey: 'sk-redirect',
      fetch: async (_input, init) => {
        nativeCalls += 1;
        assert.equal(init?.redirect, 'manual');
        return new Response('', { status: 302, headers: { location: 'https://redirect.invalid/credential-target' } });
      },
    });

    await assert.rejects(
      provider.chat(request, { signal: new AbortController().signal }),
      (error: unknown) => error instanceof ProviderError,
    );
    assert.equal(nativeCalls, 1);
  });

  it('does not forward a resolved credential through an actual redirect for responses, chat or stream', async () => {
    let redirectedHits = 0;
    const server = createServer((request, response) => {
      if (request.url === '/credential-target') {
        redirectedHits += 1;
        response.end('unexpected redirect follow');
        return;
      }
      response.writeHead(302, { location: '/credential-target' });
      response.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const credential = 'sk-localhost-redirect-credential';
    let credentialReads = 0;
    const provider = openai({
      apiKey: () => { credentialReads += 1; return credential; },
      baseUrl: `http://127.0.0.1:${address.port}`,
    });
    try {
      const responsesFidelity = { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] } as const;
      for (const invoke of [
        async () => provider.invoke!({ model: 'gpt-5', input: 'question' }, { signal: new AbortController().signal, fidelity: responsesFidelity }),
        async () => { for await (const _event of provider.streamEvents!({ model: 'gpt-5', input: 'question' }, { signal: new AbortController().signal, fidelity: responsesFidelity })) { /* no events expected */ } },
        async () => provider.chat(request, { signal: new AbortController().signal }),
        async () => { for await (const _event of provider.stream!(request, { signal: new AbortController().signal })) { /* no events expected */ } },
      ]) {
        await assert.rejects(invoke, (error: unknown) => error instanceof ProviderError && !error.message.includes(credential) && !JSON.stringify(error.data ?? null).includes(credential));
      }
      assert.equal(credentialReads, 4);
      assert.equal(redirectedHits, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
    }
  });


  for (const status of [408, 409, 429, 500]) {
    it(`performs one native attempt for retryable HTTP ${status}`, async () => {
      let nativeCalls = 0;
      const provider = openai({
        apiKey: 'sk-no-sdk-retry',
        fetch: async () => {
          nativeCalls += 1;
          return jsonResponse({ error: { message: 'retryable upstream response' } }, status);
        },
      });

      await assert.rejects(provider.chat(request, { signal: new AbortController().signal }), ProviderError);
      assert.equal(nativeCalls, 1);
    });
  }

  it('performs one native attempt for a network failure and publishes no upstream detail', async () => {
    const upstreamDetail = 'network failure at https://secret.invalid/?token=sk-transport-secret';
    let nativeCalls = 0;
    const provider = openai({
      apiKey: 'sk-transport-secret',
      fetch: async () => {
        nativeCalls += 1;
        throw new Error(upstreamDetail);
      },
    });

    await assert.rejects(
      provider.chat(request, { signal: new AbortController().signal }),
      (error: unknown) => {
        assert.ok(error instanceof NetworkError);
        assert.equal(error.data.subkind, 'Other');
        assert.equal(error.message.includes(upstreamDetail), false);
        assert.equal(JSON.stringify(error.data).includes('sk-transport-secret'), false);
        return true;
      },
    );
    assert.equal(nativeCalls, 1);
  });

  it('propagates active cancellation to the one native attempt', async () => {
    const controller = new AbortController();
    let nativeCalls = 0;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const provider = openai({
      apiKey: 'sk-abort',
      fetch: async (_input, init) => {
        nativeCalls += 1;
        assert.equal(init?.signal, controller.signal);
        markStarted?.();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true });
        });
      },
    });

    const pending = provider.chat(request, { signal: controller.signal });
    await started;
    controller.abort();

    await assert.rejects(
      pending,
      (error: unknown) => error instanceof NetworkError && error.data.subkind === 'Abort',
    );
    assert.equal(nativeCalls, 1);
  });

  it('carries a usage-only terminal chunk through validation into the accumulated stream', async () => {
    let nativeCalls = 0;
    const provider = openai({
      apiKey: 'sk-usage',
      fetch: async () => {
        nativeCalls += 1;
        return sseResponse([
          '{"id":"chatcmpl-usage","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}',
          '{"id":"chatcmpl-usage","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
          '{"id":"chatcmpl-usage","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":4,"completion_tokens":1,"total_tokens":5}}',
        ]);
      },
    });

    const deltas = [];
    for await (const delta of provider.stream!(request, { signal: new AbortController().signal })) deltas.push(delta);

    assert.equal(nativeCalls, 1);
    assert.equal(deltas.some((delta) => delta.finishReason === 'stop'), true);
    assert.deepEqual(
      deltas.find((delta) => delta.usage !== undefined)?.usage,
      { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
    );
  });

  it('rejects a multi-choice stream chunk instead of publishing a second choice', async () => {
    let nativeCalls = 0;
    const provider = openai({
      apiKey: 'sk-multi-choice',
      fetch: async () => {
        nativeCalls += 1;
        return sseResponse([
          '{"id":"chatcmpl-multi","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"content":"first"},"finish_reason":null},{"index":1,"delta":{"content":"second"},"finish_reason":null}]}',
        ]);
      },
    });

    const deltas: ChatDelta[] = [];
    await assert.rejects(
      async () => {
        for await (const delta of provider.stream!(request, { signal: new AbortController().signal })) deltas.push(delta);
      },
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        if (error.data.kind !== 'Provider') return false;
        assert.equal(error.data.invalidResponse, true);
        assert.equal(error.message, 'openai: upstream response has no Chat projection');
        assert.equal(JSON.stringify(error.data).includes('second'), false);
        return true;
      },
    );
    assert.equal(nativeCalls, 1);
    assert.equal(JSON.stringify(deltas).includes('second'), false);
  });


  it('keeps SDK error headers out of the router error and provider prose on the upstream body only', async () => {
    const provider = openai({
      apiKey: 'sk-headers',
      fetch: async () => new Response(
        JSON.stringify({ error: { message: 'provider-private-detail', code: 'invalid_api_key', type: 'invalid_request_error' } }),
        {
          status: 401,
          headers: {
            'content-type': 'application/json',
            'x-request-id': 'req-provider-private',
            'set-cookie': 'provider-session=private',
          },
        },
      ),
    });

    await assert.rejects(
      provider.chat(request, { signal: new AbortController().signal }),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        if (error.data.kind !== 'Provider') return false;
        // The body (never the headers) rides on `upstream`.
        const { upstream, ...published } = error.data;
        const serialized = JSON.stringify(published);
        for (const forbidden of ['provider-private-detail', 'invalid_api_key', 'req-provider-private', 'provider-session', 'set-cookie']) {
          assert.equal(serialized.includes(forbidden), false, forbidden);
        }
        assert.equal(upstream?.message, 'provider-private-detail');
        for (const forbidden of ['req-provider-private', 'provider-session', 'set-cookie']) {
          assert.equal(JSON.stringify(upstream).includes(forbidden), false, forbidden);
        }
        assert.equal('headers' in error.data, false);
        assert.equal(error.data.requestId, undefined);
        assert.equal(error.message, 'openai: provider request failed');
        assert.equal(error.data.clientSafeDetail, 'provider returned HTTP 401');
        return true;
      },
    );
  });

  it('validates an unsupported request before resolving credentials or opening transport', async () => {
    let resolverCalls = 0;
    let nativeCalls = 0;
    const provider = openai({
      apiKey: () => {
        resolverCalls += 1;
        return 'sk-must-not-be-used';
      },
      fetch: async () => {
        nativeCalls += 1;
        return jsonResponse(chatResponse);
      },
    });

    await assert.rejects(
      provider.chat(
        { ...request, providerOptions: { openai: { moderation: { model: 'omni-moderation-latest' } } } },
        { signal: new AbortController().signal },
      ),
      ConfigurationError,
    );
    assert.equal(resolverCalls, 0);
    assert.equal(nativeCalls, 0);
  });

  it('validates an unsupported streaming request before resolving credentials or opening transport', async () => {
    let resolverCalls = 0;
    let nativeCalls = 0;
    const provider = openai({
      apiKey: () => {
        resolverCalls += 1;
        return 'sk-must-not-be-used';
      },
      fetch: async () => {
        nativeCalls += 1;
        return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
      },
    });

    await assert.rejects(
      async () => {
        for await (const _delta of provider.stream!(
          { ...request, providerOptions: { openai: { moderation: { model: 'omni-moderation-latest' } } } },
          { signal: new AbortController().signal },
        )) {
          // The request is rejected before a first delta can exist.
        }
      },
      ConfigurationError,
    );
    assert.equal(resolverCalls, 0);
    assert.equal(nativeCalls, 0);
  });
});

function sseResponse(chunks: readonly string[]): Response {
  return new Response(
    [...chunks.map((chunk) => `data: ${chunk}\n`), 'data: [DONE]\n', ''].join('\n'),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function restoreEnvironmentVariable(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
