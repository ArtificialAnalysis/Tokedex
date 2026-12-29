import * as z from 'zod';
import {
  REASONING_EFFORTS,
  type AssistantMessage,
  type BinarySource,
  type ChatRequest,
  type ContentPart,
  type Decoded,
  type Message,
  type ReasoningEffort,
  type ResponseFormat,
  type ToolCall,
  type ToolChoice,
  type ToolDef,
} from '@tokedex/core';
import type { CanonicalResponseRequest, InputContentPart, JsonObject, OutputContentPart, OutputTextPart, PromptCacheBreakpoint, WebSearchTool } from '@tokedex/core/ir';
import { assertWireRequestBounds, parseWireRequestEnvelope, WireParseError } from '../shared/errors.js';
import { withoutInertFields, type InertFields } from '../shared/inert-fields.js';
import { UNKNOWN_FIELDS_EXTENSION, unknownFieldPath } from '../shared/unknown-fields.js';
import { CHAT_REASONING_ECHO_EXTENSION } from './provider/reasoning-replay.js';
import { chatReasoningDetailItems } from './reasoning-details.js';
import { chatCitationEcho } from './web-search.js';
import { chatMessageItems } from './sdk/decode-messages.js';
import { reasoningOrigin } from '../shared/reasoning-origin.js';
import { createCanonicalIdGenerator, type InputItem } from '@tokedex/core/ir';
import { extractToolCallSignature } from '../shared/tool-call-signature.js';
import { AUDIO_FORMATS, audioFormatMediaType } from '../shared/audio-format.js';
import { parseBase64DataUrl } from '../shared/data-url.js';

// Server direction (3): OpenAI Chat Completions wire request → IR ChatRequest
// (+ the provider_params collection lane). A malformed body throws
// `WireParseError`.

// OpenAI-Chat carries no decode side-band (no previous_response_id / store) —
// just the IR request + the provider_params lane. So the dialect's `Extra` is
// empty.
export type OpenAiChatExtra = Record<string, never>;
export type OpenAiChatDecoded = Decoded<OpenAiChatExtra>;

// ── unknown-narrowing helpers (no `as` casts; predicates are checked) ──
function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function isString(v: unknown): v is string {
  return typeof v === 'string';
}
function isNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}
const IMAGE_DETAILS = ['auto', 'low', 'high', 'original'] as const;
function isImageDetail(v: unknown): v is (typeof IMAGE_DETAILS)[number] {
  return IMAGE_DETAILS.some((detail) => detail === v);
}

function bad(message: string): never {
  throw new WireParseError(message);
}

/** A JSON object forwarded verbatim: finite numbers, bounded nesting and key counts. */
function jsonObject(value: Record<string, unknown>, path: string): JsonObject {
  assertWireRequestBounds(value, path);
  return value as JsonObject;
}

// Reused placeholder Zod schema for passthrough tool definitions. The
// gateway is a proxy: it receives an already-built JSON Schema on the wire
// and forwards it verbatim via `ToolDef.jsonSchema`. The `parameters` Zod
// field is mandatory on `ToolDef` but only consumed by the library-side
// `run`/`structured` entry points (which the gateway never calls), so a
// single shared `z.unknown()` satisfies the type without re-deriving a
// schema we already hold.
const PASSTHROUGH_TOOL_PARAMETERS = z.unknown();

// Routing extensions to the Chat wire. The codec collects non-canonical fields
// for the caller to admit according to the target route.
export const CHAT_ROUTING_EXTENSION_KEYS = ['models', 'route', 'provider', 'plugins', 'trace', 'session_id'] as const;

// Keys this codec CONSUMES into the canonical engine request. Everything else on
// the body is a provider-native knob with no engine home → collected route-blind
// into the `providerParams` lane (collect-all) and gated gateway-side
// (known→forward / conflict→reject / unknown→reject). Canonical keys are
// EXCLUDED from the lane — they already have an engine home, so forwarding them
// raw would double-apply or conflict.
const CANONICAL_KEYS: ReadonlySet<string> = new Set([
  'model',
  'messages',
  'temperature',
  'top_p',
  'max_completion_tokens',
  'max_tokens',
  'stop',
  'stream',
  'stream_options',
  'tools',
  'tool_choice',
  // The public canonical bridge consumes Chat's hosted tool separately from
  // the flat SDK's function definitions.
  'web_search_options',
  'response_format',
  'reasoning_effort',
  'prompt_cache_key',
  // `seed` is a first-class core field, so it is CONSUMED
  // into `request.seed` (below) — excluded from the lane to avoid double-apply
  // (decode-to-core AND ride the lane would conflict / forward twice).
  'seed',
  // `logprobs`/`top_logprobs` are first-class core fields
  // (request.logprobs / request.topLogprobs) — same lane-exclusion reasoning.
  'logprobs',
  'top_logprobs',
  // `parallel_tool_calls` → request.parallelToolCalls.
  'parallel_tool_calls',
  // The retained direct Chat codec ignores this Responses extension
  // rather than treating it as an unknown provider parameter. Gateways
  // use their canonical bindings and installed routing authority.
  'target_provider',
]);

/** Chat's own defaults, which many clients send with every request. */
const INERT_FIELDS: InertFields = {
  audio: [null], frequency_penalty: [null, 0], logit_bias: [null, {}], metadata: [null, {}], modalities: [null, ['text']], n: [null, 1],
  prediction: [null], presence_penalty: [null, 0], safety_identifier: [null], service_tier: [null, 'auto'], stop: [null], store: [null, false],
  user: [null], verbosity: [null],
};

