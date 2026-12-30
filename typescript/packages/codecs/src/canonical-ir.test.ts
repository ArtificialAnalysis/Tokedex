import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "vitest";
import { ConfigurationError, REASONING_EFFORTS, type ChatRequest } from "@tokedex/core";
import {
  createInvocationSecretRegistry,
  FidelityError,
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponse,
  type FidelityIssue,
  type CanonicalResponseRequest,
  type CanonicalStreamEvent,
  type InputItem,
  type ModelStreamEvent,
  type ProviderIngressContext,
  type ProviderProfile,
  type SensitiveReference,
} from "@tokedex/core/ir";
import { createChatSdkStreamProjector } from './openai-chat/sdk/stream-projector.js';
import { decodeChatSdkRequest } from './openai-chat/sdk/decode-request.js';
import { encodeChatSdkResponse, encodeReplayableChatSdkResponse } from './openai-chat/sdk/encode-response.js';
import { analyzeOpenAiChatRequest } from './openai-chat/provider/analyze-request.js';
import { createOpenAiChatStreamDecoder } from './openai-chat/provider/stream-decoder.js';
import { decodeOpenAiChatResponse } from './openai-chat/provider/decode-response.js';
import { encodeOpenAiChatRequest as encodeOpenAiChatRequestCanonical } from './openai-chat/provider/encode-request.js';
import { OPENAI_CHAT_PROFILE } from './openai-chat/provider/profile.js';
import { analyzeResponsesRequest } from './responses/provider/analyze-request.js';
import { createResponsesStreamDecoder } from './responses/provider/stream-decoder.js';
import { decodeResponsesEvent } from './responses/provider/decode-event.js';
import { encodeResponsesRequest as encodeResponsesRequestCanonical } from './responses/provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from './responses/provider/profile.js';
import { ANTHROPIC_MESSAGES_PROFILE } from './anthropic/provider/profile.js';
import { analyzeAnthropicRequest as analyzeAnthropicRequestCanonical } from './anthropic/provider/analyze-request.js';
import { createAnthropicStreamDecoder } from './anthropic/provider/stream-decoder.js';
import { decodeAnthropicResponse } from './anthropic/provider/decode-response.js';
import { encodeAnthropicRequest as encodeAnthropicRequestCanonical } from './anthropic/provider/encode-request.js';
import type { AnthropicMessagesWire } from "./anthropic/messages-wire.js";
import { messagesWireForModel, reviewedMessagesWire } from "./anthropic/messages-wire.fixtures.js";
import {
  REVIEWED_ANTHROPIC_MAX_OUTPUT_TOKENS,
  REVIEWED_ANTHROPIC_MESSAGES_WIRE,
  REVIEWED_ANTHROPIC_MODEL_ALIASES,
} from "./anthropic/reviewed-anthropic-facts.generated.js";
import { decodeRequest as decodeAnthropicPublicRequest } from "./anthropic/decode-request.js";
import { analyzeGeminiRequest } from './google/provider/analyze-request.js';
import { createGeminiStreamDecoder } from './google/provider/stream-decoder.js';
import { decodeGeminiResponse } from './google/provider/decode-response.js';
import { encodeGeminiRequest as encodeGeminiRequestCanonical } from './google/provider/encode-request.js';
import type { GeminiRequestOptions } from './google/provider/request-options.js';
import { GEMINI_PROFILE } from './google/provider/profile.js';

const target = "https://provider.test/v1/generate";

describe('Google thought-summary control target admission', () => {
  const request: CanonicalResponseRequest = {
    model: 'admitted-model', input: 'hi', reasoning: { includeThoughts: false },
  };

  it('is rejected by non-Google canonical codecs before provider credentials or transport', () => {
    for (const analyze of [analyzeAnthropicRequest, analyzeOpenAiChatRequest, analyzeResponsesRequest]) {
      const report = analyze(request);
      assert.equal(report.fidelity, 'unsupported');
      assert.equal(report.issues.some((issue) => issue.path === '$.reasoning.includeThoughts'), true);
    }
  });
});

describe('SDK assistant replay projection', () => {
  it('round-trips ordered signed assistant items without using the flat convenience lanes', () => {
    const result = {
      responses: [{
        id: 'resp_replay', object: 'response', provider: 'google', model: 'gemini-test', createdAt: 1,
        status: 'completed', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        output: [
          { type: 'message', id: 'msg_replay', assistantMessageId: 'am_replay', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'visible', annotations: [], providerState: [{ type: 'google.thought_signature', signature: 'TEXT_SIG', encoding: 'base64' }] }] },
          { type: 'function_call', id: 'call_replay', assistantMessageId: 'am_replay', status: 'completed', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{}', providerState: [{ type: 'google.thought_signature', signature: 'CALL_SIG', encoding: 'base64' }] },
        ],
        termination: { reason: 'tool_calls' },
      }], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    } as const;
    const chat = encodeReplayableChatSdkResponse(result);
    assert.equal(chat.assistant?.replay?.items[0]?.type, 'message');
    assert.equal(chat.assistant?.replay?.items[1]?.type, 'function_call');
    const decoded = decodeChatSdkRequest({ model: 'gemini-test', messages: [chat.assistant] });
    assert.deepEqual(decoded.input, chat.assistant?.replay?.items);
  });

  it('rejects a convenience view that was changed after replay projection', () => {
    const assistant = {
      role: 'assistant' as const,
      content: 'visible',
      replay: {
        schemaVersion: 1 as const,
        assistantMessageId: 'am_replay',
        items: [{ type: 'message' as const, id: 'msg_replay', assistantMessageId: 'am_replay', role: 'assistant' as const, status: 'completed' as const, content: [{ type: 'output_text' as const, text: 'actual', annotations: [] }] }],
      },
    };
    assert.throws(
      () => decodeChatSdkRequest({ model: 'gemini-test', messages: [assistant] }),
      /assistant replay convenience view/,
    );
  });


  it('accepts a summary-only reasoning convenience view from its authoritative replay', () => {
    const result = {
      responses: [{
        id: 'resp_summary', object: 'response' as const, provider: 'openai', model: 'gpt-test', createdAt: 1,
        status: 'completed' as const, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        output: [{ type: 'reasoning' as const, id: 'reasoning_summary', assistantMessageId: 'am_summary', status: 'completed' as const, content: [], summary: [{ type: 'summary_text' as const, text: 'summary' }] }],
        termination: { reason: 'stop' as const },
      }], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    };
    const chat = encodeReplayableChatSdkResponse(result);
    assert.equal(chat.assistant?.reasoning, 'summary');
    assert.deepEqual(decodeChatSdkRequest({ model: 'gpt-test', messages: [chat.assistant] }).input, chat.assistant?.replay?.items);
  });

  it('uses content-or-summary per ordered reasoning item for the replay convenience view', () => {
    const reasoning = (id: string, content: string, summary: string) => ({
      type: 'reasoning' as const, id, assistantMessageId: 'am_reasoning', status: 'completed' as const,
      content: content === '' ? [] : [{ type: 'reasoning_text' as const, text: content }],
      summary: summary === '' ? [] : [{ type: 'summary_text' as const, text: summary }],
    });
    const result = {
      responses: [{
        id: 'resp_reasoning_view', object: 'response' as const, provider: 'openai', model: 'gpt-test', createdAt: 1,
        status: 'completed' as const, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        output: [reasoning('content', 'content', ''), reasoning('summary', '', 'summary'), reasoning('both', 'kept', 'ignored')],
        termination: { reason: 'stop' as const },
      }], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    };
    const chat = encodeReplayableChatSdkResponse(result);
    assert.equal(chat.assistant?.reasoning, 'contentsummarykept');
    assert.deepEqual(decodeChatSdkRequest({ model: 'gpt-test', messages: [chat.assistant] }).input, chat.assistant?.replay?.items);
  });

  it('attaches the same content-or-summary replay turn at a replayable stream terminal', () => {
    const projector = createChatSdkStreamProjector(true);
    const response = {
      id: 'resp_reasoning_stream', object: 'response' as const, provider: 'openai', model: 'gpt-test', createdAt: 1,
      status: 'completed' as const, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      output: [{ type: 'reasoning' as const, id: 'reasoning_stream', assistantMessageId: 'am_stream', status: 'completed' as const,
        content: [{ type: 'reasoning_text' as const, text: 'content' }], summary: [{ type: 'summary_text' as const, text: 'summary' }] }],
      termination: { reason: 'stop' as const },
    };
    const wrap = (event: CanonicalStreamEvent): ModelStreamEvent => ({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event });
    projector.project(wrap({ type: 'response.created', sequenceNumber: 0, responseId: response.id, response: { ...response, status: 'in_progress', output: [] } }));
    const terminal = projector.project(wrap({ type: 'response.completed', sequenceNumber: 1, responseId: response.id, response }))[0];
    assert.equal(terminal?.assistant?.reasoning, 'content');
    assert.deepEqual(decodeChatSdkRequest({ model: 'gpt-test', messages: [terminal.assistant] }).input, terminal?.assistant?.replay?.items);
  });

  it('keeps opening Chat arguments separate from replays, signatures and completion-only arguments', () => {
    const projector = createChatSdkStreamProjector();
    const project = (event: CanonicalStreamEvent) => projector.project({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event });
    const first = { responseId: 'resp', outputIndex: 0, itemId: 'a' };
    const second = { responseId: 'resp', outputIndex: 1, itemId: 'b' };
    const item = { type: 'function_call', assistantMessageId: 'am', status: 'in_progress', callIdSource: 'provider', name: 'lookup' } as const;
    const prefix = '{"key":';
    assert.deepEqual(project({ type: 'response.output_item.added', ...first, sequenceNumber: 0,
      item: { ...item, id: 'a', callId: 'call_a', arguments: '' } }),
    [{ toolCallDelta: { index: 0, id: 'call_a', name: 'lookup', argumentsChunk: '' } }]);
    assert.deepEqual(project({ type: 'response.output_item.added', ...second, sequenceNumber: 1,
      item: { ...item, id: 'b', callId: 'call_b', arguments: prefix } }),
    [{ toolCallDelta: { index: 1, id: 'call_b', name: 'lookup', argumentsChunk: prefix } }]);
    assert.deepEqual(project({ type: 'response.provider_replay_state.added', ...first, sequenceNumber: 2,
      state: { type: 'google.thought_signature', encoding: 'base64', signature: 'sig' } }),
    [{ toolCallDelta: { index: 0, signature: 'sig' } }]);
    assert.deepEqual(project({ type: 'response.function_call_arguments.delta', ...second, sequenceNumber: 3, delta: prefix }), []);
    assert.deepEqual(project({ type: 'response.function_call_arguments.done', ...first, sequenceNumber: 4, name: 'lookup', value: '{}' }),
      [{ toolCallDelta: { index: 0, argumentsChunk: '{}' } }]);
    assert.deepEqual(project({ type: 'response.function_call_arguments.delta', ...second, sequenceNumber: 5, delta: '"value"}' }),
      [{ toolCallDelta: { index: 1, argumentsChunk: '"value"}' } }]);
  });

  it('suppresses a split replay of complete Chat arguments while forwarding a nested object', () => {
    const fragments = (opening: string, parts: string[]) => {
      const projector = createChatSdkStreamProjector();
      const call = { responseId: 'resp', outputIndex: 0, itemId: 'a' };
      const events: CanonicalStreamEvent[] = [
        { type: 'response.output_item.added', ...call, sequenceNumber: 0, item: {
          type: 'function_call', id: 'a', assistantMessageId: 'am', status: 'in_progress',
          callId: 'call_a', callIdSource: 'provider', name: 'lookup', arguments: opening,
        } },
        ...parts.map((delta, i) => ({ type: 'response.function_call_arguments.delta' as const, ...call, sequenceNumber: i + 1, delta })),
      ];
      return events.flatMap((event) => projector.project({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event }))
        .map((delta) => delta.toolCallDelta?.argumentsChunk);
    };
    assert.deepEqual(fragments('{"x":1}', ['{', '"x":', '1}']), ['{"x":1}']);
    assert.deepEqual(fragments('{"x":1}', ['{', '', '"x":1}']), ['{"x":1}', '']);
    assert.deepEqual(fragments('{"x":', ['{', '"y":1}}']), ['{"x":', '{', '"y":1}}']);
  });

  it('admits signed output text in both SDK stream projectors and carries the signature only in canonical replay', () => {
    const wrap = (event: CanonicalStreamEvent): ModelStreamEvent => ({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event });
    const item = { type: 'message' as const, id: 'message_stream_state', assistantMessageId: 'am_stream_state', status: 'in_progress' as const, role: 'assistant' as const, content: [] };
    const signature = { type: 'google.thought_signature' as const, signature: 'sig', encoding: 'base64' as const };
    const signedPart = { type: 'output_text' as const, text: 'signed', annotations: [], providerState: [signature] as const };
    const started = (replayable: boolean) => {
      const projector = createChatSdkStreamProjector(replayable);
      projector.project(wrap({ type: 'response.created', sequenceNumber: 0, responseId: 'resp_stream_state', response: { id: 'resp_stream_state', object: 'response', provider: 'google', model: 'gemini', createdAt: 1, status: 'in_progress', output: [] } }));
      projector.project(wrap({ type: 'response.output_item.added', sequenceNumber: 1, responseId: 'resp_stream_state', outputIndex: 0, item }));
      return projector;
    };
    const part = wrap({ type: 'response.content_part.added', sequenceNumber: 2, responseId: 'resp_stream_state', itemId: item.id, outputIndex: 0, contentIndex: 0, part: signedPart });
    assert.deepEqual(started(true).project(part), [{ text: 'signed' }]);
    assert.deepEqual(started(false).project(part), [{ text: 'signed' }]);
    const replayState = wrap({ type: 'response.provider_replay_state.added', sequenceNumber: 3, responseId: 'resp_stream_state', itemId: item.id, outputIndex: 0, contentIndex: 0, state: signature });
    assert.deepEqual(started(false).project(replayState), []);
  });
});

const encodeOpenAiChatRequest = (
  request: CanonicalResponseRequest,
  profile: ProviderProfile = OPENAI_CHAT_PROFILE,
) =>
  encodeOpenAiChatRequestCanonical(
    request,
    providerEgressContext(
      profile,
      target,
      undefined,
      fidelityDecision(profile, fidelityReport()),
    ),
  );
const encodeResponsesRequest = (
  request: CanonicalResponseRequest,
  profile: ProviderProfile = OPENAI_RESPONSES_PROFILE,
  resolve?: (reference: SensitiveReference) => string,
) =>
  encodeResponsesRequestCanonical(
    request,
    providerEgressContext(
      profile,
      target,
      resolve === undefined ? undefined : { resolve },
      fidelityDecision(profile, fidelityReport()),
    ),
  );
// The Anthropic analysis always reports the maximum a request that states none
// will be sent. That is disclosure of a provider default, not a finding about
// the request, so assertions about findings read past it.
const findings = (report: { readonly issues: readonly FidelityIssue[] }) =>
  report.issues.filter((issue) => issue.code !== "provider.max_output_tokens.provider_default");

// The maximum output tokens a compiled Anthropic binding supplies from its
// deployment's reviewed model fact.
const REVIEWED_MAX_OUTPUT_TOKENS = 128_000;
// A served model whose reviewed record takes a manual thinking block, and a
// reviewed alias of it.
const MANUAL_BUDGET_MODEL = [...REVIEWED_ANTHROPIC_MESSAGES_WIRE].find(([, wire]) => wire.thinkingBlock === "accepted")![0];
const MANUAL_BUDGET_ALIAS = [...REVIEWED_ANTHROPIC_MODEL_ALIASES].find(([, target]) => target === MANUAL_BUDGET_MODEL)![0];
// A request is analysed and encoded as a compiled deployment of its model
// would: with that model's reviewed wire record, or none for an unserved id.
function analyzeAnthropicRequest(
  request: CanonicalResponseRequest,
  profile: ProviderProfile = ANTHROPIC_MESSAGES_PROFILE,
  policy: "strict" | "best_effort" = "strict",
  wire: AnthropicMessagesWire | undefined = messagesWireForModel(request.model),
) {
  return analyzeAnthropicRequestCanonical(request, profile, policy, wire);
}
const encodeAnthropicRequest = (
  request: CanonicalResponseRequest,
  profile: ProviderProfile = ANTHROPIC_MESSAGES_PROFILE,
  policy: "strict" | "best_effort" = "strict",
  maxOutputTokens: number | null = REVIEWED_MAX_OUTPUT_TOKENS,
  wire: AnthropicMessagesWire | undefined = messagesWireForModel(request.model),
) => {
  const report = analyzeAnthropicRequest(request, profile, policy, wire);
  return encodeAnthropicRequestCanonical(
    request,
    providerEgressContext(
      profile,
      target,
      undefined,
      fidelityDecision(profile, report, policy),
      maxOutputTokens ?? undefined,
    ),
    wire,
  );
};
const encodeGeminiRequest = (
  request: CanonicalResponseRequest,
  profile: ProviderProfile = GEMINI_PROFILE,
  policy: "strict" | "best_effort" = "strict",
  options: GeminiRequestOptions = {},
) => {
  const report = analyzeGeminiRequest(request, profile, policy, options);
  return encodeGeminiRequestCanonical(
    request,
    providerEgressContext(
      profile,
      target,
      undefined,
      fidelityDecision(profile, report, policy),
    ),
    options,
  );
};

