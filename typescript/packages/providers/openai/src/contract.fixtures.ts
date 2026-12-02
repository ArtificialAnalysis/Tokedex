import { imageBytes, text, type ChatRequest } from '@tokedex/core';
import type { ContractFixtures } from '@tokedex/_test-suite';
import { openai } from './index.js';

// Recorded shapes lifted from `client.test.ts` (vanilla 200) and from
// real-world OpenAI error envelopes. When the shapes drift, update here
// and the contract suite continues to lock the invariants.

const basicRequest: ChatRequest = {
  model: 'gpt-4o-mini',
  messages: [{ role: 'user', content: 'Hi' }],
};

const basicNativeRequest = {
  model: 'gpt-4o-mini',
  messages: [{ role: 'user', content: 'Hi' }],
  stream: false,
};

const basicNativeResponse = {
  id: 'chatcmpl-contract-1',
  object: 'chat.completion',
  model: 'gpt-4o-mini-2024-07-18',
  choices: [
    {
      index: 0,
      finish_reason: 'stop',
      message: { role: 'assistant', content: 'Hello!' },
    },
  ],
  usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
};

const imageBytesRequest: ChatRequest = {
  model: 'gpt-4o',
  messages: [
    {
      role: 'user',
      content: [text('describe'), imageBytes(new Uint8Array([72, 105]), 'image/png')],
    },
  ],
};

// Structured output: OpenAI's native `response_format: { type: 'json_schema' }`.
// The schema object is shared by the request and the expected wire body
// (the encoder passes `jsonSchema` through verbatim as `json_schema.schema`).
const structuredJsonSchema = {
  type: 'object',
  properties: { city: { type: 'string' }, population: { type: 'number' } },
  required: ['city', 'population'],
  additionalProperties: false,
};

const structuredRequest: ChatRequest = {
  model: 'gpt-4o-mini',
  messages: [{ role: 'user', content: 'Give me city info for Tokyo.' }],
  responseFormat: { name: 'city_info', jsonSchema: structuredJsonSchema, strict: true },
};

// ── Tool-result images (downgrade transform) ────────────────────────────
// OpenAI's `role:"tool"` content is text-only, so an image-bearing tool
// result is DOWNGRADED: the tool message keeps its text plus a fixed
// placeholder, and the images are relocated into the user message that
// follows the tool run.
const toolImageSingleRequest: ChatRequest = {
  model: 'gpt-4o',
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
  model: 'gpt-4o',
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
  model: 'gpt-4o',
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
  model: 'gpt-4o',
  messages: [
    { role: 'user', content: 'Run it.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call_A', name: 'run_query', arguments: {} }] },
    { role: 'tool', toolCallId: 'call_A', content: [text('part1'), text('part2')] },
  ],
};