export function decodeRequest(value: unknown): OpenAiChatDecoded {
  const { body: sent, model } = parseWireRequestEnvelope(value);
  const body = withoutInertFields(sent, INERT_FIELDS);
  const rawMessages = body['messages'];
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    bad('"messages" is required and must be a non-empty array');
  }
  const messages = rawMessages.map(parseMessage);

  const temperature = body['temperature'];
  const topP = body['top_p'];
  // Both the legacy `max_tokens` and the newer `max_completion_tokens` map
  // to the engine's single `maxOutputTokens`; the newer name wins.
  const maxOutputTokens = body['max_completion_tokens'] ?? body['max_tokens'];
  const stop = parseStop(body['stop']);
  const stream = body['stream'];
  const streamOptions = parseStreamOptions(body['stream_options']);
  const tools = parseTools(body['tools']);
  const toolChoice = parseToolChoice(body['tool_choice']);
  const responseFormat = parseResponseFormat(body['response_format']);
  const reasoningEffort = parseReasoningEffort(body['reasoning_effort']);
  const cacheKey = body['prompt_cache_key'];
  if (cacheKey != null && !isString(cacheKey)) bad('"prompt_cache_key" must be a string');
  const seed = body['seed'];
  const logprobs = body['logprobs'];
  const topLogprobs = body['top_logprobs'];
  const parallelToolCalls = body['parallel_tool_calls'];

  const request: ChatRequest = {
    model,
    messages,
    ...(isNumber(temperature) ? { temperature } : {}),
    ...(isNumber(topP) ? { topP } : {}),
    ...(isNumber(maxOutputTokens) ? { maxOutputTokens } : {}),
    ...(stop !== undefined ? { stopSequences: stop } : {}),
    ...(stream === true ? { stream: true } : {}),
    ...(streamOptions !== undefined ? { streamOptions } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(toolChoice !== undefined ? { toolChoice } : {}),
    ...(responseFormat !== undefined ? { responseFormat } : {}),
    ...(isNumber(seed) ? { seed } : {}),
    ...(cacheKey == null ? {} : { providerOptions: { openai: { prompt_cache_key: cacheKey } } }),
    ...(typeof logprobs === 'boolean' ? { logprobs } : {}),
    ...(isNumber(topLogprobs) ? { topLogprobs } : {}),
    ...(typeof parallelToolCalls === 'boolean' ? { parallelToolCalls } : {}),
    ...(reasoningEffort !== undefined ? { reasoning: { effort: reasoningEffort } } : {}),
  };

  const providerParams = collectProviderParams(body);
  return {
    request,
    ...(providerParams !== undefined ? { providerParams } : {}),
    rawRequest: sent,
    extra: {},
  };
}

// What a Chat host adds to its answer and a client sends back: reasoning, a
// signature over it, or part of the answer itself. The next turn can depend on
// it, so it is never left out as an unknown field is.
const ASSISTANT_STATE_FIELDS: ReadonlySet<string> = new Set([
  'reasoning', 'reasoning_content', 'reasoning_text', 'reasoning_wire_field', 'reasoning_details', 'reasoning_opaque',
  'thinking', 'thinking_blocks', 'signature', 'thought_signature', 'encrypted_content', 'tool_plan', 'extra_content', 'provider_specific_fields',
  'annotations', 'citations', 'audio', 'function_call',
]);

/**
 * Whether an assistant message in public Chat history holds state this decoder
 * has no place for. A compiled Group keeps that fact as trusted ingress
 * provenance rather than dropping the state without a word. A null or empty
 * field, which SDKs write out for everything an answer did not have, holds none.
 */
export function hasUnrepresentableAssistantFields(body: unknown): boolean {
  if (!isObject(body) || !Array.isArray(body['messages'])) return false;
  const holdsState = (node: unknown): boolean => isObject(node)
    && Object.keys(node).some((key) => ASSISTANT_STATE_FIELDS.has(key) && !holdsNothing(node[key]));
  return body['messages'].some((message) => {
    if (!isObject(message) || message['role'] !== 'assistant') return false;
    const { annotations, ...rest } = message;
    if (holdsState(rest) || (!holdsNothing(annotations) && !chatCitationEcho(annotations, message['content']))) return true;
    const content = message['content'];
    if (Array.isArray(content) && content.some((part) => !isObject(part) || holdsState(part))) return true;
    const toolCalls = message['tool_calls'];
    if (!Array.isArray(toolCalls)) return false;
    return toolCalls.some((call, position) => {
      if (!isObject(call)) return false;
      const { extra_content: signature, index, ...own } = call;
      return holdsState(own) || holdsState(call['function']) || holdsState(call['custom'])
        || (signature !== undefined && (call['type'] === 'custom' ? !holdsNothing(signature) : !isExactGoogleToolCallSignature(signature)))
        // A streamed function call's index is redundant when it matches its position in the completed message.
        || (index !== undefined && !(call['type'] === 'function' && index === position));
    });
  });
}

const MESSAGE_FIELDS: Readonly<Record<string, readonly string[]>> = { assistant: ['refusal', 'tool_calls'], tool: ['tool_call_id'] };
const PART_FIELDS: Readonly<Record<string, readonly string[]>> = { image_url: ['url', 'detail'], input_audio: ['data', 'format'], file: ['file_data', 'file_id', 'filename'] };

/** The path of each field in the conversation that Chat Completions has no name for. */
function unknownConversationFields(messages: readonly unknown[]): readonly string[] {
  const paths = new Set<string>();
  messages.forEach((message, index) => {
    if (!isObject(message)) return;
    const role = message['role'];
    const answered = role === 'assistant';
    const list = (node: unknown, path: string, known: readonly string[]) => {
      if (!isObject(node)) return;
      for (const [key, value] of Object.entries(node)) {
        if (!known.includes(key) && !holdsNothing(value) && !(answered && ASSISTANT_STATE_FIELDS.has(key))) paths.add(unknownFieldPath(path, key));
      }
    };
    const path = `$.messages[${index}]`;
    list(message, path, ['role', 'content', 'name', 'cache_control', ...(isString(role) ? MESSAGE_FIELDS[role] : undefined) ?? []]);
    const content: readonly unknown[] = Array.isArray(message['content']) ? message['content'] : [];
    content.forEach((part, position) => {
      const type = isObject(part) && isString(part['type']) ? part['type'] : '';
      list(part, `${path}.content[${position}]`, ['type', 'cache_control', type]);
      const fields = PART_FIELDS[type];
      if (isObject(part) && fields !== undefined) list(part[type], `${path}.content[${position}].${type}`, fields);
    });
    const calls: readonly unknown[] = answered && Array.isArray(message['tool_calls']) ? message['tool_calls'] : [];
    calls.forEach((call, position) => {
      if (!isObject(call)) return;
      const at = `${path}.tool_calls[${position}]`;
      const custom = call['type'] === 'custom';
      list(call, at, ['id', 'type', 'index', custom ? 'custom' : 'function']);
      if (custom) list(call['custom'], `${at}.custom`, ['name', 'input']);
      else list(call['function'], `${at}.function`, ['name', 'arguments']);
    });
  });
  return [...paths];
}

