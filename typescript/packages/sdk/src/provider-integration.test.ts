import { anthropic } from '@tokedex/anthropic';
import { decodeRequest as decodeAnthropicRequest } from '@tokedex/codecs/anthropic';
import { decodeChatSdkRequest, encodeReplayableChatSdkResponse, encodeReplayableChatSdkStream } from '@tokedex/codecs/openai-chat';
import { decodeRequest as decodeResponsesRequest } from '@tokedex/codecs/responses';
import { createRouter, respond, streamResponse, type ResponseCallOptions, type ResponseStreamOptions, type TokedexRouter } from '@tokedex/core';
import {
  FidelityError,
  createInvocationSecretRegistry,
  isCandidateModelStreamEvent,
  type CanonicalResponse,
  type CanonicalResponseRequest,
  type CanonicalStreamEvent,
} from '@tokedex/core/ir';
import { google } from '@tokedex/google';
import { promptCacheAffinity } from '@tokedex/core/provider-utils';
import { openai } from '@tokedex/openai';
import { openAiCompatible } from '@tokedex/openai-compatible';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { reviewedMessagesWire } from '../../codecs/src/anthropic/messages-wire.fixtures.js';
import { type ChatDelta, type ChatRequest, type ChatResponse } from './index.js';

interface CapturedRequest {
  readonly url: string;
  readonly body: Record<string, unknown>;
  readonly headers: Headers;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function sseResponse(frames: readonly { readonly event?: string; readonly data: unknown }[]): Response {
  const text = frames.map((frame) => `${frame.event !== undefined ? `event: ${frame.event}\n` : ''}data: ${typeof frame.data === 'string' ? frame.data : JSON.stringify(frame.data)}\n\n`).join('');
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function captureFetch(responder: (request: CapturedRequest) => Response): { readonly requests: CapturedRequest[]; readonly fetch: typeof fetch } {
  const requests: CapturedRequest[] = [];
  const fake: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    const request = { url, body, headers: new Headers(init?.headers) };
    requests.push(request);
    return responder(request);
  };
  return { requests, fetch: fake };
}

// One canonical response per call, the public events of its stream, and the
// SDK Chat projection of either, as the compiled Router serves it.
async function createResponse(router: TokedexRouter, request: CanonicalResponseRequest, options?: ResponseCallOptions): Promise<CanonicalResponse> {
  const { responses } = await respond(router, request, options);
  assert.equal(responses.length, 1);
  return responses[0]!;
}

async function* streamResponseEvents(router: TokedexRouter, request: CanonicalResponseRequest, options?: ResponseStreamOptions): AsyncGenerator<CanonicalStreamEvent, void, void> {
  for await (const wrapped of streamResponse(router, { ...request, stream: true }, options)) {
    assert.ok(isCandidateModelStreamEvent(wrapped));
    yield wrapped.event;
  }
}

async function createChat(router: TokedexRouter, request: ChatRequest, options?: ResponseCallOptions): Promise<ChatResponse> {
  return encodeReplayableChatSdkResponse(await respond(router, decodeChatSdkRequest(request), options));
}

function streamChat(router: TokedexRouter, request: ChatRequest, options?: ResponseStreamOptions): AsyncIterable<ChatDelta> {
  return encodeReplayableChatSdkStream(streamResponse(router, decodeChatSdkRequest({ ...request, stream: true }), options));
}

describe('SDK -> real provider adapters -> canonical IR integration', () => {
  function copilotMessagesRequest() {
    return decodeChatSdkRequest(decodeAnthropicRequest({
      model: 'fixture/openai-fast',
      max_tokens: 8192,
      stream: true,
      messages: [{ role: 'user', content: 'Inspect the repository.' }],
      thinking: { type: 'enabled', budget_tokens: 1024, display: 'summarized' },
      tools: Array.from({ length: 17 }, (_value, index) => ({
        name: `copilot_tool_${index}`,
        description: `Copilot tool ${index}`,
        input_schema: { type: 'object', properties: {} },
      })),
    }).request);
  }

  it('filters Anthropic manual thinking controls from OpenAI Responses before sync or stream transport', async () => {
    const transport = captureFetch(() => { throw new Error('OpenAI transport must not open'); });
    const router = createRouter({ routes: [{
      provider: openai({ apiKey: 'openai-key', baseUrl: 'https://openai.test', fetch: transport.fetch }),
      model: 'gpt-5-mini-2025-08-07',
    }] });
    const secrets = createInvocationSecretRegistry(() => 'unused');
    const request = copilotMessagesRequest();
    const rejected = (error: unknown): boolean => {
      assert.ok(error instanceof FidelityError);
      assert.deepEqual(error.issues.map((issue) => issue.path), [
        '$.reasoning.budgetTokens',
        '$.reasoning.display',
        '$.reasoning.mode',
      ]);
      return true;
    };

    await assert.rejects(() => createResponse(router, request, { secrets, fidelity: 'strict' }), rejected);
    await assert.rejects(async () => {
      for await (const _event of streamResponseEvents(router, request, { secrets, fidelity: 'strict' })) {
        // The request must fail fidelity analysis before a provider event exists.
      }
    }, rejected);
    assert.equal(transport.requests.length, 0);
    secrets.dispose();
  });


  it('reroutes the exact Copilot manual-thinking stream before commitment and preserves display', async () => {
    const openAiTransport = captureFetch(() => { throw new Error('OpenAI transport must not open'); });
    const anthropicTransport = captureFetch(() => sseResponse([
      { event: 'message_start', data: { type: 'message_start', message: { id: 'msg_copilot_stream', type: 'message', role: 'assistant', model: 'claude-haiku', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
      { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } } },
      { event: 'message_stop', data: { type: 'message_stop' } },
    ]));
    const router = createRouter({ routes: [
      { provider: openai({ apiKey: 'openai-key', baseUrl: 'https://openai.test', fetch: openAiTransport.fetch }), model: 'gpt-5-mini-2025-08-07' },
      { provider: anthropic({ apiKey: 'anthropic-key', baseUrl: 'https://anthropic.test', fetch: anthropicTransport.fetch, maxOutputTokens: 128_000 }), model: 'claude-haiku' },
    ] });
    const secrets = createInvocationSecretRegistry(() => 'unused');
    const events = [];

    for await (const event of streamResponseEvents(router, copilotMessagesRequest(), { secrets })) events.push(event);

    assert.equal(events.at(-1)?.type, 'response.completed');
    assert.equal(openAiTransport.requests.length, 0);
    assert.equal(anthropicTransport.requests.length, 1);
    assert.deepEqual(anthropicTransport.requests[0]?.body['thinking'], { type: 'enabled', budget_tokens: 1024, display: 'summarized' });
    secrets.dispose();
  });

  it('rejects unsigned Anthropic Messages tool replay before Google dispatch under strict fidelity', async () => {
    const transport = captureFetch(() => { throw new Error('Google transport must not open'); });
    const router = createRouter({ routes: [{
      provider: google({ apiKey: 'google-key', baseUrl: 'https://google.test', fetch: transport.fetch }),
      model: 'gemini-test',
    }] });
    const decoded = decodeChatSdkRequest(decodeAnthropicRequest({
      model: 'fixture/google',
      messages: [
        { role: 'user', content: 'call lookup' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'lookup', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'done' }] },
      ],
    }).request);
    const secrets = createInvocationSecretRegistry(() => 'unused');
    {
      const options = { secrets, fidelity: 'strict' as const };
      const assertReplayIssue = (error: unknown): boolean => {
        assert.ok(error instanceof FidelityError);
        assert.deepEqual(error.issues, [{
          code: 'provider.fidelity.google.thought_signature_replay',
          path: '$.input[1].providerState',
          relatedPaths: ['$.input[1].assistantMessageId', '$.input[1].id'],
          feature: 'Google thought-signature replay',
          fidelity: 'unsupported',
          reason: 'Google requires the original thoughtSignature on replayed model output',
        }]);
        return true;
      };
      await assert.rejects(() => createResponse(router, decoded, options), assertReplayIssue);
      await assert.rejects(async () => {
        for await (const _event of streamResponseEvents(router, decoded, options)) {
          // Fidelity must reject before a Google stream is opened.
        }
      }, assertReplayIssue);
    }
    assert.equal(transport.requests.length, 0);
    secrets.dispose();
  });

  it('substitutes the documented Google placeholder for an unsigned Messages tool replay under best effort', async () => {
    const transport = captureFetch(() => jsonResponse({
      responseId: 'google-placeholder', modelVersion: 'gemini-test',
      candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    }));
    const router = createRouter({ routes: [{
      provider: google({ apiKey: 'google-key', baseUrl: 'https://google.test', fetch: transport.fetch }),
      model: 'gemini-test',
    }] });
    const decoded = decodeChatSdkRequest(decodeAnthropicRequest({
      model: 'fixture/google',
      messages: [
        { role: 'user', content: 'call lookup' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'lookup', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'done' }] },
      ],
    }).request);
    const secrets = createInvocationSecretRegistry(() => 'unused');
    const result = await createResponse(router, decoded, { secrets, fidelity: 'best_effort' });
    assert.equal(result.status, 'completed');
    assert.equal(transport.requests.length, 1);
    const replayed = (transport.requests[0]?.body['contents'] as readonly { readonly parts: readonly Record<string, unknown>[] }[])[1];
    assert.equal(replayed?.parts[0]?.thoughtSignature, btoa('skip_thought_signature_validator'));
    secrets.dispose();
  });


  it('preserves OpenAI Responses event framing through streamResponse', async () => {
    const native = { id: 'resp_native', model: 'gpt-test', created_at: 1, status: 'in_progress', output: [] };
    const terminal = { ...native, status: 'completed', output: [{ type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'hi', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    const transport = captureFetch(() => sseResponse([
      { data: { type: 'response.created', sequence_number: 0, response: native } },
      { data: { type: 'response.output_item.added', sequence_number: 1, response_id: 'resp_native', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } } },
      { data: { type: 'response.content_part.added', sequence_number: 2, response_id: 'resp_native', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } } },
      { data: { type: 'response.output_text.delta', sequence_number: 3, response_id: 'resp_native', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'hi', logprobs: [] } },
      { data: { type: 'response.completed', sequence_number: 4, response: terminal } },
      { data: '[DONE]' },
    ]));
    const router = createRouter({ routes: [{ provider: openai({ apiKey: 'key', baseUrl: 'https://openai.test', fetch: transport.fetch }), model: 'gpt-test' }] });
    const events = [];
    for await (const event of streamResponseEvents(router, { model: 'gpt-test', input: 'hi' })) events.push(event);
    assert.deepEqual(events.map((event) => event.type), ['response.created', 'response.output_item.added', 'response.content_part.added', 'response.output_text.delta', 'response.completed']);
    assert.equal(transport.requests[0]?.body['stream'], true);
  });

  it('dispatches SDK Chat prompt-cache options through the canonical OpenAI lane for sync and stream', async () => {
    const completed = {
      id: 'resp_prompt_cache', model: 'gpt-test', created_at: 1, status: 'completed',
      output: [{ type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    };
    const transport = captureFetch((request) => request.body['stream'] === true
      ? sseResponse([
          { data: { type: 'response.completed', sequence_number: 0, response: completed } },
          { data: '[DONE]' },
        ])
      : jsonResponse(completed));
    const router = createRouter({ routes: [{
      provider: openai({ apiKey: 'key', baseUrl: 'https://openai.test', fetch: transport.fetch }),
      model: 'gpt-test',
    }] });
    const input = {
      model: 'gpt-test', messages: [{ role: 'user' as const, content: 'hello' }],
      providerOptions: { openai: {
        prompt_cache_key: 'copilot-session',
        prompt_cache_retention: '24h',
        prompt_cache_options: { mode: 'explicit', ttl: '30m' },
      } },
    };

    assert.equal((await createChat(router, input, { promptCacheScope: 'fixture-owner' })).text, 'ok');
    const deltas = [];
    for await (const delta of streamChat(router, input, { promptCacheScope: 'fixture-owner' })) deltas.push(delta);
    assert.equal(deltas.at(-1)?.finishReason, 'stop');
    assert.equal(transport.requests.length, 2);
    for (const request of transport.requests) {
      assert.equal(request.body['prompt_cache_key'], await promptCacheAffinity('openai', 'gpt-test', 'fixture-owner', 'copilot-session'));
      assert.equal(request.body['prompt_cache_retention'], '24h');
      assert.deepEqual(request.body['prompt_cache_options'], { mode: 'explicit', ttl: '30m' });
      assert.equal('prompt_cache' in request.body, false);
      assert.equal('prompt_cache_mode' in request.body, false);
      assert.equal('prompt_cache_ttl' in request.body, false);
    }
  });

  // An unknown option addressed to this provider is refused before transport.
  it('keeps unknown SDK Chat provider options fail-closed for sync and stream', async () => {
    const transport = captureFetch(() => { throw new Error('unsupported options must not reach transport'); });
    const router = createRouter({ routes: [{
      provider: openai({ apiKey: 'key', baseUrl: 'https://openai.test', fetch: transport.fetch }),
      model: 'gpt-test',
    }] });
    const input = {
      model: 'gpt-test', messages: [{ role: 'user' as const, content: 'hello' }],
      providerOptions: { openai: { speculative_mode: true } },
    };
    const assertion = (error: unknown): boolean => {
      assert.ok(error instanceof FidelityError);
      assert.equal(error.issues.some((issue) => issue.path === '$.providerOptions.other'), true);
      return true;
    };

    await assert.rejects(createChat(router, input), assertion);
    await assert.rejects(async () => {
      for await (const _delta of streamChat(router, input)) { /* no-op */ }
    }, assertion);
    assert.equal(transport.requests.length, 0);
  });


  it('preserves explicit null structured-output strictness through Responses ingress and SDK Chat dispatch', async () => {
    const transport = captureFetch(() => jsonResponse({
      id: 'resp_structured', model: 'gpt-test', created_at: 1, status: 'completed',
      output: [{ type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: '{}', annotations: [] }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }));
    const router = createRouter({ routes: [{
      provider: openai({ apiKey: 'key', baseUrl: 'https://openai.test', fetch: transport.fetch }),
      model: 'gpt-test',
    }] });
    const decoded = decodeResponsesRequest({
      model: 'gpt-test', input: 'return JSON',
      text: { format: { type: 'json_schema', name: 'answer', schema: { type: 'object' }, strict: null } },
    });

    await createChat(router, decoded.request);
    assert.deepEqual(transport.requests[0]?.body['text'], { format: {
      type: 'json_schema', name: 'answer', schema: { type: 'object' }, strict: null,
    } });
  });


  it('maps Anthropic ordered blocks, signed thinking, and tool calls', async () => {
    const transport = captureFetch(() => jsonResponse({
      id: 'msg_native', type: 'message', model: 'claude-test', role: 'assistant',
      content: [{ type: 'thinking', thinking: 'why', signature: 'sig' }, { type: 'text', text: 'answer' }, { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } }],
      stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 1 },
    }));
    const provider = anthropic({ apiKey: 'anthropic-key', baseUrl: 'https://anthropic.test', fetch: transport.fetch, maxOutputTokens: 128_000 });
    const router = createRouter({ routes: [{ provider, model: 'claude-test' }] });
    const response = await createResponse(router, {
      model: 'claude-test', input: [{ type: 'message', role: 'user', content: 'question' }],
      reasoning: { budgetTokens: 512 }, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
      contextManagement: [{ type: 'clear_thinking_20251015', keep: 'all' }],
    });
    assert.equal(transport.requests[0]?.url, 'https://anthropic.test/v1/messages');
    assert.deepEqual(transport.requests[0]?.body['thinking'], { type: 'enabled', budget_tokens: 512 });
    assert.deepEqual(transport.requests[0]?.body['context_management'], { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] });
    assert.deepEqual(response.output.map((item) => item.type), ['reasoning', 'message', 'function_call']);
    const reasoning = response.output[0];
    assert.deepEqual(reasoning?.type === 'reasoning' ? reasoning.providerState : undefined, [{ type: 'anthropic.thinking', signature: 'sig' }]);

    const chat = await createChat(router, {
      model: 'claude-test', messages: [{ role: 'user', content: 'question' }],
    });
    assert.equal(chat.id, 'msg_native');
    assert.equal(chat.reasoning, 'why');
    assert.equal(chat.reasoningSignature, 'sig');
  });

  it('uses the built-in Anthropic profile to reject manual thinking plus forced tools before fetch', async () => {
    const transport = captureFetch(() => {
      throw new Error('transport must not open for a profile-rejected candidate');
    });
    const provider = anthropic({ apiKey: 'anthropic-key', baseUrl: 'https://anthropic.test', fetch: transport.fetch, maxOutputTokens: 128_000 });
    const router = createRouter({ routes: [{ provider, model: 'claude-test' }] });

    await assert.rejects(createResponse(router, {
      model: 'claude-test',
      input: 'question',
      reasoning: { mode: 'manual', budgetTokens: 512 },
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
      toolChoice: 'required',
    }), (error: unknown) => {
      assert.ok(error instanceof FidelityError);
      assert.equal(error.issues[0]?.code, 'provider.constraint.anthropic.manual_thinking_forced_tool_choice');
      return true;
    });
    assert.equal(transport.requests.length, 0);
  });



  it('fails closed for schema-less Copilot tools with stable diagnostics and zero provider calls', async () => {
    const transport = captureFetch(() => { throw new Error('No provider call is eligible'); });
    const router = createRouter({ routes: [{
      provider: anthropic({ apiKey: 'anthropic-key', baseUrl: 'https://anthropic.test', fetch: transport.fetch, maxOutputTokens: 128_000 }),
      model: 'claude-test',
    }] });
    const decoded = decodeResponsesRequest({
      model: 'public-group', input: 'inspect this project',
      tools: [
        { type: 'function', name: 'copilot_readProjectStructure' },
        { type: 'function', name: 'copilot_editFiles' },
      ],
    });
    const expected = [
      { code: 'provider.tool_schema.input_schema_required', path: '$.tools[0].parameters' },
      { code: 'provider.tool_schema.input_schema_required', path: '$.tools[1].parameters' },
    ];
    await assert.rejects(createChat(router, decoded.request), (error: unknown) => {
      assert.ok(error instanceof FidelityError);
      assert.deepEqual(error.issues.map(({ code, path }) => ({ code, path })), expected);
      return true;
    });
    await assert.rejects(async () => {
      for await (const _delta of streamChat(router, { ...decoded.request, stream: true })) { /* no-op */ }
    }, (error: unknown) => {
      assert.ok(error instanceof FidelityError);
      assert.deepEqual(error.issues.map(({ code, path }) => ({ code, path })), expected);
      return true;
    });
    assert.equal(transport.requests.length, 0);
  });

  it('preserves Anthropic adaptive-vs-manual thinking through protocol ingress and the SDK Chat projection', async () => {
    const transport = captureFetch(() => jsonResponse({
      id: 'msg_native', type: 'message', model: 'claude-test', role: 'assistant',
      content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 2, output_tokens: 1 },
    }));
    const provider = anthropic({
      apiKey: 'anthropic-key', baseUrl: 'https://anthropic.test', fetch: transport.fetch, maxOutputTokens: 128_000,
      messagesWire: reviewedMessagesWire('claude-sonnet-5'),
    });
    const router = createRouter({ routes: [{ provider, model: 'claude-test' }] });
    const wireBase = {
      model: 'claude-test', max_tokens: 1024,
      messages: [{ role: 'user', content: 'question' }],
      tools: [{ name: 'lookup', description: 'Lookup', input_schema: { type: 'object' } }],
      tool_choice: { type: 'tool', name: 'lookup' },
    };

    await createChat(router, decodeAnthropicRequest({
      ...wireBase,
      thinking: { type: 'adaptive' },
    }).request);
    assert.deepEqual(transport.requests[0]?.body['thinking'], { type: 'adaptive' });
    assert.deepEqual(transport.requests[0]?.body['tool_choice'], { type: 'tool', name: 'lookup' });

    await assert.rejects(createChat(router, decodeAnthropicRequest({
      ...wireBase,
      thinking: { type: 'enabled', budget_tokens: 512 },
    }).request), (error: unknown) => {
      assert.ok(error instanceof FidelityError);
      assert.equal(error.issues[0]?.code, 'provider.constraint.anthropic.manual_thinking_forced_tool_choice');
      return true;
    });
    assert.equal(transport.requests.length, 1, 'manual thinking must be filtered before a second provider call');
  });

  it('maps native Gemini interleaved parts, media, signatures, and every candidate', async () => {
    const transport = captureFetch(() => jsonResponse({
      responseId: 'gemini-native', modelVersion: 'gemini-test-v1',
      candidates: [{ index: 0, content: { role: 'model', parts: [
        { text: 'answer' }, { text: 'thought', thought: true, thoughtSignature: 'c2ln' },
        { functionCall: { id: 'call_1', name: 'lookup', args: { q: 'x' } }, thoughtSignature: 'Y2FsbA==' },
        { inlineData: { mimeType: 'image/png', data: 'aW1n' } },
      ] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, thoughtsTokenCount: 1, totalTokenCount: 6 },
    }));
    // The fixture model is not reviewed, so the client declares the media it sends.
    const provider = google({ apiKey: 'google-key', baseUrl: 'https://google.test/v1beta', fetch: transport.fetch, inputModalities: ['image', 'file', 'audio', 'video'] });
    const response = await createResponse(createRouter({ routes: [{ provider, model: 'gemini-test' }] }), {
      model: 'gemini-test', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look' }, { type: 'input_image', source: { type: 'base64', mediaType: 'image/png', data: 'aW1n' } }] }],
      reasoning: { budgetTokens: 256 }, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
    });
    assert.equal(transport.requests[0]?.url, 'https://google.test/v1beta/models/gemini-test:generateContent');
    const requestParts = ((transport.requests[0]?.body['contents'] as Array<{ parts: unknown[] }>)[0]?.parts);
    assert.equal(requestParts?.length, 2);
    assert.deepEqual(response.output.map((item) => item.type), ['message', 'reasoning', 'function_call', 'message']);
    assert.deepEqual(response.usage, {
      inputTokens: 2,
      outputTokens: 4,
      totalTokens: 6,
      outputTokensDetails: { reasoningTokens: 1, answerTokens: 3 },
    });
    const media = response.output[3];
    assert.equal(media?.type === 'message' && Array.isArray(media.content) ? media.content[0]?.type : undefined, 'output_media');
  });

  it('decodes Anthropic and Gemini streams into the same terminal item shape as sync', async () => {
    const anthropicTransport = captureFetch(() => sseResponse([
      { event: 'message_start', data: { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'why' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
      { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } } },
      { event: 'message_stop', data: { type: 'message_stop' } },
    ]));
    const anthropicRouter = createRouter({ routes: [{ provider: anthropic({ apiKey: 'key', baseUrl: 'https://anthropic.test', fetch: anthropicTransport.fetch, maxOutputTokens: 128_000 }), model: 'claude' }] });
    const anthropicEvents = [];
    for await (const event of streamResponseEvents(anthropicRouter, { model: 'claude', input: 'hi' })) anthropicEvents.push(event);
    assert.ok(anthropicEvents.some((event) => event.type === 'response.provider_replay_state.added'));
    assert.equal(anthropicEvents.at(-1)?.type, 'response.completed');
    const anthropicChatDeltas = [];
    for await (const delta of streamChat(anthropicRouter, { model: 'claude', messages: [{ role: 'user', content: 'hi' }] })) anthropicChatDeltas.push(delta);
    assert.ok(anthropicChatDeltas.some((delta) => delta.reasoning === 'why'));
    assert.ok(anthropicChatDeltas.some((delta) => delta.reasoningSignature === 'sig'));

    const googleTransport = captureFetch(() => sseResponse([
      { data: { responseId: 'g_1', modelVersion: 'gemini-v', candidates: [{ index: 0, content: { parts: [{ text: 'why', thought: true }] } }] } },
      { data: { responseId: 'g_1', modelVersion: 'gemini-v', candidates: [{ index: 0, content: { parts: [{ functionCall: { id: 'call_1', name: 'f', args: {} }, thoughtSignature: 'c2ln' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, thoughtsTokenCount: 1, totalTokenCount: 3 } } },
    ]));
    const googleRouter = createRouter({ routes: [{ provider: google({ apiKey: 'key', baseUrl: 'https://google.test', fetch: googleTransport.fetch }), model: 'gemini' }] });
    const googleEvents = [];
    for await (const event of streamResponseEvents(googleRouter, { model: 'gemini', input: 'hi' })) googleEvents.push(event);
    assert.ok(googleEvents.some((event) => event.type === 'response.reasoning_text.delta'));
    assert.ok(googleEvents.some((event) => event.type === 'response.function_call_arguments.delta'));
    assert.equal(googleEvents.at(-1)?.type, 'response.completed');
    const googleTerminal = googleEvents.at(-1);
    if (googleTerminal?.type === 'response.completed') {
      assert.deepEqual(googleTerminal.response.usage, {
        inputTokens: 1,
        outputTokens: 2,
        totalTokens: 3,
        outputTokensDetails: { reasoningTokens: 1, answerTokens: 1 },
      });
    }
  });


  it('preserves refusal termination through canonical Responses and legacy Chat projections', async () => {
    const refusal = 'I cannot help with that request.';
    const transport = captureFetch((request) => request.body['stream'] === true
      ? sseResponse([
        { data: { id: 'chatcmpl_refusal_stream', model: 'provider-model', created: 1, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] } },
        { data: { id: 'chatcmpl_refusal_stream', model: 'provider-model', created: 1, choices: [{ index: 0, delta: { refusal }, finish_reason: null }] } },
        { data: { id: 'chatcmpl_refusal_stream', model: 'provider-model', created: 1, choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }] } },
        { data: '[DONE]' },
      ])
      : jsonResponse({
        id: 'chatcmpl_refusal', model: 'provider-model', created: 1,
        choices: [{ index: 0, message: { role: 'assistant', content: null, refusal }, finish_reason: 'content_filter' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    const router = createRouter({ routes: [{ provider: openAiCompatible({ baseUrl: 'https://chat.test', apiKey: 'key', fetch: transport.fetch }), model: 'provider-model' }] });

    const canonical = await createResponse(router, { model: 'provider-model', input: 'unsafe request' });
    assert.equal(canonical.status, 'incomplete');
    assert.equal(canonical.termination?.reason, 'content_filter');

    const chat = await createChat(router, { model: 'provider-model', messages: [{ role: 'user', content: 'unsafe request' }] });
    assert.equal(chat.id, 'chatcmpl_refusal');
    assert.equal(chat.refusal, refusal);
    assert.equal(chat.finishReason, 'content_filter');

    const deltas = [];
    for await (const delta of streamChat(router, { model: 'provider-model', messages: [{ role: 'user', content: 'unsafe request' }] })) deltas.push(delta);
    assert.ok(deltas.some((delta) => delta.refusal === refusal));
    assert.equal(deltas.at(-1)?.finishReason, 'content_filter');

    const anthropicTransport = captureFetch(() => jsonResponse({
      id: 'msg_refusal', type: 'message', model: 'claude-test', role: 'assistant', content: [],
      stop_reason: 'refusal', stop_sequence: null,
      stop_details: { type: 'refusal', explanation: 'sensitive provider text' },
      usage: { input_tokens: 1, output_tokens: 0 },
    }));
    const anthropicRouter = createRouter({ routes: [{ provider: anthropic({ apiKey: 'key', baseUrl: 'https://anthropic.test', fetch: anthropicTransport.fetch, maxOutputTokens: 128_000 }), model: 'claude-test' }] });
    const anthropicCanonical = await createResponse(anthropicRouter, { model: 'claude-test', input: 'unsafe request' });
    assert.equal(anthropicCanonical.status, 'incomplete');
    assert.equal(anthropicCanonical.termination?.reason, 'content_filter');
    const anthropicChat = await createChat(anthropicRouter, { model: 'claude-test', messages: [{ role: 'user', content: 'unsafe request' }] });
    assert.equal(anthropicChat.text, '');
    assert.equal(anthropicChat.finishReason, 'content_filter');
  });
});
