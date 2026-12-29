import {
  ANTHROPIC_MESSAGES_PROFILE,
  analyzeAnthropicRequest,
} from '@tokedex/codecs/anthropic';
import { GEMINI_PROFILE, analyzeGeminiRequest } from '@tokedex/codecs/google';
import {
  OPENAI_CHAT_PROFILE,
  analyzeOpenAiChatRequest,
  decodeChatSdkRequest,
  encodeReplayableChatSdkResponse,
  encodeReplayableChatSdkStream,
} from '@tokedex/codecs/openai-chat';
import type { FidelityDecision } from '@tokedex/core';
import {
  AllRoutesFailedError,
  AuthenticationError,
  ConfigurationError,
  ServerError,
  consoleObserver,
  createRouter,
  defineProvider,
  respond, streamResponse,
  type CanonicalRequestContext,
  type ChatRequest,
  type ChatResponse,
  type ProviderClient,
  type ResponseCallOptions, type ResponseStreamOptions,
  type RouterLifecycleEvent,
  type TokedexRouter,
} from '@tokedex/core';
import {
  FidelityError,
  createInMemoryContinuationLeaseStore,
  createInvocationSecretRegistry,
  isCandidateModelStreamEvent,
  type CanonicalResponse,
  type CanonicalResponseRequest,
  type CanonicalStreamEvent,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type ProviderProfile,
  type ProviderRequestAnalysis,
  type ProviderRequestFeature,
  type ReasoningEffort,
} from '@tokedex/core/ir';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { type ChatDelta } from './index.js';

function legacyResponse(model: string): ChatResponse {
  return { id: 'legacy', provider: 'test', model, text: '', assistant: { role: 'assistant', content: '', toolCalls: [] }, toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
}

function canonicalResponse(output: CanonicalResponse['output'], model = 'provider-model'): CanonicalResponse {
  return {
    id: 'resp_1', object: 'response', provider: 'test', model, createdAt: 1,
    completedAt: 2, status: 'completed', output,
    usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
    termination: { reason: output.some((item) => item.type === 'function_call') ? 'tool_calls' : 'stop' },
  };
}

function result(response: CanonicalResponse): ModelInvocationResult {
  return { responses: [response], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
}

function continuationProfile(provider: string, id: string, continuationDomain?: string): ProviderProfile {
  return {
    id,
    provider,
    dialect: `test.${provider}`,
    ...(continuationDomain !== undefined ? { continuationDomain } : {}),
    capabilities: {},
    usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
  };
}

function toolCallResponse(model: string, callId = 'call_1'): CanonicalResponse {
  return canonicalResponse([{
    type: 'function_call', id: `item_${callId}`, assistantMessageId: 'am_tool',
    callId, callIdSource: 'provider', name: 'inspect', arguments: '{}',
  }], model);
}

function toolResultChatInput(
  callIds: readonly string[] = ['call_1'],
  toolArguments: Record<string, unknown> = {},
) {
  return {
    messages: [
      { role: 'user' as const, content: 'inspect' },
      {
        role: 'assistant' as const,
        content: '',
        toolCalls: callIds.map((id) => ({ id, name: 'inspect', arguments: toolArguments })),
      },
      ...callIds.map((id) => ({ role: 'tool' as const, toolCallId: id, content: `result ${id}` })),
    ],
  };
}

async function* canonicalToolCallStream(request: CanonicalResponseRequest): AsyncIterable<ModelStreamEvent> {
  const responseId = 'resp_tool_stream';
  const callId = 'call_1';
  const item = {
    type: 'function_call' as const, id: `item_${callId}`, assistantMessageId: 'am_tool',
    status: 'in_progress' as const, callId, callIdSource: 'provider' as const, name: 'inspect', arguments: '',
  };
  const doneItem = { ...item, status: 'completed' as const, arguments: '{}' };
  const terminal = { ...toolCallResponse(request.model, callId), id: responseId, output: [doneItem] };
  yield {
    responseIndex: 0, inputIndex: 0, candidateIndex: 0,
    event: { type: 'response.created', sequenceNumber: 0, responseId, response: { ...terminal, status: 'in_progress', output: [] } },
  };
  yield {
    responseIndex: 0, inputIndex: 0, candidateIndex: 0,
    event: { type: 'response.output_item.added', sequenceNumber: 1, responseId, outputIndex: 0, item },
  };
  yield {
    responseIndex: 0, inputIndex: 0, candidateIndex: 0,
    event: { type: 'response.output_item.done', sequenceNumber: 2, responseId, outputIndex: 0, item: doneItem },
  };
  yield {
    responseIndex: 0, inputIndex: 0, candidateIndex: 0,
    event: { type: 'response.completed', sequenceNumber: 3, responseId, response: terminal },
  };
}

interface TestProviderOptions {
  readonly name?: string;
  readonly profile?: ProviderProfile;
  readonly analyzeRequest?: (request: CanonicalResponseRequest) => ProviderRequestAnalysis;
  readonly invoke?: (request: CanonicalResponseRequest, context: CanonicalRequestContext) => Promise<ModelInvocationResult>;
  readonly streamEvents?: (request: CanonicalResponseRequest, context: CanonicalRequestContext) => AsyncIterable<ModelStreamEvent>;
}

function testProvider(options: TestProviderOptions): ProviderClient {
  return defineProvider({
    name: options.name ?? 'test', capabilities: [] as const,
    async chat(request: ChatRequest): Promise<ChatResponse> { return legacyResponse(request.model); },
    ...(options.profile !== undefined ? { profile: options.profile } : {}),
    ...(options.analyzeRequest !== undefined ? { analyzeRequest: options.analyzeRequest } : {}),
    ...(options.invoke !== undefined ? { invoke: options.invoke } : {}),
    ...(options.streamEvents !== undefined ? { streamEvents: options.streamEvents } : {}),
  });
}

async function* canonicalTextStream(request: CanonicalResponseRequest): AsyncIterable<ModelStreamEvent> {
  const responseId = 'resp_stream';
  const itemId = 'msg_stream';
  const started: CanonicalResponse = { id: responseId, object: 'response', provider: 'test', model: request.model, createdAt: 1, status: 'in_progress', output: [] };
  const item = { type: 'message' as const, id: itemId, assistantMessageId: 'am_stream', status: 'in_progress' as const, role: 'assistant' as const, content: [{ type: 'output_text' as const, text: '', annotations: [] }] };
  const doneItem = { ...item, status: 'completed' as const, content: [{ type: 'output_text' as const, text: 'hello', annotations: [] }] };
  const terminal = { ...canonicalResponse([doneItem], request.model), id: responseId };
  const events: ModelStreamEvent[] = [
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.created', sequenceNumber: 0, responseId, response: started } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_item.added', sequenceNumber: 1, responseId, outputIndex: 0, item } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.content_part.added', sequenceNumber: 2, responseId, itemId, outputIndex: 0, contentIndex: 0, part: item.content[0] as NonNullable<(typeof item.content)[0]> } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_text.delta', sequenceNumber: 3, responseId, itemId, outputIndex: 0, contentIndex: 0, delta: 'hel' } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_text.delta', sequenceNumber: 4, responseId, itemId, outputIndex: 0, contentIndex: 0, delta: 'lo' } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_text.done', sequenceNumber: 5, responseId, itemId, outputIndex: 0, contentIndex: 0, text: 'hello' } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_item.done', sequenceNumber: 6, responseId, outputIndex: 0, item: doneItem } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 7, responseId, response: terminal } },
  ];
  for (const event of events) yield event;
}

async function* canonicalSignedTextStream(
  request: CanonicalResponseRequest,
  _context: CanonicalRequestContext,
): AsyncIterable<ModelStreamEvent> {
  const responseId = 'resp_signed_stream';
  const itemId = 'msg_signed_stream';
  const state = [{ type: 'google.thought_signature' as const, signature: 'signed', encoding: 'base64' as const }] as const;
  const output = (text: string) => ({ type: 'output_text' as const, text, annotations: [], providerState: state });
  const started: CanonicalResponse = { id: responseId, object: 'response', provider: 'test', model: request.model, createdAt: 1, status: 'in_progress', output: [] };
  const item = { type: 'message' as const, id: itemId, assistantMessageId: 'am_stream', status: 'in_progress' as const, role: 'assistant' as const, content: [output('')] };
  const doneItem = { ...item, status: 'completed' as const, content: [output('hello')] };
  const terminal = { ...canonicalResponse([doneItem], request.model), id: responseId };
  const events: ModelStreamEvent[] = [
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.created', sequenceNumber: 0, responseId, response: started } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_item.added', sequenceNumber: 1, responseId, outputIndex: 0, item } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.content_part.added', sequenceNumber: 2, responseId, itemId, outputIndex: 0, contentIndex: 0, part: item.content[0]! } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_text.delta', sequenceNumber: 3, responseId, itemId, outputIndex: 0, contentIndex: 0, delta: 'hello' } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_text.done', sequenceNumber: 4, responseId, itemId, outputIndex: 0, contentIndex: 0, text: 'hello' } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_item.done', sequenceNumber: 5, responseId, outputIndex: 0, item: doneItem } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 6, responseId, response: terminal } },
  ];
  for (const event of events) yield event;
}

/**
 * An incremental, provider-shaped reasoning stream. The terminal is only the
 * integrity check: every authoritative reasoning lane is first supplied by
 * its corresponding item and part events.
 */