const holdsNothing = (value: unknown): boolean => value == null || (Array.isArray(value) && value.length === 0);

// A client sends back, as bare text, the reasoning a Chat response carried;
// Copilot also names the field it came in.
const REASONING_ECHO_FIELDS = ['reasoning_text', 'reasoning_content', 'reasoning_wire_field'];

/**
 * The assistant-history fact a compiled cross-dialect Chat Group needs:
 * nothing, reasoning text echoed back without any signature (which a Group
 * replays only where its target takes unsigned reasoning text, and drops only
 * where it reviews serving thinking unsigned), or other state outside the
 * admitted subset. An echo is replayable when it came only in
 * `reasoning_content`, the one field the decoder carries as a reasoning item.
 */
export function chatPublicIngress(body: unknown):
  | { unrepresentableAssistantFields: true }
  | { unsignedReasoningEcho: true; replayable?: true }
  | undefined {
  if (!hasUnrepresentableAssistantFields(body)) return undefined;
  const messages = (body as { messages: unknown[] }).messages;
  let echoed = false;
  let replayable = true;
  const withoutEcho = messages.map((message) => {
    if (!isObject(message) || message['role'] !== 'assistant') return message;
    const rest: Record<string, unknown> = { ...message };
    for (const field of REASONING_ECHO_FIELDS) {
      if (!Object.hasOwn(rest, field) || !isString(rest[field])) continue;
      delete rest[field];
      echoed = true;
      if (field !== 'reasoning_content') replayable = false;
    }
    return rest;
  });
  if (!echoed || hasUnrepresentableAssistantFields({ ...body as object, messages: withoutEcho })) return { unrepresentableAssistantFields: true };
  return replayable ? { unsignedReasoningEcho: true, replayable: true } : { unsignedReasoningEcho: true };
}

function routerReasoningDetails(message: Record<string, unknown>): boolean {
  const details = message['reasoning_details'];
  return Array.isArray(details) && details.some((entry) => isObject(entry) && Object.hasOwn(entry, 'tokedex'));
}

/**
 * The items each message decoded to. An assistant's share one group id, or are
 * none; every other message is one item. `named` is for an input
 * `withMessageFields` has given each assistant's name an item to ride.
 */
function itemsByMessage(input: readonly InputItem[], messages: readonly unknown[], named = false): readonly (readonly InputItem[])[] {
  const group = (item: InputItem | undefined) => item !== undefined && 'assistantMessageId' in item ? item.assistantMessageId : undefined;
  let end = 0;
  const owned = messages.map((message) => {
    const start = end;
    if (!isObject(message) || message['role'] !== 'assistant') end += 1;
    else if ((named && message['name'] != null) || chatMessageItems(parseAssistantMessage(message)).length > 0) {
      const id = group(input[start]);
      do end += 1; while (end < input.length && group(input[end]) === id);
    }
    return input.slice(start, end);
  });
  if (end !== input.length) bad('the decoded history does not align with its messages');
  return owned;
}

/**
 * Restores the reasoning items each assistant message carried in the router's
 * `reasoning_details`, in place of any visible echo, before the message's
 * answer.
 */
function withChatReasoningDetails(request: CanonicalResponseRequest, body: unknown): CanonicalResponseRequest {
  if (!isObject(body) || !Array.isArray(body['messages']) || !Array.isArray(request.input)) return request;
  const messages = body['messages'];
  if (!messages.some((message) => isObject(message) && message['role'] === 'assistant' && routerReasoningDetails(message))) return request;
  const input = itemsByMessage(request.input, messages, true).flatMap((own, index) => {
    const message: unknown = messages[index];
    if (!isObject(message) || message['role'] !== 'assistant' || !routerReasoningDetails(message)) return own;
    const first = own.find((item) => 'assistantMessageId' in item);
    const groupId = first !== undefined && 'assistantMessageId' in first ? first.assistantMessageId : createCanonicalIdGenerator().next('message');
    const carried = chatReasoningDetailItems(message['reasoning_details'], `$.messages[${index}].reasoning_details`, groupId);
    return [...(carried ?? []), ...(carried === undefined ? own : own.filter((item) => item.type !== 'reasoning'))];
  });
  return { ...request, input };
}

/** The `cache_control` on a content part, a message or a tool, as the canonical mark a Messages caller's becomes. */
function cacheMark(carrier: unknown, path: string): PromptCacheBreakpoint | undefined {
  const control = isObject(carrier) ? carrier['cache_control'] : undefined;
  if (control == null) return undefined;
  if (!isObject(control) || control['type'] !== 'ephemeral' || Object.keys(control).some((key) => key !== 'type' && key !== 'ttl')
    || (control['ttl'] !== undefined && !isString(control['ttl']))) bad(`"${path}.cache_control" must be an object with type "ephemeral" and an optional string "ttl"`);
  return { type: 'prompt_cache_breakpoint', ...(isString(control['ttl']) ? { ttl: control['ttl'] } : {}) };
}

/** `carrier` with `mark`, which must agree with one already at that place. */
function marked<T extends { readonly promptCacheBreakpoint?: PromptCacheBreakpoint }>(carrier: T, mark: PromptCacheBreakpoint | undefined, path: string): T {
  if (mark === undefined) return carrier;
  const held = carrier.promptCacheBreakpoint;
  if (held !== undefined && held.ttl !== mark.ttl) bad(`"${path}.cache_control" and the one inside it mark the same place with a different "ttl"`);
  return { ...carrier, promptCacheBreakpoint: mark };
}

/**
 * `content` with the marks its wire parts carry, and the message's own after
 * the last. Text the decoder joined comes back as its parts, which hold them.
 */
function withCacheMarks(content: string | readonly InputContentPart[], wire: unknown, path: string, last?: PromptCacheBreakpoint): string | readonly InputContentPart[] {
  const wireParts: readonly unknown[] = Array.isArray(wire) ? wire : [{ text: wire }];
  const marks = wireParts.map((part, index) => cacheMark(part, `${path}.content[${index}]`));
  if (last === undefined && marks.every((mark) => mark === undefined)) return content;
  const parts = typeof content === 'string'
    ? wireParts.map((part): InputContentPart => ({ type: 'input_text', text: isObject(part) && isString(part['text']) ? part['text'] : '' }))
    : content;
  if (parts.length === 0) bad(`"${path}.cache_control" has no content to follow`);
  return parts.map((part, index) => {
    const own = marks[index];
    const message = index === parts.length - 1 ? last : undefined;
    if (own === undefined && message === undefined) return part;
    if (part.type === 'input_audio' || part.type === 'input_video') bad(`"${own === undefined ? path : `${path}.content[${index}]`}.cache_control" is not supported on an audio or video part`);
    return marked(marked(part, own, path), message, path);
  });
}

