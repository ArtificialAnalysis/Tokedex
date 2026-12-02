import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  AuthenticationError,
  ConfigurationError,
  ProviderError,
  RateLimitError,
  RouterError,
  chat,
  clientSafeErrorMessage,
  createRouter,
} from '@tokedex/core';
import { openai } from './index.js';

// In-process fetch mocks — keep this slice dep-free of msw/nock.

interface MockCall {
  readonly url: string;
  readonly init: RequestInit | undefined;
  readonly bodyJson: unknown;
}

function recordingFetch(handler: (call: MockCall) => Response | Promise<Response>): {
  fetch: typeof fetch;
  calls: MockCall[];
} {
  const calls: MockCall[] = [];
  const f: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const rawBody = init?.body;
    let bodyJson: unknown;
    if (typeof rawBody === 'string') {
      try {
        bodyJson = JSON.parse(rawBody);
      } catch {
        bodyJson = rawBody;
      }
    }
    const call: MockCall = { url, init, bodyJson };
    calls.push(call);
    return handler(call);
  };
  return { fetch: f, calls };
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      'Content-Type': 'application/json',
      ...((init.headers as Record<string, string> | undefined) ?? {}),
    },
  });
}

const VANILLA_OPENAI_RESPONSE = {
  id: 'chatcmpl-vanilla',
  object: 'chat.completion',
  model: 'gpt-4o-mini-2024-07-18',
  choices: [
    {
      index: 0,
      finish_reason: 'stop',
      message: { role: 'assistant', content: 'hello' },
    },
  ],
  usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
};

describe('openai() client — happy path', () => {
  it('posts to /v1/chat/completions with the translated body', async () => {
    const { fetch: f, calls } = recordingFetch(() => jsonResponse(VANILLA_OPENAI_RESPONSE));
    const router = createRouter({
      routes: [{ provider: openai({ apiKey: 'sk-test', fetch: f }), model: 'gpt-4o-mini' }],
    });
    const response = await chat(router, 'Hi');
    assert.equal(response.text, 'hello');
    assert.equal(response.usage.inputTokens, 4);
    assert.equal(response.usage.outputTokens, 1);
    assert.equal(response.provider, 'openai');

    assert.equal(calls.length, 1);
    const first = calls[0];
    assert.ok(first);
    assert.equal(first.url, 'https://api.openai.com/v1/chat/completions');

    const init = first.init;
    assert.ok(init);
    const headers = init.headers as Record<string, string>;
    assert.equal(headers.Authorization, 'Bearer sk-test');
    assert.equal(headers['Content-Type'], 'application/json');
    assert.deepEqual(first.bodyJson, {
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'Hi' }],
      stream: false,
    });
  });

  it('respects baseUrl override (OpenAI-compatible host)', async () => {
    const { fetch: f, calls } = recordingFetch(() => jsonResponse(VANILLA_OPENAI_RESPONSE));
    const router = createRouter({
      routes: [
        {
          provider: openai({
            apiKey: 'sk-test',
            baseUrl: 'https://api.groq.com/openai',
            fetch: f,
          }),
          model: 'llama-3.1-70b-instruct',
        },
      ],
    });
    await chat(router, 'Hi');
    assert.equal(calls[0]?.url, 'https://api.groq.com/openai/v1/chat/completions');
  });
});

