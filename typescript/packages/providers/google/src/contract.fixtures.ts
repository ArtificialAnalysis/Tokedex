import { imageBytes, text, type ChatRequest } from '@tokedex/core';
import type { ContractFixtures } from '@tokedex/_test-suite';
import { google } from './index.js';

// Recorded shapes for the Google GenAI generateContent API (AI Studio, raw
// REST). Google-specific differences from OpenAI/Anthropic worth flagging:
//   • The MODEL lives in the URL path, NOT the request body — so the base
//     contract is told `modelInWireBody: false` and the messages array is
//     spelled `contents` (`wireMessagesKey`).
//   • Image bytes go in `inlineData: { mimeType, data(base64) }` (no
//     `base64` literal / data: URL), so the vision contract is given a
//     Google-specific `base64WireMarker`.
//   • Error envelope is `{ error: { code, message, status } }` where
//     `status` is a gRPC code string (UNAUTHENTICATED, RESOURCE_EXHAUSTED…).
//   • Streaming SSE frames are plain `data: {GenerateContentResponse}` with
//     no `event:` lines and no terminator event.

const basicRequest: ChatRequest = {
  model: 'gemini-2.0-flash',
  messages: [{ role: 'user', content: 'Hi' }],
};

// The encoder emits no top-level `model` (it's in the URL) and no
// `messages` — the canonical history becomes `contents`. The fixture pins
// `contents`; extra keys the client adds aren't pinned.
const basicNativeRequest = {
  contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
};

const basicNativeResponse = {
  candidates: [
    {
      content: { role: 'model', parts: [{ text: 'Hello!' }] },
      finishReason: 'STOP',
      index: 0,
    },
  ],
  usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 3, totalTokenCount: 11 },
  modelVersion: 'gemini-2.0-flash',
  responseId: 'resp_contract_1',
};

const imageBytesRequest: ChatRequest = {
  model: 'gemini-2.0-flash',
  messages: [
    {
      role: 'user',
      content: [text('describe'), imageBytes(new Uint8Array([72, 105]), 'image/png')],
    },
  ],
};

// Structured output: Google has a native JSON mode — `responseMimeType:
// 'application/json'` plus `responseJsonSchema`. The model returns the JSON
// as an ordinary text part, so the JSON-in-text contract is satisfied with
// no tool-call hack. The schema is shared by request + the fixture.
const structuredJsonSchema = {
  type: 'object',
  properties: { city: { type: 'string' }, population: { type: 'number' } },
  required: ['city', 'population'],
  additionalProperties: false,
};

const structuredRequest: ChatRequest = {
  model: 'gemini-2.0-flash',
  messages: [{ role: 'user', content: 'Give me city info for Tokyo.' }],
  responseFormat: { name: 'city_info', jsonSchema: structuredJsonSchema, strict: true },
};

// ── Tool-result images ──────────────────────────────────────────────────
// The text stays in `response.result` and each image follows the function
// response as an `inlineData` part. Two consecutive tool results batch into a
// single user content (Google's requirement). Replayed calls carry their
// thought signature: the canonical encoder refuses unsigned Gemini history.
const toolImageSingleRequest: ChatRequest = {
  model: 'gemini-2.0-flash',
  messages: [
    { role: 'user', content: 'Run the query.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call_a', name: 'run_query', arguments: {}, signature: 'c2lnX2E=' }] },
    {
      role: 'tool',
      toolCallId: 'call_a',
      content: [text('36 rows'), imageBytes(new Uint8Array([72, 105]), 'image/png')],
    },
    { role: 'user', content: 'continue' },
  ],
};