function context(
  provider: string,
  dialect: ProviderProfile["dialect"],
): ProviderIngressContext {
  const usage =
    dialect === "anthropic.messages"
      ? {
          inputTokens: "cache_exclusive" as const,
          outputTokens: "reasoning_inclusive" as const,
          streaming: "cumulative" as const,
        }
      : dialect === "openai.chat_completions"
        ? {
            inputTokens: "cache_inclusive" as const,
            outputTokens: "infer_from_total" as const,
            streaming: "cumulative" as const,
          }
        : dialect === "google.gemini"
          ? {
              inputTokens: "cache_inclusive" as const,
              outputTokens: "reasoning_exclusive" as const,
              streaming: "cumulative" as const,
            }
          : {
              inputTokens: "cache_inclusive" as const,
              outputTokens: "reasoning_inclusive" as const,
              streaming: "cumulative" as const,
            };
  const profile: ProviderProfile = {
    id: `${provider}:test`,
    provider,
    dialect,
    capabilities: {},
    usage,
  };
  const ids = new Map<string, string>();
  return {
    profile,
    publicResponseIdFor(coordinate) {
      const key = `${coordinate.inputIndex}:${coordinate.candidateIndex}`;
      const id = ids.get(key) ?? `resp_${key.replace(":", "_")}`;
      ids.set(key, id);
      return id;
    },
  };
}

const sdkChatRequest = (
  providerOptions: ChatRequest["providerOptions"],
): ChatRequest => ({
  model: "gpt-test",
  messages: [{ role: "user", content: "hello" }],
  ...(providerOptions !== undefined ? { providerOptions } : {}),
});

describe("SDK Chat canonical bridge", () => {

  it("accepts the established prompt-cache camel alias and rejects alias collisions", () => {
    const camel = decodeChatSdkRequest(
      sdkChatRequest({
        openai: { promptCacheOptions: { mode: null, ttl: "1h" } },
      }),
    );
    assert.deepEqual(camel.promptCache, { mode: null, ttl: "1h" });
    assert.throws(
      () =>
        decodeChatSdkRequest(
          sdkChatRequest({
            openai: {
              promptCacheOptions: { mode: "one" },
              prompt_cache_options: { mode: "two" },
            },
          }),
        ),
      (error: unknown) =>
        error instanceof TypeError &&
        error.message ===
          "$.providerOptions.openai: cannot specify both promptCacheOptions and prompt_cache_options",
    );
  });


  it("preserves unknown namespaces and unknown fields in known namespaces as fail-closed options", () => {
    const request = decodeChatSdkRequest(
      sdkChatRequest({
        openai: {
          future_option: { enabled: true },
          prompt_cache_mode: "unsupported-top-level",
          prompt_cache_options: { mode: "explicit", future_nested: true },
        },
        compatibleVendor: { routing_tier: "priority" },
      }),
    );
    assert.deepEqual(request.providerOptions, {
      other: {
        openai: {
          future_option: { enabled: true },
          prompt_cache_mode: "unsupported-top-level",
          prompt_cache_options: { future_nested: true },
        },
        compatibleVendor: { routing_tier: "priority" },
      },
    });
    const analysis = analyzeResponsesRequest(request);
    assert.equal(analysis.fidelity, "unsupported");
    assert.equal(
      analysis.issues.some((issue) => issue.path === "$.providerOptions.other"),
      true,
    );
  });

  it("rejects malformed provider namespaces at stable source paths", () => {
    for (const namespace of ["openai", "anthropic", "google"] as const) {
      const malformed = sdkChatRequest({
        [namespace]: null,
      } as unknown as ChatRequest["providerOptions"]);
      assert.throws(
        () => decodeChatSdkRequest(malformed),
        (error: unknown) =>
          error instanceof TypeError &&
          error.message ===
            `$.providerOptions.${namespace}: expected an object`,
      );
    }
  });

  it("preserves explicit null JSON-schema strictness through Chat and Responses mappings", () => {
    const request = decodeChatSdkRequest({
      model: "gpt-test",
      messages: [{ role: "user", content: "hello" }],
      responseFormat: {
        jsonSchema: { type: "object" },
        name: "answer",
        strict: null,
      },
    });
    assert.deepEqual(request.text?.format, {
      type: "json_schema",
      name: "answer",
      schema: { type: "object" },
      strict: null,
    });
    assert.deepEqual(encodeResponsesRequest(request)["text"], {
      format: {
        type: "json_schema",
        name: "answer",
        schema: { type: "object" },
        strict: null,
      },
    });
  });


  it("fails closed for unsupported Chat response semantics instead of dropping them", () => {
    const base = {
      id: "resp_projection",
      object: "response" as const,
      provider: "test",
      model: "gpt-test",
      createdAt: 1,
      status: "completed" as const,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    };
    const reasoning = {
      type: "reasoning" as const,
      id: "reasoning_projection",
      assistantMessageId: "am_projection",
      status: "completed" as const,
      content: [{ type: "reasoning_text" as const, text: "think" }],
      summary: [{ type: "summary_text" as const, text: "summary" }],
    };
    const summaryOnly = {
      ...reasoning,
      content: [],
      encryptedContent: "private-openai-state",
    };
    const finalAnswer = {
      type: "message" as const,
      id: "message_final_answer",
      assistantMessageId: "am_projection",
      status: "completed" as const,
      role: "assistant" as const,
      phase: "final_answer" as const,
      content: [{ type: "output_text" as const, text: "answer", annotations: [] }],
    };
    const projectedFinalAnswer = encodeChatSdkResponse({
      responses: [{ ...base, output: [finalAnswer] }],
      coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    });
    assert.equal(projectedFinalAnswer.text, "answer");
    const replayedFinalAnswer = projectedFinalAnswer.assistant?.replay?.items[0];
    assert.equal(replayedFinalAnswer?.type, "message");
    if (replayedFinalAnswer?.type === "message")
      assert.equal(replayedFinalAnswer.phase, "final_answer");
    const commentary = { ...finalAnswer, id: "message_commentary", phase: "commentary" as const, content: [{ type: "output_text" as const, text: "preamble", annotations: [] }] };
    const tool = { type: "function_call" as const, id: "call_projection", assistantMessageId: "am_projection", status: "completed" as const, callId: "call_projection", callIdSource: "provider" as const, name: "lookup", arguments: "{}" };
    const projectedPhases = encodeChatSdkResponse({
      responses: [{ ...base, output: [commentary, finalAnswer, tool], termination: { reason: "tool_calls" as const } }],
      coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    });
    assert.equal(projectedPhases.text, "preambleanswer");
    assert.deepEqual(projectedPhases.assistant?.replay?.items.map((item) => item.type === "message" ? item.phase : item.type), ["commentary", "final_answer", "function_call"]);
    assert.throws(
      () =>
        encodeChatSdkResponse({
          responses: [{ ...base, output: [summaryOnly] }],
          coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
        }),
      (error: unknown) =>
        error instanceof FidelityError &&
        error.issues.some(
          (issue) =>
            issue.code === "gateway.fidelity.encrypted_reasoning_projection" &&
            issue.path.endsWith(".encryptedContent"),
        ),
    );
    const googleState = {
      ...reasoning,
      summary: [],
      content: [
        {
          type: "reasoning_text" as const,
          text: "gemini reasoning",
          providerState: [
            {
              type: "google.thought_signature" as const,
              signature: "private",
              encoding: "base64" as const,
            },
          ] as const,
        },
      ],
    };
    // A Gemini thought signature on a thought/text part is optional replay
    // state Google never requires back, so the public projection omits it.
    assert.equal(
      encodeChatSdkResponse({
        responses: [{ ...base, output: [googleState] }],
        coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
      }).reasoning,
      "gemini reasoning",
    );
    assert.throws(
      () =>
        encodeChatSdkResponse({
          responses: [{ ...base, output: [reasoning] }],
          coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
        }),
      (error: unknown) =>
        error instanceof FidelityError &&
        error.issues.some((issue) => issue.path.endsWith(".summary")),
    );
    const signed = {
      ...reasoning,
      summary: [],
      providerState: [
        { type: "anthropic.thinking" as const, signature: "one" },
        { type: "anthropic.thinking" as const, signature: "two" },
      ],
    } as unknown as CanonicalResponse["output"][number];
    assert.throws(
      () =>
        encodeChatSdkResponse({
          responses: [{ ...base, output: [signed] }],
          coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
        }),
      (error: unknown) =>
        error instanceof FidelityError &&
        error.issues.some((issue) => issue.feature.includes("replay state")),
    );
    const finalAnswerStream = createChatSdkStreamProjector();
    const finalAnswerStreaming = {
      ...finalAnswer,
      id: "message_final_answer_stream",
      status: "in_progress" as const,
      content: [],
    };
    const stream = (event: CanonicalStreamEvent): ModelStreamEvent => ({
      responseIndex: 0,
      inputIndex: 0,
      candidateIndex: 0,
      event,
    });
    assert.deepEqual(
      finalAnswerStream.project(
        stream({
          type: "response.output_item.added",
          sequenceNumber: 0,
          responseId: base.id,
          outputIndex: 0,
          item: { ...finalAnswerStreaming, phase: "commentary" as const },
        }),
      ),
      [],
    );
    assert.deepEqual(
      finalAnswerStream.project(
        stream({
          type: "response.output_text.delta",
          sequenceNumber: 1,
          responseId: base.id,
          itemId: finalAnswerStreaming.id,
          outputIndex: 0,
          contentIndex: 0,
          delta: "answer",
        }),
      ),
      [{ text: "answer" }],
    );
    assert.deepEqual(finalAnswerStream.project(stream({ type: "response.output_item.done", sequenceNumber: 2, responseId: base.id, outputIndex: 0, item: { ...finalAnswerStreaming, status: "completed" as const, phase: "commentary" as const, content: [{ type: "output_text" as const, text: "answer", annotations: [] }] } })), []);
    const finalItem = createChatSdkStreamProjector();
    assert.deepEqual(finalItem.project(stream({ type: "response.output_item.added", sequenceNumber: 0, responseId: base.id, outputIndex: 0, item: finalAnswerStreaming })), []);
    assert.deepEqual(finalItem.project(stream({ type: "response.output_item.done", sequenceNumber: 1, responseId: base.id, outputIndex: 0, item: { ...finalAnswerStreaming, status: "completed" as const, content: [] } })), []);
    const terminalPhases = createChatSdkStreamProjector();
    assert.deepEqual(terminalPhases.project(stream({ type: "response.completed", sequenceNumber: 0, responseId: base.id, response: { ...base, output: [commentary, finalAnswer, tool], termination: { reason: "tool_calls" as const } } })), [{ finishReason: "tool_calls", usage: base.usage }]);
    const paused = {
      ...base,
      output: [],
      termination: { reason: "pause" as const, nativeReason: "pause_turn" },
    };
    assert.throws(
      () =>
        encodeChatSdkResponse({
          responses: [paused],
          coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
        }),
      (error: unknown) =>
        error instanceof FidelityError &&
        error.issues.some((issue) => issue.feature === "provider pause"),
    );
    const projector = createChatSdkStreamProjector();
    assert.throws(
      () =>
        projector.project({
          responseIndex: 0,
          inputIndex: 0,
          candidateIndex: 0,
          event: {
            type: "response.completed",
            sequenceNumber: 0,
            responseId: paused.id,
            response: paused,
          },
        }),
      FidelityError,
    );
  });

  it("projects summaries and rejects unrepresentable replay or hidden tool metadata in Chat streams", () => {
    const projector = createChatSdkStreamProjector();
    const responseId = "resp_stream_projection";
    const reasoningItem = {
      type: "reasoning" as const,
      id: "reasoning_stream_projection",
      assistantMessageId: "am_stream_projection",
      status: "in_progress" as const,
      content: [],
      summary: [],
    };
    const wrap = (event: CanonicalStreamEvent): ModelStreamEvent => ({
      responseIndex: 0,
      inputIndex: 0,
      candidateIndex: 0,
      event,
    });
    projector.project(
      wrap({
        type: "response.created",
        sequenceNumber: 0,
        responseId,
        response: {
          id: responseId,
          object: "response",
          provider: "test",
          model: "gpt-test",
          createdAt: 1,
          status: "in_progress",
          output: [],
        },
      }),
    );
    projector.project(
      wrap({
        type: "response.output_item.added",
        sequenceNumber: 1,
        responseId,
        outputIndex: 0,
        item: reasoningItem,
      }),
    );
    assert.deepEqual(
      projector.project(
        wrap({
          type: "response.reasoning_summary_text.delta",
          sequenceNumber: 2,
          responseId,
          itemId: reasoningItem.id,
          outputIndex: 0,
          contentIndex: 0,
          summaryIndex: 0,
          delta: "summary",
        }),
      ),
      [{ reasoning: "summary" }],
    );

    const google = createChatSdkStreamProjector();
    google.project(
      wrap({
        type: "response.created",
        sequenceNumber: 0,
        responseId,
        response: {
          id: responseId,
          object: "response",
          provider: "test",
          model: "gpt-test",
          createdAt: 1,
          status: "in_progress",
          output: [],
        },
      }),
    );
    google.project(
      wrap({
        type: "response.output_item.added",
        sequenceNumber: 1,
        responseId,
        outputIndex: 0,
        item: reasoningItem,
      }),
    );
    assert.throws(
      () =>
        google.project(
          wrap({
            type: "response.provider_replay_state.added",
            sequenceNumber: 2,
            responseId,
            itemId: reasoningItem.id,
            outputIndex: 0,
            state: {
              type: "google.thought_signature",
              signature: "private",
              encoding: "base64",
            },
          }),
        ),
      FidelityError,
    );

    const foreign = createChatSdkStreamProjector();
    foreign.project(
      wrap({
        type: "response.created",
        sequenceNumber: 0,
        responseId,
        response: {
          id: responseId,
          object: "response",
          provider: "test",
          model: "gpt-test",
          createdAt: 1,
          status: "in_progress",
          output: [],
        },
      }),
    );
    foreign.project(
      wrap({
        type: "response.output_item.added",
        sequenceNumber: 1,
        responseId,
        outputIndex: 0,
        item: reasoningItem,
      }),
    );
    assert.throws(
      () =>
        foreign.project(
          wrap({
            type: "response.provider_replay_state.added",
            sequenceNumber: 2,
            responseId,
            itemId: reasoningItem.id,
            outputIndex: 0,
            state: {
              type: "openai.reasoning",
              itemId: reasoningItem.id,
              encryptedContent: "foreign",
            },
          }),
        ),
      FidelityError,
    );

    const hiddenTool = createChatSdkStreamProjector();
    assert.throws(
      () =>
        hiddenTool.project(
          wrap({
            type: "response.output_item.added",
            sequenceNumber: 0,
            responseId,
            outputIndex: 0,
            item: {
              type: "function_call",
              id: "call_item",
              assistantMessageId: "am",
              status: "in_progress",
              callId: "call",
              callIdSource: "provider",
              name: "inspect",
              arguments: "{}",
              namespace: "hidden",
            },
          }),
        ),
      FidelityError,
    );
  });

  it("rejects a second reasoning representation before publishing it in Chat streams", () => {
    const projector = createChatSdkStreamProjector();
    const responseId = "resp_mixed_reasoning";
    const itemId = "reasoning_mixed";
    const wrap = (event: CanonicalStreamEvent): ModelStreamEvent => ({
      responseIndex: 0,
      inputIndex: 0,
      candidateIndex: 0,
      event,
    });
    projector.project(
      wrap({
        type: "response.output_item.added",
        sequenceNumber: 0,
        responseId,
        outputIndex: 0,
        item: {
          type: "reasoning",
          id: itemId,
          assistantMessageId: "am_mixed",
          status: "in_progress",
          content: [],
          summary: [],
        },
      }),
    );
    assert.deepEqual(
      projector.project(
        wrap({
          type: "response.reasoning_text.delta",
          sequenceNumber: 1,
          responseId,
          itemId,
          outputIndex: 0,
          contentIndex: 0,
          delta: "content",
        }),
      ),
      [{ reasoning: "content" }],
    );
    assert.throws(
      () =>
        projector.project(
          wrap({
            type: "response.reasoning_summary_text.delta",
            sequenceNumber: 2,
            responseId,
            itemId,
            outputIndex: 0,
            contentIndex: 0,
            summaryIndex: 0,
            delta: "summary",
          }),
        ),
      FidelityError,
    );
  });

  it("rejects repeated supported replay state in a Chat stream", () => {
    const projector = createChatSdkStreamProjector();
    const responseId = "resp_replay_projection";
    const item = {
      type: "reasoning" as const,
      id: "reasoning_replay_projection",
      assistantMessageId: "am",
      status: "in_progress" as const,
      content: [],
      summary: [],
    };
    const wrap = (event: CanonicalStreamEvent): ModelStreamEvent => ({
      responseIndex: 0,
      inputIndex: 0,
      candidateIndex: 0,
      event,
    });
    projector.project(
      wrap({
        type: "response.output_item.added",
        sequenceNumber: 0,
        responseId,
        outputIndex: 0,
        item,
      }),
    );
    const replay = {
      type: "response.provider_replay_state.added" as const,
      sequenceNumber: 1,
      responseId,
      itemId: item.id,
      outputIndex: 0,
      state: { type: "anthropic.thinking" as const, signature: "sig" },
    };
    assert.deepEqual(projector.project(wrap(replay)), [
      { reasoningSignature: "sig" },
    ]);
    assert.throws(
      () => projector.project(wrap({ ...replay, sequenceNumber: 2 })),
      FidelityError,
    );
  });

});