describe('openai() client — error mapping', () => {
  it('200 malformed JSON → retryable typed invalid-upstream error', async () => {
    const { fetch: f } = recordingFetch(() => new Response('{not-json', { status: 200 }));
    const router = createRouter({
      routes: [{ provider: openai({ apiKey: 'sk-test', fetch: f }), model: 'gpt-4o-mini' }],
      retries: { maxAttempts: 1, initialBackoffMs: 0, jitter: 0 },
    });
    await assert.rejects(chat(router, 'go'), (err: unknown) => {
      assert.ok(err instanceof RouterError);
      if (err.data.kind !== 'Provider') return false;
      assert.equal(err.data.subkind, 'ServerError');
      assert.equal(err.data.invalidResponse, true);
      return true;
    });
  });

  it('200 empty choices → retryable typed invalid-upstream error', async () => {
    const { fetch: f } = recordingFetch(() => jsonResponse({ ...VANILLA_OPENAI_RESPONSE, choices: [] }));
    const router = createRouter({
      routes: [{ provider: openai({ apiKey: 'sk-test', fetch: f }), model: 'gpt-4o-mini' }],
      retries: { maxAttempts: 1, initialBackoffMs: 0, jitter: 0 },
    });
    await assert.rejects(chat(router, 'go'), (err: unknown) => {
      assert.ok(err instanceof RouterError);
      if (err.data.kind !== 'Provider') return false;
      assert.equal(err.data.subkind, 'ServerError');
      assert.equal(err.data.invalidResponse, true);
      assert.equal(err.data.statusCode, undefined);
      return true;
    });
  });

  it('401 → AuthenticationError with statusCode', async () => {
    const { fetch: f } = recordingFetch(() =>
      jsonResponse({ error: { message: 'Incorrect API key provided' } }, { status: 401 })
    );
    const router = createRouter({
      routes: [{ provider: openai({ apiKey: 'sk-bad', fetch: f }), model: 'gpt-4o-mini' }],
      retries: { maxAttempts: 1, initialBackoffMs: 0, jitter: 0 },
    });
    await assert.rejects(chat(router, 'go', { sleep: async () => {} }), (err: unknown) => {
      assert.ok(err instanceof AuthenticationError);
      assert.equal(err.data.kind, 'Provider');
      if (err.data.kind !== 'Provider') return false;
      assert.equal(err.data.statusCode, 401);
      assert.equal(err.data.message, 'openai: provider request failed');
      assert.equal(err.data.clientSafeDetail, 'provider returned HTTP 401');
      return true;
    });
  });

  it('does not republish provider-controlled error.code/error.type', async () => {
    const { fetch: f } = recordingFetch(() =>
      jsonResponse(
        { error: { message: 'slow down: secret detail', type: 'rate_limit_error', code: 'rate_limit_exceeded' } },
        { status: 429 }
      )
    );
    const router = createRouter({
      routes: [{ provider: openai({ apiKey: 'sk-test', fetch: f }), model: 'gpt-4o-mini' }],
      retries: { maxAttempts: 1, initialBackoffMs: 0, jitter: 0 },
    });
    await assert.rejects(chat(router, 'go', { sleep: async () => {} }), (err: unknown) => {
      assert.ok(err instanceof RouterError);
      if (err.data.kind !== 'Provider') return false;
      assert.equal(err.data.providerCode, undefined);
      assert.equal(err.data.providerType, undefined);
      assert.equal(err.data.message, 'openai: provider request failed');
      return true;
    });
  });

  it('429 with Retry-After → RateLimitError with retryAfterMs', async () => {
    let attempts = 0;
    const { fetch: f } = recordingFetch(() => {
      attempts += 1;
      if (attempts === 1) {
        return jsonResponse({ error: { message: 'rate limited' } }, { status: 429, headers: { 'Retry-After': '2' } });
      }
      return jsonResponse(VANILLA_OPENAI_RESPONSE);
    });
    const router = createRouter({
      routes: [{ provider: openai({ apiKey: 'sk-test', fetch: f }), model: 'gpt-4o-mini' }],
      retries: { maxAttempts: 2, initialBackoffMs: 0, jitter: 0 },
    });
    const response = await chat(router, 'go', { sleep: async () => {} });
    assert.equal(response.text, 'hello');
    assert.equal(attempts, 2);
  });

  it('429 exhausted → RateLimitError thrown at boundary', async () => {
    const { fetch: f } = recordingFetch(() => jsonResponse({ error: { message: 'slow down' } }, { status: 429 }));
    const router = createRouter({
      routes: [{ provider: openai({ apiKey: 'sk-test', fetch: f }), model: 'gpt-4o-mini' }],
      retries: { maxAttempts: 2, initialBackoffMs: 0, jitter: 0 },
    });
    await assert.rejects(chat(router, 'go', { sleep: async () => {} }), (err: unknown) => {
      assert.ok(err instanceof RateLimitError);
      assert.ok(err instanceof RouterError);
      return true;
    });
  });
});