const toolImageMultiRequest: ChatRequest = {
  model: 'gemini-2.0-flash',
  messages: [
    { role: 'user', content: 'Run both.' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'call_a', name: 'run_a', arguments: {}, signature: 'c2lnX2E=' },
        { id: 'call_b', name: 'run_b', arguments: {} },
      ],
    },
    { role: 'tool', toolCallId: 'call_a', content: [imageBytes(new Uint8Array([1, 2, 3]), 'image/png')] },
    {
      role: 'tool',
      toolCallId: 'call_b',
      content: [text('ok'), imageBytes(new Uint8Array([4, 5, 6]), 'image/jpeg')],
    },
    { role: 'user', content: 'next' },
  ],
};

// Text after an image: the response holds a placeholder and every part
// follows it in the order the tool returned them.
const toolImageInterleavedRequest: ChatRequest = {
  model: 'gemini-2.0-flash',
  messages: [
    { role: 'user', content: 'Inspect it.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call_a', name: 'inspect', arguments: {}, signature: 'c2lnX2E=' }] },
    {
      role: 'tool',
      toolCallId: 'call_a',
      content: [text('before'), imageBytes(new Uint8Array([72, 105]), 'image/png'), text('after')],
    },
  ],
};

// A turn whose first call carries no thought signature is unsigned: every call
// in it gets Gemini's skip-validator placeholder.
const toolImageUnsignedRequest: ChatRequest = {
  model: 'gemini-2.0-flash',
  messages: [
    { role: 'user', content: 'Run both.' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'call_a', name: 'run_a', arguments: {} },
        { id: 'call_b', name: 'run_b', arguments: {} },
      ],
    },
    { role: 'tool', toolCallId: 'call_a', content: [imageBytes(new Uint8Array([72, 105]), 'image/png')] },
    { role: 'tool', toolCallId: 'call_b', content: 'ok' },
  ],
};

// ── Video (Gemini user-content vectors) ────────────────────────────────
// Gemini natively accepts inline video as an ordinary multimodal part: bytes/
// base64 → `inlineData { mimeType, data(base64) }`, a URL → `fileData
// { mimeType, fileUri }` (GCS / YouTube / Files-API URIs only). Uses the
// same canonical binary-part mapping as an image.
const videoBytesRequest: ChatRequest = {
  model: 'gemini-2.0-flash',
  messages: [
    {
      role: 'user',
      content: [text('summarize this clip'), { type: 'video', source: { type: 'bytes', mediaType: 'video/mp4', data: new Uint8Array([0, 1, 2]) } }],
    },
  ],
};

const videoUrlRequest: ChatRequest = {
  model: 'gemini-2.0-flash',
  messages: [
    {
      role: 'user',
      content: [{ type: 'video', source: { type: 'url', url: 'gs://bucket/clip.mp4', mediaType: 'video/mp4' } }],
    },
  ],
};

