import type { OpenAiChatHostConventions } from './host-conventions.js';
import {
  type Termination,
  type TokenLogprob,
  type JsonObject,
  type ProviderIngressContext,
  type CanonicalResponse,
  type ResponseCoordinate,
  type OutputItem,
  createCanonicalIdGenerator,
  type OutputContentPart,
  type ModelInvocationResult,
} from '@tokedex/core/ir';
import { finite as number, object, string } from '../../shared/wire.js';
import { usage } from './usage.js';
import { ChatWebSearch, chatSearchUsage } from '../web-search.js';
import { plainReasoningEnvelope } from './reasoning-replay.js';
import { type ChunkLane, chunkLanes, contentChunks } from './content-chunks.js';
import { extractToolCallSignature } from '../../shared/tool-call-signature.js';
import { customToolInput } from './tools.js';
import { responseStatus } from '../../shared/termination.js';
import { CHAT_PLACES, CHAT_SEARCH_PLACES, UnknownMembers } from '../../shared/unknown-members.js';

export function termination(nativeReason: unknown, hasCalls: boolean, conventions: OpenAiChatHostConventions): Termination {
  // Some hosts send an empty string for no reason.
  const native = typeof nativeReason === 'string' && nativeReason !== '' ? nativeReason : null;
  // Mistral ends a turn at the model's own context limit with `model_length`, and a failed one with `error`.
  const documented = native !== null && conventions.nativeFinishReasons !== undefined && Object.hasOwn(conventions.nativeFinishReasons, native)
    ? conventions.nativeFinishReasons[native] : undefined;
  const reason = documented ?? (native === 'length' ? 'length'
    : native === 'content_filter' ? 'content_filter'
      : native === 'tool_calls' || native === 'function_call' ? 'tool_calls'
        : native === 'stop' || native === null ? (hasCalls ? 'tool_calls' : 'stop') : 'unknown');
  return { reason, ...(native !== null ? { nativeReason: native } : {}) };
}

// OpenAI-compatible hosts carry reasoning as `reasoning` or `reasoning_content`.
// Under exact aliases both present must agree: taking either one of two
// different values would silently drop or duplicate reasoning.
export function reasoningText(carrier: Record<string, unknown>, path: string, conventions: OpenAiChatHostConventions): string | undefined {
  const reasoning = typeof carrier['reasoning'] === 'string' ? carrier['reasoning'] : undefined;
  const reasoningContent = typeof carrier['reasoning_content'] === 'string' ? carrier['reasoning_content'] : undefined;
  if (conventions.exactReasoningAliases === true && reasoning !== undefined && reasoningContent !== undefined && reasoning !== reasoningContent) {
    throw new TypeError(`${path}: reasoning and reasoning_content disagree`);
  }
  return reasoning ?? reasoningContent;
}

function tokenLogprobs(raw: unknown): readonly TokenLogprob[] | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const content = (raw as Record<string, unknown>)['content'];
  if (!Array.isArray(content)) return undefined;
  return content.flatMap((entry): TokenLogprob[] => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return [];
    const row = entry as Record<string, unknown>;
    if (typeof row['token'] !== 'string' || number(row['logprob']) === undefined) return [];
    return [{ token: row['token'], logprob: number(row['logprob']) ?? 0, ...(Array.isArray(row['bytes']) ? { bytes: row['bytes'].filter((v): v is number => typeof v === 'number') } : {}) }];
  });
}

/** Where a host's answer is searched for unknown members. */
export function chatPlaces(conventions: OpenAiChatHostConventions): typeof CHAT_PLACES {
  return conventions.webSearchTool === undefined ? CHAT_PLACES : CHAT_SEARCH_PLACES;
}

// Preserve upstream response extras in the Chat dialect extension.
function chatProviderExtras(rawResponse: Record<string, unknown>, choice: Record<string, unknown>): JsonObject | undefined {
  const rawUsage = typeof rawResponse['usage'] === 'object' && rawResponse['usage'] !== null ? rawResponse['usage'] as Record<string, unknown> : {};
  const extras: Record<string, unknown> = {
    ...(typeof rawResponse['provider'] === 'string' ? { provider: rawResponse['provider'] } : {}),
    ...(typeof choice['native_finish_reason'] === 'string' ? { native_finish_reason: choice['native_finish_reason'] } : {}),
    ...(typeof rawUsage['cost'] === 'number' ? { cost: rawUsage['cost'] } : {}),
    ...(rawUsage['cost_details'] !== undefined ? { cost_details: rawUsage['cost_details'] } : {}),
    ...(typeof rawUsage['is_byok'] === 'boolean' ? { is_byok: rawUsage['is_byok'] } : {}),
  };
  return Object.keys(extras).length > 0 ? (extras as JsonObject) : undefined;
}

