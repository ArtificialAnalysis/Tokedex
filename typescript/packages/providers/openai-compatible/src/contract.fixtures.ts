import { imageBytes, text, type ChatRequest } from '@tokedex/core';
import type { ContractFixtures } from '@tokedex/_test-suite';
import { openAiCompatible } from './openai-compatible.js';

// Local-LLM contract fixtures. Wire shapes are OpenAI-compatible because
// LM Studio + Ollama both speak the Chat Completions protocol. The
// model name is a stand-in for a real local model identifier; the
// contract suite asserts the model survives the round-trip but never
// requires the host to recognize it (the host is a mock).
//
// The factory below opts into the kitchen sink of OpenAI-compatible
// capabilities (`toolCalling`, `parallelToolCalls`, `structuredOutput`,
// `vision`) — real-world consumers configure `capabilities` per model.

const basicRequest: ChatRequest = {
  model: 'qwen2.5-coder-7b-instruct',
  messages: [{ role: 'user', content: 'Hi' }],
};

const basicNativeRequest = {
  model: 'qwen2.5-coder-7b-instruct',
  messages: [{ role: 'user', content: 'Hi' }],
  stream: false,
};

const basicNativeResponse = {
  id: 'chatcmpl-local-1',
  object: 'chat.completion',
  model: 'qwen2.5-coder-7b-instruct',
  choices: [
    {
      index: 0,
      finish_reason: 'stop',
      message: { role: 'assistant', content: 'Hello!' },
    },
  ],
  usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 },
};

const imageBytesRequest: ChatRequest = {
  model: 'qwen2.5-vl-7b-instruct',
  messages: [
    {
      role: 'user',
      content: [text('describe'), imageBytes(new Uint8Array([72, 105]), 'image/png')],
    },
  ],
};

// Structured output: OpenAI-compatible, so the same native
// `response_format: { type: 'json_schema' }` path as the openai provider.
const structuredJsonSchema = {
  type: 'object',
  properties: { city: { type: 'string' }, population: { type: 'number' } },
  required: ['city', 'population'],
  additionalProperties: false,
};

const structuredRequest: ChatRequest = {
  model: 'qwen2.5-coder-7b-instruct',
  messages: [{ role: 'user', content: 'Give me city info for Tokyo.' }],
  responseFormat: { name: 'city_info', jsonSchema: structuredJsonSchema, strict: true },
};

// ── Tool-result images (downgrade transform) ────────────────────────────
// openai-compatible inherits the OpenAI-wire downgrade transform verbatim.
const toolImageSingleRequest: ChatRequest = {
  model: 'qwen2.5-vl-7b-instruct',
  messages: [
    { role: 'user', content: 'Run the query.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call_A', name: 'run_query', arguments: {} }] },
    {
      role: 'tool',
      toolCallId: 'call_A',
      content: [text('36 rows'), imageBytes(new Uint8Array([72, 105]), 'image/png')],
    },
    { role: 'user', content: 'continue' },
  ],
};

const toolImageMultiRequest: ChatRequest = {
  model: 'qwen2.5-vl-7b-instruct',
  messages: [
    { role: 'user', content: 'Run both.' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'call_A', name: 'run_a', arguments: {} },
        { id: 'call_B', name: 'run_b', arguments: {} },
      ],
    },
    { role: 'tool', toolCallId: 'call_A', content: [imageBytes(new Uint8Array([1, 2, 3]), 'image/png')] },
    {
      role: 'tool',
      toolCallId: 'call_B',
      content: [text('ok'), imageBytes(new Uint8Array([4, 5, 6]), 'image/jpeg')],
    },
    { role: 'user', content: 'next' },
  ],
};

// Text after an image: every part is relocated, in the order the tool
// returned them, so the model never reads the trailing text first.
const toolImageInterleavedRequest: ChatRequest = {
  model: 'qwen2.5-vl-7b-instruct',
  messages: [
    { role: 'user', content: 'Inspect it.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call_A', name: 'inspect', arguments: {} }] },
    {
      role: 'tool',
      toolCallId: 'call_A',
      content: [text('before'), imageBytes(new Uint8Array([72, 105]), 'image/png'), text('after')],
    },
  ],
};