export const googleContractFixtures: ContractFixtures = {
  name: 'google',
  // The fixture model is not reviewed, so it declares the input kinds the cases send.
  makeProvider: (fetchImpl) => google({ apiKey: 'AIza-contract', fetch: fetchImpl, inputModalities: ['image', 'file', 'audio', 'video'] }),

  base: {
    basicRequest,
    basicNativeRequest,
    // Google carries the model in the URL path, and `contents` replaces the
    // `messages` array — tell the base contract so its wire-shape invariant
    // checks the right key and skips the body-model assertion.
    modelInWireBody: false,
    wireMessagesKey: 'contents',
    basicNativeResponse,
    basicExpectedResponse: {
      provider: 'google',
      text: 'Hello!',
      finishReason: 'stop',
      usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 },
    },
    auth401Response: {
      status: 401,
      body: {
        error: { code: 401, status: 'UNAUTHENTICATED', message: 'API key not valid. Please pass a valid API key.' },
      },
    },
    rateLimit429Response: {
      status: 429,
      headers: { 'Retry-After': '5' },
      body: {
        error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource has been exhausted (e.g. check quota).' },
      },
    },
    contextOverflowResponse: {
      status: 400,
      body: {
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message:
            'The input token count (1052480) exceeds the maximum number of tokens allowed (1048576).',
        },
      },
    },
  },

  vision: {
    imageBytesRequest,
    imageBytesNativeResponse: basicNativeResponse,
    // Google emits `inlineData: { mimeType, data: "<base64>" }` — no literal
    // "base64" and no data: URL. Assert the bytes landed as a base64 string
    // inside an inlineData envelope.
    base64WireMarker: /"inlineData":\{[^}]*"data":"[A-Za-z0-9+/]+=*"/,
  },

  toolResultImages: {
    nativeResponse: basicNativeResponse,
    base64WireMarker: /"inlineData":\{[^}]*"data":"[A-Za-z0-9+/]+=*"/,
    cases: [
      {
        name: 'single_text_and_image',
        request: toolImageSingleRequest,
        nativeRequestSubset: {
          contents: [
            { role: 'user', parts: [{ text: 'Run the query.' }] },
            {
              role: 'model',
              parts: [{ functionCall: { id: 'call_a', name: 'run_query', args: {} }, thoughtSignature: 'c2lnX2E=' }],
            },
            {
              role: 'user',
              parts: [
                { functionResponse: { id: 'call_a', name: 'run_query', response: { result: '36 rows' } } },
                { inlineData: { mimeType: 'image/png', data: 'SGk=' } },
              ],
            },
            { role: 'user', parts: [{ text: 'continue' }] },
          ],
        },
      },
      {
        name: 'two_tool_results_batch',
        request: toolImageMultiRequest,
        nativeRequestSubset: {
          contents: [
            { role: 'user', parts: [{ text: 'Run both.' }] },
            {
              role: 'model',
              parts: [
                { functionCall: { id: 'call_a', name: 'run_a', args: {} }, thoughtSignature: 'c2lnX2E=' },
                { functionCall: { id: 'call_b', name: 'run_b', args: {} } },
              ],
            },
            // Both function responses batch into ONE user content, each
            // followed by its own attachments.
            {
              role: 'user',
              parts: [
                { functionResponse: { id: 'call_a', name: 'run_a', response: { result: '' } } },
                { inlineData: { mimeType: 'image/png', data: 'AQID' } },
                { functionResponse: { id: 'call_b', name: 'run_b', response: { result: 'ok' } } },
                { inlineData: { mimeType: 'image/jpeg', data: 'BAUG' } },
              ],
            },
            { role: 'user', parts: [{ text: 'next' }] },
          ],
        },
      },
      {
        name: 'text_image_text_keeps_order',
        request: toolImageInterleavedRequest,
        nativeRequestSubset: {
          contents: [
            { role: 'user', parts: [{ text: 'Inspect it.' }] },
            { role: 'model', parts: [{ functionCall: { id: 'call_a', name: 'inspect', args: {} }, thoughtSignature: 'c2lnX2E=' }] },
            {
              role: 'user',
              parts: [
                { functionResponse: { id: 'call_a', name: 'inspect', response: { result: '[tool returned 3 content part(s); they follow in order]' } } },
                { text: 'before' },
                { inlineData: { mimeType: 'image/png', data: 'SGk=' } },
                { text: 'after' },
              ],
            },
          ],
        },
      },
      {
        name: 'unsigned_turn_skips_validation',
        request: toolImageUnsignedRequest,
        nativeRequestSubset: {
          contents: [
            { role: 'user', parts: [{ text: 'Run both.' }] },
            {
              role: 'model',
              parts: [
                { functionCall: { id: 'call_a', name: 'run_a', args: {} }, thoughtSignature: 'c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=' },
                { functionCall: { id: 'call_b', name: 'run_b', args: {} }, thoughtSignature: 'c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=' },
              ],
            },
            {
              role: 'user',
              parts: [
                { functionResponse: { id: 'call_a', name: 'run_a', response: { result: '' } } },
                { inlineData: { mimeType: 'image/png', data: 'SGk=' } },
                { functionResponse: { id: 'call_b', name: 'run_b', response: { result: 'ok' } } },
              ],
            },
          ],
        },
      },
    ],
  },

  // ── Video (user-content, Google-only) ───────────────────────────────
  // Google is the only codec that natively encodes a `video` user part.
  // `bytes_video` → `inlineData` (base64); `url_video` → `fileData`. The suite
  // is gated on fixture presence (only Google supplies it), not a capability.
  // Every other codec rejects video via per-language unit tests, not vectors.
  video: {
    base64WireMarker: /"inlineData":\{[^}]*"data":"[A-Za-z0-9+/]+=*"/,
    cases: [
      {
        name: 'bytes_video',
        request: videoBytesRequest,
        nativeRequestSubset: {
          contents: [
            {
              role: 'user',
              parts: [{ text: 'summarize this clip' }, { inlineData: { mimeType: 'video/mp4', data: 'AAEC' } }],
            },
          ],
        },
      },
      {
        name: 'url_video',
        request: videoUrlRequest,
        nativeRequestSubset: {
          contents: [{ role: 'user', parts: [{ fileData: { fileUri: 'gs://bucket/clip.mp4', mimeType: 'video/mp4' } }] }],
        },
      },
    ],
  },

  // ── Streaming fixtures ──────────────────────────────────────────────
  // Plain SSE: each `data:` frame is a full GenerateContentResponse carrying
  // that step's incremental content and the serving `modelVersion`; the last
  // frame adds finishReason+usage.
  streaming: {
    basicRequest,
    basicStreamingSseBody: [
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hello"}]},"index":0}],"modelVersion":"gemini-2.0-flash"}',
      '',
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"!"}]},"finishReason":"STOP","index":0}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":2,"totalTokenCount":10},"modelVersion":"gemini-2.0-flash"}',
      '',
      '',
    ].join('\n'),

    // Valid delta → a top-level `error` envelope frame (Google's mid-stream
    // failure shape). The client surfaces it as a typed ServerError.
    midStreamErrorSseBody: [
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"partial"}]},"index":0}],"modelVersion":"gemini-2.0-flash"}',
      '',
      'data: {"error":{"code":503,"status":"UNAVAILABLE","message":"The service is currently unavailable."}}',
      '',
    ].join('\n'),
    // The fixed client-authored string every port must emit for a
    // mid-stream error envelope — upstream prose is dropped.
    midStreamErrorExpected: {
      subkind: 'ServerError',
      message: 'google stream: upstream sent an error payload',
    },
  },

  toolStreaming: {
    basicRequest,
    // Gemini sends a function call complete in a single frame. The stream
    // splits it into an identity delta + an arguments delta so the
    // accumulator sees the same announce-then-fill shape as other providers.
    // This frame also carries a sibling `thoughtSignature` on the identity
    // delta; the accumulator materializes it as `ToolCall.signature`, pinned by
    // `expectedToolCalls` below. The call's native `id` becomes its call id.
    toolCallStreamingSseBody: [
      'data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"id":"call_0","name":"get_weather","args":{"city":"Tokyo"}},"thoughtSignature":"c2lnLTEyMw=="}]},"finishReason":"STOP","index":0}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":8,"totalTokenCount":20},"modelVersion":"gemini-2.0-flash"}',
      '',
      '',
    ].join('\n'),
    expectedToolCalls: [{ id: 'call_0', name: 'get_weather', arguments: { city: 'Tokyo' }, signature: 'c2lnLTEyMw==' }],
  },

  // ── Tool-call thought signature (Gemini) ────────────────────────────
  // The per-call `thoughtSignature` round-trips as a sibling of `functionCall`,
  // stored verbatim on `ToolCall.signature`. This fixture is a fixed point:
  // the response's signature decodes in, and the request's signed assistant
  // tool call re-emits the same sibling on the wire.
  toolCallSignature: {
    request: {
      model: 'gemini-2.0-flash',
      messages: [
        { role: 'user', content: 'weather in Tokyo?' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'call_0', name: 'get_weather', arguments: { city: 'Tokyo' }, signature: 'c2lnLTEyMw==' }],
        },
      ],
    },
    nativeRequestSubset: {
      contents: [
        { role: 'user', parts: [{ text: 'weather in Tokyo?' }] },
        {
          role: 'model',
          parts: [{ functionCall: { id: 'call_0', name: 'get_weather', args: { city: 'Tokyo' } }, thoughtSignature: 'c2lnLTEyMw==' }],
        },
      ],
    },
    nativeResponse: {
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ functionCall: { id: 'call_0', name: 'get_weather', args: { city: 'Tokyo' } }, thoughtSignature: 'c2lnLTEyMw==' }],
          },
          finishReason: 'STOP',
          index: 0,
        },
      ],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      modelVersion: 'gemini-2.0-flash',
      responseId: 'resp-sig-1',
    },
    expectedToolCalls: [{ id: 'call_0', name: 'get_weather', arguments: { city: 'Tokyo' }, signature: 'c2lnLTEyMw==' }],
  },

  // ── Structured output fixtures ──────────────────────────────────────
  // Native JSON mode: request emits responseMimeType + responseJsonSchema;
  // response is a text part holding the JSON, which round-trips as
  // JSON-in-text with finishReason 'stop' and no tool calls.
  structuredOutput: {
    structuredRequest,
    structuredNativeRequest: {
      generationConfig: {
        responseMimeType: 'application/json',
        responseJsonSchema: structuredJsonSchema,
      },
    },
    structuredNativeResponse: {
      candidates: [
        {
          content: { role: 'model', parts: [{ text: '{"city":"Tokyo","population":37400068}' }] },
          finishReason: 'STOP',
          index: 0,
        },
      ],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 9, totalTokenCount: 21 },
      modelVersion: 'gemini-2.0-flash',
      responseId: 'resp_structured_1',
    },
    expectedParsed: { city: 'Tokyo', population: 37400068 },
  },

  // ── Reasoning ───────────────────────────────────────────────────────
  // thinkingConfig.thinkingBudget on the wire; the response returns a
  // `thought:true` part (reasoning TEXT) + thoughtsTokenCount. The signed
  // reasoning part is a mandatory replay-state carrier: it travels in the
  // response's `assistant.replay`, not as `reasoningSignature`.
  reasoning: {
    reasoningRequest: {
      model: 'gemini-2.5-flash',
      messages: [{ role: 'user', content: 'Think hard, then answer.' }],
      reasoning: { budgetTokens: 2048 },
    },
    reasoningNativeRequest: {
      generationConfig: { thinkingConfig: { thinkingBudget: 2048, includeThoughts: true } },
    },
    reasoningNativeResponse: {
      candidates: [
        {
          content: {
            role: 'model',
            parts: [
              {
                text: 'Let me reason about this carefully.',
                thought: true,
                thoughtSignature: 'c2lnLXJlYXNvbmluZw==',
              },
              { text: '42' },
            ],
          },
          finishReason: 'STOP',
          index: 0,
        },
      ],
      usageMetadata: {
        promptTokenCount: 15,
        candidatesTokenCount: 5,
        thoughtsTokenCount: 35,
        totalTokenCount: 55,
      },
      modelVersion: 'gemini-2.5-flash',
      responseId: 'resp_reasoning_1',
    },
    // Gemini reports candidatesTokenCount (visible, 5) and thoughtsTokenCount
    // (reasoning, 35) SEPARATELY. OpenAI convention folds them: output =
    // 5 + 35 = 40, with reasoning (35) a subset. total (55) = prompt (15) + 40.
    expectedReasoning: {
      reasoning: 'Let me reason about this carefully.',
      reasoningOutputTokens: 35,
      outputTokens: 40,
    },
  },
};