/** An assistant's items with the marks on its text parts, and the message's own after its last tool call or text. */
function withAssistantCacheMarks(own: readonly InputItem[], message: Record<string, unknown>, path: string): readonly InputItem[] {
  const texts = (Array.isArray(message['content']) ? message['content'] as readonly unknown[] : []).flatMap((part, index): OutputTextPart[] => {
    const text = isObject(part) && isString(part['text']) ? part['text'] : '';
    const mark = cacheMark(part, `${path}.content[${index}]`);
    if (text === '' && mark !== undefined) bad(`"${path}.content[${index}].cache_control" has no text to follow`);
    return text === '' ? [] : [marked<OutputTextPart>({ type: 'output_text', text, annotations: [] }, mark, path)];
  });
  const marksText = texts.some((part) => part.promptCacheBreakpoint !== undefined);
  const last = cacheMark(message, path);
  if (!marksText && last === undefined) return own;
  const items = own.map((item): InputItem => item.type === 'message' && item.role === 'assistant' && marksText
    ? { ...item, content: [...texts, ...(item.content as readonly OutputContentPart[]).filter((part) => part.type !== 'output_text')] } : item);
  if (last === undefined) return items;
  const end = items.at(-1);
  if (end?.type === 'function_call') return [...items.slice(0, -1), marked(end, last, path)];
  const content = end?.type === 'message' && end.role === 'assistant' && typeof end.content !== 'string' ? end.content : [];
  const position = content.findLastIndex((part) => part.type === 'output_text');
  if (end?.type !== 'message' || end.role !== 'assistant' || position < 0) bad(`"${path}.cache_control" has no text or tool call to follow`);
  return [...items.slice(0, -1), { ...end, content: content.map((part, index) => index === position && part.type === 'output_text' ? marked(part, last, path) : part) }];
}

/**
 * What the flat Chat messages have no field for: a message's `name`, and the
 * cache marks on it and its content parts. An assistant's name with no text
 * beside it rides an empty message.
 */
function withMessageFields(request: CanonicalResponseRequest, messages: readonly unknown[]): CanonicalResponseRequest {
  const carries = (message: unknown) => isObject(message) && (message['name'] != null || message['cache_control'] != null
    || (Array.isArray(message['content']) && message['content'].some((part) => isObject(part) && part['cache_control'] != null)));
  if (!messages.some(carries) || !Array.isArray(request.input)) return request;
  const input = itemsByMessage(request.input, messages).flatMap((own, index): readonly InputItem[] => {
    const message: unknown = messages[index];
    if (!isObject(message)) return own;
    const path = `$.messages[${index}]`;
    const wireName = message['name'] ?? undefined;
    if (wireName !== undefined && !isString(wireName)) bad(`"${path}.name" must be a string`);
    const name = wireName === undefined ? {} : { name: wireName };
    if (message['role'] !== 'assistant') {
      const last = cacheMark(message, path);
      return own.map((item) => {
        // The result as a whole has a place of its own for the message's mark.
        if (item.type === 'function_call_output') return marked({ ...item, output: withCacheMarks(item.output, message['content'], path), ...name }, last, path);
        return item.type === 'message' && item.role !== 'assistant' ? { ...item, content: withCacheMarks(item.content, message['content'], path, last), ...name } : item;
      });
    }
    const items = withAssistantCacheMarks(own, message, path);
    if (wireName === undefined) return items;
    if (items.some((item) => item.type === 'message')) return items.map((item) => item.type === 'message' ? { ...item, ...name } : item);
    const [first] = items;
    const assistantMessageId = first !== undefined && 'assistantMessageId' in first ? first.assistantMessageId : createCanonicalIdGenerator().next('message');
    return [...items.filter((item) => item.type === 'reasoning'), { type: 'message', role: 'assistant', assistantMessageId, name: wireName, content: [] },
      ...items.filter((item) => item.type !== 'reasoning')];
  });
  return { ...request, input };
}

/** Chat nests a grammar's syntax and definition under `grammar`; the canonical format, like Responses, holds them itself. */
function customToolFormat(format: JsonObject): JsonObject {
  const { grammar, ...rest } = format;
  return rest['type'] === 'grammar' && isObject(grammar) ? { ...jsonObject(grammar, '$.grammar'), ...rest } : format;
}

function chatWebSearch(options: unknown): WebSearchTool {
  if (!isObject(options) || Object.keys(options).some((key) => key !== 'search_context_size' && key !== 'user_location'))
    bad('"web_search_options" must be an object with only search_context_size and user_location');
  const size = options['search_context_size'];
  if (size !== undefined && size !== 'low' && size !== 'medium' && size !== 'high')
    bad('"web_search_options.search_context_size" must be low, medium or high');
  const tool: WebSearchTool = { type: 'web_search', ...(size === undefined ? {} : { searchContextSize: size }) };
  const location = options['user_location'];
  if (location == null) return tool;
  // Chat nests the location one level deeper than Responses. Keep every
  // supplied option so unsupported controls never become unrestricted search.
  if (!isObject(location) || location['type'] !== 'approximate'
    || Object.keys(location).some((key) => key !== 'type' && key !== 'approximate')
    || !isObject(location['approximate']) || Object.entries(location['approximate']).some(([key, value]) =>
      !['city', 'region', 'country', 'timezone'].includes(key) || !isString(value)))
    bad('"web_search_options.user_location" must specify an approximate location');
  return { ...tool, userLocation: { type: 'approximate', ...jsonObject(location['approximate'], '$.web_search_options.user_location.approximate') } };
}

/**
 * A gateway's public Chat request: the request-level ingress fact, and
 * each reasoning item marked as the client's echo, which only a host that takes
 * it back is sent. `body` is the one `decodeRequest` already bounds-checked.
 */