describe("Anthropic and Google history phase projection", () => {
  it("encodes both assistant message phases as visible text without a phase carrier", () => {
    const request: CanonicalResponseRequest = {
      model: "model",
      input: [
        { type: "message", role: "assistant", assistantMessageId: "am_phase", phase: "commentary", content: "preamble" },
        { type: "message", role: "assistant", assistantMessageId: "am_phase", phase: "final_answer", content: "answer" },
      ],
    };
    const anthropic = encodeAnthropicRequest(request);
    assert.deepEqual(anthropic["messages"], [{ role: "assistant", content: [{ type: "text", text: "preamble" }, { type: "text", text: "answer" }] }]);
    const google = encodeGeminiRequest(request);
    assert.deepEqual(google["contents"], [{ role: "model", parts: [{ text: "preamble" }, { text: "answer" }] }]);
    assert.equal(JSON.stringify(anthropic).includes("phase"), false);
    assert.equal(JSON.stringify(google).includes("phase"), false);
  });
});

describe("OpenAI Chat canonical codec", () => {
  it("encodes supported history without flattening signed tool state", () => {
    const wire = encodeOpenAiChatRequest({
      model: "chat-model",
      input: [
        { type: "message", role: "developer", content: "rules" },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hi" }],
        },
        {
          type: "reasoning",
          assistantMessageId: "am_1",
          content: [{ type: "reasoning_text", text: "think" }],
          summary: [],
        },
        {
          type: "function_call",
          assistantMessageId: "am_1",
          callId: "call_1",
          callIdSource: "provider",
          name: "lookup",
          arguments: '{"q":1}',
          providerState: [
            {
              type: "google.thought_signature",
              signature: "c2ln",
              encoding: "base64",
            },
          ],
        },
        { type: "function_call_output", callId: "call_1", output: "ok" },
      ],
      tools: [
        {
          type: "function",
          name: "lookup",
          parameters: { type: "object" },
          strict: true,
        },
      ],
      parallelToolCalls: false,
    });
    const messages = wire["messages"] as Array<Record<string, unknown>>;
    assert.deepEqual(
      messages.map((message) => message["role"]),
      ["developer", "user", "assistant", "tool"],
    );
    const call = (
      messages[2]?.["tool_calls"] as Array<Record<string, unknown>>
    )[0];
    assert.deepEqual(call?.["extra_content"], {
      google: { thought_signature: "c2ln" },
    });
    assert.equal(wire["parallel_tool_calls"], false);
  });

  it("treats a tool result flagged as not-an-error the same as one that carries no flag", () => {
    const history = (isError?: boolean | null): CanonicalResponseRequest => ({
      model: "chat-model",
      input: [
        { type: "message", role: "user", content: "run it" },
        {
          type: "function_call",
          assistantMessageId: "am_1",
          callId: "call_1",
          callIdSource: "provider",
          name: "shell",
          arguments: "{}",
        },
        {
          type: "function_call_output",
          callId: "call_1",
          output: "exit 0",
          ...(isError === undefined ? {} : { isError }),
        },
      ],
    });
    const absent = encodeOpenAiChatRequest(history());
    assert.deepEqual(encodeOpenAiChatRequest(history(false)), absent);
    assert.deepEqual(encodeOpenAiChatRequest(history(null)), absent);
    const tool = (absent["messages"] as Array<Record<string, unknown>>).find((message) => message["role"] === "tool");
    assert.deepEqual(tool, {
      role: "tool",
      tool_call_id: "call_1",
      content: "exit 0",
    });
  });



  it("normalizes bundled and additive Chat reasoning usage and rejects inconsistent totals", () => {
    const decode = (completionTokens: number, totalTokens: number) =>
      decodeOpenAiChatResponse(
        {
          id: "chatcmpl_usage",
          model: "m",
          created: 10,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 2,
            completion_tokens: completionTokens,
            total_tokens: totalTokens,
            completion_tokens_details: { reasoning_tokens: 2 },
          },
        },
        context("compatible", "openai.chat_completions"),
      ).responses[0]?.usage;
    assert.deepEqual(decode(5, 7), {
      inputTokens: 2,
      outputTokens: 5,
      totalTokens: 7,
      outputTokensDetails: { reasoningTokens: 2, answerTokens: 3 },
    });
    assert.deepEqual(decode(3, 7), {
      inputTokens: 2,
      outputTokens: 5,
      totalTokens: 7,
      outputTokensDetails: { reasoningTokens: 2, answerTokens: 3 },
    });
    assert.throws(() => decode(3, 8));
  });


  it("emits item-addressed interleaved stream events and an accumulated terminal response", () => {
    const decoder = createOpenAiChatStreamDecoder(
      context("compatible", "openai.chat_completions"),
    );
    const events = [
      ...decoder.decode({
        id: "chunk_1",
        model: "m",
        created: 1,
        choices: [
          {
            index: 0,
            delta: { reasoning_content: "why" },
            finish_reason: null,
          },
        ],
      }),
      ...decoder.decode({
        id: "chunk_1",
        model: "m",
        created: 1,
        choices: [
          { index: 0, delta: { content: "answer" }, finish_reason: null },
        ],
      }),
      ...decoder.decode({
        id: "chunk_1",
        model: "m",
        created: 1,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  function: { name: "f", arguments: '{"x":' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }),
      ...decoder.decode({
        id: "chunk_1",
        model: "m",
        created: 1,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { arguments: "1}" } }],
            },
            finish_reason: "tool_calls",
          },
        ],
      }),
      ...decoder.decode({
        id: "chunk_1",
        model: "m",
        choices: [],
        usage: { prompt_tokens: 1, completion_tokens: 4, total_tokens: 5 },
      }),
      ...decoder.decode({
        id: "chunk_1",
        model: "m",
        choices: [],
        usage: { prompt_tokens: 1, completion_tokens: 4, total_tokens: 5 },
      }),
      ...decoder.finish(),
    ];
    const types = events.map((entry) => entry.event.type);
    assert.ok(types.includes("response.reasoning_text.delta"));
    assert.ok(types.includes("response.output_text.delta"));
    assert.ok(types.includes("response.function_call_arguments.delta"));
    const terminal = events.at(-1)?.event;
    assert.equal(terminal?.type, "response.completed");
    if (terminal?.type === "response.completed") {
      assert.deepEqual(
        terminal.response.output.map((item) => item.type),
        ["reasoning", "message", "function_call"],
      );
      const call = terminal.response.output[2];
      assert.equal(
        call?.type === "function_call" ? call.arguments : undefined,
        '{"x":1}',
      );
      assert.deepEqual(terminal.response.usage, {
        inputTokens: 1,
        outputTokens: 4,
        totalTokens: 5,
      });
    }
  });

  it("rejects profile-gated features before provider dispatch", () => {
    const profile: ProviderProfile = {
      id: "plain-chat",
      provider: "plain",
      dialect: "openai.chat_completions",
      capabilities: {
        reasoning: "unsupported",
        function_tools: "unsupported",
        multimodal: "unsupported",
        structured_output: "unsupported",
      },
      usage: {
        inputTokens: "cache_inclusive",
        outputTokens: "infer_from_total",
        streaming: "cumulative",
      },
    };
    assert.throws(
      () =>
        encodeOpenAiChatRequest(
          {
            model: "m",
            input: [
              {
                type: "message",
                role: "user",
                content: [
                  {
                    type: "input_image",
                    source: {
                      type: "url",
                      url: "https://example.test/image.png",
                    },
                  },
                ],
              },
            ],
            reasoning: { effort: "high" },
            tools: [
              { type: "function", name: "f", parameters: { type: "object" } },
            ],
            text: { format: { type: "json_object" } },
          },
          profile,
        ),
      (error: unknown) =>
        error instanceof FidelityError && error.issues.length === 5,
    );
  });
});

describe("OpenAI Responses canonical codec", () => {
  it("rejects exact Anthropic manual thinking controls before Responses provider egress", () => {
    const decoded = decodeAnthropicPublicRequest({
      model: "aa/openai-fast",
      max_tokens: 8192,
      stream: true,
      messages: [{ role: "user", content: "Inspect the repository." }],
      thinking: { type: "enabled", budget_tokens: 1024, display: "summarized" },
      tools: Array.from({ length: 17 }, (_value, index) => ({
        name: `copilot_tool_${index}`,
        description: `Copilot tool ${index}`,
        input_schema: { type: "object", properties: {} },
      })),
    });
    const request = decodeChatSdkRequest(decoded.request);

    assert.deepEqual(request.reasoning, {
      mode: "manual",
      budgetTokens: 1024,
      display: "summarized",
    });
    const analysis = analyzeResponsesRequest(request);
    assert.equal(analysis.fidelity, "unsupported");
    assert.deepEqual(
      analysis.issues
        .filter((issue) => issue.path.startsWith("$.reasoning"))
        .map((issue) => issue.path),
      ["$.reasoning.budgetTokens", "$.reasoning.display", "$.reasoning.mode"],
    );
    assert.throws(
      () => encodeResponsesRequest(request),
      (error: unknown) =>
        error instanceof FidelityError &&
        error.issues.some(
          (issue) => issue.path === "$.reasoning.budgetTokens",
        ) &&
        error.issues.some((issue) => issue.path === "$.reasoning.mode"),
    );
  });

  it("encodes only supported Responses reasoning fields and preserves nested user-owned keys", () => {
    const wire = encodeResponsesRequest({
      model: "gpt",
      input: "hi",
      reasoning: {
        mode: "standard",
        effort: "low",
        summary: "auto",
        context: "current_turn",
        extensions: {
          "openai.responses": {
            generate_summary: "auto",
            x_future: { Mixed_Key: true },
          },
        },
      },
      text: {
        format: {
          type: "json_schema",
          name: "answer",
          schema: {
            type: "object",
            properties: {
              snake_case_name: { type: "string", x_Mixed_Key: true },
            },
          },
        },
      },
      prompt: {
        id: "pmpt_1",
        variables: { snake_case_variable: { Mixed_Key: "exact" } },
      },
      metadata: { snake_case_metadata: "exact" },
      contextManagement: [
        { type: "compaction", snake_case_control: { Mixed_Key: "exact" } },
      ],
      toolChoice: { type: "mcp", serverLabel: "docs", name: "search" },
    });

    assert.deepEqual(wire["reasoning"], {
      mode: "standard",
      effort: "low",
      summary: "auto",
      context: "current_turn",
      generate_summary: "auto",
      x_future: { Mixed_Key: true },
    });
    assert.deepEqual(wire["text"], {
      format: {
        type: "json_schema",
        name: "answer",
        schema: {
          type: "object",
          properties: {
            snake_case_name: { type: "string", x_Mixed_Key: true },
          },
        },
      },
    });
    assert.deepEqual(wire["prompt"], {
      id: "pmpt_1",
      variables: { snake_case_variable: { Mixed_Key: "exact" } },
    });
    assert.deepEqual(wire["metadata"], { snake_case_metadata: "exact" });
    assert.deepEqual(wire["context_management"], [
      { type: "compaction", snake_case_control: { Mixed_Key: "exact" } },
    ]);
    assert.deepEqual(wire["tool_choice"], {
      type: "mcp",
      server_label: "docs",
      name: "search",
    });
  });


  it("resolves MCP credentials only at provider egress", () => {
    const secrets = createInvocationSecretRegistry(() => "one");
    const authorization = secrets.reference("Bearer value");
    const wire = encodeResponsesRequest(
      {
        model: "gpt",
        input: "hi",
        tools: [
          {
            type: "mcp",
            serverLabel: "docs",
            serverUrl: "https://mcp.test",
            authorization,
          },
        ],
        reasoning: { effort: "high", summary: "auto" },
        store: false,
      },
      undefined,
      (reference) => secrets.resolve(reference),
    );
    assert.equal(
      (wire["tools"] as Array<Record<string, unknown>>)[0]?.["authorization"],
      "Bearer value",
    );
    assert.deepEqual(wire["reasoning"], { effort: "high", summary: "auto" });
    secrets.dispose();
  });

  it("preserves structured allowed tools and full Responses function metadata", () => {
    const wire = encodeResponsesRequest({
      model: "gpt",
      input: "hi",
      tools: [
        {
          type: "function",
          name: "lookup",
          parameters: null,
          outputSchema: { type: "string" },
          allowedCallers: ["direct", "programmatic"],
          deferLoading: true,
        },
        { type: "mcp", serverLabel: "docs" },
        { type: "web_search_preview" },
      ],
      toolChoice: {
        type: "allowed_tools",
        mode: "required",
        tools: [
          { type: "function", name: "lookup" },
          { type: "mcp", serverLabel: "docs", name: "search" },
          { type: "web_search_preview" },
        ],
      },
    });
    assert.deepEqual((wire["tools"] as unknown[])[0], {
      type: "function",
      name: "lookup",
      parameters: null,
      output_schema: { type: "string" },
      allowed_callers: ["direct", "programmatic"],
      defer_loading: true,
    });
    assert.deepEqual(wire["tool_choice"], {
      type: "allowed_tools",
      mode: "required",
      tools: [
        { type: "function", name: "lookup" },
        { type: "mcp", server_label: "docs", name: "search" },
        { type: "web_search_preview" },
      ],
    });
  });

  it("maps Responses logprobs explicitly and rejects controls without a Responses wire home", () => {
    const wire = encodeResponsesRequest({
      model: "gpt",
      input: "hi",
      logprobs: { enabled: true, topLogprobs: 3 },
    });
    assert.deepEqual(wire["include"], ["message.output_text.logprobs"]);
    assert.equal(wire["top_logprobs"], 3);
    assert.throws(
      () =>
        encodeResponsesRequest({ model: "gpt", input: "hi", stop: ["done"] }),
      FidelityError,
    );
  });


  it("creates isolated per-stream decoder sessions with independent sequence and terminal state", () => {
    const ingress = context("openai", "openai.responses");
    const first = createResponsesStreamDecoder(ingress);
    const second = createResponsesStreamDecoder(ingress);
    const firstEvent = first.decode({
        type: "response.created",
        sequence_number: 0,
        response: {
          id: "one",
          model: "gpt",
          status: "in_progress",
          created_at: 1,
          output: [],
        },
      })[0];
    assert.ok(firstEvent !== undefined && firstEvent.event.type !== 'invocation.completed');
    assert.equal(firstEvent.event.responseId, 'resp_0_0');
    const secondEvent = second.decode({
        type: "response.created",
        sequence_number: 0,
        response: {
          id: "two",
          model: "gpt",
          status: "in_progress",
          created_at: 1,
          output: [],
        },
      })[0];
    assert.ok(secondEvent !== undefined && secondEvent.event.type !== 'invocation.completed');
    assert.equal(secondEvent.event.responseId, 'resp_0_0');
    assert.throws(() => first.finish(), /terminal/);
    assert.throws(() => second.finish(), /terminal/);
  });

  it("preserves function names and reduces provider-controlled flat stream errors", () => {
    const decoder = createResponsesStreamDecoder(
      context("openai", "openai.responses"),
    );
    decoder.decode({
      type: "response.output_item.added",
      sequence_number: 0,
      output_index: 0,
      item: {
        type: "function_call",
        id: "fc_1",
        call_id: "call_1",
        name: "lookup",
        arguments: "",
        status: "in_progress",
      },
    });
    const done = decoder.decode({
      type: "response.function_call_arguments.done",
      sequence_number: 1,
      item_id: "fc_1",
      output_index: 0,
      name: "lookup",
      arguments: '{"q":"x"}',
    })[0]?.event;
    assert.equal(done?.type, "response.function_call_arguments.done");
    assert.equal(
      done?.type === "response.function_call_arguments.done"
        ? done.name
        : undefined,
      "lookup",
    );

    const [failure] = decodeResponsesEvent(
      {
        type: "error",
        sequence_number: 2,
        code: "bad_request",
        message: "bad input",
        param: null,
      },
      context("openai", "openai.responses"),
    );
    assert.deepEqual(
      failure?.event.type === "error" ? failure.event.error : undefined,
      {
        code: "provider_error",
        message: "openai: provider response failed",
      },
    );
  });


});