async function* canonicalReasoningReplayStream(
  request: CanonicalResponseRequest,
): AsyncIterable<ModelStreamEvent> {
  const responseId = 'resp_reasoning_replay_stream';
  const contentOnly = {
    type: 'reasoning' as const, id: 'rs_content', assistantMessageId: 'am_reasoning', status: 'completed' as const,
    content: [{ type: 'reasoning_text' as const, text: 'content-only' }], summary: [],
  };
  const summaryOnly = {
    type: 'reasoning' as const, id: 'rs_summary', assistantMessageId: 'am_reasoning', status: 'completed' as const,
    content: [], summary: [{ type: 'summary_text' as const, text: 'summary-only' }],
  };
  const bothSummaryFirst = {
    type: 'reasoning' as const, id: 'rs_both', assistantMessageId: 'am_reasoning', status: 'completed' as const,
    content: [{ type: 'reasoning_text' as const, text: 'content-wins' }],
    summary: [{ type: 'summary_text' as const, text: 'summary-is-authoritative-but-not-convenience' }],
  };
  const open = (item: typeof contentOnly | typeof summaryOnly | typeof bothSummaryFirst) => ({ ...item, status: 'in_progress' as const, content: [], summary: [] });
  const started: CanonicalResponse = { id: responseId, object: 'response', provider: 'test', model: request.model, createdAt: 1, status: 'in_progress', output: [] };
  const terminal = { ...canonicalResponse([contentOnly, summaryOnly, bothSummaryFirst], request.model), id: responseId };
  const events: ModelStreamEvent[] = [
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.created', sequenceNumber: 0, responseId, response: started } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_item.added', sequenceNumber: 1, responseId, outputIndex: 0, item: open(contentOnly) } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.content_part.added', sequenceNumber: 2, responseId, itemId: contentOnly.id, outputIndex: 0, contentIndex: 0, part: { ...contentOnly.content[0]!, text: '' } } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.reasoning_text.delta', sequenceNumber: 3, responseId, itemId: contentOnly.id, outputIndex: 0, contentIndex: 0, delta: contentOnly.content[0]!.text } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.reasoning_text.done', sequenceNumber: 4, responseId, itemId: contentOnly.id, outputIndex: 0, contentIndex: 0, text: contentOnly.content[0]!.text } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.content_part.done', sequenceNumber: 5, responseId, itemId: contentOnly.id, outputIndex: 0, contentIndex: 0, part: contentOnly.content[0]! } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_item.done', sequenceNumber: 6, responseId, outputIndex: 0, item: contentOnly } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_item.added', sequenceNumber: 7, responseId, outputIndex: 1, item: open(summaryOnly) } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.reasoning_summary_part.added', sequenceNumber: 8, responseId, itemId: summaryOnly.id, outputIndex: 1, summaryIndex: 0, part: { ...summaryOnly.summary[0]!, text: '' } } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.reasoning_summary_text.delta', sequenceNumber: 9, responseId, itemId: summaryOnly.id, outputIndex: 1, contentIndex: 0, summaryIndex: 0, delta: summaryOnly.summary[0]!.text } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.reasoning_summary_text.done', sequenceNumber: 10, responseId, itemId: summaryOnly.id, outputIndex: 1, contentIndex: 0, summaryIndex: 0, text: summaryOnly.summary[0]!.text } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.reasoning_summary_part.done', sequenceNumber: 11, responseId, itemId: summaryOnly.id, outputIndex: 1, summaryIndex: 0, part: summaryOnly.summary[0]! } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_item.done', sequenceNumber: 12, responseId, outputIndex: 1, item: summaryOnly } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_item.added', sequenceNumber: 13, responseId, outputIndex: 2, item: open(bothSummaryFirst) } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.reasoning_summary_part.added', sequenceNumber: 14, responseId, itemId: bothSummaryFirst.id, outputIndex: 2, summaryIndex: 0, part: { ...bothSummaryFirst.summary[0]!, text: '' } } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.reasoning_summary_text.delta', sequenceNumber: 15, responseId, itemId: bothSummaryFirst.id, outputIndex: 2, contentIndex: 0, summaryIndex: 0, delta: bothSummaryFirst.summary[0]!.text } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.reasoning_summary_text.done', sequenceNumber: 16, responseId, itemId: bothSummaryFirst.id, outputIndex: 2, contentIndex: 0, summaryIndex: 0, text: bothSummaryFirst.summary[0]!.text } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.reasoning_summary_part.done', sequenceNumber: 17, responseId, itemId: bothSummaryFirst.id, outputIndex: 2, summaryIndex: 0, part: bothSummaryFirst.summary[0]! } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.content_part.added', sequenceNumber: 18, responseId, itemId: bothSummaryFirst.id, outputIndex: 2, contentIndex: 0, part: { ...bothSummaryFirst.content[0]!, text: '' } } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.reasoning_text.delta', sequenceNumber: 19, responseId, itemId: bothSummaryFirst.id, outputIndex: 2, contentIndex: 0, delta: bothSummaryFirst.content[0]!.text } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.reasoning_text.done', sequenceNumber: 20, responseId, itemId: bothSummaryFirst.id, outputIndex: 2, contentIndex: 0, text: bothSummaryFirst.content[0]!.text } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.content_part.done', sequenceNumber: 21, responseId, itemId: bothSummaryFirst.id, outputIndex: 2, contentIndex: 0, part: bothSummaryFirst.content[0]! } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.output_item.done', sequenceNumber: 22, responseId, outputIndex: 2, item: bothSummaryFirst } },
    { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event: { type: 'response.completed', sequenceNumber: 23, responseId, response: terminal } },
  ];
  for (const event of events) yield event;
}

// The first Chat delta carries the fidelity decision; most assertions are about the rest.
function withoutDecision<T extends { readonly fidelity?: unknown }>(delta: T): Omit<T, 'fidelity'> {
  const { fidelity: _decision, ...rest } = delta;
  return rest;
}

// The SDK's direct routes run on core: one canonical response per call, the
// public events of its stream, and the SDK Chat projection of either.
async function createResponse(router: TokedexRouter, request: CanonicalResponseRequest, options?: ResponseCallOptions): Promise<CanonicalResponse> {
  const invocation = await respond(router, request, options);
  assert.equal(invocation.responses.length, 1);
  return invocation.responses[0]!;
}

async function* streamResponseEvents(
  router: TokedexRouter,
  request: CanonicalResponseRequest,
  options?: ResponseStreamOptions,
): AsyncGenerator<CanonicalStreamEvent, void, void> {
  for await (const wrapped of streamResponse(router, { ...request, stream: true }, options)) {
    assert.ok(isCandidateModelStreamEvent(wrapped));
    yield wrapped.event;
  }
}

// A Chat call names its first route's model, as core's chat() does.
function chatRequest(router: TokedexRouter, input: string | Omit<ChatRequest, 'model'>, stream = false): CanonicalResponseRequest {
  const model = router.routes[0]!.model;
  const request: ChatRequest = typeof input === 'string' ? { model, messages: [{ role: 'user', content: input }] } : { ...input, model };
  return decodeChatSdkRequest(stream ? { ...request, stream: true } : request);
}

async function createChat(router: TokedexRouter, input: string | Omit<ChatRequest, 'model'>, options?: ResponseCallOptions): Promise<ChatResponse> {
  return encodeReplayableChatSdkResponse(await respond(router, chatRequest(router, input), options));
}

function streamChat(router: TokedexRouter, input: string | Omit<ChatRequest, 'model'>, options?: ResponseStreamOptions): AsyncIterable<ChatDelta> {
  return encodeReplayableChatSdkStream(streamResponse(router, chatRequest(router, input, true), options));
}