export function withChatPublicIngress(request: CanonicalResponseRequest, body: unknown): CanonicalResponseRequest {
  // The SDK bridge represents custom tools as functions. Public admission must
  // still see the caller's family before any approved target approximation.
  if (isObject(body)) {
    // The flat bridge is only a transport to canonical input. Restore history
    // family from the actual wire, never from a current tool declaration.
    const customCalls = new Map<string, { name: string; input: string }>();
    const seenCalls = new Set<string>();
    const duplicateCalls = new Set<string>();
    const messages = body['messages'];
    if (Array.isArray(messages)) {
      request = withMessageFields(request, messages);
      const unknown = unknownConversationFields(messages);
      if (unknown.length > 0) request = { ...request, extensions: { ...request.extensions, [UNKNOWN_FIELDS_EXTENSION]: { paths: unknown } } };
      for (const message of messages) {
        if (!isObject(message) || message['role'] !== 'assistant' || !Array.isArray(message['tool_calls'])) continue;
        for (const call of message['tool_calls']) {
          if (!isObject(call) || !isString(call['id'])) continue;
          if (seenCalls.has(call['id'])) duplicateCalls.add(call['id']);
          seenCalls.add(call['id']);
          if (call['type'] === 'custom' && isObject(call['custom']) && isString(call['custom']['name']) && isString(call['custom']['input'])) {
            customCalls.set(call['id'], { name: call['custom']['name'], input: call['custom']['input'] });
          }
        }
      }
    }
    if ([...customCalls.keys()].some((id) => duplicateCalls.has(id))) bad('ambiguous custom assistant tool call identity');
    if (customCalls.size > 0 && Array.isArray(request.input)) {
      const available = new Set<string>();
      request = { ...request, input: request.input.map((item) => {
        if (item.type === 'function_call') {
          const custom = customCalls.get(item.callId);
          if (custom !== undefined) {
            available.add(item.callId);
            const { arguments: _arguments, argumentsMalformed: _malformed, providerState: _state, ...rest } = item;
            return { ...rest, type: 'custom_tool_call' as const, ...custom };
          }
        }
        if (item.type === 'function_call_output' && customCalls.has(item.callId)) {
          if (!available.has(item.callId)) bad('custom tool result precedes its assistant call');
          return { ...item, type: 'custom_tool_call_output' as const };
        }
        return item;
      }) };
    }
    const tools = body['tools'];
    if (Array.isArray(tools) && request.tools != null) {
      request = { ...request, tools: request.tools.map((tool, index) => {
        const raw: unknown = tools[index];
        if (!isObject(raw)) return tool;
        // Some clients mark the function rather than the tool that holds it.
        const path = `$.tools[${index}]`;
        const mark = marked(marked({}, cacheMark(raw['function'], `${path}.function`), path), cacheMark(raw, path), path);
        if (tool.type === 'function' && raw['type'] === 'function') {
          return { ...tool, ...(isObject(raw['function']) && typeof raw['function']['strict'] === 'boolean' ? { strict: raw['function']['strict'] } : {}), ...mark };
        }
        if (raw['type'] !== 'custom' || !isObject(raw['custom'])) return tool;
        const custom = raw['custom'];
        if (!isString(custom['name'])) return tool;
        return { type: 'custom' as const, name: custom['name'], ...mark,
          ...(isString(custom['description']) ? { description: custom['description'] } : {}),
          ...(isObject(custom['format']) ? { format: customToolFormat(jsonObject(custom['format'], `$.tools[${index}].custom.format`)) } : {}) };
      }) };
    }
    const choice = body['tool_choice'];
    if (isObject(choice) && choice['type'] === 'custom' && isObject(choice['custom']) && isString(choice['custom']['name'])) {
      request = { ...request, toolChoice: { type: 'custom', name: choice['custom']['name'] } };
    }
    if (body['web_search_options'] != null) {
      request = { ...request, tools: [...(request.tools ?? []), chatWebSearch(body['web_search_options'])] };
    }
  }
  const ingress = chatPublicIngress(body);
  // Router reasoning_details are unrepresentable to this decoder, so the ingress fact exists.
  if (ingress === undefined) return request;
  const carried = chatReasoningDetailsAlternative(request, body);
  return {
    ...request,
    input: withEchoMarkers(request.input),
    extensions: { ...request.extensions, [CHAT_REASONING_ECHO_EXTENSION]: { ...ingress, ...(carried === undefined ? {} : { [CHAT_REASONING_DETAILS_KEY]: carried }) } },
  };
}

function withEchoMarkers(input: CanonicalResponseRequest['input']): CanonicalResponseRequest['input'] {
  return Array.isArray(input)
    ? input.map((item) => (item.type === 'reasoning' && reasoningOrigin(item) === undefined
      ? { ...item, extensions: { ...item.extensions, [CHAT_REASONING_ECHO_EXTENSION]: { reasoningContentEcho: true } } }
      : item))
    : input;
}

/**
 * Key, in the Chat ingress extension, of the request as the router's
 * `reasoning_details` would make it: the input with each carried reasoning
 * item restored, and the ingress fact of the remaining history; or why the
 * carrier is invalid. The Engine reads it in place of the request.
 */
export const CHAT_REASONING_DETAILS_KEY = 'reasoningDetails';

function chatReasoningDetailsAlternative(request: CanonicalResponseRequest, body: unknown): JsonObject | undefined {
  if (!isObject(body) || !Array.isArray(body['messages'])) return undefined;
  const messages = body['messages'];
  if (!messages.some((message) => isObject(message) && message['role'] === 'assistant' && routerReasoningDetails(message))) return undefined;
  let input: CanonicalResponseRequest['input'];
  try {
    input = withChatReasoningDetails(request, body).input;
  } catch (error) {
    if (error instanceof WireParseError) return { invalid: error.message };
    throw error;
  }
  // The carrier supersedes any visible echo beside it.
  const ingress = chatPublicIngress({ ...body, messages: messages.map((message) => {
    if (!isObject(message) || message['role'] !== 'assistant' || !routerReasoningDetails(message)) return message;
    const rest: Record<string, unknown> = { ...message };
    for (const field of ['reasoning_details', ...REASONING_ECHO_FIELDS]) delete rest[field];
    return rest;
  }) });
  const carried = JSON.parse(JSON.stringify(ingress === undefined ? input : withEchoMarkers(input))) as JsonObject;
  return { input: carried, ...(ingress === undefined ? {} : { ingress }) };
}