// Projection fidelity is checked independently by the private producer tests.
const reviewedCeilings = REVIEWED_ANTHROPIC_MAX_OUTPUT_TOKENS;
const reviewedAliases = REVIEWED_ANTHROPIC_MODEL_ALIASES;
const reviewed = (model: string) => reviewedCeilings.has(model) || reviewedAliases.has(model);
const unstated = (model: string, ceiling: number | null = null) =>
  encodeAnthropicRequest({ model, input: "hi" }, ANTHROPIC_MESSAGES_PROFILE, "strict", ceiling);
const refusesUnstated = (model: string) => (error: unknown) => error instanceof ConfigurationError
  && error.data.subkind === "UnsupportedRequest"
  && error.data.message.includes(`"${model}" has no reviewed or configured ceiling`);

describe("Anthropic canonical codec", () => {

  it("falls back to the catalogue's reviewed ceiling, and refuses an unstated max_tokens for a model with none", () => {
    assert.ok(reviewedCeilings.size > 0, "the public projection reviews no Anthropic Messages ceiling");
    for (const [model, ceiling] of reviewedCeilings) assert.equal(unstated(model, null)["max_tokens"], ceiling, model);
    assert.ok(!reviewed("claude-custom"));
    assert.throws(() => unstated("claude-custom", null), refusesUnstated("claude-custom"));
    assert.equal(
      encodeAnthropicRequest({ model: "claude-custom", input: "hi", maxOutputTokens: 32 }, ANTHROPIC_MESSAGES_PROFILE, "strict", null)["max_tokens"],
      32,
    );
  });


  it("refuses an unstated max_tokens for an Anthropic id with no reviewed ceiling, and sends a stated or configured one", () => {
    const unreviewed = [...reviewedCeilings.keys(), ...reviewedAliases.keys()].map((model) => `${model}-unreviewed`);
    assert.ok(unreviewed.length > 0 && unreviewed.every((model) => !reviewed(model)));
    for (const model of unreviewed) {
      assert.throws(() => unstated(model, null), refusesUnstated(model), model);
      assert.equal(encodeAnthropicRequest({ model, input: "hi", maxOutputTokens: 2_048 }, ANTHROPIC_MESSAGES_PROFILE, "strict", null)["max_tokens"], 2_048, model);
      assert.equal(unstated(model, 8_000)["max_tokens"], 8_000, model);
    }
  });

  it("clears a thinking budget with the resolved default and refuses one the ceiling cannot serve", () => {
    assert.equal(
      encodeAnthropicRequest({
        model: "claude-haiku-4-5-20251001",
        input: "hi",
        reasoning: { budgetTokens: 32_000 },
      }, ANTHROPIC_MESSAGES_PROFILE, "strict", 64_000)["max_tokens"],
      64_000,
    );
    assert.throws(
      () => encodeAnthropicRequest({
        model: "claude-haiku-4-5-20251001",
        input: "hi",
        reasoning: { budgetTokens: 64_000 },
      }, ANTHROPIC_MESSAGES_PROFILE, "strict", 64_000),
      (error: unknown) => error instanceof ConfigurationError
        && error.data.subkind === "UnsupportedRequest"
        && /leaves no room/u.test(error.data.message),
    );
    // A caller that states its own maximum keeps it, budget or not.
    assert.equal(
      encodeAnthropicRequest({
        model: "claude-haiku-4-5-20251001",
        input: "hi",
        maxOutputTokens: 2048,
        reasoning: { budgetTokens: 32_000 },
      }, ANTHROPIC_MESSAGES_PROFILE, "strict", 64_000)["max_tokens"],
      2048,
    );
  });




  it("carries every named effort verbatim on the openai-compatible default profile", () => {
    for (const effort of REASONING_EFFORTS) {
      const request: CanonicalResponseRequest = { model: "model", input: "reason", reasoning: { effort } };
      assert.deepEqual(analyzeOpenAiChatRequest(request, OPENAI_CHAT_PROFILE, "strict").issues, [], effort);
      assert.equal(encodeOpenAiChatRequest(request).reasoning_effort, effort);
    }
    // A numeric effort has no Chat Completions carrier at all.
    const report = analyzeOpenAiChatRequest(
      { model: "model", input: "reason", reasoning: { effort: 4096 } },
      OPENAI_CHAT_PROFILE,
      "strict",
    );
    assert.deepEqual(report.issues.map((issue) => issue.code), ["provider.reasoning_effort.unsupported"]);
  });


  it("rides a named effort on the manual thinking budget for ids without output_config.effort", () => {
    // Haiku 4.5's reviewed record has no `output_config.effort`, so the named
    // tiers map onto extended thinking budgets, as one manual-thinking request.
    const request: CanonicalResponseRequest = { model: "claude-haiku-4-5-20251001", input: "reason", reasoning: { effort: "low" } };
    const report = analyzeAnthropicRequest(request);
    assert.equal(report.fidelity, "native");
    assert.ok(report.features.has("reasoning.manual"));
    const body = encodeAnthropicRequest(request);
    assert.deepEqual(body["thinking"], { type: "enabled", budget_tokens: 1024 });
    assert.equal(body["output_config"], undefined);
    const budgets = [["minimal", 1024], ["low", 1024], ["medium", 4096], ["high", 16384]] as const;
    for (const [effort, budget_tokens] of budgets) {
      const body = encodeAnthropicRequest({ model: "claude-haiku-4-5-20251001", input: "reason", reasoning: { effort } });
      assert.deepEqual(body["thinking"], { type: "enabled", budget_tokens }, effort);
    }
    // Effort-capable ids keep the native carrier.
    const opus = encodeAnthropicRequest({ model: "claude-opus-5", input: "reason", reasoning: { effort: "low" } });
    assert.deepEqual(opus["output_config"], { effort: "low" });
    assert.equal(opus["thinking"], undefined);
    // An explicit budget is never rewritten.
    const explicit = encodeAnthropicRequest({ model: "claude-haiku-4-5-20251001", input: "reason", reasoning: { budgetTokens: 2048 } });
    assert.deepEqual(explicit["thinking"], { type: "enabled", budget_tokens: 2048 });
  });

  it("refuses a named effort through the analysis, so a Group can try its other candidates", () => {
    // `analyzeRequest` is the candidate-admission API: the routing loops skip a
    // route whose analysis is unsupported and go on to the next one, so a
    // refusal has to be an issue in the report, never a throw that would abort
    // the whole Group before an effort-capable member is considered.
    const unsupported = (request: CanonicalResponseRequest) => {
      const report = analyzeAnthropicRequest(request);
      assert.equal(report.fidelity, "unsupported", request.model);
      return findings(report).filter((issue) => issue.fidelity === "unsupported");
    };
    // No manual tier: `xhigh` and `max` name more thinking than the ladder holds.
    for (const effort of ["xhigh", "max"] as const) {
      const issues = unsupported({ model: "claude-haiku-4-5-20251001", input: "reason", reasoning: { effort } });
      assert.ok(issues.some((issue) => issue.path === "$.reasoning.effort"), effort);
    }
    // The encoder still refuses pre-flight once a route is selected.
    assert.throws(
      () => encodeAnthropicRequest({ model: "claude-haiku-4-5-20251001", input: "reason", reasoning: { effort: "xhigh" } }),
      (error: unknown) => error instanceof FidelityError
        && error.issues.some((issue) => issue.path === "$.reasoning.effort"),
    );
  });

  it("caps a synthesized thinking budget under a stated output maximum", () => {
    // Anthropic counts thinking against `max_tokens` and wants the maximum to
    // exceed the budget. The budget here is the router's number, not the
    // caller's, so a stated maximum drops the effort to the largest tier that
    // still leaves room for a reply instead of failing the pair upstream.
    const thinking = (effort: "low" | "medium" | "high", maxOutputTokens: number) =>
      encodeAnthropicRequest({ model: "claude-haiku-4-5-20251001", input: "reason", reasoning: { effort }, maxOutputTokens })["thinking"];
    assert.deepEqual(thinking("high", 128_000), { type: "enabled", budget_tokens: 16_384 });
    assert.deepEqual(thinking("high", 2048), { type: "enabled", budget_tokens: 1024 });
    assert.deepEqual(thinking("medium", 5000), { type: "enabled", budget_tokens: 4096 });
    // The maximum has to exceed the budget, so an equal maximum drops a tier.
    assert.deepEqual(thinking("medium", 4096), { type: "enabled", budget_tokens: 1024 });
    assert.deepEqual(thinking("low", 2048), { type: "enabled", budget_tokens: 1024 });
    // Under the 1024 floor no budget fits, and the pair is refused pre-flight.
    const report = analyzeAnthropicRequest({ model: "claude-haiku-4-5-20251001", input: "reason", reasoning: { effort: "low" }, maxOutputTokens: 1024 });
    assert.equal(report.fidelity, "unsupported");
    assert.ok(findings(report).some((issue) =>
      issue.path === "$.reasoning.effort" && issue.relatedPaths?.includes("$.maxOutputTokens") === true));
    // An explicit budget keeps the caller's own number, capped or not.
    assert.deepEqual(
      encodeAnthropicRequest({ model: "claude-haiku-4-5-20251001", input: "reason", reasoning: { budgetTokens: 16_384 }, maxOutputTokens: 2048 })["thinking"],
      { type: "enabled", budget_tokens: 16_384 },
    );
  });

  describe("adaptive thinking on ids that take only a manual budget", () => {
    const ADAPTIVE_MANUAL_BUDGET = "provider.degradation.anthropic.adaptive_thinking_manual_budget";
    const adaptive = (model: string, effort?: "low" | "medium" | "high" | "xhigh" | "max", maxOutputTokens?: number): CanonicalResponseRequest => ({
      model,
      input: "reason",
      reasoning: { mode: "adaptive", ...(effort === undefined ? {} : { effort }) },
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    });
    const bestEffort = (request: CanonicalResponseRequest, wire?: AnthropicMessagesWire) =>
      encodeAnthropicRequest(request, ANTHROPIC_MESSAGES_PROFILE, "best_effort", REVIEWED_MAX_OUTPUT_TOKENS, wire ?? messagesWireForModel(request.model));
    // A manual budget and output_config.effort, but no adaptive thinking. No
    // served model's reviewed record has both carriers, so the manual-budget
    // model's record gains output_config.effort.
    const MANUAL_BUDGET_AND_EFFORT: AnthropicMessagesWire = { ...reviewedMessagesWire(MANUAL_BUDGET_MODEL), outputEffort: "accepted" };

    it("sends Claude Code's adaptive low-effort request to Haiku 4.5 as a 1024-token budget without output_config.effort", () => {
      // The captured Claude Code body, decoded exactly as both serving paths
      // decode it: Messages wire → ChatRequest → canonical request.
      const body = JSON.parse(readFileSync(new URL("../../../../conformance/fixtures/claude_code_adaptive_request.json", import.meta.url), "utf8")) as Record<string, unknown>;
      const request: CanonicalResponseRequest = {
        ...decodeChatSdkRequest(decodeAnthropicPublicRequest(body).request),
        model: "claude-haiku-4-5-20251001",
      };
      assert.deepEqual(request.reasoning, { mode: "adaptive", effort: "low" });

      const strict = analyzeAnthropicRequest(request, ANTHROPIC_MESSAGES_PROFILE, "strict");
      assert.equal(strict.fidelity, "unsupported");
      const refusal = strict.issues.find((issue) => issue.code === ADAPTIVE_MANUAL_BUDGET);
      assert.equal(refusal?.path, "$.reasoning.mode");
      assert.equal(refusal?.fidelity, "unsupported");
      assert.match(refusal?.feature ?? "", /adaptive thinking on "claude-haiku-4-5-20251001", which takes only a manual thinking budget/);
      assert.throws(
        () => encodeAnthropicRequest(request),
        (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.code === ADAPTIVE_MANUAL_BUDGET),
      );

      const best = analyzeAnthropicRequest(request, ANTHROPIC_MESSAGES_PROFILE, "best_effort");
      assert.equal(best.fidelity, "lossy_transform");
      const degradation = best.degradations.find((entry) => entry.code === ADAPTIVE_MANUAL_BUDGET);
      assert.equal(degradation?.path, "$.reasoning.mode");
      assert.equal(degradation?.action, "approximate");
      assert.ok(best.features.has("reasoning.manual"));
      assert.ok(!best.features.has("reasoning.adaptive"));

      const wire = bestEffort(request);
      assert.deepEqual(wire["thinking"], { type: "enabled", budget_tokens: 1024 });
      assert.equal(wire["output_config"], undefined);
      assert.equal(wire["max_tokens"], 32_000);
    });

    it("sizes the budget from the named effort, and from Anthropic's default high effort when none is named", () => {
      const budgets = [["low", 1024], ["medium", 4096], ["high", 16_384], [undefined, 16_384]] as const;
      for (const [effort, budget_tokens] of budgets) {
        const wire = bestEffort(adaptive("claude-haiku-4-5-20251001", effort));
        assert.deepEqual(wire["thinking"], { type: "enabled", budget_tokens }, String(effort));
        assert.equal(wire["output_config"], undefined, String(effort));
      }
      // Where the record carries output_config.effort, the stated effort
      // stays on the wire beside the budget.
      const stated = bestEffort(adaptive(MANUAL_BUDGET_MODEL, "medium"), MANUAL_BUDGET_AND_EFFORT);
      assert.deepEqual(stated["thinking"], { type: "enabled", budget_tokens: 4096 });
      assert.deepEqual(stated["output_config"], { effort: "medium" });
      const unnamed = bestEffort(adaptive(MANUAL_BUDGET_ALIAS), MANUAL_BUDGET_AND_EFFORT);
      assert.deepEqual(unnamed["thinking"], { type: "enabled", budget_tokens: 16_384 });
      assert.equal(unnamed["output_config"], undefined);
    });

    it("gives an effort above the ladder the top budget where the record carries output_config.effort, which sends the effort itself", () => {
      for (const effort of ["xhigh", "max"] as const) {
        const wire = bestEffort(adaptive(MANUAL_BUDGET_MODEL, effort), MANUAL_BUDGET_AND_EFFORT);
        assert.deepEqual(wire["thinking"], { type: "enabled", budget_tokens: 16_384 }, effort);
        assert.deepEqual(wire["output_config"], { effort }, effort);
      }
    });

    it("leaves adaptive thinking byte-for-byte unchanged on ids that carry it", () => {
      for (const model of ["claude-opus-5", "claude-sonnet-5", "claude-fable-5-1"]) {
        for (const effort of [undefined, "low", "max"] as const) {
          const request = adaptive(model, effort, 32_000);
          const expected = {
            model,
            messages: [{ role: "user", content: [{ type: "text", text: "reason" }] }],
            max_tokens: 32_000,
            thinking: { type: "adaptive" },
            ...(effort === undefined ? {} : { output_config: { effort } }),
          };
          const label = `${model}/${String(effort)}`;
          for (const policy of ["strict", "best_effort"] as const) {
            const report = analyzeAnthropicRequest(request, ANTHROPIC_MESSAGES_PROFILE, policy);
            assert.equal(report.fidelity, "native", label);
            assert.deepEqual(report.degradations, [], label);
            assert.equal(
              JSON.stringify(encodeAnthropicRequest(request, ANTHROPIC_MESSAGES_PROFILE, policy)),
              JSON.stringify(expected),
              label,
            );
          }
        }
      }
    });

    it("caps the fallback budget below a stated maximum, and refuses when no budget fits", () => {
      const thinking = (effort: "low" | "medium" | "high" | undefined, maxOutputTokens: number) =>
        bestEffort(adaptive("claude-haiku-4-5-20251001", effort, maxOutputTokens))["thinking"];
      assert.deepEqual(thinking(undefined, 16_385), { type: "enabled", budget_tokens: 16_384 });
      // The maximum has to exceed the budget, so an equal one drops a tier.
      assert.deepEqual(thinking(undefined, 16_384), { type: "enabled", budget_tokens: 4096 });
      assert.deepEqual(thinking("high", 5000), { type: "enabled", budget_tokens: 4096 });
      assert.deepEqual(thinking(undefined, 4096), { type: "enabled", budget_tokens: 1024 });
      assert.deepEqual(thinking("low", 1025), { type: "enabled", budget_tokens: 1024 });
      // An unstated maximum sends the model's ceiling, which clears the budget.
      const unstated = bestEffort(adaptive("claude-haiku-4-5-20251001"));
      assert.deepEqual(unstated["thinking"], { type: "enabled", budget_tokens: 16_384 });
      assert.ok((unstated["max_tokens"] as number) > 16_384);
      // At or below the 1024 floor nothing fits, whatever the policy.
      for (const policy of ["strict", "best_effort"] as const) {
        const report = analyzeAnthropicRequest(adaptive("claude-haiku-4-5-20251001", "low", 1024), ANTHROPIC_MESSAGES_PROFILE, policy);
        assert.equal(report.fidelity, "unsupported", policy);
        assert.ok(findings(report).some((issue) =>
          issue.path === "$.reasoning.mode" && issue.relatedPaths?.includes("$.maxOutputTokens") === true), policy);
      }
    });

    it("refuses what no manual budget can carry, under either policy", () => {
      const refused = (request: CanonicalResponseRequest, path: string, feature: RegExp) => {
        for (const policy of ["strict", "best_effort"] as const) {
          const report = analyzeAnthropicRequest(request, ANTHROPIC_MESSAGES_PROFILE, policy);
          assert.equal(report.fidelity, "unsupported", `${request.model}/${policy}`);
          assert.ok(
            findings(report).some((issue) => issue.path === path && feature.test(issue.feature)),
            `${request.model}/${policy}: ${JSON.stringify(report.issues)}`,
          );
        }
      };
      // The manual ladder stops at high.
      for (const effort of ["xhigh", "max"] as const) {
        refused(adaptive("claude-haiku-4-5-20251001", effort), "$.reasoning.effort", /no manual thinking tier/);
      }
      // Forced tool choice with manual thinking is refused by Anthropic, and
      // the fallback is manual thinking.
      refused(
        { ...adaptive("claude-haiku-4-5-20251001", "low"), tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }], toolChoice: { type: "function", name: "lookup" } },
        "$.toolChoice",
        /manual thinking with forced tool choice/,
      );
    });

    it("sends the caller's own budget, not the effort's, for Messages enabled thinking paired with output_config.effort", () => {
      const OUTPUT_EFFORT_OMITTED = "provider.degradation.anthropic.output_effort_omitted";
      const paired = (model: string, extra: Record<string, unknown> = {}): CanonicalResponseRequest => ({
        ...decodeChatSdkRequest(decodeAnthropicPublicRequest({
          model: "aa/anthropic",
          max_tokens: 32_000,
          messages: [{ role: "user", content: "reason" }],
          thinking: { type: "enabled", budget_tokens: 8000, display: "omitted" },
          output_config: { effort: "low" },
          ...extra,
        }).request),
        model,
      });

      // Haiku 4.5 takes the budget but not the effort: dropping the effort is
      // the only loss, named as such, and never the adaptive rewrite.
      const haiku = paired("claude-haiku-4-5-20251001");
      const strict = analyzeAnthropicRequest(haiku, ANTHROPIC_MESSAGES_PROFILE, "strict");
      assert.equal(strict.fidelity, "unsupported");
      assert.deepEqual(findings(strict).map((issue) => [issue.code, issue.path]), [[OUTPUT_EFFORT_OMITTED, "$.reasoning.mode"]]);
      const best = analyzeAnthropicRequest(haiku, ANTHROPIC_MESSAGES_PROFILE, "best_effort");
      assert.equal(best.fidelity, "lossy_transform");
      assert.deepEqual(best.degradations.map((entry) => [entry.code, entry.path, entry.action]), [[OUTPUT_EFFORT_OMITTED, "$.reasoning.mode", "omit"]]);
      const wire = bestEffort(haiku);
      assert.deepEqual(wire["thinking"], { type: "enabled", budget_tokens: 8000, display: "omitted" });
      assert.equal(wire["output_config"], undefined);
      assert.equal(wire["max_tokens"], 32_000);

      // A record with both carriers takes the caller's body unchanged.
      const both = paired(MANUAL_BUDGET_MODEL);
      const native = analyzeAnthropicRequest(both, ANTHROPIC_MESSAGES_PROFILE, "strict", MANUAL_BUDGET_AND_EFFORT);
      assert.equal(native.fidelity, "native", JSON.stringify(native.issues));
      const bothWire = encodeAnthropicRequest(both, ANTHROPIC_MESSAGES_PROFILE, "strict", REVIEWED_MAX_OUTPUT_TOKENS, MANUAL_BUDGET_AND_EFFORT);
      assert.deepEqual(bothWire["thinking"], { type: "enabled", budget_tokens: 8000, display: "omitted" });
      assert.deepEqual(bothWire["output_config"], { effort: "low" });

      // Adaptive-capable ids keep the adaptive normalization they always had.
      for (const model of ["claude-sonnet-5", "claude-opus-5"]) {
        const adaptiveWire = encodeAnthropicRequest(paired(model));
        assert.deepEqual(adaptiveWire["thinking"], { type: "adaptive", display: "omitted" }, model);
        assert.deepEqual(adaptiveWire["output_config"], { effort: "low" }, model);
      }

      // Other providers never see the kept budget: they judge the pair exactly
      // as the adaptive form it was normalized to.
      const adaptiveOnly = paired("gpt-5.6-luna", { thinking: { type: "adaptive", display: "omitted" } });
      assert.deepEqual(
        analyzeOpenAiChatRequest(paired("gpt-5.6-luna"), OPENAI_CHAT_PROFILE, "best_effort"),
        analyzeOpenAiChatRequest(adaptiveOnly, OPENAI_CHAT_PROFILE, "best_effort"),
      );
      assert.deepEqual(
        analyzeGeminiRequest(paired("gemini-2.5-flash"), GEMINI_PROFILE, "best_effort"),
        analyzeGeminiRequest({ ...adaptiveOnly, model: "gemini-2.5-flash" }, GEMINI_PROFILE, "best_effort"),
      );

      // A forced tool is manual thinking's own constraint, under either policy.
      for (const policy of ["strict", "best_effort"] as const) {
        const forced = paired("claude-haiku-4-5-20251001", {
          tools: [{ name: "lookup", input_schema: { type: "object" } }],
          tool_choice: { type: "tool", name: "lookup" },
        });
        const report = analyzeAnthropicRequest(forced, ANTHROPIC_MESSAGES_PROFILE, policy);
        assert.equal(report.fidelity, "unsupported", policy);
        assert.ok(findings(report).some((issue) => issue.code === "provider.constraint.anthropic.manual_thinking_forced_tool_choice"), policy);
      }
    });

    it("sends a budget beside an effort as adaptive thinking at the effort to a host that refuses the pair, and reports the dropped budget", () => {
      const BUDGET_OMITTED = "provider.degradation.anthropic.thinking_budget_omitted";
      const takesPair: AnthropicMessagesWire = { ...MANUAL_BUDGET_AND_EFFORT, adaptiveThinking: "accepted" };
      const refusesPair: AnthropicMessagesWire = { ...takesPair, budgetWithEffort: "refused" };
      const decoded = (body: Record<string, unknown>): CanonicalResponseRequest => ({
        ...decodeChatSdkRequest(decodeAnthropicPublicRequest({ model: "aa/anthropic", max_tokens: 32_000, messages: [{ role: "user", content: "reason" }], ...body }).request),
        model: MANUAL_BUDGET_MODEL,
      });
      const manual: CanonicalResponseRequest = { model: MANUAL_BUDGET_MODEL, input: "reason", maxOutputTokens: 32_000, reasoning: { mode: "manual", budgetTokens: 8000, effort: "low" } };
      // Messages ingress's paired form and a canonical manual budget with an effort are the same pair.
      for (const pair of [decoded({ thinking: { type: "enabled", budget_tokens: 8000 }, output_config: { effort: "low" } }), manual]) {
        const strict = analyzeAnthropicRequest(pair, ANTHROPIC_MESSAGES_PROFILE, "strict", refusesPair);
        assert.equal(strict.fidelity, "unsupported");
        assert.deepEqual(findings(strict).map((issue) => [issue.code, issue.path]), [[BUDGET_OMITTED, "$.reasoning.mode"]]);
        const best = analyzeAnthropicRequest(pair, ANTHROPIC_MESSAGES_PROFILE, "best_effort", refusesPair);
        assert.deepEqual(best.degradations.map((entry) => [entry.code, entry.path, entry.action]), [[BUDGET_OMITTED, "$.reasoning.mode", "omit"]]);
        const wire = bestEffort(pair, refusesPair);
        assert.deepEqual(wire["thinking"], { type: "adaptive" });
        assert.deepEqual(wire["output_config"], { effort: "low" });
      }
      // A host without the fact keeps what it was sent before, unreported.
      const pair = decoded({ thinking: { type: "enabled", budget_tokens: 8000 }, output_config: { effort: "low" } });
      assert.deepEqual(findings(analyzeAnthropicRequest(pair, ANTHROPIC_MESSAGES_PROFILE, "strict", takesPair)), []);
      assert.deepEqual(bestEffort(pair, takesPair), bestEffort(pair, refusesPair));
      // A budget alone stays a manual budget, unreported.
      const budget = decoded({ thinking: { type: "enabled", budget_tokens: 8000 } });
      assert.deepEqual(findings(analyzeAnthropicRequest(budget, ANTHROPIC_MESSAGES_PROFILE, "strict", refusesPair)), []);
      assert.deepEqual(bestEffort(budget, refusesPair)["thinking"], { type: "enabled", budget_tokens: 8000 });
    });
  });



  it("refuses effort none alongside any other thinking control instead of picking one", () => {
    const refusal = (reasoning: NonNullable<CanonicalResponseRequest["reasoning"]>) => {
      try {
        encodeAnthropicRequest({ model: "claude-sonnet-5", input: "reason", maxOutputTokens: 4096, reasoning });
      } catch (error) {
        assert.ok(error instanceof FidelityError, String(error));
        return error.issues.map(({ path, feature }) => ({ path, feature }));
      }
      assert.fail(`encoded ${JSON.stringify(reasoning)}`);
    };
    assert.deepEqual(refusal({ effort: "none", mode: "adaptive" }), [{ path: "$.reasoning.mode", feature: "adaptive thinking with reasoning effort none" }]);
    assert.deepEqual(refusal({ effort: "none", mode: "manual", budgetTokens: 1024 }), [{ path: "$.reasoning.mode", feature: "manual thinking with reasoning effort none" }]);
    assert.deepEqual(refusal({ effort: "none", budgetTokens: 1024 }), [{ path: "$.reasoning.budgetTokens", feature: "a thinking budget with reasoning effort none" }]);
    const extended = (namespace: string) => refusal({ effort: "none", extensions: { [namespace]: { thinking: { type: "enabled", budget_tokens: 1024 } } } });
    assert.deepEqual(extended("anthropic.messages"), [{ path: "$.reasoning.extensions", feature: "a reasoning extension with reasoning effort none" }]);
    assert.deepEqual(extended("openai.responses"), [{ path: "$.reasoning.extensions.openai.responses.thinking", feature: "raw Responses field thinking" }]);
    assert.deepEqual(refusal({ effort: "none", display: "omitted" }), [{ path: "$.reasoning.display", feature: "Anthropic thinking display without a thinking mode" }]);
  });

  it("carries Codex post-compaction developer instructions only under explicit best_effort", () => {
    const request: CanonicalResponseRequest = {
      model: "model",
      input: [
        { type: "message", role: "user", content: "prior user history" },
        {
          type: "message",
          role: "developer",
          content: "continue following the coding instructions",
        },
        { type: "message", role: "user", content: "continue" },
      ],
    };
    for (const [analyze, profile, code] of [
      [
        analyzeAnthropicRequest,
        ANTHROPIC_MESSAGES_PROFILE,
        "provider.degradation.anthropic.non_leading_instruction_hoisted",
      ],
      [
        analyzeGeminiRequest,
        GEMINI_PROFILE,
        "provider.degradation.google.non_leading_instruction_hoisted",
      ],
    ] as const) {
      const strict = analyze(request, profile, "strict");
      assert.equal(strict.fidelity, "unsupported");
      assert.ok(strict.issues.some((issue) => issue.code === code));
      const best = analyze(request, profile, "best_effort");
      assert.equal(best.fidelity, "lossy_transform");
      assert.deepEqual(findings(best), []);
      assert.ok(best.degradations.some((entry) => entry.code === code));
    }
    const anthropic = encodeAnthropicRequest(
      request,
      ANTHROPIC_MESSAGES_PROFILE,
      "best_effort",
    );
    const google = encodeGeminiRequest(request, GEMINI_PROFILE, "best_effort");
    for (const wire of [anthropic, google]) {
      assert.equal(
        JSON.stringify(wire).includes(
          "continue following the coding instructions",
        ),
        true,
      );
      assert.equal(JSON.stringify(wire).includes("prior user history"), true);
    }
  });





  it("rejects OpenAI encrypted compaction state under both fidelity policies", () => {
    const request: CanonicalResponseRequest = {
      model: "claude",
      input: [
        {
          type: "compaction",
          id: "cmp_openai",
          assistantMessageId: "am_compacted",
          encryptedContent: "opaque",
        },
      ],
    };
    for (const policy of ["strict", "best_effort"] as const) {
      const report = analyzeAnthropicRequest(
        request,
        ANTHROPIC_MESSAGES_PROFILE,
        policy,
      );
      assert.equal(report.fidelity, "unsupported");
      assert.equal(
        report.issues[0]?.code,
        "provider.fidelity.anthropic.openai_compaction_state",
      );
      assert.throws(
        () =>
          encodeAnthropicRequest(request, ANTHROPIC_MESSAGES_PROFILE, policy),
        FidelityError,
      );
    }
  });

  it("names encrypted OpenAI reasoning replay before its summary carrier", () => {
    const request: CanonicalResponseRequest = {
      model: "claude",
      input: [
        {
          type: "reasoning",
          id: "rs_compacted",
          assistantMessageId: "am_compacted",
          content: [],
          summary: [{ type: "summary_text", text: "compacted context" }],
          encryptedContent: "opaque",
          providerState: [
            {
              type: "openai.reasoning",
              itemId: "rs_compacted",
              encryptedContent: "opaque",
            },
          ],
        },
      ],
    };
    for (const policy of ["strict", "best_effort"] as const) {
      const report = analyzeAnthropicRequest(
        request,
        ANTHROPIC_MESSAGES_PROFILE,
        policy,
      );
      assert.equal(
        report.issues[0]?.code,
        "provider.fidelity.anthropic.encrypted_reasoning_replay",
      );
      assert.equal(report.issues[0]?.path, "$.input[0].providerState");
    }
  });

  it("names xAI encrypted reasoning replay as xAI's, not as an OpenAI summary", () => {
    const request: CanonicalResponseRequest = {
      model: "claude",
      input: [
        {
          type: "reasoning",
          id: "rs_xai",
          assistantMessageId: "am_xai",
          content: [],
          summary: [{ type: "summary_text", text: "compared the options" }],
          providerState: [{ type: "xai.reasoning", encryptedContent: "opaque" }],
        },
      ],
    };
    for (const policy of ["strict", "best_effort"] as const) {
      const report = analyzeAnthropicRequest(request, ANTHROPIC_MESSAGES_PROFILE, policy);
      assert.equal(report.issues[0]?.code, "provider.fidelity.anthropic.encrypted_reasoning_replay");
      assert.equal(report.issues[0]?.feature, "xAI encrypted reasoning replay state");
      assert.equal(report.issues[0]?.path, "$.input[0].providerState");
    }
  });

  it("round-trips thinking.display and unknown reasoning fields for sync and stream requests", () => {
    for (const [stream, display] of [
      [false, undefined],
      [false, null],
      [true, "summarized"],
      [true, "omitted"],
    ] as const) {
      const decoded = decodeAnthropicPublicRequest({
        model: "claude-sonnet-5",
        max_tokens: 4096,
        stream,
        messages: [{ role: "user", content: "hi" }],
        thinking: {
          type: "enabled",
          budget_tokens: 1024,
          ...(display !== undefined ? { display } : {}),
          future_control: { snake_case_key: "exact" },
        },
      });
      const request = decodeChatSdkRequest(decoded.request);
      assert.equal(request.reasoning?.display, display);
      const wire = encodeAnthropicRequest(request);
      assert.deepEqual(wire["thinking"], {
        type: "enabled",
        budget_tokens: 1024,
        ...(display !== undefined ? { display } : {}),
        future_control: { snake_case_key: "exact" },
      });
      assert.equal(wire["stream"], stream ? true : undefined);
    }

    const adaptive = decodeChatSdkRequest(
      decodeAnthropicPublicRequest({
        model: "claude-sonnet-5",
        max_tokens: 4096,
        messages: [{ role: "user", content: "hi" }],
        thinking: { type: "adaptive", display: "omitted" },
      }).request,
    );
    assert.deepEqual(encodeAnthropicRequest(adaptive)["thinking"], {
      type: "adaptive",
      display: "omitted",
    });

    const collision = {
      model: "claude-sonnet-5",
      input: "hi",
      reasoning: {
        mode: "manual" as const,
        budgetTokens: 1024,
        display: "summarized" as const,
        extensions: { "anthropic.messages": { display: "omitted" } },
      },
    };
    assert.equal(
      analyzeAnthropicRequest(collision).issues[0]?.path,
      "$.reasoning.extensions.anthropic.messages.display",
    );
    assert.throws(
      () => encodeAnthropicRequest(collision),
      (error: unknown) =>
        error instanceof FidelityError &&
        error.issues[0]?.path ===
          "$.reasoning.extensions.anthropic.messages.display",
    );
  });

  it("rejects Anthropic reasoning display on OpenAI and Gemini targets at the exact field path", () => {
    const request: CanonicalResponseRequest = {
      model: "m",
      input: "hi",
      reasoning: { display: "summarized" },
    };
    for (const analysis of [
      analyzeResponsesRequest(request),
      analyzeOpenAiChatRequest(request),
      analyzeGeminiRequest(request),
    ]) {
      assert.equal(analysis.fidelity, "unsupported");
      assert.ok(
        analysis.issues.some((issue) => issue.path === "$.reasoning.display"),
      );
    }
    for (const encode of [
      encodeResponsesRequest,
      encodeOpenAiChatRequest,
      encodeGeminiRequest,
    ]) {
      assert.throws(
        () => encode(request),
        (error: unknown) =>
          error instanceof FidelityError &&
          error.issues.some((issue) => issue.path === "$.reasoning.display"),
      );
    }
  });

  it("maps Anthropic prompt-cache and verbosity controls without degradation", () => {
    const request: CanonicalResponseRequest = {
      model: "claude",
      input: "hi",
      promptCache: { key: "session", retention: "24h" },
      text: { verbosity: "low" },
    };
    const strict = analyzeAnthropicRequest(request);
    assert.equal(strict.policy, "strict");
    assert.equal(strict.fidelity, "native");
    assert.deepEqual(findings(strict), []);
    const best = analyzeAnthropicRequest(
      request,
      ANTHROPIC_MESSAGES_PROFILE,
      "best_effort",
    );
    assert.equal(best.policy, "best_effort");
    assert.equal(best.fidelity, "native");
    assert.deepEqual(best.degradations, []);
    assert.equal(findings(best).length, 0);
    const wire = encodeAnthropicRequest(
      request,
      ANTHROPIC_MESSAGES_PROFILE,
      "best_effort",
    );
    assert.deepEqual(
      ((wire["messages"] as Array<{ content: Array<Record<string, unknown>> }>)[0]?.content[0]),
      { type: "text", text: "hi", cache_control: { type: "ephemeral" } },
    );
    assert.deepEqual(wire["system"], [{ type: "text", text: "Keep the response concise." }]);
    assert.equal("output_config" in wire, false);
  });


  it("treats endpoint-owned stateless controls as portable no-ops for non-Responses providers", () => {
    const stateless: CanonicalResponseRequest = {
      model: "m",
      input: "hi",
      store: false,
      truncation: "disabled",
    };
    assert.equal(analyzeAnthropicRequest(stateless).fidelity, "native");
    assert.equal(analyzeGeminiRequest(stateless).fidelity, "native");
    assert.equal(analyzeOpenAiChatRequest(stateless).fidelity, "native");
    assert.equal("store" in encodeAnthropicRequest(stateless), false);
    assert.equal("store" in encodeGeminiRequest(stateless), false);

    const stateful: CanonicalResponseRequest = { ...stateless, store: true };
    for (const analysis of [
      analyzeAnthropicRequest(stateful),
      analyzeGeminiRequest(stateful),
    ]) {
      assert.equal(analysis.fidelity, "unsupported");
      assert.ok(analysis.issues.some((issue) => issue.path === "$.store"));
    }

    const automatic: CanonicalResponseRequest = {
      ...stateless,
      truncation: "auto",
    };
    for (const analysis of [
      analyzeAnthropicRequest(automatic),
      analyzeGeminiRequest(automatic),
      analyzeOpenAiChatRequest(automatic),
    ]) {
      assert.equal(analysis.fidelity, "unsupported");
      assert.ok(analysis.issues.some((issue) => issue.path === "$.truncation"));
    }
  });


  it("decodes signed blocks and streaming signature state", () => {
    const ingress = context("anthropic", "anthropic.messages");
    const result = decodeAnthropicResponse(
      {
        id: "msg_native",
        type: "message",
        model: "claude",
        role: "assistant",
        content: [
          { type: "thinking", thinking: "r", signature: "sig" },
          { type: "text", text: "a" },
          { type: "tool_use", id: "toolu_1", name: "f", input: { x: 1 } },
        ],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: { input_tokens: 2, output_tokens: 4 },
      },
      ingress,
    );
    assert.deepEqual(
      result.responses[0]?.output.map((item) => item.type),
      ["reasoning", "message", "function_call"],
    );
    const decoder = createAnthropicStreamDecoder(ingress);
    const events = [
      ...decoder.decode("message_start", {
        type: "message_start",
        message: {
          id: "msg_native",
          type: "message",
          role: "assistant",
          model: "claude",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 2, output_tokens: 0 },
        },
      }),
      ...decoder.decode("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      }),
      ...decoder.decode("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "r" },
      }),
      ...decoder.decode("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "sig" },
      }),
      ...decoder.decode("content_block_stop", {
        type: "content_block_stop",
        index: 0,
      }),
      ...decoder.decode("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      }),
      ...decoder.decode("message_stop", { type: "message_stop" }),
    ];
    assert.ok(
      events.some(
        (entry) => entry.event.type === "response.provider_replay_state.added",
      ),
    );
    assert.equal(events.at(-1)?.event.type, "response.completed");

    const redactedDecoder = createAnthropicStreamDecoder(ingress);
    const redactedEvents = [
      ...redactedDecoder.decode("message_start", {
        type: "message_start",
        message: {
          id: "msg_redacted",
          type: "message",
          role: "assistant",
          model: "claude",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 2, output_tokens: 0 },
        },
      }),
      ...redactedDecoder.decode("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "redacted_thinking", data: "opaque-state" },
      }),
      ...redactedDecoder.decode("content_block_stop", {
        type: "content_block_stop",
        index: 0,
      }),
      ...redactedDecoder.decode("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      }),
      ...redactedDecoder.decode("message_stop", { type: "message_stop" }),
    ];
    assert.ok(
      redactedEvents.some(
        (entry) =>
          entry.event.type === "response.output_item.added" &&
          entry.event.item.type === "reasoning" &&
          entry.event.item.providerState?.[0]?.type ===
            "anthropic.redacted_thinking",
      ),
    );
    assert.equal(redactedEvents.at(-1)?.event.type, "response.completed");
  });

  it("round-trips one interleaved Anthropic assistant envelope as five ordered siblings", () => {
    const ingress = context("anthropic", "anthropic.messages");
    const nativeContent = [
      { type: "thinking", thinking: "r1", signature: "sig-1" },
      { type: "text", text: "a" },
      { type: "thinking", thinking: "r2", signature: "sig-2" },
      { type: "tool_use", id: "toolu_1", name: "lookup", input: { q: "x" } },
      { type: "text", text: "b" },
    ];
    const decoded = decodeAnthropicResponse(
      {
        id: "msg_interleaved",
        type: "message",
        model: "claude",
        role: "assistant",
        content: nativeContent,
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 5 },
      },
      ingress,
    ).responses[0];
    assert.ok(decoded !== undefined);
    assert.deepEqual(
      decoded.output.map((item) => item.type),
      ["reasoning", "message", "reasoning", "function_call", "message"],
    );
    assert.equal(
      new Set(
        decoded.output.map((item) =>
          "assistantMessageId" in item ? item.assistantMessageId : undefined,
        ),
      ).size,
      1,
    );
    assert.equal(new Set(decoded.output.map((item) => item.id)).size, 5);

    const wire = encodeAnthropicRequest({
      model: "claude",
      maxOutputTokens: 100,
      input: decoded.output,
    });
    const messages = wire["messages"] as Array<{
      role: string;
      content: unknown[];
    }>;
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.role, "assistant");
    assert.deepEqual(messages[0]?.content, nativeContent);
  });

  it("round-trips adjacent signed and redacted Anthropic blocks as independent reasoning items", () => {
    const ingress = context("anthropic", "anthropic.messages");
    const nativeContent = [
      { type: "thinking", thinking: "AAA", signature: "sigA" },
      { type: "thinking", thinking: "BBB", signature: "sigB" },
      { type: "redacted_thinking", data: "opaque" },
    ];
    const decoded = decodeAnthropicResponse(
      {
        id: "msg_adjacent",
        type: "message",
        model: "claude",
        role: "assistant",
        content: nativeContent,
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 3 },
      },
      ingress,
    ).responses[0];
    assert.ok(decoded !== undefined);
    assert.equal(decoded.output.length, 3);
    assert.equal(new Set(decoded.output.map((item) => item.id)).size, 3);
    assert.equal(
      new Set(
        decoded.output.map((item) =>
          "assistantMessageId" in item ? item.assistantMessageId : undefined,
        ),
      ).size,
      1,
    );
    assert.deepEqual(
      decoded.output.map((item) =>
        item.type === "reasoning"
          ? {
              content: item.content,
              summary: item.summary,
              providerState: item.providerState,
            }
          : undefined,
      ),
      [
        {
          content: [{ type: "reasoning_text", text: "AAA" }],
          summary: [],
          providerState: [{ type: "anthropic.thinking", signature: "sigA" }],
        },
        {
          content: [{ type: "reasoning_text", text: "BBB" }],
          summary: [],
          providerState: [{ type: "anthropic.thinking", signature: "sigB" }],
        },
        {
          content: [],
          summary: [],
          providerState: [
            { type: "anthropic.redacted_thinking", data: "opaque" },
          ],
        },
      ],
    );

    const wire = encodeAnthropicRequest({
      model: "claude",
      maxOutputTokens: 100,
      input: decoded.output,
    });
    const messages = wire["messages"] as Array<{
      role: string;
      content: unknown[];
    }>;
    assert.deepEqual(messages, [{ role: "assistant", content: nativeContent }]);
  });

  it("rejects merged, duplicate, mixed, and content-bearing redacted Anthropic carriers on egress", () => {
    const reasoning = {
      type: "reasoning",
      assistantMessageId: "am_1",
      summary: [],
    } as const;
    const invalidInputs = [
      [
        {
          ...reasoning,
          content: [
            { type: "reasoning_text", text: "AAA" },
            { type: "reasoning_text", text: "BBB" },
          ],
          providerState: [{ type: "anthropic.thinking", signature: "sigB" }],
        },
      ],
      [
        {
          ...reasoning,
          content: [{ type: "reasoning_text", text: "AAA" }],
          providerState: [
            { type: "anthropic.thinking", signature: "sigA" },
            { type: "anthropic.thinking", signature: "sigB" },
          ],
        },
      ],
      [
        {
          ...reasoning,
          content: [{ type: "reasoning_text", text: "AAA" }],
          providerState: [
            { type: "anthropic.thinking", signature: "sigA" },
            { type: "anthropic.redacted_thinking", data: "opaque" },
          ],
        },
      ],
      [
        {
          ...reasoning,
          content: [{ type: "reasoning_text", text: "leak" }],
          providerState: [
            { type: "anthropic.redacted_thinking", data: "opaque" },
          ],
        },
      ],
    ];
    for (const input of invalidInputs) {
      assert.throws(
        () =>
          encodeAnthropicRequest({
            model: "claude",
            input,
          } as unknown as CanonicalResponseRequest),
        FidelityError,
      );
    }
  });

  it("assembles repeated Anthropic streaming signature fragments for one reasoning item", () => {
    const decoder = createAnthropicStreamDecoder(
      context("anthropic", "anthropic.messages"),
    );
    decoder.decode("message_start", {
      type: "message_start",
      message: {
        id: "msg_stream",
        type: "message",
        role: "assistant",
        model: "claude",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    });
    decoder.decode("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    });
    const first = decoder.decode("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "signature_delta", signature: "sigA" },
    });
    const second = decoder.decode("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "signature_delta", signature: "sigB" },
    });
    const stopped = decoder.decode("content_block_stop", {
      type: "content_block_stop",
      index: 0,
    });
    assert.deepEqual(first, []);
    assert.deepEqual(second, []);
    assert.deepEqual(
      stopped
        .filter(
          ({ event }) => event.type === "response.provider_replay_state.added",
        )
        .map(({ event }) =>
          event.type === "response.provider_replay_state.added"
            ? event.state
            : undefined,
        ),
      [{ type: "anthropic.thinking", signature: "sigAsigB" }],
    );
  });



  it("preserves native effort, top-k, metadata, structured output, and nested parallel tool choice", () => {
    const wire = encodeAnthropicRequest({
      model: "claude-sonnet-5",
      input: "hi",
      topK: 20,
      user: "user-1",
      reasoning: { effort: "high" },
      text: {
        format: {
          type: "json_schema",
          name: "answer",
          schema: { type: "object" },
        },
      },
      tools: [
        { type: "function", name: "lookup", parameters: { type: "object" } },
      ],
      toolChoice: { type: "function", name: "lookup" },
      parallelToolCalls: false,
    });
    assert.equal(wire["top_k"], 20);
    assert.deepEqual(wire["metadata"], { user_id: "user-1" });
    assert.deepEqual(wire["tool_choice"], {
      type: "tool",
      name: "lookup",
      disable_parallel_tool_use: true,
    });
    assert.deepEqual(wire["output_config"], {
      effort: "high",
      format: { type: "json_schema", schema: { type: "object" } },
    });

    const truncated = decodeAnthropicResponse(
      {
        id: "msg_truncated",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5",
        content: [{ type: "text", text: "partial" }],
        stop_reason: "max_tokens",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 2 },
      },
      context("anthropic", "anthropic.messages"),
    );
    assert.equal(truncated.responses[0]?.status, "incomplete");
  });

  it("preserves ordered context-management strategies on native Messages requests", () => {
    const contextManagement = [
      { type: "clear_thinking_20251015", keep: "all" },
      { type: "compact", triggerTokens: 20_000 },
    ];
    const wire = encodeAnthropicRequest({
      model: "claude",
      input: "hi",
      contextManagement,
    });

    assert.deepEqual(wire["context_management"], {
      edits: [
        { type: "clear_thinking_20251015", keep: "all" },
        { type: "compact", trigger_tokens: 20_000 },
      ],
    });
    assert.equal(
      encodeAnthropicRequest({
        model: "claude",
        input: "hi",
        contextManagement: null,
      })["context_management"],
      null,
    );
  });
});

