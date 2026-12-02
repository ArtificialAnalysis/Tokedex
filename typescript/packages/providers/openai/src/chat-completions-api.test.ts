import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { createRouter, respond, streamResponse, type CanonicalRequestContext } from '@tokedex/core';
import { FidelityError, type CanonicalResponseRequest, type ModelStreamEvent } from '@tokedex/core/ir';
import { createCompiledOpenAiClient, openai } from './index.js';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';

// `api: 'chat_completions'` switches the canonical (IR) execution path to the
// Chat Completions API. Hosts that must keep their upstream wire on Chat
// Completions (the self-host gateway) use it; the default stays Responses.

interface MockCall {
  readonly url: string;
  readonly bodyJson: Record<string, unknown>;
}

function recordingFetch(handler: (call: MockCall) => Response): { fetch: typeof fetch; calls: MockCall[] } {
  const calls: MockCall[] = [];
  const f: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const bodyJson = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const call = { url, bodyJson };
    calls.push(call);
    return handler(call);
  };
  return { fetch: f, calls };
}

const CHAT_RESPONSE = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  created: 1,
  model: 'gpt-4o-mini',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hello' } }],
  usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
};

const REQUEST: CanonicalResponseRequest = { model: 'gpt-4o-mini', input: 'hi' };

const customRequest: CanonicalResponseRequest = {
  ...REQUEST,
  tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }, { type: 'custom', name: 'edit', description: 'Edit text' }],
  toolChoice: { type: 'custom', name: 'edit' },
};
const rawInput = '*** patch\n"quoted" \\ café ✓\t';
function customContext(admitted = true): CanonicalRequestContext {
  return { signal: new AbortController().signal, fidelity: {
    policy: 'best_effort', providerProfileId: 'openai:chat_completions', fidelity: admitted ? 'lossy_transform' : 'native',
    degradations: admitted ? [{ code: 'provider.degradation.openai.custom_tool_as_string_function', feature: 'custom tool', path: '$.tools[1]', action: 'approximate', source: 'custom tool', reason: 'Reviewed string carrier' }] : [],
  } };
}
const customReply = {
  ...CHAT_RESPONSE,
  choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [
    { id: 'call_function', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } },
    { id: 'call_custom', type: 'function', function: { name: 'edit', arguments: JSON.stringify({ input: rawInput }) } },
  ] } }],
};

describe('compiled direct Chat request-local custom carrier', () => {


  it('refuses declaration and history name collisions before credentials or fetch', async () => {
    let keys = 0;
    const m = recordingFetch(() => Response.json(customReply));
    const provider = createCompiledOpenAiClient({ api: 'chat_completions', authorize: staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => { keys++; return 'synthetic-key'; }), fetch: m.fetch }, () => {});
    const history = [
      { type: 'custom_tool_call', assistantMessageId: 'assistant', callIdSource: 'provider', callId: 'custom', name: 'edit', input: 'text' },
      { type: 'function_call', assistantMessageId: 'assistant', callIdSource: 'provider', callId: 'function', name: 'edit', arguments: '{}' },
    ] as const;
    for (const request of [
      { ...customRequest, tools: [...customRequest.tools!, { type: 'function' as const, name: 'edit', parameters: {} }] },
      { ...REQUEST, input: history },
      { ...REQUEST, tools: [{ type: 'function' as const, name: 'edit', parameters: {} }], input: [history[0]] },
    ]) {
      assert.equal(provider.analyzeRequest!(request, 'best_effort').fidelity, 'unsupported');
      await assert.rejects(provider.invoke!(request, customContext()), FidelityError);
      await assert.rejects(async () => { for await (const _event of provider.streamEvents!(request, customContext())) { /* refused before transport */ } }, FidelityError);
    }
    assert.equal(keys, 0);
    assert.equal(m.calls.length, 0);
  });

  it('rejects malformed custom string wrappers in buffered and streamed provider replies', async () => {
    for (const argumentsJson of ['not json', '[]', '{"input":4}', '{"input":"ok","extra":true}']) {
      const call = { id: 'call_custom', type: 'function', function: { name: 'edit', arguments: argumentsJson } };
      const m = recordingFetch(({ bodyJson }) => bodyJson.stream === true ? sse([
        JSON.stringify({ ...CHAT_RESPONSE, choices: [{ index: 0, finish_reason: 'tool_calls', delta: { tool_calls: [{ ...call, index: 0 }] } }] }), '[DONE]',
      ]) : Response.json({ ...CHAT_RESPONSE, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [call] } }] }));
      const provider = createCompiledOpenAiClient({ api: 'chat_completions', authorize: staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => 'synthetic-key'), fetch: m.fetch }, () => {});
      await assert.rejects(provider.invoke!(customRequest, customContext()), /malformed|invalid|custom tool/iu);
      await assert.rejects(async () => { for await (const _event of provider.streamEvents!(customRequest, customContext())) { /* decoder must reject */ } }, /malformed|invalid|custom tool/iu);
    }
  });
});

function sse(lines: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(`data: ${line}\n\n`));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