function isExactGoogleToolCallSignature(value: unknown): boolean {
  if (!isObject(value) || Object.keys(value).length !== 1 || !Object.hasOwn(value, 'google')) return false;
  const google = value['google'];
  return isObject(google)
    && Object.keys(google).length === 1
    && Object.hasOwn(google, 'thought_signature')
    && isString(google['thought_signature'])
    && google['thought_signature'] !== '';
}

function parseReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (value === undefined || value === null) return undefined;
  const effort = REASONING_EFFORTS.find((candidate) => candidate === value);
  if (effort === undefined) {
    bad(`"reasoning_effort" must be one of ${REASONING_EFFORTS.join(', ')}`);
  }
  return effort;
}

function parseStreamOptions(value: unknown): ChatRequest['streamOptions'] | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) bad('"stream_options" must be an object');
  const unknownKeys = Object.keys(value).filter((key) => key !== 'include_usage');
  if (unknownKeys.length > 0) bad(`"stream_options" contains unsupported field "${unknownKeys[0]}"`);
  const includeUsage = value['include_usage'];
  if (includeUsage !== undefined && typeof includeUsage !== 'boolean') {
    bad('"stream_options.include_usage" must be a boolean');
  }
  return includeUsage === undefined ? {} : { includeUsage };
}

const MAX_NAMED_PROVIDER_PARAMS = 5;
const MAX_PROVIDER_PARAM_NAME_CHARS = 64;

/**
 * The refusal for a Chat request whose top-level fields fell into the
 * `providerParams` lane on a gateway that installs none (`frequency_penalty`,
 * `n`). It names the fields, which the caller wrote, so they can drop them.
 */
export function unsupportedProviderParamsError(providerParams: Readonly<Record<string, unknown>>): WireParseError {
  const keys = Object.keys(providerParams);
  const named = keys.slice(0, MAX_NAMED_PROVIDER_PARAMS).map((key) => key.length > MAX_PROVIDER_PARAM_NAME_CHARS ? `${key.slice(0, MAX_PROVIDER_PARAM_NAME_CHARS)}…` : key);
  const rest = keys.length - named.length;
  return new WireParseError(`request fields are not supported on this route: ${named.join(', ')}${rest > 0 ? ` and ${rest} more` : ''}`);
}

function collectProviderParams(body: Record<string, unknown>): Record<string, unknown> | undefined {
  const params: Record<string, unknown> = {};
  for (const key of Object.keys(body)) {
    if (CANONICAL_KEYS.has(key)) continue;
    // Copilot CLI emits this disabled client-side optimization marker on every
    // Chat Completions request. It has no provider semantics when disabled, so
    // consume that exact inert shape while continuing to reject enabled or
    // otherwise unknown `snippy` values through the provider-param gate.
    if (key === 'snippy' && isObject(body[key]) && body[key]['enabled'] === false) continue;
    if (body[key] !== undefined) params[key] = body[key];
  }
  return Object.keys(params).length > 0 ? params : undefined;
}

function parseStop(value: unknown): ReadonlyArray<string> | undefined {
  if (value === undefined) return undefined;
  if (isString(value)) return [value];
  if (Array.isArray(value) && value.every(isString)) return value;
  bad('"stop" must be a string or array of strings');
}

function parseMessage(raw: unknown): Message {
  if (!isObject(raw)) bad('each message must be an object');
  const role = raw['role'];
  switch (role) {
    case 'system':
    case 'developer':
      // OpenAI's `developer` role is the o-series rename of `system`; the
      // engine has a single system channel, so both normalize to it.
      return { role: 'system', content: contentToString(raw['content']) };
    case 'user':
      return { role: 'user', content: parseUserContent(raw['content']) };
    case 'assistant':
      return parseAssistantMessage(raw);
    case 'tool': {
      const toolCallId = raw['tool_call_id'];
      if (!isString(toolCallId)) bad('tool message requires a string "tool_call_id"');
      return { role: 'tool', toolCallId, content: parseToolContent(raw['content']) };
    }
    default:
      return bad(`unsupported message role "${String(role)}"`);
  }
}

function contentToString(content: unknown): string {
  if (content === null || content === undefined) return '';
  if (isString(content)) return content;
  // Array-of-text-parts (system/tool can arrive this way) → joined text.
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (!isObject(part) || part['type'] !== 'text' || !isString(part['text'])) bad('a system, developer or tool message takes only text content parts, each with a string "text"');
      return part['text'];
    }).join('');
  }
  bad('message content must be a string or array of content parts');
}

// Tool-message content is a DELIBERATE superset of the OpenAI Chat Completions
// wire: stock OpenAI has no way to express an image or a document in a
// `role:"tool"` message, but the gateway accepts an array of `text`,
// `image_url` and document `file` parts (the shapes user messages already
// accept) so multimodal tool output can round-trip. A string or a text-only
// array flattens byte-identically (as before); an array carrying a non-text
// part is parsed with `parseUserPart` — REUSED, never forked, so tool and user
// parsing can't drift. Audio and video stay refused: no tool-result carrier
// takes them.
function parseToolContent(content: unknown): string | ReadonlyArray<ContentPart> {
  if (!Array.isArray(content)) return contentToString(content);
  const hasNonText = content.some((part) => !(isObject(part) && part['type'] === 'text'));
  if (!hasNonText) return contentToString(content);
  return content.map((part) => {
    if (isObject(part) && part['type'] === 'input_audio') bad('unsupported tool content part type "input_audio"');
    const file = isObject(part) && part['type'] === 'file' ? part['file'] : undefined;
    if (isObject(file) && isString(file['file_data']) && /^data:\s*(?:audio|video)\//iu.test(file['file_data'])) {
      bad('unsupported tool content part type "file"');
    }
    return parseUserPart(part);
  });
}