describe("native Gemini canonical codec", () => {
  it("does not emit empty tools or toolConfig for zero declared tools", () => {
    const wire = encodeGeminiRequest({
      model: "gemini",
      input: "hi",
      tools: [],
      toolChoice: "auto",
    });
    assert.equal("tools" in wire, false);
    assert.equal("toolConfig" in wire, false);
    assert.equal(
      analyzeGeminiRequest({
        model: "gemini",
        input: "hi",
        tools: [],
        toolChoice: "required",
      }).fidelity,
      "unsupported",
    );
  });

  it("rejects non-function tools with a stable Gemini fidelity code under both policies", () => {
    const request: CanonicalResponseRequest = {
      model: "gemini",
      input: "apply a patch",
      tools: [
        {
          type: "custom",
          name: "apply_patch",
          format: {
            type: "grammar",
            syntax: "lark",
            definition: 'start: "patch"',
          },
        },
      ],
    };
    for (const policy of ["strict", "best_effort"] as const) {
      const report = analyzeGeminiRequest(request, GEMINI_PROFILE, policy);
      assert.equal(report.fidelity, "unsupported");
      assert.deepEqual(report.issues[0], {
        code: "provider.fidelity.google.function_tool_required",
        path: "$.tools[0]",
        feature: "custom tool",
        fidelity: "unsupported",
        reason:
          "Native Gemini GenerateContent can represent declared tools only as functionDeclarations.",
      });
    }
  });

  it("rejects OpenAI encrypted compaction state under both fidelity policies", () => {
    const request: CanonicalResponseRequest = {
      model: "gemini",
      input: [
        {
          type: "compaction",
          id: "cmp_openai",
          assistantMessageId: "am_compacted",
          encryptedContent: "opaque",
        },
      ],
    };
    for (const policy of ["strict", "best_effort"] as const) {
      const report = analyzeGeminiRequest(request, GEMINI_PROFILE, policy);
      assert.equal(report.fidelity, "unsupported");
      assert.equal(
        report.issues[0]?.code,
        "provider.fidelity.google.openai_compaction_state",
      );
      assert.throws(
        () => encodeGeminiRequest(request, GEMINI_PROFILE, policy),
        FidelityError,
      );
    }
  });

  it("names encrypted OpenAI reasoning replay before its summary carrier", () => {
    const request: CanonicalResponseRequest = {
      model: "gemini",
      input: [
        {
          type: "reasoning",
          id: "rs_compacted",
          assistantMessageId: "am_compacted",
          content: [],
          summary: [{ type: "summary_text", text: "compacted context" }],
          encryptedContent: "opaque",
          providerState: [
            {
              type: "openai.reasoning",
              itemId: "rs_compacted",
              encryptedContent: "opaque",
            },
          ],
        },
      ],
    };
    for (const policy of ["strict", "best_effort"] as const) {
      const report = analyzeGeminiRequest(request, GEMINI_PROFILE, policy);
      assert.equal(
        report.issues[0]?.code,
        "provider.fidelity.google.encrypted_reasoning_replay",
      );
      assert.equal(report.issues[0]?.path, "$.input[0].providerState");
    }
  });

  it("refuses xAI encrypted reasoning replay even without a summary", () => {
    const request: CanonicalResponseRequest = {
      model: "gemini",
      input: [
        {
          type: "reasoning",
          id: "rs_xai",
          assistantMessageId: "am_xai",
          content: [],
          summary: [],
          providerState: [{ type: "xai.reasoning", encryptedContent: "opaque" }],
        },
      ],
    };
    for (const policy of ["strict", "best_effort"] as const) {
      const report = analyzeGeminiRequest(request, GEMINI_PROFILE, policy);
      assert.equal(report.fidelity, "unsupported");
      assert.equal(
        report.issues[0]?.code,
        "provider.fidelity.google.encrypted_reasoning_replay",
      );
      assert.equal(report.issues[0]?.path, "$.input[0].providerState");
    }
  });

  it("admits the Codex Responses controls for Gemini only in best_effort", () => {
    const request: CanonicalResponseRequest = {
      model: "gemini-2.5-flash",
      input: "inspect the repository",
      include: ["reasoning.encrypted_content"],
      parallelToolCalls: false,
      promptCache: { key: "codex-session" },
      reasoning: { effort: "low", summary: "auto" },
      store: false,
      tools: [
        {
          type: "function",
          name: "exec_command",
          parameters: { type: "object" },
        },
      ],
      toolChoice: "auto",
    };
    assert.equal(analyzeGeminiRequest(request).fidelity, "unsupported");
    const best = analyzeGeminiRequest(request, GEMINI_PROFILE, "best_effort");
    assert.equal(best.fidelity, "lossy_transform");
    assert.deepEqual(
      best.degradations.map((entry) => entry.code),
      [
        "provider.degradation.google.prompt_cache_hint_omitted",
        "provider.degradation.google.reasoning_encrypted_content_omitted",
        "provider.degradation.google.reasoning_summary_omitted",
        "provider.degradation.google.parallel_tool_calls_serialized",
      ],
    );
    assert.deepEqual(best.issues, []);
    const wire = encodeGeminiRequest(request, GEMINI_PROFILE, "best_effort");
    assert.equal("include" in wire, false);
    assert.equal("prompt_cache_key" in wire, false);
    assert.equal(
      JSON.stringify(wire["systemInstruction"]).includes(
        "Call at most one function",
      ),
      true,
    );
  });

  it("encodes multimodal contents, signed thoughts, function replay, and generation controls", () => {
    const wire = encodeGeminiRequest({
      model: "gemini",
      temperature: 0.2,
      topK: 10,
      seed: 7,
      candidateCount: 2,
      reasoning: { budgetTokens: 512 },
      input: [
        { type: "message", role: "system", content: "rules" },
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "look" },
            {
              type: "input_image",
              source: { type: "base64", mediaType: "image/png", data: "aW1n" },
            },
          ],
        },
        {
          type: "reasoning",
          assistantMessageId: "am_1",
          content: [
            {
              type: "reasoning_text",
              text: "r",
              providerState: [
                {
                  type: "google.thought_signature",
                  signature: "c2ln",
                  encoding: "base64",
                },
              ],
            },
          ],
          summary: [],
        },
        {
          type: "function_call",
          assistantMessageId: "am_1",
          callId: "call_1",
          callIdSource: "provider",
          name: "lookup",
          arguments: '{"x":1}',
          providerState: [
            {
              type: "google.thought_signature",
              signature: "Y2FsbA==",
              encoding: "base64",
            },
          ],
        },
        { type: "function_call_output", callId: "call_1", output: "ok" },
      ],
      tools: [
        { type: "function", name: "lookup", parameters: { type: "object" } },
      ],
    });
    const contents = wire["contents"] as Array<{
      role: string;
      parts: Array<Record<string, unknown>>;
    }>;
    assert.deepEqual(
      contents.map((content) => content.role),
      ["user", "model", "user"],
    );
    assert.equal(contents[1]?.parts[0]?.["thoughtSignature"], "c2ln");
    assert.equal(contents[1]?.parts[1]?.["thoughtSignature"], "Y2FsbA==");
    assert.deepEqual(wire["generationConfig"], {
      temperature: 0.2,
      topK: 10,
      candidateCount: 2,
      seed: 7,
      thinkingConfig: { thinkingBudget: 512, includeThoughts: true },
    });
  });

  it("rejects unsigned Google function-call replay with a stable pre-dispatch issue", () => {
    const request: CanonicalResponseRequest = {
      model: "gemini",
      input: [
        { type: "message", role: "user", content: "call lookup" },
        {
          type: "function_call",
          id: "item_call_1",
          assistantMessageId: "am_1",
          status: "completed",
          callId: "call_1",
          callIdSource: "provider",
          name: "lookup",
          arguments: "{}",
        },
        { type: "function_call_output", callId: "call_1", output: "done" },
      ],
    };
    const report = analyzeGeminiRequest(request, GEMINI_PROFILE);
    const issue = report.issues.find(
      (entry) =>
        entry.code === "provider.fidelity.google.thought_signature_replay",
    );
    assert.deepEqual(issue, {
      code: "provider.fidelity.google.thought_signature_replay",
      path: "$.input[1].providerState",
      relatedPaths: ["$.input[1].assistantMessageId", "$.input[1].id"],
      feature: "Google thought-signature replay",
      fidelity: "unsupported",
      reason:
        "Google requires the original thoughtSignature on replayed model output",
    });
    assert.throws(
      () => encodeGeminiRequest(request),
      (error: unknown) =>
        error instanceof FidelityError &&
        error.issues.some(
          (entry) =>
            entry.code ===
              "provider.fidelity.google.thought_signature_replay" &&
            entry.path === "$.input[1].providerState",
        ),
    );
  });

  it("substitutes Google's documented validator placeholder for an unsigned replayed call under best effort", () => {
    const request: CanonicalResponseRequest = {
      model: "gemini",
      input: [
        { type: "message", role: "user", content: "call lookup" },
        {
          type: "function_call",
          id: "item_call_1",
          assistantMessageId: "am_1",
          status: "completed",
          callId: "call_1",
          callIdSource: "provider",
          name: "lookup",
          arguments: "{}",
        },
        { type: "function_call_output", callId: "call_1", output: "done" },
      ],
    };
    const report = analyzeGeminiRequest(request, GEMINI_PROFILE, "best_effort");
    assert.equal(report.fidelity, "lossy_transform");
    assert.ok(
      !report.issues.some(
        (entry) =>
          entry.code === "provider.fidelity.google.thought_signature_replay",
      ),
    );
    assert.deepEqual(
      report.degradations.find(
        (entry) =>
          entry.code ===
          "provider.degradation.google.thought_signature_substituted",
      )?.path,
      "$.input",
    );
    const wire = encodeGeminiRequest(request, GEMINI_PROFILE, "best_effort");
    assert.equal(
      (wire.contents as readonly { readonly parts: readonly Record<string, unknown>[] }[])[1]
        ?.parts[0]?.thoughtSignature,
      btoa("skip_thought_signature_validator"),
    );
  });

  it("retains a valid Google function-call replay carrier exactly", () => {
    const wire = encodeGeminiRequest({
      model: "gemini",
      input: [
        { type: "message", role: "user", content: "call lookup" },
        {
          type: "function_call",
          id: "item_call_1",
          assistantMessageId: "am_1",
          status: "completed",
          callId: "call_1",
          callIdSource: "provider",
          name: "lookup",
          arguments: "{}",
          providerState: [
            {
              type: "google.thought_signature",
              signature: "SIG",
              encoding: "base64",
            },
          ],
        },
        { type: "function_call_output", callId: "call_1", output: "done" },
      ],
    });
    const contents = wire["contents"] as Array<{
      role: string;
      parts: Array<Record<string, unknown>>;
    }>;
    assert.equal(contents[1]?.parts[0]?.["thoughtSignature"], "SIG");
  });

  it("replays a parallel Google tool turn whose later calls Gemini left unsigned", () => {
    const parallelCall = (ordinal: number, signed: boolean): InputItem => ({
      type: "function_call",
      id: `item_call_${ordinal}`,
      assistantMessageId: "am_1",
      status: "completed",
      callId: `call_${ordinal}`,
      callIdSource: "provider",
      name: "lookup",
      arguments: `{"turn":${ordinal}}`,
      ...(signed
        ? {
            providerState: [
              {
                type: "google.thought_signature",
                signature: `SIG${ordinal}`,
                encoding: "base64",
              },
            ] as const,
          }
        : {}),
    });
    const request: CanonicalResponseRequest = {
      model: "gemini",
      input: [
        { type: "message", role: "user", content: "call lookup twice" },
        parallelCall(1, true),
        parallelCall(2, false),
        parallelCall(3, false),
        { type: "function_call_output", callId: "call_1", output: "one" },
        { type: "function_call_output", callId: "call_2", output: "two" },
        { type: "function_call_output", callId: "call_3", output: "three" },
      ],
    };
    const report = analyzeGeminiRequest(request, GEMINI_PROFILE);
    assert.ok(
      !report.issues.some(
        (entry) =>
          entry.code === "provider.fidelity.google.thought_signature_replay",
      ),
    );
    const wire = encodeGeminiRequest(request);
    const contents = wire["contents"] as Array<{
      role: string;
      parts: Array<Record<string, unknown>>;
    }>;
    assert.deepEqual(
      contents.map((content) => content.role),
      ["user", "model", "user"],
    );
    assert.deepEqual(
      contents[1]?.parts.map((part) => part["thoughtSignature"]),
      ["SIG1", undefined, undefined],
    );
    assert.deepEqual(
      contents[1]?.parts.map(
        (part) => (part["functionCall"] as { readonly id: string }).id,
      ),
      ["call_1", "call_2", "call_3"],
    );
    assert.deepEqual(
      contents[2]?.parts.map(
        (part) => (part["functionResponse"] as { readonly response: unknown }).response,
      ),
      [{ result: "one" }, { result: "two" }, { result: "three" }],
    );
    const bestEffort = encodeGeminiRequest(request, GEMINI_PROFILE, "best_effort");
    assert.deepEqual(
      (
        bestEffort["contents"] as Array<{
          parts: Array<Record<string, unknown>>;
        }>
      )[1]?.parts.map((part) => part["thoughtSignature"]),
      ["SIG1", undefined, undefined],
    );
    assert.ok(
      !analyzeGeminiRequest(
        request,
        GEMINI_PROFILE,
        "best_effort",
      ).degradations.some(
        (entry) =>
          entry.code ===
          "provider.degradation.google.thought_signature_substituted",
      ),
    );
  });

  it("rejects a parallel Google tool turn whose signature sits on a later call", () => {
    const call = (ordinal: number, signed: boolean): InputItem => ({
      type: "function_call",
      id: `item_call_${ordinal}`,
      assistantMessageId: "am_1",
      status: "completed",
      callId: `call_${ordinal}`,
      callIdSource: "provider",
      name: "lookup",
      arguments: "{}",
      ...(signed
        ? {
            providerState: [
              {
                type: "google.thought_signature",
                signature: `SIG${ordinal}`,
                encoding: "base64",
              },
            ] as const,
          }
        : {}),
    });
    const request: CanonicalResponseRequest = {
      model: "gemini",
      input: [
        { type: "message", role: "user", content: "call lookup twice" },
        call(1, false),
        call(2, true),
        { type: "function_call_output", callId: "call_1", output: "one" },
        { type: "function_call_output", callId: "call_2", output: "two" },
      ],
    };
    assert.throws(
      () => encodeGeminiRequest(request),
      (error: unknown) =>
        error instanceof FidelityError &&
        error.issues.some(
          (entry) =>
            entry.code ===
              "provider.fidelity.google.thought_signature_replay" &&
            entry.path === "$.input[1].providerState",
        ),
    );
    const bestEffort = encodeGeminiRequest(
      request,
      GEMINI_PROFILE,
      "best_effort",
    );
    assert.deepEqual(
      (
        bestEffort["contents"] as Array<{
          parts: Array<Record<string, unknown>>;
        }>
      )[1]?.parts.map((part) => part["thoughtSignature"]),
      [btoa("skip_thought_signature_validator"), "SIG2"],
    );
    assert.ok(
      analyzeGeminiRequest(
        request,
        GEMINI_PROFILE,
        "best_effort",
      ).degradations.some(
        (entry) =>
          entry.code ===
          "provider.degradation.google.thought_signature_substituted",
      ),
    );
  });

  it("rejects a parallel Google tool turn signed only on its text or reasoning part", () => {
    const signedState = [
      {
        type: "google.thought_signature",
        signature: "SIG_TEXT",
        encoding: "base64",
      },
    ] as const;
    const call = (ordinal: number): InputItem => ({
      type: "function_call",
      id: `item_call_${ordinal}`,
      assistantMessageId: "am_1",
      status: "completed",
      callId: `call_${ordinal}`,
      callIdSource: "provider",
      name: "lookup",
      arguments: "{}",
    });
    const carriers: readonly InputItem[] = [
      {
        type: "message",
        id: "item_text",
        assistantMessageId: "am_1",
        status: "completed",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: "looking that up",
            annotations: [],
            providerState: signedState,
          },
        ],
      },
      {
        type: "reasoning",
        id: "item_reasoning",
        assistantMessageId: "am_1",
        status: "completed",
        summary: [],
        content: [
          {
            type: "reasoning_text",
            text: "two lookups will do",
            providerState: signedState,
          },
        ],
      },
    ];
    for (const carrier of carriers) {
      const request: CanonicalResponseRequest = {
        model: "gemini",
        input: [
          { type: "message", role: "user", content: "call lookup twice" },
          carrier,
          call(1),
          call(2),
          { type: "function_call_output", callId: "call_1", output: "one" },
          { type: "function_call_output", callId: "call_2", output: "two" },
        ],
      };
      assert.throws(
        () => encodeGeminiRequest(request),
        (error: unknown) =>
          error instanceof FidelityError &&
          error.issues.some(
            (entry) =>
              entry.code ===
                "provider.fidelity.google.thought_signature_replay" &&
              entry.path === "$.input[2].providerState",
          ),
      );
    }
  });

  it("rejects a malformed carrier on the first call beside a valid sibling", () => {
    const request: CanonicalResponseRequest = {
      model: "gemini",
      input: [
        { type: "message", role: "user", content: "call lookup twice" },
        {
          type: "function_call",
          id: "item_call_1",
          assistantMessageId: "am_1",
          status: "completed",
          callId: "call_1",
          callIdSource: "provider",
          name: "lookup",
          arguments: "{}",
          providerState: [
            {
              type: "google.thought_signature",
              signature: "",
              encoding: "base64",
            },
          ],
        },
        {
          type: "function_call",
          id: "item_call_2",
          assistantMessageId: "am_1",
          status: "completed",
          callId: "call_2",
          callIdSource: "provider",
          name: "lookup",
          arguments: "{}",
          providerState: [
            {
              type: "google.thought_signature",
              signature: "SIG2",
              encoding: "base64",
            },
          ],
        },
        { type: "function_call_output", callId: "call_1", output: "one" },
        { type: "function_call_output", callId: "call_2", output: "two" },
      ],
    };
    for (const policy of ["strict", "best_effort"] as const)
      assert.throws(
        () => encodeGeminiRequest(request, GEMINI_PROFILE, policy),
        (error: unknown) =>
          error instanceof FidelityError &&
          error.issues.some(
            (entry) =>
              entry.code ===
                "provider.fidelity.google.thought_signature_replay" &&
              entry.path === "$.input[1].providerState",
          ),
      );
  });

  it("rejects a parallel Google tool turn that carries no signature at all", () => {
    const request: CanonicalResponseRequest = {
      model: "gemini",
      input: [
        { type: "message", role: "user", content: "call lookup twice" },
        {
          type: "function_call",
          id: "item_call_1",
          assistantMessageId: "am_1",
          status: "completed",
          callId: "call_1",
          callIdSource: "provider",
          name: "lookup",
          arguments: "{}",
        },
        {
          type: "function_call",
          id: "item_call_2",
          assistantMessageId: "am_1",
          status: "completed",
          callId: "call_2",
          callIdSource: "provider",
          name: "lookup",
          arguments: "{}",
        },
        { type: "function_call_output", callId: "call_1", output: "one" },
        { type: "function_call_output", callId: "call_2", output: "two" },
      ],
    };
    assert.throws(
      () => encodeGeminiRequest(request),
      (error: unknown) =>
        error instanceof FidelityError &&
        error.issues.some(
          (entry) =>
            entry.code ===
              "provider.fidelity.google.thought_signature_replay" &&
            entry.path === "$.input[1].providerState",
        ),
    );
  });

  it("still rejects an unsigned call that a neighbouring signed turn does not cover", () => {
    const request: CanonicalResponseRequest = {
      model: "gemini",
      input: [
        { type: "message", role: "user", content: "call lookup" },
        {
          type: "function_call",
          id: "item_call_1",
          assistantMessageId: "am_1",
          status: "completed",
          callId: "call_1",
          callIdSource: "provider",
          name: "lookup",
          arguments: "{}",
          providerState: [
            {
              type: "google.thought_signature",
              signature: "SIG1",
              encoding: "base64",
            },
          ],
        },
        { type: "function_call_output", callId: "call_1", output: "one" },
        {
          type: "function_call",
          id: "item_call_2",
          assistantMessageId: "am_2",
          status: "completed",
          callId: "call_2",
          callIdSource: "provider",
          name: "lookup",
          arguments: "{}",
        },
        { type: "function_call_output", callId: "call_2", output: "two" },
      ],
    };
    assert.throws(
      () => encodeGeminiRequest(request),
      (error: unknown) =>
        error instanceof FidelityError &&
        error.issues.some(
          (entry) =>
            entry.code ===
              "provider.fidelity.google.thought_signature_replay" &&
            entry.path === "$.input[3].providerState",
        ),
    );
  });

  it("rejects malformed, mismatched, and duplicate Google replay carriers with the same stable code", () => {
    const states: readonly unknown[] = [
      [{ type: "google.thought_signature", signature: "", encoding: "base64" }],
      [
        {
          type: "google.thought_signature",
          signature: "SIG",
          encoding: "utf8",
        },
      ],
      [{ type: "anthropic.thinking", signature: "SIG" }],
      [
        {
          type: "google.thought_signature",
          signature: "A",
          encoding: "base64",
        },
        {
          type: "google.thought_signature",
          signature: "B",
          encoding: "base64",
        },
      ],
      "not-an-array",
    ];
    for (const providerState of states) {
      const request = {
        model: "gemini",
        input: [
          { type: "message", role: "user", content: "call lookup" },
          {
            type: "function_call",
            id: "item_call_1",
            assistantMessageId: "am_1",
            status: "completed",
            callId: "call_1",
            callIdSource: "provider",
            name: "lookup",
            arguments: "{}",
            providerState,
          },
          { type: "function_call_output", callId: "call_1", output: "done" },
        ],
      } as unknown as CanonicalResponseRequest;
      for (const policy of ["strict", "best_effort"] as const) {
        const report = analyzeGeminiRequest(request, GEMINI_PROFILE, policy);
        const issue = report.issues.find(
          (entry) =>
            entry.code === "provider.fidelity.google.thought_signature_replay",
        );
        assert.equal(
          issue?.code,
          "provider.fidelity.google.thought_signature_replay",
        );
        assert.equal(issue?.path, "$.input[1].providerState");
        assert.equal(issue?.fidelity, "unsupported");
        assert.throws(
          () => encodeGeminiRequest(request),
          (error: unknown) =>
            error instanceof FidelityError &&
            error.issues.some(
              (entry) =>
                entry.code ===
                  "provider.fidelity.google.thought_signature_replay" &&
                entry.path === "$.input[1].providerState",
            ),
        );
      }
    }
  });

  it("decodes all candidates and preserves text → thought → tool → media ordering", () => {
    const result = decodeGeminiResponse(
      {
        responseId: "native",
        modelVersion: "gemini-v",
        candidates: [
          {
            index: 0,
            content: {
              role: "model",
              parts: [
                { text: "a" },
                { text: "r", thought: true, thoughtSignature: "c2ln" },
                {
                  functionCall: { id: "call_1", name: "f", args: { x: 1 } },
                  thoughtSignature: "Y2FsbA==",
                },
                { inlineData: { mimeType: "image/png", data: "aW1n" } },
                { text: "b" },
              ],
            },
            finishReason: "STOP",
          },
          {
            index: 1,
            content: { role: "model", parts: [{ text: "other" }] },
            finishReason: "MAX_TOKENS",
          },
        ],
        usageMetadata: {
          promptTokenCount: 2,
          candidatesTokenCount: 3,
          thoughtsTokenCount: 1,
          totalTokenCount: 6,
        },
      },
      context("google", "google.gemini"),
    );
    assert.deepEqual(
      result.coordinates.map((entry) => entry.candidateIndex),
      [0, 1],
    );
    assert.equal(result.invocation?.providerInvocationId, "native");
    assert.equal(result.invocation?.usage?.totalTokens, 6);
    assert.equal(result.invocation?.usage?.outputTokens, 4);
    assert.deepEqual(result.invocation?.usage?.outputTokensDetails, {
      reasoningTokens: 1,
      answerTokens: 3,
    });
    assert.deepEqual(
      result.responses.map((response) => response.usage),
      [undefined, undefined],
    );
    assert.deepEqual(
      result.responses[0]?.output.map((item) => item.type),
      ["message", "reasoning", "function_call", "message", "message"],
    );
    assert.equal(
      new Set(
        result.responses[0]?.output.map((item) =>
          "assistantMessageId" in item ? item.assistantMessageId : undefined,
        ),
      ).size,
      1,
    );
    const media = result.responses[0]?.output[3];
    assert.equal(
      media?.type === "message" && Array.isArray(media.content)
        ? media.content[0]?.type
        : undefined,
      "output_media",
    );
    assert.equal(result.responses[0]?.termination?.reason, "tool_calls");
  });


  it("streams raw reasoning deltas and targets late thought signatures exactly", () => {
    const decoder = createGeminiStreamDecoder(
      context("google", "google.gemini"),
    );
    const events = [
      ...decoder.decode({
        responseId: "native",
        modelVersion: "gemini-v",
        candidates: [
          { index: 0, content: { parts: [{ text: "r", thought: true }] } },
        ],
      }),
      ...decoder.decode({
        responseId: "native",
        modelVersion: "gemini-v",
        candidates: [
          {
            index: 0,
            content: {
              parts: [{ text: "", thought: true, thoughtSignature: "c2ln" }],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 1,
          candidatesTokenCount: 1,
          thoughtsTokenCount: 1,
          totalTokenCount: 3,
        },
      }),
      ...decoder.decode({
        responseId: "native",
        modelVersion: "gemini-v",
        candidates: [],
        usageMetadata: {
          promptTokenCount: 1,
          candidatesTokenCount: 1,
          thoughtsTokenCount: 1,
          totalTokenCount: 3,
        },
      }),
      ...decoder.finish(),
    ];
    assert.ok(
      events.some(
        (entry) => entry.event.type === "response.reasoning_text.delta",
      ),
    );
    assert.ok(
      events.some(
        (entry) => entry.event.type === "response.provider_replay_state.added",
      ),
    );
    assert.equal(events.at(-1)?.event.type, "response.completed");
    const terminal = events.at(-1)?.event;
    if (terminal?.type === "response.completed") {
      assert.equal(terminal.response.usage?.outputTokens, 2);
      assert.equal(terminal.response.usage?.totalTokens, 3);
      assert.deepEqual(terminal.response.usage?.outputTokensDetails, {
        reasoningTokens: 1,
        answerTokens: 1,
      });
    }
  });


  it("refuses an effort outside the model's reviewed thinking levels", () => {
    const options = { thinkingLevels: ["low", "high"] };
    const analysis = analyzeGeminiRequest({ model: "gemini", input: "hi", reasoning: { effort: "medium" } }, GEMINI_PROFILE, "best_effort", options);
    assert.equal(analysis.fidelity, "unsupported");
    assert.deepEqual(analysis.issues.map((issue) => [issue.code, issue.path]), [["provider.reasoning_effort.unsupported", "$.reasoning.effort"]]);
    assert.throws(
      () => encodeGeminiRequest({ model: "gemini", input: "hi", reasoning: { effort: "medium" } }, GEMINI_PROFILE, "best_effort", options),
      FidelityError,
    );
  });

  it("asks a reviewed model for its lowest level on effort none, and leaves an unreviewed one at its default", () => {
    const generationConfig = (options: GeminiRequestOptions) =>
      encodeGeminiRequest({ model: "gemini", input: "hi", reasoning: { effort: "none" } }, GEMINI_PROFILE, "strict", options)[
        "generationConfig"
      ];
    assert.deepEqual(
      generationConfig({ thinkingLevels: ["minimal", "low", "high"] }),
      { thinkingConfig: { thinkingLevel: "MINIMAL", includeThoughts: false } },
    );
    assert.deepEqual(
      generationConfig({ thinkingLevels: ["low", "high"] }),
      { thinkingConfig: { thinkingLevel: "LOW", includeThoughts: false } },
    );
    assert.deepEqual(
      generationConfig({ thinkingLevels: ["low", "high"], requestContract: "google.generate-content.request.v2" }),
      { thinkingConfig: { thinkingLevel: "low", includeThoughts: false } },
      "the v2 contract names the level as the catalogue does",
    );
    assert.equal(generationConfig({}), undefined, "an unreviewed id has no level to ask for");
  });

  it("treats a tool result flagged as not-an-error the same as one that carries no flag", () => {
    const history = (isError?: boolean | null): CanonicalResponseRequest => ({
      model: "gemini",
      input: [
        { type: "message", role: "user", content: "run it" },
        {
          type: "function_call",
          assistantMessageId: "am_1",
          callId: "call_1",
          callIdSource: "provider",
          name: "shell",
          arguments: "{}",
          providerState: [
            { type: "google.thought_signature", signature: "Y2FsbA==", encoding: "base64" },
          ],
        },
        {
          type: "function_call_output",
          callId: "call_1",
          output: "exit 0",
          ...(isError === undefined ? {} : { isError }),
        },
      ],
      tools: [{ type: "function", name: "shell", parameters: { type: "object" } }],
    });
    const absent = encodeGeminiRequest(history());
    assert.deepEqual(encodeGeminiRequest(history(false)), absent);
    assert.deepEqual(encodeGeminiRequest(history(null)), absent);
    const contents = absent["contents"] as Array<{ parts: Array<Record<string, unknown>> }>;
    assert.deepEqual(contents[2]?.parts[0]?.["functionResponse"], {
      id: "call_1",
      name: "shell",
      response: { result: "exit 0" },
    });
    assert.equal(analyzeGeminiRequest(history(false)).fidelity, "native");
  });


  it("replays a caller-authored native functionResponse verbatim rather than nesting it again", () => {
    const wire = (isError: boolean) => encodeGeminiRequest({
      model: "gemini",
      input: [
        { type: "message", role: "user", content: "run it" },
        {
          type: "function_call",
          assistantMessageId: "am_1",
          callId: "call_1",
          callIdSource: "provider",
          name: "shell",
          arguments: "{}",
          providerState: [
            { type: "google.thought_signature", signature: "Y2FsbA==", encoding: "base64" },
          ],
        },
        {
          type: "function_call_output",
          callId: "call_1",
          output: "command not found",
          isError,
          extensions: { "google.gemini": { functionResponse: { error: { message: "command not found", code: 127 } } } },
        },
      ],
      tools: [{ type: "function", name: "shell", parameters: { type: "object" } }],
    });
    const response = (isError: boolean) =>
      (wire(isError)["contents"] as Array<{ parts: Array<Record<string, unknown>> }>)[2]?.parts[0]?.["functionResponse"];
    assert.deepEqual(response(true), {
      id: "call_1",
      name: "shell",
      response: { error: { message: "command not found", code: 127 } },
    });
    assert.deepEqual(response(false), response(true));
  });

});

