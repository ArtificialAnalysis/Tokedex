import { imageBytes, text, type ChatRequest } from '@tokedex/core';
import type { ContractFixtures } from '@tokedex/_test-suite';
import { cohere } from './index.js';

// Invented bodies in the shapes of Cohere's v2 Chat API (POST /v2/chat):
//   • The body carries `model` and `messages`, as OpenAI Chat's does.
//   • Errors are `{ id, message }` with the HTTP status as the only type.
//   • The stream is SSE with `event:` lines whose data repeats the event name
//     as `type`; it ends with `message-end` and no `[DONE]`.
//   • Usage: `tokens` holds what the model read and wrote; `billed_units` is billing.

const MODEL = 'fixture-command-1';

const basicRequest: ChatRequest = { model: MODEL, messages: [{ role: 'user', content: 'Hi' }] };

const basicNativeResponse = {
  id: 'fixture-chat-1',
  finish_reason: 'COMPLETE',
  message: { role: 'assistant', content: [{ type: 'text', text: 'Hello!' }] },
  usage: { billed_units: { input_tokens: 1, output_tokens: 3 }, tokens: { input_tokens: 8, output_tokens: 3 } },
};

function sse(events: readonly Record<string, unknown>[]): string {
  return `${events.map((event) => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n`).join('\n')}\n`;
}

const structuredJsonSchema = {
  type: 'object',
  properties: { city: { type: 'string' }, population: { type: 'number' } },
  required: ['city', 'population'],
  additionalProperties: false,
};

export const cohereContractFixtures: ContractFixtures = {
  name: 'cohere',
  makeProvider: (fetchImpl) => cohere({ apiKey: 'fixture-cohere-contract-key', fetch: fetchImpl, inputModalities: ['image'] }),

  base: {
    basicRequest,
    basicNativeRequest: { model: MODEL, messages: [{ role: 'user', content: 'Hi' }] },
    basicNativeResponse,
    basicExpectedResponse: {
      provider: 'cohere',
      text: 'Hello!',
      finishReason: 'stop',
      usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 },
    },
    auth401Response: { status: 401, body: { id: 'fixture-error-1', message: 'invalid api token' } },
    rateLimit429Response: { status: 429, headers: { 'Retry-After': '5' }, body: { id: 'fixture-error-2', message: 'You are using a Trial key, which is limited.' } },
    contextOverflowResponse: { status: 400, body: { id: 'fixture-error-3', message: 'too many tokens: total number of tokens in the prompt cannot exceed 256000' } },
  },

  vision: {
    imageBytesRequest: { model: MODEL, messages: [{ role: 'user', content: [text('describe'), imageBytes(new Uint8Array([72, 105]), 'image/png')] }] },
    imageBytesNativeResponse: basicNativeResponse,
  },

  streaming: {
    basicRequest,
    basicStreamingSseBody: sse([
      { type: 'message-start', id: 'fixture-chat-2', delta: { message: { role: 'assistant' } } },
      { type: 'content-start', index: 0, delta: { message: { content: { type: 'text', text: '' } } } },
      { type: 'content-delta', index: 0, delta: { message: { content: { text: 'Hel' } } } },
      { type: 'content-delta', index: 0, delta: { message: { content: { text: 'lo!' } } } },
      { type: 'content-end', index: 0 },
      { type: 'message-end', delta: { finish_reason: 'COMPLETE', usage: { tokens: { input_tokens: 8, output_tokens: 3 } } } },
    ]),
    midStreamErrorSseBody: `${sse([
      { type: 'message-start', id: 'fixture-chat-3', delta: { message: { role: 'assistant' } } },
      { type: 'content-start', index: 0, delta: { message: { content: { type: 'text', text: '' } } } },
      { type: 'content-delta', index: 0, delta: { message: { content: { text: 'Hel' } } } },
    ])}event: content-delta\ndata: {not json\n\n`,
    midStreamErrorExpected: { subkind: 'ServerError', message: 'cohere stream: upstream returned malformed JSON in SSE data' },
  },

  toolStreaming: {
    basicRequest,
    toolCallStreamingSseBody: sse([
      { type: 'message-start', id: 'fixture-chat-4', delta: { message: { role: 'assistant' } } },
      { type: 'tool-plan-delta', delta: { message: { tool_plan: 'I will look up the weather.' } } },
      { type: 'tool-call-start', index: 0, delta: { message: { tool_calls: { id: 'call_0', type: 'function', function: { name: 'get_weather', arguments: '' } } } } },
      { type: 'tool-call-delta', index: 0, delta: { message: { tool_calls: { function: { arguments: '{"city":' } } } } },
      { type: 'tool-call-delta', index: 0, delta: { message: { tool_calls: { function: { arguments: '"Tokyo"}' } } } } },
      { type: 'tool-call-end', index: 0 },
      { type: 'message-end', delta: { finish_reason: 'TOOL_CALL', usage: { tokens: { input_tokens: 10, output_tokens: 12 } } } },
    ]),
    expectedToolCalls: [{ id: 'call_0', name: 'get_weather', arguments: { city: 'Tokyo' } }],
  },

  structuredOutput: {
    structuredRequest: { model: MODEL, messages: [{ role: 'user', content: 'Give me city info for Tokyo.' }], responseFormat: { name: 'city_info', jsonSchema: structuredJsonSchema, strict: true } },
    structuredNativeRequest: { response_format: { type: 'json_object', json_schema: structuredJsonSchema } },
    structuredNativeResponse: {
      id: 'fixture-chat-5',
      finish_reason: 'COMPLETE',
      message: { role: 'assistant', content: [{ type: 'text', text: '{"city":"Tokyo","population":37400068}' }] },
      usage: { tokens: { input_tokens: 12, output_tokens: 9 } },
    },
    expectedParsed: { city: 'Tokyo', population: 37400068 },
  },

  // Thinking by token budget; the response's thinking block is the reasoning text.
  reasoning: {
    reasoningRequest: { model: 'fixture-command-reasoner-1', messages: [{ role: 'user', content: 'Think hard, then answer.' }], reasoning: { budgetTokens: 2048 } },
    reasoningNativeRequest: { thinking: { type: 'enabled', token_budget: 2048 } },
    reasoningNativeResponse: {
      id: 'fixture-chat-6',
      finish_reason: 'COMPLETE',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Let me reason about this carefully.' }, { type: 'text', text: '42' }] },
      usage: { tokens: { input_tokens: 15, output_tokens: 40 } },
    },
    expectedReasoning: { reasoning: 'Let me reason about this carefully.', outputTokens: 40 },
  },
};
