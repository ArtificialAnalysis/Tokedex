import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'vitest';

import {
  ConfigurationError,
  NetworkError,
  ProviderError,
  type ChatRequest,
} from '@tokedex/core';
import { FidelityError, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { anthropic } from './index.js';

const request: ChatRequest = {
  model: 'claude-sonnet-5',
  messages: [{ role: 'user', content: 'Hi' }],
};

const messageResponse = {
  id: 'msg_sdk_transport',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-5',
  content: [{ type: 'text', text: 'hello' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

const originalSdkEnvironment = {
  apiKey: process.env.ANTHROPIC_API_KEY,
  authToken: process.env.ANTHROPIC_AUTH_TOKEN,
  baseUrl: process.env.ANTHROPIC_BASE_URL,
  customHeaders: process.env.ANTHROPIC_CUSTOM_HEADERS,
  logLevel: process.env.ANTHROPIC_LOG,
  webhookKey: process.env.ANTHROPIC_WEBHOOK_SIGNING_KEY,
};
const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

afterEach(() => {
  restoreEnvironmentVariable('ANTHROPIC_API_KEY', originalSdkEnvironment.apiKey);
  restoreEnvironmentVariable('ANTHROPIC_AUTH_TOKEN', originalSdkEnvironment.authToken);
  restoreEnvironmentVariable('ANTHROPIC_BASE_URL', originalSdkEnvironment.baseUrl);
  restoreEnvironmentVariable('ANTHROPIC_CUSTOM_HEADERS', originalSdkEnvironment.customHeaders);
  restoreEnvironmentVariable('ANTHROPIC_LOG', originalSdkEnvironment.logLevel);
  restoreEnvironmentVariable('ANTHROPIC_WEBHOOK_SIGNING_KEY', originalSdkEnvironment.webhookKey);
  if (originalWindowDescriptor === undefined) {
    Reflect.deleteProperty(globalThis, 'window');
  } else {
    Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
  }
  if (originalNavigatorDescriptor === undefined) {
    Reflect.deleteProperty(globalThis, 'navigator');
  } else {
    Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
  }
});

describe('official Anthropic SDK transport boundary', () => {

  it('resolves a fresh credential per request even though the SDK module is memoized', async () => {
    const keys = ['sk-ant-first', 'sk-ant-second'];
    const presented: (string | null)[] = [];
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: () => keys.shift() ?? 'sk-ant-exhausted',
      fetch: async (_input, init) => {
        presented.push(new Headers(init?.headers).get('x-api-key'));
        return jsonResponse(messageResponse);
      },
    });

    await provider.chat(request, { signal: new AbortController().signal });
    await provider.chat(request, { signal: new AbortController().signal });

    assert.deepEqual(presented, ['sk-ant-first', 'sk-ant-second']);
  });

  it('keeps final router-owned headers in a browser-like transport path', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { document: {} } });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
    const controller = new AbortController();
    let nativeCalls = 0;
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: 'sk-ant-browser',
      baseUrl: 'https://router.test/anthropic',
      fetch: async (input, init) => {
        nativeCalls += 1;
        assert.equal(input, 'https://router.test/anthropic/v1/messages');
        assert.equal(init?.method, 'POST');
        assert.equal(init?.signal, controller.signal);
        assert.equal(init?.redirect, 'manual');
        assert.equal(new Headers(init?.headers).get('x-api-key'), 'sk-ant-browser');
        assert.equal(
          new Headers(init?.headers).has('anthropic-dangerous-direct-browser-access'),
          false,
        );
        return jsonResponse(messageResponse);
      },
    });

    const response = await provider.chat(request, { signal: controller.signal });

    assert.equal(response.text, 'hello');
    assert.equal(nativeCalls, 1);
  });

  it('preserves ordered signed thinking, redacted state, tools, and tool results in the raw canonical body', async () => {
    let nativeCalls = 0;
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: 'sk-ant-canonical',
      fetch: async (_input, init) => {
        nativeCalls += 1;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const messages = body['messages'] as Array<{ role: string; content: Array<Record<string, unknown>> }>;
        assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant', 'user']);
        assert.deepEqual(messages[1]?.content, [
          { type: 'thinking', thinking: 'signed thought', signature: 'sig-one' },
          { type: 'redacted_thinking', data: 'opaque-state' },
          { type: 'text', text: 'calling tool' },
          { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } },
        ]);
        assert.deepEqual(messages[2]?.content, [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'result' },
        ]);
        assert.deepEqual(body['tools'], [{ name: 'lookup', input_schema: {
          type: 'object',
          properties: { q: { type: 'string' } },
          required: ['q'],
          additionalProperties: false,
        }, cache_control: { type: 'ephemeral' } }]);
        return jsonResponse(messageResponse);
      },
    });
    const canonicalRequest: CanonicalResponseRequest = {
      model: 'claude-sonnet-5',
      maxOutputTokens: 100,
      tools: [{
        type: 'function',
        name: 'lookup',
        parameters: {
          type: 'object',
          properties: { q: { type: 'string' } },
          required: ['q'],
          additionalProperties: false,
        },
      }],
      input: [
        { type: 'message', role: 'user', content: 'question' },
        {
          type: 'reasoning',
          assistantMessageId: 'am_1',
          content: [{ type: 'reasoning_text', text: 'signed thought' }],
          summary: [],
          providerState: [{ type: 'anthropic.thinking', signature: 'sig-one' }],
        },
        {
          type: 'reasoning',
          assistantMessageId: 'am_1',
          content: [],
          summary: [],
          providerState: [{ type: 'anthropic.redacted_thinking', data: 'opaque-state' }],
        },
        { type: 'message', role: 'assistant', assistantMessageId: 'am_1', content: 'calling tool' },
        {
          type: 'function_call',
          assistantMessageId: 'am_1',
          callId: 'toolu_1',
          callIdSource: 'provider',
          name: 'lookup',
          arguments: '{"q":"x"}',
        },
        { type: 'function_call_output', callId: 'toolu_1', output: 'result' },
      ],
    };

    await provider.invoke!(canonicalRequest, canonicalContext(provider.profile?.id ?? ''));
    assert.equal(nativeCalls, 1);
  });


  for (const status of [408, 409, 429, 500]) {
    it(`performs one native attempt for retryable HTTP ${status}`, async () => {
      let nativeCalls = 0;
      const provider = anthropic({ maxOutputTokens: 4096,
        apiKey: 'sk-ant-no-sdk-retry',
        fetch: async () => {
          nativeCalls += 1;
          return jsonResponse({ type: 'error', error: { type: 'api_error', message: 'retryable' } }, status);
        },
      });

      await assert.rejects(provider.chat(request, { signal: new AbortController().signal }), ProviderError);
      assert.equal(nativeCalls, 1);
    });
  }

  it('classifies a documented 409 conflict_error as router-retryable after one native attempt', async () => {
    let nativeCalls = 0;
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: 'sk-ant-no-sdk-retry',
      fetch: async () => {
        nativeCalls += 1;
        return jsonResponse({
          type: 'error',
          error: { type: 'conflict_error', message: 'lock timeout' },
        }, 409);
      },
    });

    await assert.rejects(
      provider.chat(request, { signal: new AbortController().signal }),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.data.subkind, 'ServerError');
        assert.equal(error.data.statusCode, 409);
        assert.equal(error.data.providerType, 'conflict_error');
        return true;
      },
    );
    assert.equal(nativeCalls, 1);
  });


  it('performs one native attempt for a network failure and publishes no upstream detail', async () => {
    const upstreamDetail = 'network failure at https://secret.invalid/?token=sk-ant-transport-secret';
    let nativeCalls = 0;
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: 'sk-ant-transport-secret',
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
        assert.equal(JSON.stringify(error.data).includes('sk-ant-transport-secret'), false);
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
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: 'sk-ant-abort',
      fetch: async (_input, init) => {
        nativeCalls += 1;
        assert.equal(init?.signal, controller.signal);
        markStarted?.();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('cancelled', 'AbortError')),
            { once: true },
          );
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

  it('validates an unsupported request before resolving credentials or opening transport', async () => {
    let resolverCalls = 0;
    let nativeCalls = 0;
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: () => {
        resolverCalls += 1;
        return 'sk-ant-must-not-be-used';
      },
      fetch: async () => {
        nativeCalls += 1;
        return jsonResponse(messageResponse);
      },
    });

    await assert.rejects(
      provider.chat(
        { ...request, reasoning: { display: 'summarized' } },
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
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: () => {
        resolverCalls += 1;
        return 'sk-ant-must-not-be-used';
      },
      fetch: async () => {
        nativeCalls += 1;
        return new Response(anthropicSse(), { headers: { 'content-type': 'text/event-stream' } });
      },
    });

    await assert.rejects(
      async () => {
        for await (const _delta of provider.stream!(
          { ...request, reasoning: { display: 'summarized' } },
          { signal: new AbortController().signal },
        )) {
          // Rejected before a first delta can exist.
        }
      },
      ConfigurationError,
    );
    assert.equal(resolverCalls, 0);
    assert.equal(nativeCalls, 0);
  });

  it('rejects legacy streamed MCP connectors before resolving credentials or opening transport', async () => {
    let resolverCalls = 0;
    let nativeCalls = 0;
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: () => {
        resolverCalls += 1;
        return 'sk-ant-must-not-be-used';
      },
      fetch: async () => {
        nativeCalls += 1;
        return new Response(anthropicSse(), { headers: { 'content-type': 'text/event-stream' } });
      },
    });

    await assert.rejects(
      async () => {
        for await (const _delta of provider.stream!(
          {
            ...request,
            providerOptions: {
              anthropic: {
                mcp_servers: [{ type: 'url', name: 'docs', url: 'https://mcp.invalid' }],
              },
            },
          },
          { signal: new AbortController().signal },
        )) {
          // Rejected before a first delta can exist.
        }
      },
      ConfigurationError,
    );
    assert.equal(resolverCalls, 0);
    assert.equal(nativeCalls, 0);
  });

  it('validates canonical beta headers before resolving credentials or opening transport', async () => {
    let resolverCalls = 0;
    let nativeCalls = 0;
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: () => {
        resolverCalls += 1;
        return 'sk-ant-must-not-be-used';
      },
      fetch: async () => {
        nativeCalls += 1;
        return jsonResponse(messageResponse);
      },
    });

    await assert.rejects(
      provider.invoke!(
        {
          model: 'claude-sonnet-5',
          input: 'hello',
          providerOptions: { anthropic: { betas: ['invalid beta'] } },
        },
        canonicalContext(provider.profile?.id ?? ''),
      ),
      (error: unknown) => error instanceof ConfigurationError || error instanceof FidelityError,
    );
    assert.equal(resolverCalls, 0);
    assert.equal(nativeCalls, 0);
  });

  it('rejects unsupported typed and raw streamed MCP/server tools before resolving credentials or opening transport', async () => {
    let resolverCalls = 0;
    let nativeCalls = 0;
    const provider = anthropic({ maxOutputTokens: 4096,
      apiKey: () => {
        resolverCalls += 1;
        return 'sk-ant-must-not-be-used';
      },
      fetch: async () => {
        nativeCalls += 1;
        return jsonResponse(messageResponse);
      },
    });

    await assert.rejects(
      async () => {
        for await (const _event of provider.streamEvents!(
          {
            model: 'claude-sonnet-5',
            input: 'hello',
            providerOptions: {
              anthropic: {
                mcpServers: [{ type: 'url', name: 'docs', url: 'https://mcp.invalid' }],
              },
            },
          },
          canonicalContext(provider.profile?.id ?? ''),
        )) {
          // Rejected before a first event can exist.
        }
      },
      FidelityError,
    );
    assert.equal(resolverCalls, 0);
    assert.equal(nativeCalls, 0);

    for (const extension of [
      { mcp_servers: [{ type: 'url', name: 'docs', url: 'https://mcp.invalid' }] },
      { tools: [{ type: 'web_search_20250305', name: 'web_search' }] },
    ]) {
      await assert.rejects(
        async () => {
          for await (const _event of provider.streamEvents!(
            {
              model: 'claude-sonnet-5',
              input: 'hello',
              extensions: { 'anthropic.messages': extension },
            },
            canonicalContext(provider.profile?.id ?? ''),
          )) {
            // Rejected before a first event can exist.
          }
        },
        FidelityError,
      );
    }
    assert.equal(resolverCalls, 0);
    assert.equal(nativeCalls, 0);
  });
});

function canonicalContext(providerProfileId: string) {
  return {
    signal: new AbortController().signal,
    fidelity: {
      policy: 'strict' as const,
      providerProfileId,
      fidelity: 'native' as const,
      degradations: [],
    },
  };
}

function anthropicSse(): string {
  return [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_stream","type":"message","role":"assistant","model":"claude-sonnet-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}',
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
  ].join('\n');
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