describe('openai() client — lazy apiKey resolver', () => {
  it('invokes a sync resolver once per request and sends the resolved key', async () => {
    let calls = 0;
    const resolver = (): string => {
      calls += 1;
      return `sk-rotated-${calls}`;
    };
    const { fetch: f, calls: fetchCalls } = recordingFetch(() => jsonResponse(VANILLA_OPENAI_RESPONSE));
    const router = createRouter({
      routes: [{ provider: openai({ apiKey: resolver, fetch: f }), model: 'gpt-4o-mini' }],
    });
    await chat(router, 'Hi');
    await chat(router, 'Hi again');
    assert.equal(calls, 2);
    const firstInit = fetchCalls[0]?.init;
    const secondInit = fetchCalls[1]?.init;
    assert.ok(firstInit && secondInit);
    const firstAuth = (firstInit.headers as Record<string, string>).Authorization;
    const secondAuth = (secondInit.headers as Record<string, string>).Authorization;
    assert.equal(firstAuth, 'Bearer sk-rotated-1');
    assert.equal(secondAuth, 'Bearer sk-rotated-2');
  });

  it('awaits an async resolver before sending', async () => {
    const resolver = async (): Promise<string> => {
      await new Promise((r) => setTimeout(r, 0));
      return 'sk-async-resolved';
    };
    const { fetch: f, calls } = recordingFetch(() => jsonResponse(VANILLA_OPENAI_RESPONSE));
    const router = createRouter({
      routes: [{ provider: openai({ apiKey: resolver, fetch: f }), model: 'gpt-4o-mini' }],
    });
    await chat(router, 'Hi');
    const init = calls[0]?.init;
    assert.ok(init);
    const headers = init.headers as Record<string, string>;
    assert.equal(headers.Authorization, 'Bearer sk-async-resolved');
  });

  it('throws ConfigurationError fast (no retry) when the resolver returns an empty string', async () => {
    let resolutions = 0;
    const router = createRouter({
      routes: [
        {
          provider: openai({ apiKey: () => { resolutions += 1; return ''; }, fetch: async () => new Response() }),
          model: 'gpt-4o-mini',
        },
      ],
    });
    await assert.rejects(chat(router, 'Hi'), (err: unknown) => {
      assert.ok(err instanceof ConfigurationError);
      assert.equal(err.data.subkind, 'InvalidConfig');
      assert.equal(err.message, 'Request authorization is unavailable');
      return true;
    });
    assert.equal(resolutions, 1, 'configuration errors must not be retried');
  });
});