export const openAiContractFixtures: ContractFixtures = {
  name: 'openai',
  // The fixture model is not reviewed, so it declares the input kinds the cases send.
  makeProvider: (fetchImpl) => openai({ apiKey: 'sk-contract', fetch: fetchImpl, inputModalities: ['image', 'file'] }),

  base: {
    basicRequest,
    basicNativeRequest,
    basicNativeResponse,
    basicExpectedResponse: {
      provider: 'openai',
      text: 'Hello!',
      finishReason: 'stop',
      usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
    },
    auth401Response: {
      status: 401,
      body: { error: { message: 'Incorrect API key provided' } },
    },
    rateLimit429Response: {
      status: 429,
      headers: { 'Retry-After': '5' },
      body: { error: { message: 'Rate limit reached' } },
    },
    contextOverflowResponse: {
      status: 400,
      body: {
        error: {
          message:
            "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens. Please reduce the length.",
        },
      },
    },
  },

  vision: {
    imageBytesRequest,
    imageBytesNativeResponse: basicNativeResponse,
  },

  // The image data: URLs are pinned directly in `nativeRequestSubset`, so no
  // separate `base64WireMarker` is needed on the downgrade path.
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
        // Two tool results in one turn — BOTH tool wire messages come first,
        // THEN one user message with each call's images under its label.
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
        // A text-only array flattens to a plain string — no synthetic message
        // (message count stays 3).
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
  // Real-shape OpenAI streaming bodies. Each chunk follows the
  // `chat.completion.chunk` envelope; the final pre-[DONE] chunk
  // carries `usage` (the openai client sets `stream_options.include_usage`).
  streaming: {
    basicRequest,
    basicStreamingSseBody: [
      'data: {"id":"c1","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"role":"assistant"}}]}',
      '',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"content":"Hello"}}]}',
      '',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"content":"!"}}]}',
      '',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      '',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}',
      '',
      'data: [DONE]',
      '',
      '',
    ].join('\n'),

    // One valid delta, then a malformed JSON line, then the stream closes
    // without a [DONE] terminator. Current behavior: openAiStream throws
    // a ServerError on the malformed JSON line (it no longer silently
    // skips), which trips the mid-stream-error invariant.
    midStreamErrorSseBody: [
      'data: {"id":"c3","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"content":"partial"}}]}',
      '',
      'data: {malformed json here',
      '',
    ].join('\n'),
    // The fixed client-authored string every port must emit for a
    // malformed SSE frame — the parser's own text is dropped, not redacted.
    midStreamErrorExpected: {
      subkind: 'ServerError',
      message: 'openai stream: upstream returned malformed JSON in SSE data',
    },
  },

  toolStreaming: {
    basicRequest,
    toolCallStreamingSseBody: [
      // First tool-call chunk: id + name; arguments empty (skipped by the decoder).
      'data: {"id":"c2","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_a1","type":"function","function":{"name":"get_weather","arguments":""}}]}}]}',
      '',
      // Argument fragments
      'data: {"id":"c2","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"city\\":\\""}}]}}]}',
      '',
      'data: {"id":"c2","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"Tokyo\\"}"}}]}}]}',
      '',
      'data: {"id":"c2","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
      '',
      'data: [DONE]',
      '',
      '',
    ].join('\n'),
  },

  // ── Structured output fixtures ──────────────────────────────────────
  // OpenAI surfaces the schema'd answer directly as the assistant
  // message content (already a JSON string), so the decoder lands it in
  // `ChatResponse.text` unchanged.
  structuredOutput: {
    structuredRequest,
    structuredNativeRequest: {
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'city_info', schema: structuredJsonSchema, strict: true },
      },
    },
    structuredNativeResponse: {
      id: 'chatcmpl-structured-1',
      object: 'chat.completion',
      model: 'gpt-4o-mini-2024-07-18',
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

  // ── Multiple system messages ────────────────────────────────────────
  // OpenAI keeps each system message as its own wire message, in order.
  multipleSystemMessages: {
    multiSystemRequest: {
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: 'You are concise.' },
        { role: 'system', content: 'Always cite sources.' },
        { role: 'user', content: 'Hi' },
      ],
    },
    multiSystemNativeRequest: {
      messages: [
        { role: 'system', content: 'You are concise.' },
        { role: 'system', content: 'Always cite sources.' },
        { role: 'user', content: 'Hi' },
      ],
    },
    multiSystemNativeResponse: basicNativeResponse,
  },

  // ── Parallel tool calls ─────────────────────────────────────────────
  // Two tool calls in one assistant turn; arguments are JSON strings the
  // decoder parses into objects.
  parallelToolCalls: {
    toolCallRequest: basicRequest,
    parallelToolCallsNativeResponse: {
      id: 'chatcmpl-parallel-1',
      object: 'chat.completion',
      model: 'gpt-4o-mini-2024-07-18',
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

  // ── Reasoning ───────────────────────────────────────────────────────
  // OpenAI surfaces reasoning only as a token count (the thinking text is
  // not returned by the Chat Completions API).
  reasoning: {
    reasoningRequest: {
      model: 'o3-mini',
      messages: [{ role: 'user', content: 'Think hard, then answer.' }],
      reasoning: { effort: 'high' },
    },
    reasoningNativeRequest: { reasoning_effort: 'high' },
    reasoningNativeResponse: {
      id: 'chatcmpl-reasoning-1',
      object: 'chat.completion',
      model: 'o3-mini-2025-01-31',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '42' } }],
      usage: {
        prompt_tokens: 15,
        completion_tokens: 80,
        total_tokens: 95,
        completion_tokens_details: { reasoning_tokens: 64 },
      },
    },
    expectedReasoning: { reasoningOutputTokens: 64 },
  },
};