describe('SDK direct routes: canonical execution', () => {
  it('preserves profile-supported numeric reasoning effort and dispatches exactly once', async () => {
    let calls = 0;
    let observedEffort: ReasoningEffort | null | undefined;
    const numericProfile: ProviderProfile = {
      id: 'numeric:continuous', provider: 'numeric', dialect: 'test.numeric', capabilities: {},
      usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
      reasoningEffort: { numeric: { minimum: 0, maximum: 1 } },
    };
    const provider = testProvider({
      profile: numericProfile,
      analyzeRequest: () => ({ policy: 'strict', fidelity: 'native', issues: [], degradations: [], features: new Set() }),
      async invoke(request) {
        calls += 1;
        observedEffort = request.reasoning?.effort;
        return result(canonicalResponse([], request.model));
      },
    });
    await createResponse(createRouter({ routes: [{ provider, model: 'm' }] }), { model: 'm', input: 'hi', reasoning: { effort: 0.25 } });
    assert.equal(observedEffort, 0.25);
    assert.equal(calls, 1);
  });

  it('refuses strict and discloses the same best-effort degradation by default on sync and stream execution', async () => {
    const profile: ProviderProfile = {
      id: 'test:verbosity-degradation', provider: 'test', dialect: 'test.degradation', capabilities: {},
      usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
      degradations: [{
        code: 'provider.degradation.test.verbosity', when: { all: ['text.verbosity'] },
        path: '$.text.verbosity', feature: 'text verbosity', action: 'omit', semantic: 'advisory',
        source: 'text.verbosity', target: 'provider_default', reason: 'test provider default',
      }],
    };
    const analysis = (): ProviderRequestAnalysis => ({
      policy: 'strict', fidelity: 'unsupported', degradations: [],
      issues: [{ code: 'provider.degradation.test.verbosity', path: '$.text.verbosity', feature: 'text verbosity', fidelity: 'unsupported' }],
      features: new Set<ProviderRequestFeature>(['text.verbosity']),
    });
    let calls = 0;
    let syncDecision: unknown;
    let streamDecision: unknown;
    let observedResult: ModelInvocationResult | undefined;
    const provider = testProvider({
      profile,
      analyzeRequest: analysis,
      async invoke(request, context) {
        calls += 1;
        syncDecision = context.fidelity;
        return result(canonicalResponse([], request.model));
      },
      async *streamEvents(request, context) {
        streamDecision = context.fidelity;
        yield* canonicalTextStream(request);
      },
    });
    const router = createRouter({ routes: [{ provider, model: 'native-test' }] });
    await assert.rejects(
      () => createResponse(router, { model: 'public', input: 'hello', fidelity: 'strict', text: { verbosity: 'low' } }),
      (error: unknown) => error instanceof FidelityError && error.issues[0]?.code === 'provider.degradation.test.verbosity',
    );
    assert.equal(calls, 0);

    await createResponse(router, { model: 'public', input: 'hello', fidelity: 'best_effort', text: { verbosity: 'low' } }, {
      observers: [
          (event) => {
        if ('protocol' in event && event.protocol === 'responses' && event.stage === 'completion' && 'result' in event) {
          observedResult = event.result;
        }
      }],
    });
    assert.equal(calls, 1);
    assert.deepEqual(syncDecision, {
      policy: 'best_effort', providerProfileId: 'test:verbosity-degradation', fidelity: 'lossy_transform',
      degradations: [{
        code: 'provider.degradation.test.verbosity', path: '$.text.verbosity', feature: 'text verbosity',
        action: 'omit', source: 'text.verbosity', target: 'provider_default', reason: 'test provider default',
        providerProfileId: 'test:verbosity-degradation',
      }],
    });
    assert.deepEqual(observedResult?.fidelity, syncDecision);
    assert.deepEqual(observedResult?.invocation?.fidelity, syncDecision);
    const events = [];
    for await (const event of streamResponseEvents(router, { model: 'public', input: 'hello', text: { verbosity: 'low' } })) events.push(event);
    assert.ok(events.length > 0);
    assert.deepEqual(streamDecision, syncDecision);
  });

  it('rejects analyzer-injected degradations that are not declared by the selected profile', async () => {
    const profile: ProviderProfile = {
      id: 'test:no-degradations', provider: 'test', dialect: 'test.no-degradations', capabilities: {},
      usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
    };
    let calls = 0;
    const provider = testProvider({
      profile,
      analyzeRequest: () => ({
        policy: 'best_effort', fidelity: 'lossy_transform',
        issues: [],
        degradations: [{
          code: 'provider.degradation.injected', path: '$.text.verbosity', feature: 'text verbosity',
          action: 'omit', source: 'untrusted analyzer', reason: 'not declared by profile',
        }],
        features: new Set<ProviderRequestFeature>(['text.verbosity']),
      }),
      async invoke(request) {
        calls += 1;
        return result(canonicalResponse([], request.model));
      },
    });
    const router = createRouter({ routes: [{ provider, model: 'native' }] });
    const secrets = createInvocationSecretRegistry(() => 'unapproved-degradation');
    try {
      for (const fidelity of [undefined, 'best_effort'] as const) {
        const request = { model: 'public', input: 'hello', ...(fidelity === undefined ? {} : { fidelity }) };
        await assert.rejects(
          () => createResponse(router, request, { secrets }),
          (error: unknown) => error instanceof FidelityError
            && error.issues[0]?.code === 'provider.fidelity.unapproved_degradation'
            && error.issues[0]?.path === '$.text.verbosity',
        );
      }
      assert.equal(calls, 0);
    } finally {
      secrets.dispose();
    }
  });

  it('rejects mandatory issues mislabeled as lossy_transform before provider dispatch', async () => {
    const profile: ProviderProfile = {
      id: 'test:mandatory', provider: 'test', dialect: 'test.mandatory', capabilities: {},
      usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
    };
    let calls = 0;
    const provider = testProvider({
      profile,
      analyzeRequest: () => ({
        policy: 'best_effort', fidelity: 'lossy_transform', degradations: [],
        issues: [{
          code: 'provider.fidelity.mandatory_replay', path: '$.input[0].providerState',
          feature: 'signed replay state', fidelity: 'lossy_transform',
        }],
        features: new Set(),
      }),
      async invoke(request) {
        calls += 1;
        return result(canonicalResponse([], request.model));
      },
    });
    const router = createRouter({ routes: [{ provider, model: 'native' }] });
    const secrets = createInvocationSecretRegistry(() => 'mandatory-loss');
    try {
      for (const fidelity of [undefined, 'best_effort'] as const) {
        const request = { model: 'public', input: 'hello', ...(fidelity === undefined ? {} : { fidelity }) };
        await assert.rejects(
          () => createResponse(router, request, { secrets }),
          (error: unknown) => error instanceof FidelityError
            && error.issues[0]?.code === 'provider.fidelity.mandatory_replay'
            && error.issues[0]?.path === '$.input[0].providerState'
            && error.issues[0]?.fidelity === 'unsupported',
        );
      }
      assert.equal(calls, 0);
    } finally {
      secrets.dispose();
    }
  });

  it('vetoes fidelity admission before sync/stream provider calls while observer errors remain non-authoritative', async () => {
    let syncCalls = 0;
    let streamCalls = 0;
    let observedDecision: unknown;
    const provider = testProvider({
      async invoke(request) {
        syncCalls += 1;
        return result(canonicalResponse([], request.model));
      },
      async *streamEvents(request) {
        streamCalls += 1;
        yield* canonicalTextStream(request);
      },
    });
    const router = createRouter({ routes: [{ provider, model: 'native' }] });
    const rejectAdmission = (decision: FidelityDecision): never => {
      observedDecision = decision;
      throw new FidelityError([{
        code: 'gateway.fidelity_report_too_large', path: '$.fidelity', feature: 'fidelity report size', fidelity: 'unsupported',
        reason: 'endpoint report limit exceeded',
      }]);
    };
    const secrets = createInvocationSecretRegistry(() => 'admission');
    try {
      await assert.rejects(
        () => createResponse(router, { model: 'public', input: 'hello' }, {
          secrets,
          observers: [() => { throw new Error('informational observer must not veto'); }],
          admitFidelity: rejectAdmission,
        }),
        (error: unknown) => error instanceof FidelityError && error.issues[0]?.code === 'gateway.fidelity_report_too_large',
      );
      assert.equal(syncCalls, 0);
      assert.deepEqual(observedDecision, { policy: 'best_effort', providerProfileId: 'test', fidelity: 'native', degradations: [] });

      await assert.rejects(async () => {
        for await (const _event of streamResponseEvents(router, { model: 'public', input: 'hello' }, {
          secrets,
          admitFidelity: rejectAdmission,
        })) { /* admission must run before this iterator opens */ }
      }, (error: unknown) => error instanceof FidelityError && error.issues[0]?.code === 'gateway.fidelity_report_too_large');
      assert.equal(streamCalls, 0);

      await createResponse(router, { model: 'public', input: 'hello' }, {
        secrets,
        observers: [() => { throw new Error('informational observer must not veto'); }],
      });
      assert.equal(syncCalls, 1);
    } finally {
      secrets.dispose();
    }
  });

  it('rejects unsupported numeric, integer, and named efforts before provider dispatch', async () => {
    let calls = 0;
    const profile: ProviderProfile = {
      id: 'numeric:integer', provider: 'numeric', dialect: 'test.numeric', capabilities: {},
      usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
      reasoningEffort: { named: ['high'], numeric: { minimum: 1, maximum: 4, integer: true } },
    };
    const provider = testProvider({
      profile,
      analyzeRequest: () => ({ policy: 'strict', fidelity: 'native', issues: [], degradations: [], features: new Set() }),
      async invoke(request) {
        calls += 1;
        return result(canonicalResponse([], request.model));
      },
    });
    const router = createRouter({ routes: [{ provider, model: 'm' }] });
    for (const effort of [0, 1.5, 5, 'medium'] as const) {
      await assert.rejects(
        () => createResponse(router, { model: 'm', input: 'hi', reasoning: { effort } }),
        (error: unknown) => error instanceof FidelityError
          && error.issues[0]?.code === 'provider.reasoning_effort.unsupported'
          && error.issues[0]?.path === '$.reasoning.effort'
          && error.issues[0]?.providerProfileId === 'numeric:integer',
      );
    }
    assert.equal(calls, 0);
  });

  it('keeps the ruled workload cells fail-closed in both fidelity policies with zero calls', async () => {
    const cases: readonly {
      readonly name: string;
      readonly profile: ProviderProfile;
      readonly request: CanonicalResponseRequest;
      readonly analyze: (request: CanonicalResponseRequest, profile: ProviderProfile, policy?: 'strict' | 'best_effort') => ProviderRequestAnalysis;
      readonly path: string;
    }[] = [
      {
        name: 'Messages to OpenAI manual budget', profile: OPENAI_CHAT_PROFILE,
        request: { model: 'public', input: 'hello', reasoning: { mode: 'manual', budgetTokens: 1024 } },
        analyze: analyzeOpenAiChatRequest, path: '$.reasoning.budgetTokens',
      },
      {
        name: 'Messages to Google manual mode', profile: GEMINI_PROFILE,
        request: { model: 'public', input: 'hello', reasoning: { mode: 'manual', budgetTokens: 1024, display: 'summarized' } },
        analyze: analyzeGeminiRequest, path: '$.reasoning.mode',
      },
    ];
    for (const testCase of cases) {
      let calls = 0;
      const provider = testProvider({
        name: testCase.name,
        profile: testCase.profile,
        analyzeRequest: (request) => testCase.analyze(request, testCase.profile),
        async invoke(request) {
          calls += 1;
          return result(canonicalResponse([], request.model));
        },
      });
      const router = createRouter({ routes: [{ provider, model: 'native' }] });
      const secrets = createInvocationSecretRegistry(() => `fidelity-policy-${testCase.name}`);
      for (const fidelity of [undefined, 'best_effort'] as const) {
        const request = fidelity === undefined ? testCase.request : { ...testCase.request, fidelity };
        await assert.rejects(
          () => createResponse(router, request, { secrets }),
          (error: unknown) => error instanceof FidelityError && error.issues.some((issue) => issue.path === testCase.path),
          testCase.name,
        );
      }
      secrets.dispose();
      assert.equal(calls, 0, testCase.name);
    }
  });

  it('deduplicates identical fidelity failures from sibling deployments', async () => {
    let calls = 0;
    const profile: ProviderProfile = {
      id: 'test:shared-profile',
      provider: 'test',
      dialect: 'test.shared',
      capabilities: {},
      usage: {
        inputTokens: 'cache_inclusive',
        outputTokens: 'reasoning_inclusive',
        streaming: 'cumulative',
      },
    };
    const provider = testProvider({
      profile,
      analyzeRequest: () => ({
        policy: 'strict',
        fidelity: 'unsupported',
        issues: [
          {
            code: 'provider.fidelity.test.opaque_state',
            path: '$.input[3]',
            feature: 'opaque state',
            fidelity: 'unsupported',
          },
        ],
        degradations: [],
        features: new Set(),
      }),
      async invoke(request) {
        calls += 1;
        return result(canonicalResponse([], request.model));
      },
      async *streamEvents(request) {
        calls += 1;
        yield* canonicalTextStream(request);
      },
    });
    const router = createRouter({
      routes: [
        { provider, model: 'native-a' },
        { provider, model: 'native-b' },
      ],
    });

    await assert.rejects(
      () => createResponse(router, { model: 'public', input: 'hi' }),
      (error: unknown) =>
        error instanceof FidelityError && error.issues.length === 1,
    );
    await assert.rejects(
      async () => {
        for await (const _event of streamResponseEvents(router, {
          model: 'public',
          input: 'hi',
        }))
          void _event;
      },
      (error: unknown) =>
        error instanceof FidelityError && error.issues.length === 1,
    );
    assert.equal(calls, 0);
  });

  it('filters unsupported profiles before dispatch and reroutes only inside the configured route group', async () => {
    const blockedProfile: ProviderProfile = {
      ...ANTHROPIC_MESSAGES_PROFILE,
      id: 'anthropic:manual-blocked',
    };
    const fallbackProfile: ProviderProfile = {
      id: 'fallback:allowed',
      provider: 'fallback',
      dialect: 'test.fallback',
      capabilities: {},
      usage: { inputTokens: 'cache_inclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
    };
    const calls = { blocked: 0, fallback: 0, outsideGroup: 0 };
    const blocked = testProvider({
      name: 'anthropic-blocked',
      profile: blockedProfile,
      analyzeRequest: (request) => analyzeAnthropicRequest(request, blockedProfile),
      async invoke(request) {
        calls.blocked += 1;
        return result(canonicalResponse([], request.model));
      },
    });
    const fallback = testProvider({
      name: 'allowed-fallback',
      profile: fallbackProfile,
      analyzeRequest: () => ({ policy: 'strict', fidelity: 'native', issues: [], degradations: [], features: new Set() }),
      async invoke(request) {
        calls.fallback += 1;
        return result(canonicalResponse([
          { type: 'message', id: 'msg_fallback', assistantMessageId: 'am_fallback', role: 'assistant', content: 'ok' },
        ], request.model));
      },
    });
    const outsideGroup = testProvider({
      name: 'outside-group',
      profile: fallbackProfile,
      analyzeRequest: () => ({ policy: 'strict', fidelity: 'native', issues: [], degradations: [], features: new Set() }),
      async invoke(request) {
        calls.outsideGroup += 1;
        return result(canonicalResponse([], request.model));
      },
    });
    void outsideGroup;
    const selectedRouteIndexes: number[] = [];
    const router = createRouter({
      routes: [
        { provider: blocked, model: 'claude-blocked' },
        { provider: fallback, model: 'allowed-fallback' },
      ],
      observers: [(event: RouterLifecycleEvent) => {
        if (event.stage === 'route-select') selectedRouteIndexes.push(event.routeIndex);
      }],
    });

    const response = await createResponse(router, {
      model: 'public-group',
      input: 'hello',
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
      toolChoice: 'required',
      reasoning: { mode: 'manual', budgetTokens: 2048 },
    });

    assert.equal(response.output[0]?.type, 'message');
    assert.deepEqual(calls, { blocked: 0, fallback: 1, outsideGroup: 0 });
    assert.deepEqual(selectedRouteIndexes, [1]);
  });



  it('fails closed with stable ordered diagnostics when no exact candidate exists', async () => {
    let dispatches = 0;
    const profiles = ['anthropic:manual-a', 'anthropic:manual-b'].map((id): ProviderProfile => ({
      ...ANTHROPIC_MESSAGES_PROFILE,
      id,
    }));
    const providers = profiles.map((profile) => testProvider({
      name: profile.id,
      profile,
      analyzeRequest: (request) => analyzeAnthropicRequest(request, profile),
      async invoke(request) {
        dispatches += 1;
        return result(canonicalResponse([], request.model));
      },
    }));
    const router = createRouter({ routes: providers.map((provider) => ({ provider, model: 'claude' })) });
    const input = {
      model: 'pinned-group',
      input: 'hello',
      tools: [{ type: 'function' as const, name: 'lookup', parameters: { type: 'object' as const } }],
      toolChoice: 'required' as const,
      reasoning: { mode: 'manual' as const, budgetTokens: 2048 },
    };

    const diagnostics: unknown[] = [];
    for (let run = 0; run < 2; run += 1) {
      await assert.rejects(createResponse(router, input), (error: unknown) => {
        assert.ok(error instanceof FidelityError);
        diagnostics.push(error.issues);
        return true;
      });
    }

    assert.equal(dispatches, 0);
    assert.deepEqual(diagnostics[0], diagnostics[1]);
    assert.deepEqual(
      (diagnostics[0] as readonly { readonly code?: string; readonly providerProfileId?: string }[]).map(
        ({ code, providerProfileId }) => ({ code, providerProfileId }),
      ),
      [
        {
          code: 'provider.constraint.anthropic.manual_thinking_forced_tool_choice',
          providerProfileId: 'anthropic:manual-a',
        },
        {
          code: 'provider.constraint.anthropic.manual_thinking_forced_tool_choice',
          providerProfileId: 'anthropic:manual-b',
        },
      ],
    );
  });



  it('emits a balanced error lifecycle before pre-first-event stream failover', async () => {
    const events: RouterLifecycleEvent[] = [];
    const failing = testProvider({
      async *streamEvents(request) {
        throw new AuthenticationError({
          kind: 'Provider', subkind: 'Authentication', provider: 'test', model: request.model,
          message: 'first route unavailable', statusCode: 401,
        });
      },
    });
    const succeeding = testProvider({ streamEvents: canonicalTextStream });
    const router = createRouter({
      routes: [{ provider: failing, model: 'first' }, { provider: succeeding, model: 'second' }],
      observers: [(event: RouterLifecycleEvent) => events.push(event)],
    });

    for await (const _event of streamResponseEvents(router,
      { model: 'caller', input: 'hi' },
      { requestIdOverride: 'req_failover' },
    )) {
      // Drain the successful second route.
    }

    assert.deepEqual(events.slice(0, 6).map((event) => [event.stage, event.routeIndex]), [
      ['route-select', 0], ['pre-submit', 0], ['stream-start', 0], ['stream-end', 0], ['error', 0],
      ['route-select', 1],
    ]);
    assert.equal(events.filter((event) => event.stage === 'completion').length, 1);
    assert.equal(events.at(-1)?.routeIndex, 1);
    assert.equal(events.every((event) => event.requestId === 'req_failover'), true);
  });

  it('emits stream-end and error for post-first-event failures without a completion', async () => {
    const events: RouterLifecycleEvent[] = [];
    let fallbackOpened = false;
    const provider = testProvider({
      async *streamEvents(request) {
        for await (const event of canonicalTextStream(request)) {
          yield event;
          throw new Error('post-yield failure');
        }
      },
    });
    const fallback = testProvider({
      async *streamEvents(request) {
        fallbackOpened = true;
        yield* canonicalTextStream(request);
      },
    });
    const router = createRouter({
      routes: [{ provider, model: 'm' }, { provider: fallback, model: 'fallback' }],
      observers: [(event: RouterLifecycleEvent) => events.push(event)],
    });

    await assert.rejects(async () => {
      for await (const _event of streamResponseEvents(router, { model: 'm', input: 'hi' })) {
        // Drain until the provider throws.
      }
    }, /post-yield failure/);
    assert.deepEqual(events.map((event) => event.stage), [
      'route-select', 'pre-submit', 'stream-start', 'chunk', 'stream-end', 'error',
    ]);
    assert.equal(events.some((event) => event.stage === 'completion'), false);
    assert.equal(fallbackOpened, false, 'provider cannot switch after the first public event');
  });

  it('treats canonical error events as failed streams rather than empty completions', async () => {
    const lifecycle: RouterLifecycleEvent[] = [];
    const provider = testProvider({
      async *streamEvents() {
        yield {
          responseIndex: 0, inputIndex: 0, candidateIndex: 0,
          event: {
            type: 'error', sequenceNumber: 0, responseId: 'resp_error',
            error: { code: 'upstream_error', message: 'provider stream failed' },
          },
        };
      },
    });
    const router = createRouter({
      routes: [{ provider, model: 'm' }],
      observers: [(event: RouterLifecycleEvent) => lifecycle.push(event)],
    });
    const observed: string[] = [];
    await assert.rejects(async () => {
      for await (const event of streamResponseEvents(router, { model: 'm', input: 'hello' })) observed.push(event.type);
    }, ServerError);
    // Before anything is committed, the error event is the provider's error, not a public event.
    assert.deepEqual(observed, []);
    assert.equal(lifecycle.some((event) => event.stage === 'completion'), false);
    assert.equal(lifecycle.some((event) => event.stage === 'error'), true);
  });

  it('treats consumer stream cancellation as an observed abort and never completes', async () => {
    const events: RouterLifecycleEvent[] = [];
    const provider = testProvider({ streamEvents: canonicalTextStream });
    const router = createRouter({
      routes: [{ provider, model: 'm' }],
      observers: [(event: RouterLifecycleEvent) => events.push(event)],
    });
    const iterator = streamResponseEvents(router,
      { model: 'm', input: 'hi' },
      { requestIdOverride: 'req_cancelled' },
    )[Symbol.asyncIterator]();

    assert.equal((await iterator.next()).done, false);
    await iterator.return?.();

    assert.deepEqual(events.map((event) => event.stage), [
      'route-select', 'pre-submit', 'stream-start', 'chunk', 'stream-end', 'error',
    ]);
    const terminal = events.at(-1);
    assert.ok(terminal !== undefined && 'protocol' in terminal && terminal.stage === 'error');
    assert.equal(terminal.error.kind, 'Network');
    if (terminal.error.kind === 'Network') assert.equal(terminal.error.subkind, 'Abort');
  });

  it('observes AbortSignal cancellation and does not fail over before the first event', async () => {
    const events: RouterLifecycleEvent[] = [];
    let fallbackOpened = false;
    const aborted = testProvider({
      async *streamEvents(_request, context) {
        context.signal.throwIfAborted();
      },
    });
    const fallback = testProvider({
      async *streamEvents(request) {
        fallbackOpened = true;
        yield* canonicalTextStream(request);
      },
    });
    const router = createRouter({
      routes: [{ provider: aborted, model: 'first' }, { provider: fallback, model: 'second' }],
      observers: [(event: RouterLifecycleEvent) => events.push(event)],
    });
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(async () => {
      for await (const _event of streamResponseEvents(router,
        { model: 'caller', input: 'hi' },
        { signal: controller.signal, requestIdOverride: 'req_signal_abort' },
      )) {
        // The provider checks the already-aborted signal before yielding.
      }
    }, (error: unknown) => {
      assert.ok(error instanceof Error);
      return error.name === 'NetworkError';
    });

    assert.equal(fallbackOpened, false);
    assert.deepEqual(events.map((event) => event.stage), [
      'route-select', 'pre-submit', 'stream-start', 'stream-end', 'error',
    ]);
    const terminal = events.at(-1);
    assert.ok(terminal !== undefined && 'protocol' in terminal && terminal.stage === 'error');
    assert.equal(terminal.error.kind, 'Network');
    if (terminal.error.kind === 'Network') assert.equal(terminal.error.subkind, 'Abort');
  });

  it('attaches ordered replay only to a completed chat.stream terminal', async () => {
    const events: RouterLifecycleEvent[] = [];
    const provider = testProvider({ streamEvents: canonicalTextStream });
    const router = createRouter({
      routes: [{ provider, model: 'chat-stream-model' }],
      observers: [(event: RouterLifecycleEvent) => events.push(event)],
    });

    const deltas = [];
    for await (const delta of streamChat(router,
      { messages: [{ role: 'user', content: 'hi' }] },
      { requestIdOverride: 'req_chat_stream' },
    )) deltas.push(delta);

    assert.equal(deltas[0]?.fidelity?.policy, 'best_effort', 'the first delta reports the decision');
    assert.deepEqual(deltas.map(withoutDecision), [
      { text: 'hel' }, { text: 'lo' },
      { finishReason: 'stop', usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }, assistant: {
        role: 'assistant', content: 'hello', toolCalls: [], replay: {
          schemaVersion: 1, assistantMessageId: 'am_stream', items: [{ type: 'message', id: 'msg_stream', assistantMessageId: 'am_stream', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'hello', annotations: [] }] }],
        },
      } },
    ]);
    assert.deepEqual(events.map((event) => event.stage), [
      'route-select', 'pre-submit', 'stream-start',
      'chunk', 'chunk', 'chunk', 'chunk', 'chunk', 'chunk', 'chunk', 'chunk',
      'stream-end', 'completion',
    ]);
    assert.equal(events.every((event) => 'protocol' in event && event.protocol === 'responses'), true);
    assert.equal(events.every((event) => event.requestId === 'req_chat_stream'), true);
  });



  it('preserves configured native route models for canonical sync dispatch and ordered failover', async () => {
    const secrets = createInvocationSecretRegistry(() => 'canonical-native-sync');
    const request: CanonicalResponseRequest = { model: 'fixture/openai-fast', input: 'hi' };
    const firstRouteAttempts: string[] = [];
    const firstRoute = testProvider({
      name: 'native-sync-first',
      async invoke(observed) {
        firstRouteAttempts.push(observed.model);
        return result(canonicalResponse([], observed.model));
      },
    });
    const unusedFallback = testProvider({
      name: 'native-sync-unused',
      async invoke(observed) {
        firstRouteAttempts.push(observed.model);
        return result(canonicalResponse([], observed.model));
      },
    });
    const direct = createRouter({ routes: [
      { provider: firstRoute, model: 'gpt-5-mini-2025-08-07' },
      { provider: unusedFallback, model: 'gpt-4o-mini' },
    ] });
    assert.equal((await createResponse(direct, request, { secrets })).model, 'gpt-5-mini-2025-08-07');
    assert.deepEqual(firstRouteAttempts, ['gpt-5-mini-2025-08-07']);

    const failoverAttempts: string[] = [];
    const unavailable = testProvider({
      name: 'native-sync-unavailable',
      async invoke(observed) {
        failoverAttempts.push(observed.model);
        throw new ServerError({
          kind: 'Provider', subkind: 'ServerError', provider: 'test', model: observed.model,
          message: 'first route unavailable', statusCode: 503,
        });
      },
    });
    const fallback = testProvider({
      name: 'native-sync-fallback',
      async invoke(observed) {
        failoverAttempts.push(observed.model);
        return result(canonicalResponse([], observed.model));
      },
    });
    const failedOver = createRouter({
      routes: [
        { provider: unavailable, model: 'gpt-5-mini-2025-08-07' },
        { provider: fallback, model: 'gpt-4o-mini' },
      ],
      retries: { maxAttempts: 1 },
    });
    assert.equal((await createResponse(failedOver, request, { secrets })).model, 'gpt-4o-mini');
    assert.deepEqual(failoverAttempts, ['gpt-5-mini-2025-08-07', 'gpt-4o-mini']);
    secrets.dispose();
  });

  it('exhausts canonical sync retries per route before ordered failover', async () => {
    const secrets = createInvocationSecretRegistry(() => 'canonical-route-retries');
    const request: CanonicalResponseRequest = { model: 'fixture/openai-fast', input: 'hi' };
    const attempts: string[] = [];
    const failing = (name: string) => testProvider({
      name,
      async invoke(observed) {
        attempts.push(observed.model);
        throw new ServerError({
          kind: 'Provider', subkind: 'ServerError', provider: name, model: observed.model,
          message: `${name} unavailable`, statusCode: 503,
        });
      },
    });
    const fallback = testProvider({
      name: 'retry-fallback',
      async invoke(observed) {
        attempts.push(observed.model);
        return result(canonicalResponse([], observed.model));
      },
    });
    const recovered = createRouter({
      routes: [
        { provider: failing('retry-first'), model: 'gpt-5-mini-2025-08-07' },
        { provider: fallback, model: 'gpt-4o-mini' },
      ],
      retries: { maxAttempts: 2, initialBackoffMs: 0, maxBackoffMs: 0, jitter: 0 },
    });
    assert.equal((await createResponse(recovered, request, { secrets })).model, 'gpt-4o-mini');
    assert.deepEqual(attempts, [
      'gpt-5-mini-2025-08-07',
      'gpt-5-mini-2025-08-07',
      'gpt-4o-mini',
    ]);

    attempts.length = 0;
    const exhausted = createRouter({
      routes: [
        { provider: failing('retry-all-first'), model: 'gpt-5-mini-2025-08-07' },
        { provider: failing('retry-all-second'), model: 'gpt-4o-mini' },
      ],
      retries: { maxAttempts: 2, initialBackoffMs: 0, maxBackoffMs: 0, jitter: 0 },
    });
    await assert.rejects(
      () => createResponse(exhausted, request, { secrets }),
      (error: unknown) => {
        assert.ok(error instanceof AllRoutesFailedError);
        if (!(error instanceof AllRoutesFailedError) || error.data.kind !== 'AllRoutesFailed') return false;
        assert.deepEqual(error.data.attempts.map((attempt) => attempt.route.model), [
          'gpt-5-mini-2025-08-07',
          'gpt-5-mini-2025-08-07',
          'gpt-4o-mini',
          'gpt-4o-mini',
        ]);
        return true;
      },
    );
    secrets.dispose();
  });

  it('materializes aborts raised during canonical retry backoff', async () => {
    const provider = testProvider({
      async invoke(request) {
        throw new ServerError({
          kind: 'Provider', subkind: 'ServerError', provider: 'test', model: request.model,
          message: 'retry me', statusCode: 503,
        });
      },
    });
    const router = createRouter({ routes: [{ provider, model: 'm' }], retries: { maxAttempts: 2 } });
    await assert.rejects(
      createResponse(router, { model: 'm', input: 'hello' }, {
        sleep: async () => { throw new DOMException('aborted in backoff', 'AbortError'); },
      }),
      (error: unknown) => error instanceof Error && error.name === 'NetworkError',
    );
  });

  it('never escapes a canonical continuation target after retryable exhaustion', async () => {
    const store = createInMemoryContinuationLeaseStore();
    await store.put({
      schemaVersion: 1,
      leaseId: 'lease-pinned-retry',
      ownerKey: 'owner-a',
      publicModelGroup: 'fixture/fast',
      target: {
        originDeploymentId: 'anthropic-a',
        providerProfileId: 'anthropic:messages',
        provider: 'anthropic',
        continuationDomain: 'anthropic-a',
        model: 'claude-haiku',
      },
      reason: 'client_tool_calls',
      keys: [{ type: 'tool_call', callId: 'call_1' }],
      createdAt: 1,
      expiresAt: Number.MAX_SAFE_INTEGER,
    });
    const calls = { anthropic: 0, google: 0 };
    const anthropic = testProvider({
      name: 'anthropic-retry-target',
      profile: continuationProfile('anthropic', 'anthropic:messages'),
      async invoke(request) {
        calls.anthropic += 1;
        throw new ServerError({
          kind: 'Provider', subkind: 'ServerError', provider: 'anthropic', model: request.model,
          message: 'pinned route unavailable', statusCode: 503,
        });
      },
    });
    const google = testProvider({
      name: 'foreign-retry-route',
      profile: continuationProfile('google', 'google:generate-content'),
      async invoke(request) {
        calls.google += 1;
        return result(canonicalResponse([], request.model));
      },
    });
    const router = createRouter({
      routes: [
        { provider: anthropic, model: 'claude-haiku', deploymentId: 'anthropic-a' },
        { provider: google, model: 'gemini-flash', deploymentId: 'google-a' },
      ],
      retries: { maxAttempts: 1 },
    });
    const secrets = createInvocationSecretRegistry(() => 'canonical-pinned-retry');
    await assert.rejects(
      () => createResponse(router, {
        model: 'fixture/fast',
        input: [{ type: 'function_call_output', id: 'output_call_1', callId: 'call_1', output: 'result' }],
      }, { secrets, continuation: { store, ownerKey: 'owner-a', publicModelGroup: 'fixture/fast' } }),
      ServerError,
    );
    assert.deepEqual(calls, { anthropic: 1, google: 0 });
    secrets.dispose();
  });

  it('preserves configured native route models for canonical stream dispatch and ordered failover', async () => {
    const secrets = createInvocationSecretRegistry(() => 'canonical-native-stream');
    const request: CanonicalResponseRequest = { model: 'fixture/openai-fast', input: 'hi' };
    const firstRouteAttempts: string[] = [];
    const firstRoute = testProvider({
      name: 'native-stream-first',
      async *streamEvents(observed) {
        firstRouteAttempts.push(observed.model);
        yield* canonicalTextStream(observed);
      },
    });
    const unusedFallback = testProvider({
      name: 'native-stream-unused',
      async *streamEvents(observed) {
        firstRouteAttempts.push(observed.model);
        yield* canonicalTextStream(observed);
      },
    });
    const direct = createRouter({ routes: [
      { provider: firstRoute, model: 'gpt-5-mini-2025-08-07' },
      { provider: unusedFallback, model: 'gpt-4o-mini' },
    ] });
    const directEvents = [];
    for await (const event of streamResponseEvents(direct, request, { secrets })) directEvents.push(event);
    const directTerminal = directEvents.at(-1);
    assert.equal(directTerminal?.type === 'response.completed' ? directTerminal.response.model : undefined, 'gpt-5-mini-2025-08-07');
    assert.deepEqual(firstRouteAttempts, ['gpt-5-mini-2025-08-07']);

    const failoverAttempts: string[] = [];
    const unavailable = testProvider({
      name: 'native-stream-unavailable',
      async *streamEvents(observed) {
        failoverAttempts.push(observed.model);
        throw new ServerError({
          kind: 'Provider', subkind: 'ServerError', provider: 'test', model: observed.model,
          message: 'first route unavailable', statusCode: 503,
        });
      },
    });
    const fallback = testProvider({
      name: 'native-stream-fallback',
      async *streamEvents(observed) {
        failoverAttempts.push(observed.model);
        yield* canonicalTextStream(observed);
      },
    });
    const failedOver = createRouter({ routes: [
      { provider: unavailable, model: 'gpt-5-mini-2025-08-07' },
      { provider: fallback, model: 'gpt-4o-mini' },
    ] });
    const failoverEvents = [];
    for await (const event of streamResponseEvents(failedOver, request, { secrets })) failoverEvents.push(event);
    const failoverTerminal = failoverEvents.at(-1);
    assert.equal(failoverTerminal?.type === 'response.completed' ? failoverTerminal.response.model : undefined, 'gpt-4o-mini');
    assert.deepEqual(failoverAttempts, ['gpt-5-mini-2025-08-07', 'gpt-4o-mini']);
    secrets.dispose();
  });

  it('never disposes a canonical resolver after provider failure or stream cancellation', async () => {
    const secrets = createInvocationSecretRegistry(() => 'canonical-lifecycle-secret');
    const reference = secrets.store('Bearer reusable');
    const request: CanonicalResponseRequest = {
      model: 'm',
      input: 'hi',
      tools: [{ type: 'mcp', serverLabel: 'docs', authorization: reference }],
    };
    const failing = testProvider({
      async invoke(_request, context) {
        assert.equal(context.secrets, secrets);
        assert.equal(context.secrets?.resolve(reference), 'Bearer reusable');
        throw new Error('provider failed');
      },
    });
    await assert.rejects(
      () => createResponse(createRouter({ routes: [{ provider: failing, model: 'm' }] }), request, { secrets }),
      /provider failed/,
    );
    assert.equal(secrets.resolve(reference), 'Bearer reusable');

    const streaming = testProvider({
      async *streamEvents(streamRequest, context) {
        assert.equal(context.secrets, secrets);
        assert.equal(context.secrets?.resolve(reference), 'Bearer reusable');
        yield* canonicalTextStream(streamRequest);
      },
    });
    const iterator = streamResponseEvents(createRouter({ routes: [{ provider: streaming, model: 'm' }] }), request, { secrets })[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).done, false);
    await iterator.return?.();
    assert.equal(secrets.resolve(reference), 'Bearer reusable');
    secrets.dispose();
  });


  it('projects an SDK Chat request through canonical input and preserves output ordering in replay', async () => {
    let captured: CanonicalResponseRequest | undefined;
    const provider = testProvider({
      async invoke(request) {
        captured = request;
        return result(canonicalResponse([
          { type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', content: [{ type: 'reasoning_text', text: 'think' }], summary: [] },
          { type: 'message', id: 'msg_1', assistantMessageId: 'am_1', role: 'assistant', content: [{ type: 'output_text', text: 'hello', annotations: [] }] },
          { type: 'function_call', id: 'fc_1', assistantMessageId: 'am_1', callId: 'call_1', callIdSource: 'provider', name: 'lookup', arguments: '{"x":1}' },
        ], request.model));
      },
    });
    const router = createRouter({ routes: [{ provider, model: 'chat-model' }] });
    const chat = await createChat(router, { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(captured?.model, 'chat-model');
    assert.deepEqual(captured?.input, [{ type: 'message', role: 'user', content: 'hi' }]);
    assert.equal(chat.text, 'hello');
    assert.equal(chat.reasoning, 'think');
    assert.deepEqual(chat.toolCalls[0], { id: 'call_1', name: 'lookup', arguments: { x: 1 } });

    const lossy = testProvider({
      async invoke(request) {
        return result(canonicalResponse([
          { type: 'message', id: 'msg_1', assistantMessageId: 'am_1', role: 'assistant', content: 'visible' },
          { type: 'reasoning', id: 'rs_1', assistantMessageId: 'am_1', content: [{ type: 'reasoning_text', text: 'late' }], summary: [] },
        ], request.model));
      },
    });
    const replayed = await createChat(createRouter({ routes: [{ provider: lossy, model: 'm' }] }), 'hi');
    assert.deepEqual(replayed.assistant?.replay?.items.map((item) => item.type), ['message', 'reasoning']);
  });



  it('keeps signed output replay state on the direct SDK Chat stream only', async () => {
    const provider = testProvider({
      async invoke(request) { return result(canonicalResponse([], request.model)); },
      streamEvents: canonicalSignedTextStream,
    });
    const router = createRouter({ routes: [{ provider, model: 'm' }] });

    const deltas = [];
    for await (const delta of streamChat(router, 'hi')) deltas.push(delta);

    const terminal = deltas.at(-1);
    assert.equal(terminal?.assistant?.replay?.items[0]?.type, 'message');
    if (terminal?.assistant?.replay?.items[0]?.type === 'message' && Array.isArray(terminal.assistant.replay.items[0].content)) {
      assert.deepEqual(terminal.assistant.replay.items[0].content[0]?.providerState, [{
        type: 'google.thought_signature', signature: 'signed', encoding: 'base64',
      }]);
    }
  });

  it('replays incremental content, summary, and summary-first reasoning items through the direct SDK stream', async () => {
    const provider = testProvider({
      async invoke(request) { return result(canonicalResponse([], request.model)); },
      streamEvents: canonicalReasoningReplayStream,
    });
    const router = createRouter({ routes: [{ provider, model: 'm' }] });

    const deltas = [];
    for await (const delta of streamChat(router, 'reason')) deltas.push(delta);

    assert.deepEqual(deltas.slice(0, -1).map(withoutDecision), [
      { reasoning: 'content-only' },
      { reasoning: 'summary-only' },
      { reasoning: 'content-wins' },
    ]);
    const terminal = deltas.at(-1);
    assert.equal(terminal?.finishReason, 'stop');
    assert.equal(terminal?.assistant?.reasoning, 'content-onlysummary-onlycontent-wins');
    assert.deepEqual(terminal?.assistant?.replay?.items.map((item) => item.id), [
      'rs_content', 'rs_summary', 'rs_both',
    ]);
    const replay = terminal?.assistant?.replay?.items;
    assert.deepEqual(replay?.[0]?.type === 'reasoning' ? replay[0].content : undefined, [
      { type: 'reasoning_text', text: 'content-only' },
    ]);
    assert.deepEqual(replay?.[1]?.type === 'reasoning' ? replay[1].summary : undefined, [
      { type: 'summary_text', text: 'summary-only' },
    ]);
    if (replay?.[2]?.type === 'reasoning') {
      assert.deepEqual(replay[2].content, [{ type: 'reasoning_text', text: 'content-wins' }]);
      assert.deepEqual(replay[2].summary, [{ type: 'summary_text', text: 'summary-is-authoritative-but-not-convenience' }]);
    } else {
      assert.fail('expected the summary-first reasoning item in the replay');
    }
  });

  it('fails before dispatch when a provider omitted the canonical contract', async () => {
    const provider = testProvider({});
    const router = createRouter({ routes: [{ provider, model: 'm' }] });
    await assert.rejects(createResponse(router, { model: 'm', input: 'hi' }), ConfigurationError);
  });

  it('accepts consoleObserver in the router config and prints the failover trace', async () => {
    const lines: string[] = [];
    const failing = testProvider({
      async invoke(request) {
        throw new AuthenticationError({
          kind: 'Provider',
          subkind: 'Authentication',
          provider: 'A',
          model: request.model,
          message: 'bad key',
          statusCode: 401,
        });
      },
    });
    const succeeding = testProvider({
      async invoke(request) {
        return result(canonicalResponse([
          { type: 'message', id: 'msg_observer', assistantMessageId: 'am_observer', role: 'assistant', content: 'ok' },
        ], request.model));
      },
    });
    const router = createRouter({
      routes: [
        { provider: failing, model: 'mA' },
        { provider: succeeding, model: 'mB' },
      ],
      observers: [consoleObserver({ log: (line) => lines.push(line) })],
    });

    const res = await createChat(router, 'Hello there');
    assert.equal(res.model, 'mB');
    const stages = lines.map((line) => line.split(' ')[1]);
    assert.deepEqual(stages, ['route-select', 'error', 'route-select', 'completion']);
  });

  it('pins a two-request Chat tool continuation to its Anthropic origin despite reversed routing', async () => {
    const store = createInMemoryContinuationLeaseStore();
    const calls = { anthropic: 0, google: 0 };
    const anthropic = testProvider({
      name: 'anthropic-route',
      profile: continuationProfile('anthropic', 'anthropic:messages'),
      async invoke(request) {
        calls.anthropic += 1;
        return result(calls.anthropic === 1
          ? toolCallResponse(request.model)
          : canonicalResponse([{
            type: 'message', id: 'msg_final', assistantMessageId: 'am_final', role: 'assistant', content: 'done',
          }], request.model));
      },
    });
    const google = testProvider({
      name: 'google-route',
      profile: continuationProfile('google', 'google:generate-content'),
      async invoke(request) {
        calls.google += 1;
        return result(canonicalResponse([{
          type: 'message', id: 'msg_google', assistantMessageId: 'am_google', role: 'assistant', content: 'wrong route',
        }], request.model));
      },
    });
    const continuation = { store, ownerKey: 'owner-a', publicModelGroup: 'fixture/fast' };
    const first = createRouter({
      routes: [
        { provider: anthropic, model: 'claude-haiku', deploymentId: 'anthropic-a' },
        { provider: google, model: 'gemini-flash', deploymentId: 'google-a' },
      ],
    });
    const second = createRouter({
      routes: [
        { provider: google, model: 'gemini-flash', deploymentId: 'google-a' },
        { provider: anthropic, model: 'claude-haiku', deploymentId: 'anthropic-a' },
      ],
    });

    await createChat(first, 'inspect the repository', { continuation });
    await createChat(second, toolResultChatInput(), { continuation });
    assert.deepEqual(calls, { anthropic: 2, google: 0 });
    assert.equal((await store.resolve({
      ownerKey: 'owner-a', publicModelGroup: 'fixture/fast', keys: [{ type: 'tool_call', callId: 'call_1' }],
    })).length, 1);

    await createChat(second, 'start a clean turn', { continuation });
    assert.deepEqual(calls, { anthropic: 2, google: 1 });
  });

  it('pins a two-request Responses continuation before canonical provider dispatch', async () => {
    const store = createInMemoryContinuationLeaseStore();
    const calls = { anthropic: 0, google: 0 };
    const anthropic = testProvider({
      name: 'anthropic-route', profile: continuationProfile('anthropic', 'anthropic:messages'),
      async invoke(request) {
        calls.anthropic += 1;
        return result(calls.anthropic === 1 ? toolCallResponse(request.model) : canonicalResponse([], request.model));
      },
    });
    const google = testProvider({
      name: 'google-route', profile: continuationProfile('google', 'google:generate-content'),
      async invoke(request) {
        calls.google += 1;
        return result(canonicalResponse([], request.model));
      },
    });
    const continuation = { store, ownerKey: 'owner-a', publicModelGroup: 'fixture/fast' };
    await createResponse(createRouter({
      routes: [
        { provider: anthropic, model: 'shared-native-model', deploymentId: 'anthropic-a' },
        { provider: google, model: 'shared-native-model', deploymentId: 'google-a' },
      ],
    }), { model: 'shared-native-model', input: 'inspect' }, { continuation });
    await createResponse(createRouter({
      routes: [
        { provider: google, model: 'shared-native-model', deploymentId: 'google-a' },
        { provider: anthropic, model: 'shared-native-model', deploymentId: 'anthropic-a' },
      ],
    }), {
      model: 'shared-native-model',
      input: [
        {
          type: 'function_call', id: 'item_call_1', assistantMessageId: 'am_tool',
          callId: 'call_1', callIdSource: 'provider', name: 'inspect', arguments: '{}',
        },
        { type: 'function_call_output', id: 'output_call_1', callId: 'call_1', output: 'result' },
      ],
    }, { continuation });
    assert.deepEqual(calls, { anthropic: 2, google: 0 });
  });

  it('rehydrates provider-signed tool state discarded by a Chat client', async () => {
    const store = createInMemoryContinuationLeaseStore();
    let calls = 0;
    let replayedState: unknown;
    let replayedArguments: string | undefined;
    const ledgerArguments = '{"command":"ls -a","description":"list the files"}';
    const google = testProvider({
      name: 'google-route',
      profile: continuationProfile('google', 'google:generate-content'),
      analyzeRequest(request) {
        const call = Array.isArray(request.input)
          ? request.input.find((item) => item.type === 'function_call')
          : undefined;
        if (call?.type === 'function_call' && call.providerState === undefined) {
          return {
            policy: 'strict',
            fidelity: 'unsupported',
            degradations: [],
            issues: [{
              code: 'provider.fidelity.google.thought_signature_replay',
              path: '$.input[1].providerState',
              feature: 'Google thought-signature replay',
              fidelity: 'unsupported',
              reason: 'signed replay state is required',
            }],
            features: new Set(),
          };
        }
        return { policy: 'strict', fidelity: 'native', issues: [], degradations: [], features: new Set() };
      },
      async invoke(request) {
        calls += 1;
        if (calls === 1) {
          return result(canonicalResponse([{
            type: 'function_call', id: 'item_call_1', assistantMessageId: 'am_tool',
            callId: 'call_1', callIdSource: 'provider', name: 'inspect',
            arguments: ledgerArguments,
            providerState: [{ type: 'google.thought_signature', signature: 'signed', encoding: 'base64' }],
          }], request.model));
        }
        const call = Array.isArray(request.input)
          ? request.input.find((item) => item.type === 'function_call')
          : undefined;
        replayedState = call?.type === 'function_call' ? call.providerState : undefined;
        replayedArguments = call?.type === 'function_call' ? call.arguments : undefined;
        return result(canonicalResponse([], request.model));
      },
    });
    const other = testProvider({
      name: 'other-route',
      profile: continuationProfile('anthropic', 'anthropic:messages'),
      async invoke(request) {
        return result(canonicalResponse([], request.model));
      },
    });
    const continuation = { store, ownerKey: 'owner-a', publicModelGroup: 'fixture/google' };
    const router = createRouter({
      routes: [
        { provider: google, model: 'gemini-flash', deploymentId: 'google-a' },
        { provider: other, model: 'claude-haiku', deploymentId: 'anthropic-a' },
      ],
    });

    await createChat(router, 'inspect', { continuation });
    const recorded = { command: 'ls -a', description: 'list the files' };
    const mismatched = toolResultChatInput(['call_1'], recorded);
    await assert.rejects(
      createChat(router, {
        messages: mismatched.messages.map((message) => message.role === 'assistant'
          ? { ...message, toolCalls: message.toolCalls?.map((call) => ({ ...call, name: 'different' })) }
          : message),
      }, { continuation }),
      (error: unknown) => error instanceof FidelityError
        && error.issues[0]?.code === 'router.continuation.affinity_conflict',
    );
    await assert.rejects(
      createChat(router, toolResultChatInput(['call_1'], { ...recorded, command: 'ls -al' }), { continuation }),
      (error: unknown) => error instanceof FidelityError
        && error.issues[0]?.code === 'router.continuation.affinity_conflict',
    );
    assert.equal(calls, 1, 'mismatched client replay never reaches the provider');
    await createChat(router, toolResultChatInput(['call_1'], recorded), { continuation });
    assert.equal(calls, 2);
    assert.deepEqual(replayedState, [{
      type: 'google.thought_signature', signature: 'signed', encoding: 'base64',
    }]);
    assert.equal(replayedArguments, ledgerArguments);
    // A client that re-serializes the recorded call emits its own member order.
    await createChat(router, toolResultChatInput(['call_1'], {
      description: recorded.description,
      command: recorded.command,
    }), { continuation });
    assert.equal(calls, 3);
    assert.equal(
      replayedArguments,
      ledgerArguments,
      'the provider receives the ledger bytes the signature was issued over',
    );
  });

  it('pins a continuation opened through the SDK Chat stream projection', async () => {
    const store = createInMemoryContinuationLeaseStore();
    const calls = { anthropicStream: 0, anthropicSync: 0, google: 0 };
    const anthropic = testProvider({
      name: 'anthropic-route', profile: continuationProfile('anthropic', 'anthropic:messages'),
      async invoke(request) {
        calls.anthropicSync += 1;
        return result(canonicalResponse([], request.model));
      },
      async *streamEvents(request) {
        calls.anthropicStream += 1;
        yield* canonicalToolCallStream(request);
      },
    });
    const google = testProvider({
      name: 'google-route', profile: continuationProfile('google', 'google:generate-content'),
      async invoke(request) {
        calls.google += 1;
        return result(canonicalResponse([], request.model));
      },
      streamEvents: canonicalToolCallStream,
    });
    const continuation = { store, ownerKey: 'owner-a', publicModelGroup: 'fixture/fast' };
    const first = createRouter({
      routes: [
        { provider: anthropic, model: 'shared-model', deploymentId: 'anthropic-a' },
        { provider: google, model: 'shared-model', deploymentId: 'google-a' },
      ],
    });
    for await (const _delta of streamChat(first, 'inspect', { continuation })) {
      // Fully consume public egress so the terminal stream event is committed.
    }
    await createChat(createRouter({
      routes: [
        { provider: google, model: 'shared-model', deploymentId: 'google-a' },
        { provider: anthropic, model: 'shared-model', deploymentId: 'anthropic-a' },
      ],
    }), toolResultChatInput(), { continuation });
    assert.deepEqual(calls, { anthropicStream: 1, anthropicSync: 1, google: 0 });
  });

  it('fails closed for missing, owner-mismatched, expired, conflicting, and unavailable affinities', async () => {
    let now = 1_000;
    const store = createInMemoryContinuationLeaseStore({ now: () => now });
    const calls = { anthropic: 0, google: 0 };
    const anthropic = testProvider({
      name: 'anthropic-route',
      profile: continuationProfile('anthropic', 'anthropic:messages'),
      async invoke(request) {
        calls.anthropic += 1;
        return result(canonicalResponse([], request.model));
      },
    });
    const google = testProvider({
      name: 'google-route',
      profile: continuationProfile('google', 'google:generate-content'),
      async invoke(request) {
        calls.google += 1;
        return result(canonicalResponse([], request.model));
      },
    });
    const router = createRouter({
      routes: [
        { provider: google, model: 'gemini-flash', deploymentId: 'google-a' },
        { provider: anthropic, model: 'claude-haiku', deploymentId: 'anthropic-a' },
      ],
    });
    const continuation = (ownerKey = 'owner-a') => ({ store, ownerKey, publicModelGroup: 'fixture/fast', now: () => now });
    const expectCode = async (
      input: ReturnType<typeof toolResultChatInput>,
      code: string,
      ownerKey = 'owner-a',
    ) => assert.rejects(
      () => createChat(router, input, { continuation: continuation(ownerKey) }),
      (error: unknown) => error instanceof FidelityError && error.issues[0]?.code === code,
    );

    await expectCode(toolResultChatInput(), 'router.continuation.affinity_missing');
    await store.put({
      schemaVersion: 1, leaseId: 'lease-old', ownerKey: 'owner-a', publicModelGroup: 'fixture/fast',
      target: {
        originDeploymentId: 'anthropic-a', providerProfileId: 'anthropic:messages', provider: 'anthropic',
        continuationDomain: 'anthropic-a', model: 'claude-haiku',
      },
      reason: 'client_tool_calls', keys: [{ type: 'tool_call', callId: 'call_1' }],
      createdAt: now, expiresAt: now + 10,
    });
    await expectCode(toolResultChatInput(), 'router.continuation.affinity_missing', 'owner-b');
    now += 11;
    await expectCode(toolResultChatInput(), 'router.continuation.affinity_missing');

    now = 2_000;
    await store.put({
      schemaVersion: 1, leaseId: 'lease-anthropic', ownerKey: 'owner-a', publicModelGroup: 'fixture/fast',
      target: {
        originDeploymentId: 'anthropic-a', providerProfileId: 'anthropic:messages', provider: 'anthropic',
        continuationDomain: 'anthropic-a', model: 'claude-haiku',
      },
      reason: 'client_tool_calls', keys: [{ type: 'tool_call', callId: 'call_1' }],
      createdAt: now, expiresAt: now + 1_000,
    });
    await store.put({
      schemaVersion: 1, leaseId: 'lease-google', ownerKey: 'owner-a', publicModelGroup: 'fixture/fast',
      target: {
        originDeploymentId: 'google-a', providerProfileId: 'google:generate-content', provider: 'google',
        continuationDomain: 'google-a', model: 'gemini-flash',
      },
      reason: 'client_tool_calls', keys: [{ type: 'tool_call', callId: 'call_2' }],
      createdAt: now, expiresAt: now + 1_000,
    });
    await expectCode(toolResultChatInput(['call_1', 'call_2']), 'router.continuation.affinity_conflict');

    const unavailable = createRouter({
      routes: [{ provider: google, model: 'gemini-flash', deploymentId: 'google-a' }],
    });
    await assert.rejects(
      () => createChat(unavailable, toolResultChatInput(), { continuation: continuation() }),
      (error: unknown) => error instanceof FidelityError
        && error.issues[0]?.code === 'router.continuation.affinity_unavailable'
        && error.issues[0]?.path === '$.input[2]',
    );
    assert.deepEqual(calls, { anthropic: 0, google: 0 });
  });

  it('permits another deployment only when provider, model, and continuation domain all match', async () => {
    const store = createInMemoryContinuationLeaseStore();
    let callsA = 0;
    let callsB = 0;
    const profile = continuationProfile('anthropic', 'anthropic:messages', 'shared-claude-domain');
    const providerA = testProvider({
      name: 'anthropic-a', profile,
      async invoke(request) {
        callsA += 1;
        return result(toolCallResponse(request.model));
      },
    });
    const providerB = testProvider({
      name: 'anthropic-b', profile,
      async invoke(request) {
        callsB += 1;
        return result(canonicalResponse([], request.model));
      },
    });
    const continuation = { store, ownerKey: 'owner-a', publicModelGroup: 'fixture/fast' };
    await createChat(createRouter({
      routes: [{ provider: providerA, model: 'claude-haiku', deploymentId: 'anthropic-a' }],
    }), 'inspect', { continuation });
    await createChat(createRouter({
      routes: [{ provider: providerB, model: 'claude-haiku', deploymentId: 'anthropic-b' }],
    }), toolResultChatInput(), { continuation });
    assert.equal(callsA, 1);
    assert.equal(callsB, 1);
  });

  it('preserves old retry keys if committing the replacement continuation fails', async () => {
    const backing = createInMemoryContinuationLeaseStore();
    await backing.put({
      schemaVersion: 1, leaseId: 'lease-old', ownerKey: 'owner-a', publicModelGroup: 'fixture/fast',
      target: {
        originDeploymentId: 'anthropic-a', providerProfileId: 'anthropic:messages', provider: 'anthropic',
        continuationDomain: 'anthropic-a', model: 'claude-haiku',
      },
      reason: 'client_tool_calls', keys: [{ type: 'tool_call', callId: 'call_1' }],
      createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER,
    });
    const store = {
      resolve: backing.resolve,
      consume: backing.consume,
      async put(): Promise<void> { throw new Error('lease store unavailable'); },
    };
    const provider = testProvider({
      name: 'anthropic-route', profile: continuationProfile('anthropic', 'anthropic:messages'),
      async invoke(request) { return result(toolCallResponse(request.model, 'call_2')); },
    });
    const router = createRouter({ routes: [{ provider, model: 'claude-haiku', deploymentId: 'anthropic-a' }] });
    const continuation = { store, ownerKey: 'owner-a', publicModelGroup: 'fixture/fast' };

    await assert.rejects(() => createChat(router, toolResultChatInput(), { continuation }), /lease store unavailable/);
    const surviving = await backing.resolve({
      ownerKey: 'owner-a', publicModelGroup: 'fixture/fast', keys: [{ type: 'tool_call', callId: 'call_1' }],
    });
    assert.equal(surviving.length, 1);
  });

  it('keeps incoming affinity through incomplete, failed, and cancelled provider results', async () => {
    const store = createInMemoryContinuationLeaseStore();
    await store.put({
      schemaVersion: 1, leaseId: 'lease-old', ownerKey: 'owner-a', publicModelGroup: 'fixture/fast',
      target: {
        originDeploymentId: 'anthropic-a', providerProfileId: 'anthropic:messages', provider: 'anthropic',
        continuationDomain: 'anthropic-a', model: 'claude-haiku',
      },
      reason: 'client_tool_calls', keys: [{ type: 'tool_call', callId: 'call_1' }],
      createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER,
    });
    const statuses = ['incomplete', 'failed', 'cancelled'] as const;
    let invocation = 0;
    const provider = testProvider({
      name: 'anthropic-route', profile: continuationProfile('anthropic', 'anthropic:messages'),
      async invoke(request) {
        const response = canonicalResponse([], request.model);
        return result({ ...response, status: statuses[invocation++] ?? 'cancelled' });
      },
    });
    const router = createRouter({ routes: [{ provider, model: 'claude-haiku', deploymentId: 'anthropic-a' }] });
    const continuation = { store, ownerKey: 'owner-a', publicModelGroup: 'fixture/fast' };

    for (const _status of statuses) {
      await createResponse(router, {
        model: 'claude-haiku',
        input: [{ type: 'function_call_output', id: 'output_call_1', callId: 'call_1', output: 'retry result' }],
      }, { continuation });
      assert.equal((await store.resolve({
        ownerKey: 'owner-a', publicModelGroup: 'fixture/fast', keys: [{ type: 'tool_call', callId: 'call_1' }],
      })).length, 1);
    }
  });



  it('resolves explicit provider handles and pins a paused continuation to its origin', async () => {
    const store = createInMemoryContinuationLeaseStore();
    const calls = { anthropic: 0, google: 0 };
    const anthropic = testProvider({
      name: 'anthropic-route', profile: continuationProfile('anthropic', 'anthropic:messages'),
      async invoke(request) {
        calls.anthropic += 1;
        return result(calls.anthropic === 1
          ? {
            ...canonicalResponse([], request.model),
            providerResponseId: 'native-pause-handle',
            termination: { reason: 'pause' },
          }
          : canonicalResponse([], request.model));
      },
    });
    const google = testProvider({
      name: 'google-route', profile: continuationProfile('google', 'google:generate-content'),
      async invoke(request) {
        calls.google += 1;
        return result(canonicalResponse([], request.model));
      },
    });
    const continuation = { store, ownerKey: 'owner-a', publicModelGroup: 'fixture/fast' };
    await createResponse(createRouter({
      routes: [
        { provider: anthropic, model: 'claude-haiku', deploymentId: 'anthropic-a' },
        { provider: google, model: 'gemini-flash', deploymentId: 'google-a' },
      ],
    }), { model: 'fixture/fast', input: 'start provider-managed work' }, { continuation });
    await createResponse(createRouter({
      routes: [
        { provider: google, model: 'gemini-flash', deploymentId: 'google-a' },
        { provider: anthropic, model: 'claude-haiku', deploymentId: 'anthropic-a' },
      ],
    }), { model: 'fixture/fast', input: 'resume' }, { continuation: { ...continuation, lookupReferences: [{
      key: { type: 'provider_handle', provider: 'anthropic', handle: 'native-pause-handle' },
      path: '$.previousResponseId',
    }] } });
    assert.deepEqual(calls, { anthropic: 2, google: 0 });
  });

  it('settles the continuation write before yielding a completed streamed tool item', async () => {
    const backing = createInMemoryContinuationLeaseStore();
    let releasePut: (() => void) | undefined;
    let putSettled = false;
    const gate = new Promise<void>((resolve) => { releasePut = resolve; });
    const store = {
      resolve: backing.resolve,
      consume: backing.consume,
      async put(lease: Parameters<typeof backing.put>[0]): Promise<void> {
        await gate;
        await backing.put(lease);
        putSettled = true;
      },
    };
    const provider = testProvider({
      name: 'anthropic-route', profile: continuationProfile('anthropic', 'anthropic:messages'),
      async invoke(request) { return result(canonicalResponse([], request.model)); },
      streamEvents: canonicalToolCallStream,
    });
    const router = createRouter({ routes: [{ provider, model: 'claude-haiku', deploymentId: 'anthropic-a' }] });
    const continuation = { store, ownerKey: 'owner-a', publicModelGroup: 'fixture/fast' };
    const stream = streamResponseEvents(router, { model: 'claude-haiku', input: 'inspect', stream: true }, { continuation })[Symbol.asyncIterator]();
    assert.equal((await stream.next()).value?.type, 'response.created');
    assert.equal((await stream.next()).value?.type, 'response.output_item.added');
    let yielded = false;
    const pending = stream.next().then((value) => { yielded = true; return value; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(yielded, false);
    assert.equal(putSettled, false);
    releasePut?.();
    const done = await pending;
    assert.equal(done.value?.type, 'response.output_item.done');
    assert.equal(putSettled, true);
    assert.equal((await backing.resolve({
      ownerKey: 'owner-a', publicModelGroup: 'fixture/fast', keys: [{ type: 'tool_call', callId: 'call_1' }],
    })).length, 1);
    await stream.return?.();
  });
});