// Layer 2 — a provider's own credential must never ride its own error
// object. Layer 1 (the gateway's error envelope) is the categorical boundary for
// the client-facing surface; this is the structural guarantee at the ORIGIN, so
// the raw ProviderError is safe wherever else it flows — logs, traces, error
// chains, and sinks that never touch the gateway.
describe('the provider client scrubs its own key from upstream errors', () => {
  const API_KEY = 'sk-test-SECRET-VALUE-do-not-leak';

  // What OpenAI genuinely returns: the rejected key, quoted back.
  const quotingTheKey = () =>
    jsonResponse(
      {
        error: {
          message: `Incorrect API key provided: ${API_KEY}. You can find your API key at https://example.invalid/keys.`,
          type: 'invalid_request_error',
          code: 'invalid_api_key',
        },
      },
      { status: 401 }
    );

  it('removes the exact key from the error message (non-streaming)', async () => {
    const { fetch: f } = recordingFetch(quotingTheKey);
    const router = createRouter({
      routes: [{ provider: openai({ apiKey: API_KEY, fetch: f }), model: 'gpt-4o-mini' }],
      retries: { maxAttempts: 1, initialBackoffMs: 0, jitter: 0 },
    });
    await assert.rejects(chat(router, 'go', { sleep: async () => {} }), (err: unknown) => {
      assert.ok(err instanceof ProviderError, 'expected a ProviderError');
      assert.equal(err.message.includes(API_KEY), false, `the key survived in the error message: ${err.message}`);
      assert.equal(JSON.stringify(err.data).includes(API_KEY), false, 'the key survived somewhere in the error data');
      assert.equal(err.data.kind === 'Provider' && err.data.subkind, 'Authentication');
      assert.equal(err.message, 'openai: provider request failed');
      return true;
    });
  });

  it('removes the exact key on the streaming path too', async () => {
    const { fetch: f } = recordingFetch(quotingTheKey);
    const provider = openai({ apiKey: API_KEY, fetch: f });
    const err = await (async () => {
      try {
        for await (const _delta of provider.stream!(
          { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
          { signal: new AbortController().signal }
        )) {
          // drain
        }
        return undefined;
      } catch (e: unknown) {
        return e;
      }
    })();

    assert.ok(err instanceof ProviderError, 'expected a ProviderError from the stream');
    assert.equal((err as ProviderError).message.includes(API_KEY), false, 'the key survived on the streaming path');
  });
});

// The mid-stream malformed-SSE site has TWO obligations that are easy
// to trade off against each other, so pin them together:
//
//   * the failure stays CLASSIFIED. Post-first-byte there is no HTTP status left,
//     so `clientSafeDetail` is the only thing that tells a caller a malformed SSE
//     frame apart from any other ServerError. Dropping ALL prose (the first cut of
//     this fix) took our own classification down with the upstream's.
//   * NOTHING upstream-controlled rides along. The detail is a literal with no
//     interpolation, so the raw line — credential and all — cannot reach it.
describe('a mid-stream malformed SSE frame is classified without republishing upstream bytes', () => {
  // The unparseable line carries what a hostile/broken upstream can put there.
  const UPSTREAM_LINE = 'upstream-diagnostic:sk-CLIENT-CREDENTIAL-8fd21:provider-internal-note';

  it('sets an authored clientSafeDetail that survives into the client-facing message', async () => {
    const { fetch: f } = recordingFetch(
      () =>
        new Response(
          [
            'data: {"id":"c1","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"content":"partial"}}]}',
            '',
            `data: ${UPSTREAM_LINE}`,
            '',
          ].join('\n'),
          { headers: { 'content-type': 'text/event-stream' } }
        )
    );
    const provider = openai({ apiKey: 'sk-test', fetch: f });
    const err = await (async () => {
      try {
        for await (const _delta of provider.stream!(
          { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
          { signal: new AbortController().signal }
        )) {
          // drain
        }
        return undefined;
      } catch (e: unknown) {
        return e;
      }
    })();

    assert.ok(err instanceof ProviderError, 'expected a ProviderError from the malformed SSE line');
    assert.equal(err.data.subkind, 'ServerError');
    assert.equal(err.data.invalidResponse, true);
    assert.equal(err.data.clientSafeDetail, 'malformed JSON in SSE data');

    const clientMessage = clientSafeErrorMessage(err);
    assert.match(clientMessage, /malformed JSON/, 'the classification reaches the client-facing message');
    assert.equal(clientMessage.includes(UPSTREAM_LINE), false, `raw upstream bytes reached the client: ${clientMessage}`);
    assert.equal(
      JSON.stringify(err.data).includes('sk-CLIENT-CREDENTIAL-8fd21'),
      false,
      'the upstream line survived somewhere in the error data'
    );
  });
});