export function rawLogprobsObject(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

// An assistant turn whose role or text the decoder cannot read is malformed,
// never a turn to drop silently.
export function assertAssistantDelta(message: Record<string, unknown>, path: string, conventions: OpenAiChatHostConventions): void {
  if (message['role'] !== undefined && message['role'] !== null && message['role'] !== 'assistant') throw new TypeError(`${path}.role: expected "assistant"`);
  if (conventions.thinkingChunks === true && Array.isArray(message['content'])) return;
  if (message['content'] !== undefined && message['content'] !== null && typeof message['content'] !== 'string') throw new TypeError(`${path}.content: expected a string or null`);
}

// A token logprob stream has no single text part to sit on once content is a chunk list.
export function refuseChunkLogprobs(rawLogprobs: unknown, path: string): void {
  if (rawLogprobsObject(rawLogprobs) !== undefined) throw new TypeError(`${path}: token logprobs beside Mistral content chunks cannot be placed`);
}

// A host may send a call's arguments as the object itself (Mistral); anything
// else but a string is malformed there.
export function callArguments(value: unknown, conventions: OpenAiChatHostConventions, path: string): string | undefined {
  if (typeof value === 'string') return value;
  if (conventions.objectCallArguments !== true || value === undefined) return undefined;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return JSON.stringify(value);
  throw new TypeError(`${path}: expected a string or an object`);
}

export function assertFunctionToolCall(call: Record<string, unknown>, path: string): void {
  if (call['type'] !== undefined && call['type'] !== null && call['type'] !== 'function') throw new TypeError(`${path}.type: expected "function"`);
}

function decodeChoice(
  raw: unknown,
  rawResponse: Record<string, unknown>,
  context: ProviderIngressContext,
  responseIndex: number,
  conventions: OpenAiChatHostConventions,
): { response: CanonicalResponse; coordinate: ResponseCoordinate } {
  const choice = object(raw, `$.choices[${responseIndex}]`);
  const candidateIndex = number(choice['index']) ?? responseIndex;
  if (!Number.isInteger(candidateIndex) || candidateIndex < 0) throw new TypeError(`$.choices[${responseIndex}].index: invalid candidate index`);
  const message = object(choice['message'], `$.choices[${responseIndex}].message`);
  assertAssistantDelta(message, `$.choices[${responseIndex}].message`, conventions);
  const output: OutputItem[] = [];
  const ids = createCanonicalIdGenerator();
  const assistantMessageId = ids.next('message');
  const search = conventions.webSearchTool === undefined ? undefined : new ChatWebSearch(conventions.webSearchTool);
  search?.observe(message);
  if (search !== undefined) output.push(...search.takeCalls(assistantMessageId));
  const reasoning = reasoningText(message, `$.choices[${responseIndex}].message`, conventions);
  if (reasoning !== undefined) output.push({
    type: 'reasoning', id: ids.next('reasoning'), idSource: 'router', assistantMessageId, status: 'completed', content: [{ type: 'reasoning_text', text: reasoning }], summary: [],
    ...(conventions.plainReasoningEnvelope === true ? { encryptedContent: plainReasoningEnvelope(reasoning) } : {}),
  });
  const content: OutputContentPart[] = [];
  if (Array.isArray(message['content'])) {
    const path = `$.choices[${responseIndex}].message`;
    refuseChunkLogprobs(choice['logprobs'], `$.choices[${responseIndex}].logprobs`);
    if (message['refusal'] != null) throw new TypeError(`${path}.refusal: Mistral content chunks carry no refusal`);
    // Each run of one lane is one item with one part, in order, as the stream reads it.
    const runs: ChunkLane[] = [];
    for (const fragment of chunkLanes(contentChunks(message['content'], `${path}.content`))) {
      // The latest thinking chunk of a run says whether it is still open.
      const last = runs.at(-1);
      if (last?.lane === fragment.lane) Object.assign(last, { text: last.text + fragment.text, open: fragment.open });
      else if (fragment.text !== '') runs.push({ ...fragment });
    }
    for (const run of runs) {
      output.push(run.lane === 'text'
        ? { type: 'message', id: ids.next('message'), idSource: 'router', assistantMessageId, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: run.text, annotations: [] }] }
        : {
          // A finished response holding a thinking chunk left open has unfinished reasoning.
          type: 'reasoning', id: ids.next('reasoning'), idSource: 'router', assistantMessageId, status: run.open ? 'incomplete' : 'completed',
          content: [{ type: 'reasoning_text', text: run.text }], summary: [],
          ...(conventions.plainReasoningEnvelope === true ? { encryptedContent: plainReasoningEnvelope(run.text) } : {}),
        });
    }
  } else if (typeof message['content'] === 'string') {
    const logprobs = tokenLogprobs(choice['logprobs']);
    const rawLogprobs = rawLogprobsObject(choice['logprobs']);
    content.push({
      type: 'output_text', text: message['content'], annotations: search?.annotations(message['content']) ?? [],
      ...(logprobs !== undefined ? { logprobs } : {}),
      // The verbatim OpenAI logprobs object rides the dialect extension so a
      // Chat egress can pass it through unchanged.
      ...(rawLogprobs !== undefined ? { extensions: { 'openai.chat': { logprobs: rawLogprobs } } } : {}),
    });
  }
  if (typeof message['refusal'] === 'string') content.push({ type: 'refusal', refusal: message['refusal'] });
  if (content.length > 0) output.push({ type: 'message', id: ids.next('message'), idSource: 'router', assistantMessageId, status: 'completed', role: 'assistant', content });
  const calls = message['tool_calls'];
  const callIds = new Set<string>();
  if (Array.isArray(calls)) calls.forEach((rawCall, callIndex) => {
    const call = object(rawCall, `$.choices[${responseIndex}].message.tool_calls[${callIndex}]`);
    assertFunctionToolCall(call, `$.choices[${responseIndex}].message.tool_calls[${callIndex}]`);
    const callId = string(call['id'], `$.choices[${responseIndex}].message.tool_calls[${callIndex}].id`);
    if (callIds.has(callId)) throw new TypeError(`$.choices[${responseIndex}].message.tool_calls[${callIndex}].id repeats a tool call id`);
    callIds.add(callId);
    const fn = object(call['function'], `$.choices[${responseIndex}].message.tool_calls[${callIndex}].function`);
    const signature = extractToolCallSignature(call['extra_content']);
    const name = string(fn['name'], `$.choices[${responseIndex}].message.tool_calls[${callIndex}].function.name`);
    if (conventions.customToolsAsStringFunctions === true && context.customToolNames?.has(name) === true) {
      output.push({
        type: 'custom_tool_call', id: ids.next('call'), idSource: 'router', assistantMessageId, status: 'completed',
        callId,
        callIdSource: 'provider',
        name,
        input: customToolInput(callArguments(fn['arguments'], conventions, `$.choices[${responseIndex}].message.tool_calls[${callIndex}].function.arguments`) ?? '', name),
      });
      return;
    }
    output.push({
      type: 'function_call', id: ids.next('call'), idSource: 'router', assistantMessageId, status: 'completed',
      callId,
      callIdSource: 'provider',
      name: string(fn['name'], `$.choices[${responseIndex}].message.tool_calls[${callIndex}].function.name`),
      arguments: callArguments(fn['arguments'], conventions, `$.choices[${responseIndex}].message.tool_calls[${callIndex}].function.arguments`) ?? '',
      ...(signature !== undefined ? { providerState: [{ type: 'google.thought_signature', signature, encoding: 'base64' }] } : {}),
    });
  });
  const providerResponseId = string(rawResponse['id'], '$.id');
  const id = context.publicResponseIdFor({ inputIndex: 0, candidateIndex }, providerResponseId);
  const term = termination(choice['finish_reason'], output.some((item) => item.type === 'function_call' || item.type === 'custom_tool_call'), conventions);
  const decodedUsage = usage(rawResponse['usage'], context.profile, conventions);
  const searchUsage = chatSearchUsage(rawResponse['usage'], conventions);
  const providerExtras = chatProviderExtras(rawResponse, choice);
  const extensions = providerExtras === undefined ? searchUsage : { ...searchUsage, 'openai.chat': { provider_extras: providerExtras } };
  return {
    response: {
      ...(extensions !== undefined ? { extensions } : {}),
      id, providerResponseId, object: 'response', provider: context.profile.provider,
      model: typeof rawResponse['model'] === 'string' && rawResponse['model'] !== '' ? rawResponse['model'] : (context.requestModel ?? ''),
      createdAt: number(rawResponse['created']) ?? Math.floor(Date.now() / 1000),
      status: responseStatus(term), output, ...(decodedUsage !== undefined ? { usage: decodedUsage } : {}),
      termination: term,
    },
    coordinate: { responseIndex, inputIndex: 0, candidateIndex },
  };
}

