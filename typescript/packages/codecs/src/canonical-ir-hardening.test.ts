import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  accumulateCanonicalStream,
  FidelityError,
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponse,
  type CanonicalResponseRequest,
  type ModelStreamEvent,
  type ProviderIngressContext,
  type ProviderProfile,
} from '@tokedex/core/ir';
import { createOpenAiChatStreamDecoder } from './openai-chat/provider/stream-decoder.js';
import { decodeOpenAiChatResponse } from './openai-chat/provider/decode-response.js';
import { decodeResponsesEvent } from './responses/provider/decode-event.js';
import { decodeResponsesResponse } from './responses/provider/decode-response.js';
import { analyzeResponsesRequest } from './responses/provider/analyze-request.js';
import {
  encodeCompiledResponsesRequest as encodeCompiledResponsesRequestCanonical,
  encodeResponsesRequest as encodeResponsesRequestCanonical,
} from './responses/provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from './responses/provider/profile.js';
import { createAnthropicStreamDecoder } from './anthropic/provider/stream-decoder.js';
import { decodeAnthropicResponse } from './anthropic/provider/decode-response.js';
import { analyzeAnthropicRequest } from './anthropic/provider/analyze-request.js';
import { encodeAnthropicRequest as encodeAnthropicRequestCanonical } from './anthropic/provider/encode-request.js';
import { ANTHROPIC_MESSAGES_PROFILE } from './anthropic/provider/profile.js';
import { createGeminiStreamDecoder } from './google/provider/stream-decoder.js';
import { decodeGeminiResponse } from './google/provider/decode-response.js';

const encodeResponsesRequest = (request: Parameters<typeof encodeResponsesRequestCanonical>[0]) =>
  encodeResponsesRequestCanonical(request, providerEgressContext(OPENAI_RESPONSES_PROFILE, 'https://provider.test/v1/responses', undefined, fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport())));
const compiledCachePolicy = {
  mode: 'explicit' as const,
  ttl: '30m' as const,
  placements: ['message.input_text', 'message.input_image', 'function_call_output.input_text'] as const,
  maxBreakpoints: 4,
};
const encodeCompiledResponsesRequest = (request: Parameters<typeof encodeResponsesRequestCanonical>[0]) =>
  encodeCompiledResponsesRequestCanonical(
    request,
    providerEgressContext(OPENAI_RESPONSES_PROFILE, 'https://provider.test/v1/responses', undefined, fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport())),
    compiledCachePolicy,
  );
const encodeAnthropicRequest = (request: Parameters<typeof encodeAnthropicRequestCanonical>[0]) =>
  encodeAnthropicRequestCanonical(request, providerEgressContext(ANTHROPIC_MESSAGES_PROFILE, 'https://provider.test/v1/messages', undefined, fidelityDecision(ANTHROPIC_MESSAGES_PROFILE, fidelityReport()), 128_000));

function context(provider: string, dialect: ProviderProfile['dialect']): ProviderIngressContext {
  const usage = dialect === 'anthropic.messages'
    ? { inputTokens: 'cache_exclusive' as const, outputTokens: 'reasoning_inclusive' as const, streaming: 'cumulative' as const }
    : dialect === 'openai.chat_completions'
      ? { inputTokens: 'cache_inclusive' as const, outputTokens: 'infer_from_total' as const, streaming: 'cumulative' as const }
      : dialect === 'google.gemini'
        ? { inputTokens: 'cache_inclusive' as const, outputTokens: 'reasoning_exclusive' as const, streaming: 'cumulative' as const }
        : { inputTokens: 'cache_inclusive' as const, outputTokens: 'reasoning_inclusive' as const, streaming: 'cumulative' as const };
  const profile: ProviderProfile = { id: `${provider}:hardening`, provider, dialect, capabilities: {}, usage };
  const ids = new Map<string, string>();
  return {
    profile,
    publicResponseIdFor(coordinate) {
      const key = `${coordinate.inputIndex}:${coordinate.candidateIndex}`;
      const id = ids.get(key) ?? `resp_${key.replace(':', '_')}`;
      ids.set(key, id);
      return id;
    },
  };
}