const toolTextOnlyArrayRequest: ChatRequest = {
  model: 'qwen2.5-vl-7b-instruct',
  messages: [
    { role: 'user', content: 'Run it.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call_A', name: 'run_query', arguments: {} }] },
    { role: 'tool', toolCallId: 'call_A', content: [text('part1'), text('part2')] },
  ],
};

export const localLlmContractFixtures: ContractFixtures = {
  name: 'local-llm',
  makeProvider: (fetchImpl) =>
    openAiCompatible({
      name: 'local-test',
      baseUrl: 'http://127.0.0.1:65535',
      fetch: fetchImpl,
      capabilities: ['toolCalling', 'parallelToolCalls', 'structuredOutput', 'vision'],
    }),

  base: {
    basicRequest,
    basicNativeRequest,
    basicNativeResponse,
    basicExpectedResponse: {
      provider: 'local-test',
      text: 'Hello!',
      finishReason: 'stop',
      usage: { inputTokens: 6, outputTokens: 2, totalTokens: 8 },
    },
    auth401Response: {
      status: 401,
      body: { error: { message: 'Unauthorized' } },
    },
    rateLimit429Response: {
      status: 429,
      headers: { 'Retry-After': '2' },
      body: { error: { message: 'Too Many Requests' } },
    },
    contextOverflowResponse: {
      status: 400,
      body: {
        error: {
          message:
            "This model's maximum context length is 4096 tokens. However, your messages resulted in 5000 tokens. Please reduce the length.",
        },
      },
    },
  },

  vision: {
    imageBytesRequest,
    imageBytesNativeResponse: basicNativeResponse,
  },

  // Identical downgrade-transform pin to the `openai` provider (same wire).
  toolResultImages: {
    nativeResponse: basicNativeResponse,
    cases: [
      {
        name: 'single_text_and_image',
        request: toolImageSingleRequest,
        nativeRequestSubset: {
          messages: [
            { role: 'user', content: 'Run the query.' },
            {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'call_A', type: 'function', function: { name: 'run_query', arguments: '{}' } }],
            },
            {
              role: 'tool',
              tool_call_id: 'call_A',
              content: '36 rows\n[tool returned 1 image(s); see the following user message]',
            },
            // The relocated images and the next user turn share one message.
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Images returned by tool call call_A:' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,SGk=' } },
                { type: 'text', text: 'continue' },
              ],
            },
          ],
        },
      },
      {
        name: 'multi_tool_one_turn_no_interleaving',
        request: toolImageMultiRequest,
        nativeRequestSubset: {
          messages: [
            { role: 'user', content: 'Run both.' },
            {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'call_A', type: 'function', function: { name: 'run_a', arguments: '{}' } },
                { id: 'call_B', type: 'function', function: { name: 'run_b', arguments: '{}' } },
              ],
            },
            {
              role: 'tool',
              tool_call_id: 'call_A',
              content: '[tool returned 1 image(s); see the following user message]',
            },
            {
              role: 'tool',
              tool_call_id: 'call_B',
              content: 'ok\n[tool returned 1 image(s); see the following user message]',
            },
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Images returned by tool call call_A:' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
                { type: 'text', text: 'Images returned by tool call call_B:' },
                { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BAUG' } },
                { type: 'text', text: 'next' },
              ],
            },
          ],
        },
      },
      {
        name: 'text_only_array_flattens',
        request: toolTextOnlyArrayRequest,
        nativeRequestSubset: {
          messages: [
            { role: 'user', content: 'Run it.' },
            {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'call_A', type: 'function', function: { name: 'run_query', arguments: '{}' } }],
            },
            { role: 'tool', tool_call_id: 'call_A', content: 'part1part2' },
          ],
        },
      },
      {
        name: 'text_image_text_keeps_order',
        request: toolImageInterleavedRequest,
        nativeRequestSubset: {
          messages: [
            { role: 'user', content: 'Inspect it.' },
            {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'call_A', type: 'function', function: { name: 'inspect', arguments: '{}' } }],
            },
            {
              role: 'tool',
              tool_call_id: 'call_A',
              content: '[tool returned 3 content part(s); see the following user message]',
            },
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Content returned by tool call call_A, in order:' },
                { type: 'text', text: 'before' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,SGk=' } },
                { type: 'text', text: 'after' },
                { type: 'text', text: 'End of content returned by tool call call_A.' },
              ],
            },
          ],
        },
      },
    ],
  },

  // ── Streaming fixtures ──────────────────────────────────────────────
  // LM Studio's SSE shape: identical chunk envelope to OpenAI, including
  // the trailing usage chunk and the `data: [DONE]` terminator. The
  // openAiCompatible client also tolerates a missing [DONE] (see
  // ollama() unit test) — but the canonical fixture includes it.
  streaming: {
    basicRequest,
    basicStreamingSseBody: [
      'data: {"id":"c1","object":"chat.completion.chunk","model":"qwen2.5-coder-7b-instruct","choices":[{"index":0,"delta":{"role":"assistant"}}]}',
      '',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"qwen2.5-coder-7b-instruct","choices":[{"index":0,"delta":{"content":"Hello"}}]}',
      '',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"qwen2.5-coder-7b-instruct","choices":[{"index":0,"delta":{"content":"!"}}]}',
      '',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"qwen2.5-coder-7b-instruct","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      '',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"qwen2.5-coder-7b-instruct","choices":[],"usage":{"prompt_tokens":6,"completion_tokens":2,"total_tokens":8}}',
      '',
      'data: [DONE]',
      '',
      '',
    ].join('\n'),

    // One valid delta, then a malformed JSON line — the openAiCompatible
    // client throws ServerError on the malformed line, satisfying the
    // mid-stream-error invariant.
    midStreamErrorSseBody: [
      'data: {"id":"c3","object":"chat.completion.chunk","model":"qwen2.5-coder-7b-instruct","choices":[{"index":0,"delta":{"content":"partial"}}]}',
      '',
      'data: {malformed json here',
      '',
    ].join('\n'),
    // Interpolates the CONFIGURED provider name ("local-test", set by
    // makeProvider above) — "{name} stream:", no colon after the name.
    midStreamErrorExpected: {
      subkind: 'ServerError',
      message: 'local-test stream: upstream returned malformed JSON in SSE data',
    },
  },

  toolStreaming: {
    basicRequest,
    toolCallStreamingSseBody: [
      'data: {"id":"c2","object":"chat.completion.chunk","model":"qwen2.5-coder-7b-instruct","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_l1","type":"function","function":{"name":"get_weather","arguments":""}}]}}]}',
      '',
      'data: {"id":"c2","object":"chat.completion.chunk","model":"qwen2.5-coder-7b-instruct","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"city\\":\\""}}]}}]}',
      '',
      'data: {"id":"c2","object":"chat.completion.chunk","model":"qwen2.5-coder-7b-instruct","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"Tokyo\\"}"}}]}}]}',
      '',
      'data: {"id":"c2","object":"chat.completion.chunk","model":"qwen2.5-coder-7b-instruct","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
      '',
      'data: [DONE]',
      '',
      '',
    ].join('\n'),
  },

  // ── Structured output fixtures ──────────────────────────────────────
  // Same wire path as openai (shared encoder): native `response_format`
  // out, JSON-string assistant content back.
  structuredOutput: {
    structuredRequest,
    structuredNativeRequest: {
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'city_info', schema: structuredJsonSchema, strict: true },
      },
    },
    structuredNativeResponse: {
      id: 'chatcmpl-local-structured-1',
      object: 'chat.completion',
      model: 'qwen2.5-coder-7b-instruct',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: '{"city":"Tokyo","population":37400068}' },
        },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 },
    },
    expectedParsed: { city: 'Tokyo', population: 37400068 },
  },

  // ── Parallel tool calls ─────────────────────────────────────────────
  // OpenAI-compatible shape: two tool_calls in one assistant message.
  parallelToolCalls: {
    toolCallRequest: basicRequest,
    parallelToolCallsNativeResponse: {
      id: 'chatcmpl-local-parallel-1',
      object: 'chat.completion',
      model: 'qwen2.5-coder-7b-instruct',
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call_a', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Tokyo"}' } },
              { id: 'call_b', type: 'function', function: { name: 'get_time', arguments: '{"tz":"JST"}' } },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 20, completion_tokens: 18, total_tokens: 38 },
    },
    expectedToolCalls: [
      { id: 'call_a', name: 'get_weather', arguments: { city: 'Tokyo' } },
      { id: 'call_b', name: 'get_time', arguments: { tz: 'JST' } },
    ],
  },
};