export function decodeOpenAiChatResponse(raw: unknown, context: ProviderIngressContext, conventions: OpenAiChatHostConventions = {}): ModelInvocationResult {
  const response = object(raw, '$');
  const choices = response['choices'];
  if (!Array.isArray(choices) || choices.length === 0) throw new TypeError('$.choices: expected non-empty array');
  const unknown = new UnknownMembers();
  unknown.note(response, chatPlaces(conventions));
  const decoded = choices.map((choice, index) => decodeChoice(choice, response, context, index, conventions));
  const seen = new Set<number>();
  for (const entry of decoded) {
    if (seen.has(entry.coordinate.candidateIndex)) throw new TypeError('$.choices: duplicate candidate index');
    seen.add(entry.coordinate.candidateIndex);
  }
  const responses = decoded.map((entry) => unknown.on(entry.response));
  const coordinates = decoded.map((entry) => entry.coordinate);
  if (responses.length > 1) {
    const aggregateUsage = usage(response['usage'], context.profile, conventions);
    const invocationCreatedAt = number(response['created']);
    return {
      invocation: {
        id: responses[0]!.id,
        providerInvocationId: string(response['id'], '$.id'),
        ...(typeof response['model'] === 'string' ? { model: response['model'] } : {}),
        ...(invocationCreatedAt !== undefined ? { createdAt: invocationCreatedAt } : {}),
        ...(aggregateUsage !== undefined ? { usage: aggregateUsage } : {}),
      },
      responses: responses.map(({ usage: _usage, ...candidate }) => candidate),
      coordinates,
    };
  }
  return { responses, coordinates };
}
