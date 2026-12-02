import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { chat, createRouter, stream } from '@tokedex/core';
import { lmStudio, ollama } from './index.js';

// In-process fetch mocks — mirror the openai package's test style.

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
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const passed = init.headers;
  if (passed !== undefined) {
    if (passed instanceof Headers) {
      passed.forEach((v, k) => {
        headers[k] = v;
      });
    } else if (Array.isArray(passed)) {
      for (const [k, v] of passed) headers[k] = v;
    } else {
      for (const [k, v] of Object.entries(passed)) headers[k] = v;
    }
  }
  return new Response(JSON.stringify(body), { status: init.status ?? 200, headers });
}

function sseResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}


const VANILLA_RESPONSE = {
  id: 'chatcmpl-local-vanilla',
  object: 'chat.completion',
  model: 'qwen2.5-coder-7b-instruct',
  choices: [
    {
      index: 0,
      finish_reason: 'stop',
      message: { role: 'assistant', content: 'hello' },
    },
  ],
  usage: { prompt_tokens: 6, completion_tokens: 1, total_tokens: 7 },
};

describe('lmStudio() factory', () => {
  it('defaults to http://127.0.0.1:1234/v1/chat/completions', async () => {
    const { fetch: f, calls } = recordingFetch(() => jsonResponse(VANILLA_RESPONSE));
    const router = createRouter({
      routes: [{ provider: lmStudio({ fetch: f }), model: 'qwen2.5-coder-7b-instruct' }],
    });
    const response = await chat(router, 'Hi');
    assert.equal(response.provider, 'lm-studio');
    assert.equal(response.text, 'hello');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, 'http://127.0.0.1:1234/v1/chat/completions');
  });

  it('does NOT send an Authorization header by default', async () => {
    const { fetch: f, calls } = recordingFetch(() => jsonResponse(VANILLA_RESPONSE));
    const router = createRouter({
      routes: [{ provider: lmStudio({ fetch: f }), model: 'qwen2.5-coder-7b-instruct' }],
    });
    await chat(router, 'Hi');
    const headers = calls[0]?.init?.headers;
    assert.ok(headers !== undefined && !(headers instanceof Headers) && !Array.isArray(headers));
    const h = headers as Record<string, string>;
    assert.equal(h.Authorization, undefined);
    assert.equal(h['Content-Type'], 'application/json');
  });

  it('sends an Authorization header when apiKey is provided', async () => {
    const { fetch: f, calls } = recordingFetch(() => jsonResponse(VANILLA_RESPONSE));
    const router = createRouter({
      routes: [{ provider: lmStudio({ fetch: f, apiKey: 'proxy-token' }), model: 'qwen2.5-coder-7b-instruct' }],
    });
    await chat(router, 'Hi');
    const h = calls[0]?.init?.headers as Record<string, string>;
    assert.equal(h.Authorization, 'Bearer proxy-token');
  });


});

describe('ollama() factory', () => {
  it('defaults to http://localhost:11434/v1/chat/completions', async () => {
    const { fetch: f, calls } = recordingFetch(() => jsonResponse(VANILLA_RESPONSE));
    const router = createRouter({
      routes: [{ provider: ollama({ fetch: f }), model: 'llama3.2' }],
    });
    const response = await chat(router, 'Hi');
    assert.equal(response.provider, 'ollama');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, 'http://localhost:11434/v1/chat/completions');
  });



  it('tolerates an SSE stream that closes without [DONE] (Ollama quirk)', async () => {
    // Ollama's compat mode has been observed to close the stream cleanly
    // after the final content+finish_reason chunk without emitting the
    // [DONE] terminator. The client treats this as natural end-of-stream
    // rather than a transport failure. (See openai-compatible.ts note.)
    const sseBody = [
      'data: {"id":"oc2","object":"chat.completion.chunk","model":"llama3.2","choices":[{"index":0,"delta":{"role":"assistant"}}]}',
      '',
      'data: {"id":"oc2","object":"chat.completion.chunk","model":"llama3.2","choices":[{"index":0,"delta":{"content":"done"}}]}',
      '',
      'data: {"id":"oc2","object":"chat.completion.chunk","model":"llama3.2","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      '',
      '',
      // no `data: [DONE]`
    ].join('\n');
    const { fetch: f } = recordingFetch(() => sseResponse(sseBody));
    const router = createRouter({
      routes: [{ provider: ollama({ fetch: f }), model: 'llama3.2' }],
    });
    let text = '';
    let threw = false;
    try {
      for await (const d of stream(router, 'Hi')) {
        if (typeof d.text === 'string') text += d.text;
      }
    } catch {
      threw = true;
    }
    assert.equal(threw, false, 'missing [DONE] must not throw for local-LLM hosts');
    assert.equal(text, 'done');
  });
});