// Some compatible hosts take a public document URL in `file_data`. A URL names no type,
// so only a `.pdf` file name or path makes it a PDF; the bytes settle any
// other type once they are fetched.
function publicDocumentUrl(fileData: string, filename: unknown): Extract<BinarySource, { type: 'url' }> | undefined {
  let url: URL;
  try {
    url = new URL(fileData);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  const pdf = /\.pdf$/iu.test(url.pathname) || (isString(filename) && /\.pdf$/iu.test(filename.trim()));
  return { type: 'url', url: fileData, ...(pdf ? { mediaType: 'application/pdf' } : {}) };
}

function parseUserContent(content: unknown): string | ReadonlyArray<ContentPart> {
  if (isString(content)) return content;
  if (!Array.isArray(content)) bad('user message content must be a string or array of content parts');
  return content.map(parseUserPart);
}

function parseUserPart(raw: unknown): ContentPart {
  if (!isObject(raw)) bad('each user content part must be an object');
  const type = raw['type'];
  if (type === 'text') {
    const text = raw['text'];
    if (!isString(text)) bad('text content part requires a string "text"');
    return { type: 'text', text };
  }
  if (type === 'image_url') {
    const imageUrl = raw['image_url'];
    if (!isObject(imageUrl) || !isString(imageUrl['url'])) {
      bad('image_url content part requires an "image_url" object with a string "url"');
    }
    const detail = imageUrl['detail'];
    if (detail !== undefined && detail !== null && !isImageDetail(detail)) {
      bad(`image_url.detail must be one of ${IMAGE_DETAILS.join(', ')}`);
    }
    // A base64 data URL is inline bytes, not a reference: Anthropic and Gemini
    // refuse a `data:` URI in their URL image slots, so split it here (as the
    // Responses decoder does). The OpenAI Chat encoder re-joins it byte for byte.
    const inline = parseBase64DataUrl(imageUrl['url']);
    const source: BinarySource = inline === undefined
      ? { type: 'url', url: imageUrl['url'] }
      : { type: 'base64', ...inline };
    return isImageDetail(detail) ? { type: 'image', source, detail } : { type: 'image', source };
  }
  if (type === 'file') {
    const file = raw['file'];
    if (isObject(file) && file['file_id'] !== undefined) {
      // A file the caller uploaded to OpenAI, by the ID OpenAI issued: only
      // OpenAI can read it, so it is OpenAI-owned.
      if (file['file_data'] !== undefined) bad('file content part takes either "file_data" or "file_id", not both');
      if (!isString(file['file_id']) || file['file_id'] === '') bad('file "file_id" must be a non-empty string');
      const named = isString(file['filename']) ? { filename: file['filename'] } : {};
      return { type: 'file', source: { type: 'file_id', fileId: file['file_id'], provider: 'openai' }, ...named };
    }
    if (!isObject(file) || !isString(file['file_data'])) {
      bad('file content part requires a "file" object with a string "file_data" or "file_id"');
    }
    const filename = isString(file['filename']) ? { filename: file['filename'] } : {};
    const url = publicDocumentUrl(file['file_data'], file['filename']);
    if (url !== undefined) return { type: 'file', source: url, ...filename };
    const inline = parseBase64DataUrl(file['file_data']);
    if (inline === undefined) bad('file "file_data" must be a base64 data URL or an http(s) URL');
    const { mediaType, data } = inline;
    if (/^video\//iu.test(mediaType)) return { type: 'video', source: { type: 'base64', mediaType: mediaType.toLowerCase(), data } };
    // Audio has its own part.
    if (/^audio\//iu.test(mediaType)) bad(`unsupported file content MIME type "${mediaType}"`);
    return { type: 'file', source: { type: 'base64', mediaType, data }, ...filename };
  }
  if (type === 'input_audio') {
    const inputAudio = raw['input_audio'];
    if (!isObject(inputAudio) || !isString(inputAudio['data']) || !isString(inputAudio['format'])) {
      bad('input_audio content part requires an "input_audio" object with string "data" and "format"');
    }
    const format = inputAudio['format'];
    const mediaType = AUDIO_FORMATS.includes(format) ? audioFormatMediaType(format) : undefined;
    if (mediaType === undefined) bad(`unsupported input_audio format "${format}"`);
    return { type: 'audio', source: { type: 'base64', mediaType, data: inputAudio['data'] } };
  }
  return bad(`unsupported user content part type "${String(type)}"`);
}

function parseAssistantMessage(raw: Record<string, unknown>): AssistantMessage {
  const parsedContent = parseAssistantContent(raw['content']);
  const wireRefusal = raw['refusal'];
  if (wireRefusal !== undefined && wireRefusal !== null && !isString(wireRefusal)) {
    bad('assistant "refusal" must be a string or null');
  }
  const refusal = isString(wireRefusal) ? wireRefusal : parsedContent.refusal;
  const reasoning = raw['reasoning_content'];
  const echoed = {
    ...(refusal !== undefined ? { refusal } : {}),
    ...(isString(reasoning) ? { reasoning } : {}),
  };
  const rawToolCalls = raw['tool_calls'];
  if (rawToolCalls === undefined) {
    return { role: 'assistant', content: parsedContent.text, ...echoed };
  }
  if (!Array.isArray(rawToolCalls)) bad('assistant "tool_calls" must be an array');
  const toolCalls: ReadonlyArray<ToolCall> = rawToolCalls.map(parseWireToolCall);
  return { role: 'assistant', content: parsedContent.text, ...echoed, toolCalls };
}

function parseAssistantContent(content: unknown): { readonly text: string; readonly refusal?: string } {
  if (!Array.isArray(content)) return { text: contentToString(content) };
  let text = '';
  let refusal = '';
  for (const part of content) {
    if (!isObject(part)) bad('each assistant content part must be an object');
    if (part['type'] === 'text' && isString(part['text'])) {
      text += part['text'];
      continue;
    }
    if (part['type'] === 'refusal' && isString(part['refusal'])) {
      refusal += part['refusal'];
      continue;
    }
    bad(`unsupported assistant content part type "${String(part['type'])}"`);
  }
  return { text, ...(refusal !== '' ? { refusal } : {}) };
}

function parseWireToolCall(raw: unknown): ToolCall {
  if (!isObject(raw)) bad('each tool_call must be an object');
  const id = raw['id'];
  const fn = raw['function'];
  if (!isString(id)) bad('tool_call requires a string "id"');
  if (raw['type'] === 'custom') {
    const custom = raw['custom'];
    if (!isObject(custom) || !isString(custom['name']) || !isString(custom['input'])) bad('custom tool_call requires a "custom" object with string "name" and "input"');
    if (raw['extra_content'] != null) bad('custom tool_call takes no "extra_content": only a function call carries a signature');
    return { id, name: custom['name'], arguments: custom['input'] };
  }
  if (!isObject(fn) || !isString(fn['name'])) bad('tool_call requires a "function" with a string "name"');
  const args = fn['arguments'];
  // Read back the opaque tool-call signature a client echoed verbatim off the
  // shared `extra_content` wire home (see `shared/tool-call-signature.ts`), so a
  // replayed tool call round-trips it to the signing provider's encoder.
  const signature = extractToolCallSignature(raw['extra_content']);
  // Keep the raw JSON-string arguments as-is; the provider encoder passes
  // string arguments through untouched, so the round-trip stays lossless.
  return {
    id,
    name: fn['name'],
    arguments: isString(args) ? args : JSON.stringify(args ?? {}),
    ...(signature !== undefined ? { signature } : {}),
  };
}

function parseTools(value: unknown): ReadonlyArray<ToolDef> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) bad('"tools" must be an array');
  if (value.length === 0) return undefined;
  return value.map(parseTool);
}

const MAX_ECHOED_STRING = 64;

/** A caller's value as an error may echo it: a scalar, bounded, or only its kind. */
function describeWireValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value.length > MAX_ECHOED_STRING ? `${value.slice(0, MAX_ECHOED_STRING)}…` : value);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return String(value);
  return Array.isArray(value) ? 'an array' : 'an object';
}