function normalizeResponse(response: CanonicalResponse): unknown {
  const clone = structuredClone(response) as unknown as Record<string, unknown>;
  const { createdAt: _createdAt, completedAt: _completedAt, output, ...stable } = clone;
  const groups = new Map<string, string>();
  const normalizedOutput = (output as Array<Record<string, unknown>>).map((item) => {
    const { id: _id, ...copy } = item;
    const assistantMessageId = copy['assistantMessageId'];
    if (typeof assistantMessageId === 'string') {
      const normalized = groups.get(assistantMessageId) ?? `<assistant-message-${groups.size}>`;
      groups.set(assistantMessageId, normalized);
      copy['assistantMessageId'] = normalized;
    }
    if (copy['callIdSource'] === 'router') copy['callId'] = '<router-generated>';
    return copy;
  });
  return { ...stable, output: normalizedOutput };
}

function accumulated(events: readonly ModelStreamEvent[]): CanonicalResponse {
  const response = accumulateCanonicalStream(events)[0];
  assert.ok(response !== undefined);
  return response;
}

describe('canonical codec stream/sync parity', () => {
  it('OpenAI Chat accumulation equals synchronous decode for interleaved reasoning, text, tools, and usage', () => {
    const raw = {
      id: 'chatcmpl_parity', model: 'chat-model', created: 10,
      choices: [{
        index: 0,
        message: {
          role: 'assistant', reasoning_content: 'why', content: 'answer',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 2, completion_tokens: 4, total_tokens: 6 },
    };
    const sync = decodeOpenAiChatResponse(raw, context('compatible', 'openai.chat_completions')).responses[0];
    assert.ok(sync !== undefined);

    const decoder = createOpenAiChatStreamDecoder(context('compatible', 'openai.chat_completions'));
    const events = [
      ...decoder.decode({ id: 'chatcmpl_parity', model: 'chat-model', created: 10, choices: [{ index: 0, delta: { reasoning_content: 'why' }, finish_reason: null }] }),
      ...decoder.decode({ id: 'chatcmpl_parity', model: 'chat-model', created: 10, choices: [{ index: 0, delta: { content: 'answer' }, finish_reason: null }] }),
      ...decoder.decode({ id: 'chatcmpl_parity', model: 'chat-model', created: 10, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":' } }] }, finish_reason: null }] }),
      ...decoder.decode({ id: 'chatcmpl_parity', model: 'chat-model', created: 10, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }, finish_reason: 'tool_calls' }] }),
      ...decoder.decode({ id: 'chatcmpl_parity', model: 'chat-model', choices: [], usage: { prompt_tokens: 2, completion_tokens: 4, total_tokens: 6 } }),
      ...decoder.finish(),
    ];
    const argumentsDone = events.find((entry) => entry.event.type === 'response.function_call_arguments.done');

    assert.equal(argumentsDone?.event.type === 'response.function_call_arguments.done' ? argumentsDone.event.name : undefined, 'lookup');
    assert.deepEqual(normalizeResponse(accumulated(events)), normalizeResponse(sync));
  });

  it('allows an empty Chat tool type only on argument fragments of a known call', () => {
    const decoder = createOpenAiChatStreamDecoder(context('compatible', 'openai.chat_completions'));
    const chunk = (type: string, id = '', name = '', args = '}', finish: string | null = null) => ({
      id: 'chatcmpl_fragment', model: 'chat-model', created: 10,
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type, function: { name, arguments: args } }] }, finish_reason: finish }],
    });
    assert.throws(() => decoder.decode(chunk('')), /expected "function"/);
    const start = decoder.decode(chunk('function', 'call_1', 'lookup', '{'));
    assert.throws(() => decoder.decode(chunk('other')), /expected "function"/);
    assert.throws(() => decoder.decode(chunk('', 'call_2', 'write')), /expected "function"/);
    const events = [...start, ...decoder.decode(chunk('', '', '', '}', 'tool_calls')), ...decoder.finish()];
    const call = accumulated(events).output[0];
    assert.ok(call?.type === 'function_call');
    assert.deepEqual([call.callId, call.name, call.arguments], ['call_1', 'lookup', '{}']);
  });

  it('starts a new Chat stream call when a named delta brings a new id at an index in use, and keeps a renamed id on an unnamed one', () => {
    const chunk = (call: Record<string, unknown>, finish: string | null = null) => ({ id: 'chatcmpl_reuse', model: 'chat-model', created: 10, choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: finish }] });
    const calls = (deltas: Record<string, unknown>[]) => {
      const decoder = createOpenAiChatStreamDecoder(context('compatible', 'openai.chat_completions'));
      const events = [...deltas.flatMap((call, index) => decoder.decode(chunk(call, index === deltas.length - 1 ? 'tool_calls' : null))), ...decoder.finish()];
      return accumulated(events).output.map((item) => item.type === 'function_call' ? [item.callId, item.name, item.arguments] : [item.type]);
    };
    assert.deepEqual(calls([
      { index: 0, id: 'call_a', type: 'function', function: { name: 'write', arguments: '{"a":1}' } },
      { index: 0, id: 'call_b', type: 'function', function: { name: 'bash', arguments: '{"b":2}' } },
    ]), [['call_a', 'write', '{"a":1}'], ['call_b', 'bash', '{"b":2}']]);
    assert.deepEqual(calls([
      { index: 0, id: 'call_first', type: 'function', function: { name: 'f', arguments: '{' } },
      { index: 0, id: 'call_second', type: 'function', function: { arguments: '}' } },
    ]), [['call_second', 'f', '{}']]);
  });

  it('continues the latest Chat stream call with a fragment at an unused index that has neither id nor name', () => {
    const decoder = createOpenAiChatStreamDecoder(context('compatible', 'openai.chat_completions'));
    const chunk = (call: Record<string, unknown>, finish: string | null = null) => decoder.decode({ id: 'chatcmpl_index', model: 'chat-model', created: 10, choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: finish }] });
    const events = [
      ...chunk({ index: 0, id: 'call_a', type: 'function', function: { name: 'run', arguments: '{"command":' } }),
      ...chunk({ index: 1, function: { arguments: '"ls"}' } }, 'tool_calls'),
      ...decoder.finish(),
    ];
    assert.deepEqual(accumulated(events).output.map((item) => item.type === 'function_call' ? [item.callId, item.name, item.arguments] : [item.type]), [['call_a', 'run', '{"command":"ls"}']]);
  });

  it('keeps Chat stream text whole when each text delta carries an empty call list', () => {
    const decoder = createOpenAiChatStreamDecoder(context('compatible', 'openai.chat_completions'));
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) => decoder.decode({ id: 'chatcmpl_empty', model: 'chat-model', created: 10, choices: [{ index: 0, delta, finish_reason: finish }] });
    const events = [...chunk({ content: 'One ', tool_calls: [] }), ...chunk({ content: 'answer.', tool_calls: [] }), ...chunk({}, 'stop'), ...decoder.finish()];
    assert.deepEqual(accumulated(events).output.map((item) => item.type === 'message' ? item.content : item.type), [[{ type: 'output_text', text: 'One answer.', annotations: [] }]]);
  });

  it('refuses disagreeing Chat reasoning aliases only on the compiled OpenAI-compatible lane', () => {
    const message = { role: 'assistant', reasoning: 'Think first.', reasoning_content: 'Think twice.', content: 'answer' };
    const raw = { id: 'chatcmpl_fixture', model: 'chat-model', created: 10, choices: [{ index: 0, message, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } };
    const delta = { id: 'chatcmpl_fixture', model: 'chat-model', created: 10,
      choices: [{ index: 0, delta: { role: 'assistant', reasoning: 'Think first.', reasoning_content: 'Think twice.' }, finish_reason: null }] };
    const ctx = context('compatible', 'openai.chat_completions');
    // Native Chat (no host conventions) takes reasoning over the reasoning_content that disagrees with it.
    const native = decodeOpenAiChatResponse(raw, ctx).responses[0];
    assert.deepEqual(native?.output[0]?.type === 'reasoning' ? native.output[0].content[0]?.text : undefined, 'Think first.');
    const streamed = JSON.stringify(createOpenAiChatStreamDecoder(ctx).decode(delta));
    assert.ok(streamed.includes('Think first.') && !streamed.includes('Think twice.'));
    // The compiled OpenAI-compatible lane refuses the same pair.
    assert.throws(() => decodeOpenAiChatResponse(raw, ctx, { exactReasoningAliases: true }), /reasoning and reasoning_content disagree/u);
    assert.throws(() => createOpenAiChatStreamDecoder(ctx, { exactReasoningAliases: true }).decode(delta), /reasoning and reasoning_content disagree/u);
  });

  it('OpenAI Responses native terminal event equals synchronous decode', () => {
    const raw = {
      id: 'resp_parity', model: 'responses-model', created_at: 10, completed_at: 11, status: 'completed',
      output: [
        { type: 'reasoning', id: 'rs_1', status: 'completed', content: [{ type: 'reasoning_text', text: 'why' }], summary: [] },
        { type: 'message', id: 'msg_1', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'answer', annotations: [] }] },
        { type: 'function_call', id: 'fc_1', status: 'completed', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
      ],
      usage: { input_tokens: 2, output_tokens: 4, total_tokens: 6 },
    };
    const sync = decodeResponsesResponse(raw, context('openai', 'openai.responses')).responses[0];
    assert.ok(sync !== undefined);
    const events = decodeResponsesEvent(
      { type: 'response.completed', sequence_number: 0, response: raw },
      context('openai', 'openai.responses'),
    );

    assert.deepEqual(normalizeResponse(accumulated(events)), normalizeResponse(sync));
  });

  it('Anthropic accumulation equals synchronous decode for thinking, text, streamed tool JSON, and usage', () => {
    const raw = {
      id: 'msg_parity', type: 'message', model: 'claude-model', role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'why', signature: 'sig' },
        { type: 'text', text: 'answer' },
        { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } },
      ],
      stop_reason: 'tool_use', stop_sequence: null,
      usage: { input_tokens: 2, output_tokens: 4 },
    };
    const sync = decodeAnthropicResponse(raw, context('anthropic', 'anthropic.messages')).responses[0];
    assert.ok(sync !== undefined);

    const decoder = createAnthropicStreamDecoder(context('anthropic', 'anthropic.messages'));
    const frames: ReadonlyArray<readonly [string, unknown]> = [
      ['message_start', { type: 'message_start', message: { id: 'msg_parity', type: 'message', role: 'assistant', model: 'claude-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'why' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'answer' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 1 }],
      ['content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} } }],
      ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"q":' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"x"}' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 2 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 4 } }],
      ['message_stop', { type: 'message_stop' }],
    ];
    const events = frames.flatMap(([eventName, data]) => decoder.decode(eventName, data));
    const stream = accumulated(events);
    const call = stream.output.find((item) => item.type === 'function_call');
    const argumentsDone = events.find((entry) => entry.event.type === 'response.function_call_arguments.done');

    assert.equal(call?.type === 'function_call' ? call.arguments : undefined, '{"q":"x"}');
    assert.equal(argumentsDone?.event.type === 'response.function_call_arguments.done' ? argumentsDone.event.name : undefined, 'lookup');
    assert.doesNotThrow(() => JSON.parse(call?.type === 'function_call' ? call.arguments : ''));
    assert.deepEqual(normalizeResponse(stream), normalizeResponse(sync));
  });

  it('Gemini accumulation equals synchronous decode for adjacent text parts, reasoning, tools, and usage', () => {
    const raw = {
      responseId: 'gemini-parity', modelVersion: 'gemini-model',
      candidates: [{ index: 0, content: { role: 'model', parts: [
        { text: 'Hello ' },
        { text: 'world' },
        { text: 'why', thought: true, thoughtSignature: 'c2ln' },
        { functionCall: { id: 'call_1', name: 'lookup', args: { q: 'x' } }, thoughtSignature: 'Y2FsbA==' },
      ] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, thoughtsTokenCount: 1, totalTokenCount: 6 },
    };
    const sync = decodeGeminiResponse(raw, context('google', 'google.gemini')).responses[0];
    assert.ok(sync !== undefined);
    const decoder = createGeminiStreamDecoder(context('google', 'google.gemini'));
    const events = [...decoder.decode(raw), ...decoder.finish()];
    const argumentsDone = events.find((entry) => entry.event.type === 'response.function_call_arguments.done');

    assert.equal(argumentsDone?.event.type === 'response.function_call_arguments.done' ? argumentsDone.event.name : undefined, 'lookup');
    assert.deepEqual(normalizeResponse(accumulated(events)), normalizeResponse(sync));
  });
});