describe("function input-schema provider fidelity", () => {
  const schemas = [
    undefined,
    null,
    {},
    { anyOf: [{ type: "string" }] },
    { type: "object", properties: {} },
  ] as const;

  it("Responses preserves omission, null, empty, type-less, and object schemas exactly", () => {
    const tools = schemas.map((parameters, index) => ({
      type: "function" as const,
      name: `f${index}`,
      ...(parameters !== undefined ? { parameters } : {}),
    }));
    const wire = encodeResponsesRequest({ model: "gpt", input: "hi", tools });
    const encoded = wire["tools"] as Array<Record<string, unknown>>;
    assert.equal(
      Object.prototype.hasOwnProperty.call(encoded[0], "parameters"),
      false,
    );
    assert.deepEqual(
      encoded.slice(1).map((tool) => tool["parameters"]),
      schemas.slice(1),
    );
  });

  it("Anthropic emits stable path-specific issues and preserves a valid object schema unchanged", () => {
    const tools = schemas.map((parameters, index) => ({
      type: "function" as const,
      name: `f${index}`,
      ...(parameters !== undefined ? { parameters } : {}),
    }));
    const analysis = analyzeAnthropicRequest({
      model: "claude",
      input: "hi",
      tools,
    });
    assert.deepEqual(
      findings(analysis).map(({ code, path }) => ({ code, path })),
      [
        {
          code: "provider.tool_schema.input_schema_required",
          path: "$.tools[0].parameters",
        },
        {
          code: "provider.tool_schema.input_schema_non_null_required",
          path: "$.tools[1].parameters",
        },
        {
          code: "provider.tool_schema.top_level_object_required",
          path: "$.tools[2].parameters",
        },
        {
          code: "provider.tool_schema.top_level_object_required",
          path: "$.tools[3].parameters",
        },
      ],
    );
    const objectSchema = schemas[4];
    const wire = encodeAnthropicRequest({
      model: "claude",
      input: "hi",
      tools: [{ type: "function", name: "valid", parameters: objectSchema }],
    });
    assert.deepEqual(
      (wire["tools"] as Array<Record<string, unknown>>)[0]?.["input_schema"],
      objectSchema,
    );
  });

  it("Chat and Gemini preserve omission while rejecting only profile-incompatible null", () => {
    const omitted = [{ type: "function" as const, name: "f" }];
    const chatTool = (
      encodeOpenAiChatRequest({ model: "m", input: "hi", tools: omitted })[
        "tools"
      ] as Array<Record<string, Record<string, unknown>>>
    )[0]?.["function"];
    assert.equal(
      Object.prototype.hasOwnProperty.call(chatTool, "parameters"),
      false,
    );
    const geminiDeclaration = (
      encodeGeminiRequest({ model: "m", input: "hi", tools: omitted })[
        "tools"
      ] as Array<{ functionDeclarations: Array<Record<string, unknown>> }>
    )[0]?.functionDeclarations[0];
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        geminiDeclaration,
        "parametersJsonSchema",
      ),
      false,
    );
    for (const encode of [
      encodeOpenAiChatRequest,
      encodeGeminiRequest,
    ] as const) {
      assert.throws(
        () =>
          encode({
            model: "m",
            input: "hi",
            tools: [{ type: "function", name: "f", parameters: null }],
          }),
        (error: unknown) =>
          error instanceof FidelityError &&
          error.issues[0]?.code ===
            "provider.tool_schema.input_schema_non_null_required",
      );
    }
  });


  it("rejects unsupported nested and namespace families at their owning paths", () => {
    const nested = analyzeAnthropicRequest({
      model: "claude",
      input: [
        {
          type: "additional_tools",
          role: "user",
          tools: [{ type: "function", name: "nested" }],
        },
      ],
    });
    assert.equal(
      nested.issues.some(
        (issue) =>
          issue.path === "$.input[0]" && issue.feature === "additional_tools",
      ),
      true,
    );
    assert.equal(
      nested.issues.some((issue) =>
        issue.code?.startsWith("provider.tool_schema."),
      ),
      false,
    );

    const namespaced = analyzeAnthropicRequest({
      model: "claude",
      input: "hi",
      tools: [
        {
          type: "namespace",
          config: { tools: [{ type: "function", name: "nested" }] },
        },
      ],
    });
    assert.equal(
      namespaced.issues.some(
        (issue) => issue.path === "$.tools[0]" && issue.feature === "namespace",
      ),
      true,
    );
    assert.equal(
      namespaced.issues.some((issue) =>
        issue.code?.startsWith("provider.tool_schema."),
      ),
      false,
    );
  });

  it("Responses preserves nested function schemas inside supported item families", () => {
    const wire = encodeResponsesRequest({
      model: "gpt",
      tools: [
        {
          type: "namespace",
          config: {
            tools: [
              {
                type: "function",
                name: "namespaced",
                parameters: { anyOf: [{ type: "string" }] },
              },
            ],
          },
        },
      ],
      input: [
        {
          type: "additional_tools",
          role: "user",
          tools: [{ type: "function", name: "omitted" }],
        },
        {
          type: "tool_search_output",
          callId: "search_1",
          execution: "server",
          tools: [{ type: "function", name: "nullable", parameters: null }],
        },
      ],
    });
    const input = wire["input"] as Array<Record<string, unknown>>;
    const additionalTool = (
      input[0]?.["tools"] as Array<Record<string, unknown>>
    )[0];
    const searchedTool = (
      input[1]?.["tools"] as Array<Record<string, unknown>>
    )[0];
    assert.equal(
      Object.prototype.hasOwnProperty.call(additionalTool, "parameters"),
      false,
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(searchedTool, "parameters"),
      true,
    );
    assert.equal(searchedTool?.["parameters"], null);
    assert.deepEqual(wire["tools"], [
      {
        type: "namespace",
        tools: [
          {
            type: "function",
            name: "namespaced",
            parameters: { anyOf: [{ type: "string" }] },
          },
        ],
      },
    ]);
  });
});