describe('openai({ api: "chat_completions" })', () => {


  it('streams Chat Completions chunks through the canonical stream decoder', async () => {
    const m = recordingFetch(() =>
      sse([
        JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-mini', choices: [{ index: 0, delta: { role: 'assistant', content: 'hel' }, finish_reason: null }] }),
        JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-mini', choices: [{ index: 0, delta: { content: 'lo' }, finish_reason: 'stop' }] }),
        JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-mini', choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }),
        '[DONE]',
      ])
    );
    const router = createRouter({ routes: [{ provider: openai({ apiKey: 'k', fetch: m.fetch, api: 'chat_completions' }), model: 'gpt-4o-mini' }] });
    const events: ModelStreamEvent[] = [];
    for await (const event of streamResponse(router, REQUEST)) events.push(event);
    assert.equal(m.calls[0]?.url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(m.calls[0]?.bodyJson['stream'], true);
    assert.deepEqual(m.calls[0]?.bodyJson['stream_options'], { include_usage: true });
    const types = events.map((e) => e.event.type);
    assert.ok(types.includes('response.output_text.delta'), `expected text deltas, got ${types.join(',')}`);
    assert.equal(types.at(-1), 'response.completed');
    const terminal = events.at(-1)?.event;
    assert.ok(terminal !== undefined && terminal.type === 'response.completed');
    assert.equal(terminal.response.usage?.totalTokens, 6);
  });
});

describe('openai({ api: "chat_completions" }) image detail', () => {
  // The model is not reviewed, so each client declares the input kinds it sends.
  it('sends every image detail, original included, buffered and streamed under strict fidelity', async () => {
    for (const detail of ['auto', 'low', 'high', 'original'] as const) {
      const request: CanonicalResponseRequest = { model: 'gpt-4o-mini', input: [{ type: 'message', role: 'user', content: [
        { type: 'input_image', source: { type: 'base64', mediaType: 'image/png', data: 'iVBORw0KGgo=' }, detail },
      ] }] };
      const provider = openai({ apiKey: 'k', api: 'chat_completions', inputModalities: ['image', 'file'], fetch: recordingFetch(() => new Response()).fetch });
      assert.equal(provider.analyzeRequest!(request, 'strict').fidelity, 'native', detail);
      const buffered = recordingFetch(() => new Response(JSON.stringify(CHAT_RESPONSE), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      await respond(createRouter({ routes: [{ provider: openai({ apiKey: 'k', fetch: buffered.fetch, api: 'chat_completions', inputModalities: ['image'] }), model: 'gpt-4o-mini' }] }), request);
      const streamed = recordingFetch(() => sse([
        JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-mini', choices: [{ index: 0, delta: { role: 'assistant', content: 'red' }, finish_reason: 'stop' }] }),
        '[DONE]',
      ]));
      for await (const _event of streamResponse(createRouter({ routes: [{ provider: openai({ apiKey: 'k', fetch: streamed.fetch, api: 'chat_completions', inputModalities: ['image'] }), model: 'gpt-4o-mini' }] }), request)) { /* drain */ }
      for (const call of [buffered.calls[0], streamed.calls[0]]) {
        assert.deepEqual(call?.bodyJson['messages'], [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=', detail } }] }], detail);
      }
    }
  });
});

describe('openai() Chat Completions document URLs', () => {
  const urlRequest: CanonicalResponseRequest = { model: 'gpt-4o-mini', input: [{ type: 'message', role: 'user', content: [
    { type: 'input_text', text: 'Summarize.' },
    { type: 'input_file', filename: 'paper.pdf', source: { type: 'url', url: 'https://example.com/paper' } },
  ] }] };

  it('refuses a document URL it has no fetcher for, and sends the fetched PDF inline when it has one', async () => {
    const bare = openai({ apiKey: 'k', api: 'chat_completions', inputModalities: ['image', 'file'], fetch: recordingFetch(() => new Response()).fetch });
    assert.equal(bare.analyzeRequest!(urlRequest, 'strict').fidelity, 'unsupported');
    const fetched: string[] = [];
    const fetchDocument: typeof fetch = async (input) => { fetched.push(String(input)); return new Response('%PDF-1.4 fetched'); };
    const buffered = recordingFetch(() => new Response(JSON.stringify(CHAT_RESPONSE), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const client = openai({ apiKey: 'k', api: 'chat_completions', inputModalities: ['image', 'file'], fetch: buffered.fetch, fetchDocument });
    assert.equal(client.analyzeRequest!(urlRequest, 'strict').fidelity, 'native');
    await respond(createRouter({ routes: [{ provider: client, model: 'gpt-4o-mini' }] }), urlRequest);
    const streamed = recordingFetch(() => sse([
      JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-mini', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }),
      '[DONE]',
    ]));
    for await (const _event of streamResponse(createRouter({ routes: [{ provider: openai({ apiKey: 'k', api: 'chat_completions', inputModalities: ['image', 'file'], fetch: streamed.fetch, fetchDocument }), model: 'gpt-4o-mini' }] }), urlRequest)) { /* drain */ }
    assert.deepEqual(fetched, ['https://example.com/paper', 'https://example.com/paper']);
    for (const call of [buffered.calls[0], streamed.calls[0]]) {
      const content = (call?.bodyJson['messages'] as { content: unknown[] }[])[0]!.content;
      assert.deepEqual(content[1], { type: 'file', file: { filename: 'paper.pdf', file_data: `data:application/pdf;base64,${btoa('%PDF-1.4 fetched')}` } });
    }
  });
});

describe('Chat profile id', () => {
  it("is OpenAI's own for OpenAI, and the OpenAI-compatible Chat id for any other provider on this client", () => {
    const client = (providerId?: string) => createCompiledOpenAiClient({
      api: 'chat_completions', ...(providerId === undefined ? {} : { providerId }),
      authorize: staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => 'synthetic-key'),
    }, () => {});
    assert.equal(client().profile!.id, 'openai:chat_completions');
    // Bedrock Runtime's Chat reports what Mantle's does in every SDK.
    assert.equal(client('amazon-bedrock').profile!.id, 'amazon-bedrock:openai-chat');
  });
});
