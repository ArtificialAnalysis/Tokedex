import { imageBytes, text, type ChatRequest } from '@tokedex/core';
import type { ContractFixtures } from '@tokedex/_test-suite';
import { anthropic } from './index.js';

// Recorded shapes for the Messages API. Anthropic-specific differences
// from OpenAI worth flagging:
//   • Native request includes `max_tokens` (REQUIRED on Anthropic).
//   • Error envelope is `{ type: "error", error: { type, message } }`.
//   • Streaming SSE records carry `event: <type>` lines.

const basicRequest: ChatRequest = {
  model: 'claude-3-5-haiku-latest',
  messages: [{ role: 'user', content: 'Hi' }],
  maxOutputTokens: 4096,
};

// The stated maximum makes the exported vector prove passthrough rather than
// any one runtime's default for an unstated one. The fixture pins the keys the
// contract suite asserts, not every field on the wire body.
const basicNativeRequest = {
  model: 'claude-3-5-haiku-latest',
  messages: [{ role: 'user', content: 'Hi' }],
  max_tokens: 4096,
  stream: false,
};

const basicNativeResponse = {
  id: 'msg_contract_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-3-5-haiku-20241022',
  content: [{ type: 'text', text: 'Hello!' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 8, output_tokens: 3 },
};

const imageBytesRequest: ChatRequest = {
  model: 'claude-3-5-haiku-latest',
  messages: [
    {
      role: 'user',
      content: [text('describe'), imageBytes(new Uint8Array([72, 105]), 'image/png')],
    },
  ],
};

// Structured output: Anthropic has no strict-JSON mode, so the translator
// synthesizes a forced tool call from `responseFormat`, and the client
// unwraps the tool's `input` back into `ChatResponse.text`. The schema is
// shared by the request and the synthetic tool's `input_schema`.
const structuredJsonSchema = {
  type: 'object',
  properties: { city: { type: 'string' }, population: { type: 'number' } },
  required: ['city', 'population'],
  additionalProperties: false,
};

const structuredRequest: ChatRequest = {
  model: 'claude-3-5-haiku-latest',
  messages: [{ role: 'user', content: 'Give me city info for Tokyo.' }],
  responseFormat: { name: 'city_info', jsonSchema: structuredJsonSchema, strict: true },
};

// ── Tool-result images ──────────────────────────────────────────────────
// Anthropic carries images natively inside `tool_result` content blocks. A
// single tool result maps to a text + image block pair; two consecutive tool
// results coalesce into one user turn (each its own `tool_result` block).
const toolImageSingleRequest: ChatRequest = {
  model: 'claude-3-5-haiku-latest',
  messages: [
    { role: 'user', content: 'Run the query.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'toolu_a', name: 'run_query', arguments: {} }] },
    {
      role: 'tool',
      toolCallId: 'toolu_a',
      content: [text('36 rows'), imageBytes(new Uint8Array([72, 105]), 'image/png')],
    },
    { role: 'user', content: 'continue' },
  ],
};

const toolImageMultiRequest: ChatRequest = {
  model: 'claude-3-5-haiku-latest',
  messages: [
    { role: 'user', content: 'Run both.' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'toolu_a', name: 'run_a', arguments: {} },
        { id: 'toolu_b', name: 'run_b', arguments: {} },
      ],
    },
    { role: 'tool', toolCallId: 'toolu_a', content: [imageBytes(new Uint8Array([1, 2, 3]), 'image/png')] },
    {
      role: 'tool',
      toolCallId: 'toolu_b',
      content: [text('ok'), imageBytes(new Uint8Array([4, 5, 6]), 'image/jpeg')],
    },
    { role: 'user', content: 'next' },
  ],
};

