import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  chat,
  createRouter,
  emptyResponsePatch,
  ProviderError,
  type ChatRequest,
  type ChatResponse,
  type HookCtx,
  type ProviderClient,
} from '../index.js';
import { runHookChain } from './hooks.js';

function newCtx(): HookCtx {
  return {
    provider: {
      name: 'fake',
      capabilities: new Set(),
      chat: () => {
        throw new Error('unused in hook unit tests');
      },
    },
    signal: new AbortController().signal,
    attempt: 0,
    route: {
      provider: {
        name: 'fake',
        capabilities: new Set(),
        chat: () => {
          throw new Error('unused');
        },
      },
      model: 'm',
    },
    requestId: 'req_test',
  };
}

function fakeOk(text: string): ChatResponse {
  return {
    id: 'r',
    provider: 'fake',
    model: 'm',
    text,
    assistant: { role: 'assistant', content: text, toolCalls: [] },
    toolCalls: [],
    finishReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

describe('runHookChain', () => {
  it("threads each hook's output into the next", async () => {
    const result = await runHookChain<number>([(n) => n + 1, async (n) => n * 2, (n) => n - 3], 10, newCtx());
    assert.equal(result, (10 + 1) * 2 - 3);
  });

  it('returns the initial value when the array is empty', async () => {
    const result = await runHookChain<string>([], 'init', newCtx());
    assert.equal(result, 'init');
  });
});

describe('emptyResponsePatch', () => {



  it('returns the same messages array when nothing changes (referential identity)', () => {
    const hook = emptyResponsePatch();
    const req: ChatRequest = {
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
    };
    const out = hook(req, newCtx());
    const result = out instanceof Promise ? null : out;
    assert.ok(result);
    assert.equal(result, req); // unchanged → same request object
  });
});

describe('onError hook composition', () => {
  it('short-circuits on first non-undefined ("respond")', async () => {
    let firstCalled = 0;
    const provider: ProviderClient = {
      name: 'fake',
      capabilities: new Set(),
      chat: async () => {
        throw new ProviderError({
          kind: 'Provider',
          subkind: 'ServerError',
          provider: 'fake',
          model: 'm',
          message: 'boom',
          statusCode: 500,
        });
      },
    };
    const router = createRouter({
      routes: [{ provider, model: 'm' }],
      retries: { maxAttempts: 1, initialBackoffMs: 0, jitter: 0 },
      hooks: {
        onError: [
          async () => {
            firstCalled += 1;
            return { action: 'respond', response: fakeOk('recovered') };
          },
          async () => {
            // should never be called
            throw new Error('downstream hook ran — short-circuit broken');
          },
        ],
      },
    });
    const response = await chat(router, 'go', { sleep: async () => {} });
    assert.equal(response.text, 'recovered');
    assert.equal(firstCalled, 1);
  });

  it('honors "retry" with a modified request', async () => {
    let providerCalls = 0;
    let lastSeenTemperature: number | undefined;
    const provider: ProviderClient = {
      name: 'fake',
      capabilities: new Set(),
      chat: async (req) => {
        providerCalls += 1;
        lastSeenTemperature = req.temperature;
        if (providerCalls === 1) {
          throw new ProviderError({
            kind: 'Provider',
            subkind: 'BadRequest',
            provider: 'fake',
            model: 'm',
            message: 'bad',
            statusCode: 400,
          });
        }
        return fakeOk('ok');
      },
    };
    const router = createRouter({
      routes: [{ provider, model: 'm' }],
      retries: { maxAttempts: 3, initialBackoffMs: 0, jitter: 0 },
      hooks: {
        onError: [
          async (_err, req) => ({
            action: 'retry',
            request: { ...req, temperature: 0.123 },
          }),
        ],
      },
    });
    const response = await chat(router, 'go', { sleep: async () => {} });
    assert.equal(response.text, 'ok');
    assert.equal(providerCalls, 2);
    assert.equal(lastSeenTemperature, 0.123);
  });
});