describe('canonical provider egress rejects silent fidelity loss', () => {
  it('OpenAI Responses preserves JSON Schema keywords inside function parameters', () => {
    const wire = encodeResponsesRequest({
      model: 'gpt-test',
      input: 'hello',
      tools: [{
        type: 'function',
        name: 'lookup',
        strict: true,
        parameters: {
          type: 'object',
          properties: { key: { type: 'string' } },
          required: ['key'],
          additionalProperties: false,
        },
      }],
    });
    const encodedTool = (wire['tools'] as Array<Record<string, unknown>>)[0];
    const parameters = encodedTool?.['parameters'] as Record<string, unknown>;

    assert.equal(parameters['additionalProperties'], false);
    assert.equal(parameters['additional_properties'], undefined);
  });


  it('encodes only the compiled explicit 30m Responses cache-breakpoint contract', () => {
    const request = {
      model: 'gpt-test',
      promptCache: { key: 'codex-session', mode: 'explicit', ttl: '30m' },
      input: [
        {
          type: 'message', role: 'developer', content: [
            { type: 'input_text', text: 'instructions', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' } },
          ],
        },
        {
          type: 'function_call_output', callId: 'call_1', output: [
            { type: 'input_text', text: 'result', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' } },
          ],
        },
      ],
    } as const;
    const wire = encodeCompiledResponsesRequest(request);
    assert.equal(wire['prompt_cache_key'], 'codex-session');
    assert.deepEqual(wire['prompt_cache_options'], { mode: 'explicit', ttl: '30m' });
    assert.deepEqual(wire['input'], [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'instructions', prompt_cache_breakpoint: { mode: 'explicit' } }] },
      { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: 'result', prompt_cache_breakpoint: { mode: 'explicit' } }] },
    ]);

    for (const malformed of [
      { ...request, promptCache: { mode: 'explicit', ttl: '5m' } },
      { ...request, promptCache: { ttl: '30m' } },
      { ...request, promptCache: { mode: 'explicit' } },
      { ...request, input: [{ type: 'custom_tool_call_output', callId: 'call_1', output: request.input[1].output }] },
      { ...request, extensions: { 'openai.responses': { prompt_cache_options: { mode: 'explicit', ttl: '30m' } } } },
      { ...request, input: [{ type: 'message', role: 'assistant', content: request.input[0].content }] },
      { ...request, tools: [{ type: 'function', name: 'lookup', extensions: { 'openai.responses': { prompt_cache_breakpoint: { mode: 'explicit' } } } }] },
      { ...request, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'bad', promptCacheBreakpoint: null }] }] },
      { ...request, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'bad', promptCacheBreakpoint: { type: 'wrong' } }] }] },
      { ...request, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'bad', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint', extra: true } }] }] },
      { ...request, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'bad', promptCacheBreakpoint: { type: 'prompt_cache_breakpoint', ttl: '30m' } }] }] },
      {
        ...request,
        input: Array.from({ length: 5 }, (_, index) => ({
          type: 'message', role: 'user', content: [{
            type: 'input_text', text: `marker-${index}`, promptCacheBreakpoint: { type: 'prompt_cache_breakpoint' },
          }],
        })),
      },
    ] as const) {
      assert.throws(() => encodeCompiledResponsesRequest(malformed as never), FidelityError);
    }
    const markerFree = encodeCompiledResponsesRequest({
      model: 'gpt-test',
      input: 'existing request',
      promptCache: { key: 'codex-existing', retention: '24h', mode: 'explicit', ttl: '30m' },
    });
    assert.equal(markerFree['prompt_cache_key'], 'codex-existing');
    assert.equal(markerFree['prompt_cache_retention'], '24h');
    assert.deepEqual(markerFree['prompt_cache_options'], { mode: 'explicit', ttl: '30m' });
  });



  it('provider analyzers reject cross-dialect typed options before encoding', () => {
    assert.equal(analyzeAnthropicRequest({ model: 'claude', input: 'hi', providerOptions: { openai: { safetyIdentifier: 'x' } } }).fidelity, 'unsupported');
    assert.equal(analyzeAnthropicRequest({ model: 'claude', input: 'hi', providerOptions: { google: { cachedContent: 'x' } } }).fidelity, 'unsupported');
  });

  it('Anthropic keeps the versioned web-search discriminator and rejects instruction hoisting', () => {
    const wire = encodeAnthropicRequest({ model: 'claude', input: 'hi', tools: [{ type: 'web_search_preview' }] });
    assert.equal((wire['tools'] as Array<Record<string, unknown>>)[0]?.['type'], 'web_search_20250305');
    // A stream carries every block a whole answer does, so it takes the same tools.
    const cases: readonly Partial<CanonicalResponseRequest>[] = [
      { tools: [{ type: 'web_search_preview' }] },
      { providerOptions: { anthropic: { mcpServers: [{ type: 'url', name: 'docs', url: 'https://mcp.invalid' }] } } },
      { extensions: { 'anthropic.messages': { mcp_servers: [{ type: 'url', name: 'docs', url: 'https://mcp.invalid' }] } } },
      { extensions: { 'anthropic.messages': { tools: [{ type: 'web_search_20250305', name: 'web_search' }] } } },
    ];
    for (const asks of cases) assert.equal(analyzeAnthropicRequest({ model: 'claude', input: 'hi', stream: true, ...asks }).fidelity, analyzeAnthropicRequest({ model: 'claude', input: 'hi', ...asks }).fidelity, JSON.stringify(asks));
    assert.equal(analyzeAnthropicRequest({ model: 'claude', input: 'hi', stream: true, extensions: { 'anthropic.messages': { fallbacks: 'default' } } }).fidelity, 'unsupported');
    assert.throws(() => encodeAnthropicRequest({ model: 'claude', input: [
      { type: 'message', role: 'user', content: 'first' },
      { type: 'message', role: 'system', content: 'late' },
      { type: 'message', role: 'user', content: 'second' },
    ] }), FidelityError);
  });

  it('Anthropic opaque blocks preserve arbitrary JSON key spelling', () => {
    const response = decodeAnthropicResponse({
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude', stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: 'mcp_tool_use', id: 'mcp_1', input: { prNumber: 123, pageURL: 'x' } }],
    }, context('anthropic', 'anthropic.messages'));
    const item = response.responses[0]?.output[0];
    assert.equal(item?.type, 'opaque');
    if (item?.type !== 'opaque') return;
    const replay = encodeAnthropicRequest({ model: 'claude', input: [item] });
    assert.deepEqual((replay['messages'] as Array<{ content: unknown[] }>)[0]?.content[0], { type: 'mcp_tool_use', id: 'mcp_1', input: { prNumber: 123, pageURL: 'x' } });
  });

  it('Anthropic replays signed thinking whose text round-tripped via summary', () => {
    // Public Responses egress projects thinking text into summary parts, so a
    // replayed signed item arrives with empty content; the encoder must
    // rebuild the identical thinking block or Anthropic rejects the request.
    const wire = encodeAnthropicRequest({
      model: 'claude',
      input: [
        { type: 'message', role: 'user', content: 'Remember the code.' },
        {
          type: 'reasoning', id: 'rs_round_trip', assistantMessageId: 'am_round_trip', status: 'completed',
          content: [], summary: [{ type: 'summary_text', text: 'private thought' }],
          providerState: [{ type: 'anthropic.thinking', signature: 'sig_round_trip' }],
        },
        { type: 'message', role: 'user', content: 'What was it?' },
      ],
    });
    const thinking = (wire['messages'] as Array<{ content: unknown }>)
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find((block: Record<string, unknown>) => block['type'] === 'thinking');
    assert.deepEqual(thinking, { type: 'thinking', thinking: 'private thought', signature: 'sig_round_trip' });
  });

  it('Anthropic replays signature-only thinking blocks with empty text', () => {
    // Recorded from claude-opus-5: a thinking block carrying only a
    // signature. Clients drop empty text parts on passback, so the item
    // arrives with empty content and summary; the replay must stay faithful.
    const wire = encodeAnthropicRequest({
      model: 'claude',
      input: [
        { type: 'message', role: 'user', content: 'Remember the code.' },
        {
          type: 'reasoning', id: 'rs_empty', assistantMessageId: 'am_empty', status: 'completed',
          content: [], summary: [],
          providerState: [{ type: 'anthropic.thinking', signature: 'sig_empty_text' }],
        },
        { type: 'message', role: 'user', content: 'What was it?' },
      ],
    });
    const thinking = (wire['messages'] as Array<{ content: unknown }>)
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find((block: Record<string, unknown>) => block['type'] === 'thinking');
    assert.deepEqual(thinking, { type: 'thinking', thinking: '', signature: 'sig_empty_text' });
  });

  it('Responses analysis walks input and rejects foreign opaque nodes', () => {
    for (const input of [
      [{ type: 'message', role: 'user', content: [{ type: 'input_video', source: { type: 'url', url: 'https://example.test/v.mp4' } }] }],
      [{ type: 'opaque', id: 'opaque_1', dialect: 'anthropic.messages', nativeType: 'redacted_thinking', data: { type: 'redacted_thinking' } }],
    ] as const) {
      assert.equal(analyzeResponsesRequest({ model: 'gpt', input }).fidelity, 'unsupported');
    }
  });

});