export const anthropicContractFixtures: ContractFixtures = {
  name: 'anthropic',
  // The contract cases that state no maximum still have to reach a wire body,
  // so the fixture provider declares the ceiling the pinned bodies carry, and
  // the input kinds the cases send, since the fixture model is not reviewed.
  makeProvider: (fetchImpl) => anthropic({ apiKey: 'sk-ant-contract', fetch: fetchImpl, maxOutputTokens: 4096, inputModalities: ['image', 'file'] }),

  base: {
    basicRequest,
    basicNativeRequest,
    basicNativeResponse,
    basicExpectedResponse: {
      provider: 'anthropic',
      text: 'Hello!',
      finishReason: 'stop',
      usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 },
    },
    auth401Response: {
      status: 401,
      body: {
        type: 'error',
        error: { type: 'authentication_error', message: 'invalid x-api-key' },
      },
    },
    rateLimit429Response: {
      status: 429,
      headers: { 'Retry-After': '5' },
      body: {
        type: 'error',
        error: { type: 'rate_limit_error', message: 'rate limit exceeded' },
      },
    },
    contextOverflowResponse: {
      status: 400,
      body: {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'prompt is too long: 250000 tokens > 200000 maximum',
        },
      },
    },
    untypedBadRequestResponse: {
      status: 400,
      body: {
        error: {
          message: 'prompt is too long: 250000 tokens > 200000 maximum',
        },
      },
    },
  },

  vision: {
    imageBytesRequest,
    imageBytesNativeResponse: basicNativeResponse,
  },

  toolResultImages: {
    nativeResponse: basicNativeResponse,
    cases: [
      {
        name: 'single_text_and_image',
        request: toolImageSingleRequest,
        nativeRequestSubset: {
          messages: [
            { role: 'user', content: 'Run the query.' },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_a', name: 'run_query', input: {} }] },
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'toolu_a',
                  content: [
                    { type: 'text', text: '36 rows' },
                    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'SGk=' } },
                  ],
                },
              ],
            },
            { role: 'user', content: 'continue' },
          ],
        },
      },
      {
        name: 'two_tool_results_coalesce',
        request: toolImageMultiRequest,
        nativeRequestSubset: {
          messages: [
            { role: 'user', content: 'Run both.' },
            {
              role: 'assistant',
              content: [
                { type: 'tool_use', id: 'toolu_a', name: 'run_a', input: {} },
                { type: 'tool_use', id: 'toolu_b', name: 'run_b', input: {} },
              ],
            },
            // Both tool results coalesce into ONE user turn, each its own block.
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'toolu_a',
                  content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } }],
                },
                {
                  type: 'tool_result',
                  tool_use_id: 'toolu_b',
                  content: [
                    { type: 'text', text: 'ok' },
                    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BAUG' } },
                  ],
                },
              ],
            },
            { role: 'user', content: 'next' },
          ],
        },
      },
    ],
  },

  // ── Streaming fixtures ──────────────────────────────────────────────
  // Real-shape Anthropic SSE: every record has an `event:` line plus a
  // `data: { ... }` payload.
  streaming: {
    basicRequest,
    basicStreamingSseBody: [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_stream_1","type":"message","role":"assistant","model":"claude-3-5-haiku-20241022","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"output_tokens":0}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"!"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
      '',
    ].join('\n'),

    // Valid delta → mid-stream `event: error` envelope. The chunk
    // extractor throws on error events; the client classifies by the
    // envelope's `error.type`, as the HTTP error path does.
    midStreamErrorSseBody: [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_stream_err","type":"message","role":"assistant","model":"claude-3-5-haiku-20241022","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"output_tokens":0}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}',
      '',
      'event: error',
      'data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      '',
    ].join('\n'),
    // The fixed client-authored string every port must emit for an
    // in-band `event: error` — upstream prose ("Overloaded") is dropped.
    midStreamErrorExpected: {
      subkind: 'ServiceUnavailable',
      message: 'anthropic stream: upstream sent an error event',
    },
  },

  toolStreaming: {
    basicRequest,
    toolCallStreamingSseBody: [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_stream_tool","type":"message","role":"assistant","model":"claude-3-5-haiku-20241022","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":12,"output_tokens":0}}}',
      '',
      // Tool use block opens — id + name appear here, not in deltas.
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_a1","name":"get_weather","input":{}}}',
      '',
      // input_json_delta fragments — assemble to {"city":"Tokyo"}.
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"Tokyo\\"}"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":14}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
      '',
    ].join('\n'),
  },

  // ── Structured output fixtures ──────────────────────────────────────
  // No native JSON-schema mode: the request becomes a single synthetic
  // tool with the schema as `input_schema` + a forced `tool_choice`. The
  // response is a `tool_use` block whose `input` the client unwraps into
  // `ChatResponse.text` as JSON (and clears `toolCalls`, sets stop).
  structuredOutput: {
    structuredRequest,
    structuredNativeRequest: {
      tools: [
        {
          name: 'city_info',
          description: 'Use this tool to emit a response that matches the provided JSON schema.',
          input_schema: structuredJsonSchema,
          strict: true,
        },
      ],
      tool_choice: { type: 'tool', name: 'city_info', disable_parallel_tool_use: true },
    },
    structuredNativeResponse: {
      id: 'msg_structured_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-3-5-haiku-20241022',
      content: [
        {
          type: 'tool_use',
          id: 'toolu_structured',
          name: 'city_info',
          input: { city: 'Tokyo', population: 37400068 },
        },
      ],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 12, output_tokens: 9 },
    },
    expectedParsed: { city: 'Tokyo', population: 37400068 },
  },

  // ── Multiple system messages ────────────────────────────────────────
  // Anthropic collapses 2+ canonical SystemMessages into its top-level
  // `system` block array (no cache_control until applyCacheBreakpoints).
  multipleSystemMessages: {
    multiSystemRequest: {
      model: 'claude-3-5-haiku-latest',
      messages: [
        { role: 'system', content: 'You are concise.' },
        { role: 'system', content: 'Always cite sources.' },
        { role: 'user', content: 'Hi' },
      ],
    },
    multiSystemNativeRequest: {
      system: [
        { type: 'text', text: 'You are concise.' },
        { type: 'text', text: 'Always cite sources.' },
      ],
    },
    multiSystemNativeResponse: basicNativeResponse,
  },

  // ── Parallel tool calls ─────────────────────────────────────────────
  // Two `tool_use` content blocks in one assistant turn; each block's
  // `input` becomes the canonical tool call's `arguments`.
  parallelToolCalls: {
    toolCallRequest: basicRequest,
    parallelToolCallsNativeResponse: {
      id: 'msg_parallel_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-3-5-haiku-20241022',
      content: [
        { type: 'tool_use', id: 'toolu_a', name: 'get_weather', input: { city: 'Tokyo' } },
        { type: 'tool_use', id: 'toolu_b', name: 'get_time', input: { tz: 'JST' } },
      ],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 20, output_tokens: 18 },
    },
    expectedToolCalls: [
      { id: 'toolu_a', name: 'get_weather', arguments: { city: 'Tokyo' } },
      { id: 'toolu_b', name: 'get_time', arguments: { tz: 'JST' } },
    ],
  },

  // ── Reasoning ───────────────────────────────────────────────────────
  // Extended Thinking: `reasoning.budgetTokens` → `thinking.budget_tokens`
  // on the wire; the `thinking` response block surfaces as reasoning text
  // + signature.
  reasoning: {
    reasoningRequest: {
      model: 'claude-3-7-sonnet-latest',
      messages: [{ role: 'user', content: 'Think hard, then answer.' }],
      reasoning: { budgetTokens: 2048 },
    },
    reasoningNativeRequest: { thinking: { type: 'enabled', budget_tokens: 2048 } },
    reasoningNativeResponse: {
      id: 'msg_reasoning_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-3-7-sonnet-20250219',
      content: [
        { type: 'thinking', thinking: 'Let me reason about this carefully.', signature: 'sig_xyz' },
        { type: 'text', text: '42' },
      ],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 15, output_tokens: 40 },
    },
    expectedReasoning: { reasoning: 'Let me reason about this carefully.', reasoningSignature: 'sig_xyz' },
  },

  // ── Cache-control hints ─────────────────────────────────────────────
  // System + multi-turn history triggers breakpoint placement; after
  // applyCacheBreakpoints the wire carries `cache_control: { ephemeral }`.
  cacheControlHints: {
    cacheableRequest: {
      model: 'claude-3-5-haiku-latest',
      messages: [
        { role: 'system', content: 'You are a long-lived assistant with a large, stable system preamble.' },
        { role: 'user', content: 'First question' },
        { role: 'assistant', content: 'First answer' },
        { role: 'user', content: 'Second question' },
      ],
    },
    cacheableNativeResponse: basicNativeResponse,
    expectedWireMarkers: ['cache_control', 'ephemeral'],
  },
};