const FIELD_KINDS = {
  'a string': isString,
  'a boolean': (value: unknown): boolean => typeof value === 'boolean',
  'an object': isObject,
} as const;

/**
 * Refuses a setting's field that Chat Completions has no name for, or takes in
 * another form: it may ask for a capability, so it is never left out. One set
 * to null asks for nothing.
 */
function onlyFields(setting: Record<string, unknown>, known: Readonly<Record<string, keyof typeof FIELD_KINDS>>, path: string): void {
  for (const [key, value] of Object.entries(setting)) {
    if (value == null) continue;
    const kind = Object.hasOwn(known, key) ? known[key] : undefined;
    if (kind === undefined) bad(`"${path}.${key.slice(0, MAX_ECHOED_STRING)}" is not a field of the Chat Completions API`);
    if (!FIELD_KINDS[kind](value)) bad(`"${path}.${key}" must be ${kind} or null`);
  }
}

function parseTool(raw: unknown, index: number): ToolDef {
  if (!isObject(raw)) bad('each tool must be an object');
  const path = `tools[${index}]`;
  if (raw['type'] === 'custom') {
    const custom = raw['custom'];
    if (!isObject(custom) || !isString(custom['name'])) bad('tool.custom requires a string "name"');
    onlyFields(raw, { type: 'a string', custom: 'an object', cache_control: 'an object' }, path);
    onlyFields(custom, { name: 'a string', description: 'a string', format: 'an object' }, `${path}.custom`);
    const description = isString(custom['description']) ? custom['description'] : '';
    return {
      name: custom['name'],
      description,
      parameters: PASSTHROUGH_TOOL_PARAMETERS,
      jsonSchema: {
        type: 'object',
        properties: { input: { type: 'string', ...(description !== '' ? { description } : {}) } },
        required: ['input'],
        additionalProperties: false,
      },
      strictCompatible: false,
    };
  }
  if (raw['type'] !== 'function') {
    const field = `"tools[${index}].type"`;
    if (!('type' in raw)) bad(`${field} is missing; it must be "function" or "custom"`);
    bad(`${field} must be "function" or "custom", got ${describeWireValue(raw['type'])}`);
  }
  const fn = raw['function'];
  if (!isObject(fn) || !isString(fn['name'])) bad('tool.function requires a string "name"');
  onlyFields(raw, { type: 'a string', function: 'an object', cache_control: 'an object' }, path);
  onlyFields(fn, { name: 'a string', description: 'a string', parameters: 'an object', strict: 'a boolean', cache_control: 'an object' }, `${path}.function`);
  const description = isString(fn['description']) ? fn['description'] : '';
  const parameters = fn['parameters'];
  return {
    name: fn['name'],
    description,
    parameters: PASSTHROUGH_TOOL_PARAMETERS,
    ...(parameters === null ? { jsonSchema: null } : isObject(parameters) ? { jsonSchema: jsonObject(parameters, `$.tools[${index}].function.parameters`) } : {}),
    // Never force strict mode on a passthrough schema we didn't author.
    strictCompatible: false,
  };
}

function parseToolChoice(value: unknown): ToolChoice | undefined {
  if (value === undefined) return undefined;
  if (value === 'auto' || value === 'none' || value === 'required') return value;
  const type = isObject(value) ? value['type'] : undefined;
  if (isObject(value) && (type === 'function' || type === 'custom')) {
    const named = value[type];
    if (isObject(named) && isString(named['name'])) {
      onlyFields(value, { type: 'a string', [type]: 'an object' }, 'tool_choice');
      onlyFields(named, { name: 'a string' }, `tool_choice.${type}`);
      return { type: 'tool', name: named['name'] };
    }
  }
  return bad('"tool_choice" must be "auto" | "none" | "required" | a named function/custom tool choice');
}

function parseResponseFormat(value: unknown): ResponseFormat | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) bad('"response_format" must be an object');
  const type = value['type'];
  if (type === 'text' || type === 'json_object') onlyFields(value, { type: 'a string' }, 'response_format');
  if (type === 'text') return 'text';
  if (type === 'json_object') return 'json';
  if (type === 'json_schema') {
    const js = value['json_schema'];
    if (!isObject(js) || !isObject(js['schema'])) {
      bad('json_schema response_format requires a "json_schema" object with a "schema"');
    }
    onlyFields(value, { type: 'a string', json_schema: 'an object' }, 'response_format');
    onlyFields(js, { name: 'a string', description: 'a string', schema: 'an object', strict: 'a boolean' }, 'response_format.json_schema');
    return {
      jsonSchema: jsonObject(js['schema'], '$.response_format.json_schema.schema'),
      ...(isString(js['name']) ? { name: js['name'] } : {}),
      ...(isString(js['description']) ? { description: js['description'] } : {}),
      ...(js['strict'] === null || typeof js['strict'] === 'boolean' ? { strict: js['strict'] } : {}),
    };
  }
  return bad(`unsupported response_format type "${String(type)}"`);
}
