// Cohere's v2 Chat API (`POST /v2/chat`) as a provider dialect.
//
// Cohere's request is OpenAI Chat's shape with its own names: the same roles,
// `tool_calls` with string arguments, `tool_call_id`, `image_url` parts and
// function tools. So the request is analysed and encoded by the OpenAI Chat
// codec, then reshaped field by field; anything that codec emits without a
// Cohere carrier is refused rather than sent. The response and the stream are
// Cohere's own and are decoded here.
//
// Reasoning has two carriers on Cohere:
// - `thinking` content blocks, a reasoning model's thoughts: a reasoning
//   item's `content`.
// - `tool_plan`, the plan written before calling tools: a reasoning item's
//   `summary`. A caller's own reasoning summary is replayed as `tool_plan`
//   too, since that is the only summary carrier Cohere has.
// Both replay on the assistant turn they came from, and stay apart.
//
// Thinking is set by a token budget only: `reasoning.budgetTokens` is sent as
// `thinking.token_budget`, and effort `none` turns thinking off. A named
// effort level has no Cohere carrier and is refused.
// Cohere refuses a budget above `max_tokens`, so one above `maxOutputTokens`
// is refused before sending.
import {
  CanonicalStreamAccumulator,
  FidelityError,
  ProviderUsageAccumulator,
  createCanonicalIdGenerator,
  fidelityReport,
  mergeFidelityReports,
  normalizeProviderUsage,
  type CanonicalResponse,
  type CanonicalResponseRequest,
  type CanonicalStreamEvent,
  type FidelityIssue,
  type FidelityPolicy,
  type InputItem,
  type JsonObject,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type OutputItem,
  type ProviderEgressContext,
  type ProviderIngressContext,
  type ProviderProfile,
  type ProviderRequestAnalysis,
  type ReasoningItem,
  type Termination,
  type Usage,
} from '@tokedex/core/ir';
import { analyzeOpenAiChatRequest, encodeOpenAiChatRequest, type OpenAiChatHostConventions } from '../openai-chat/provider-canonical.js';
import { finite as number, object, string } from '../shared/wire.js';
import { responseStatus } from '../shared/termination.js';

export type CohereChatBody = Readonly<Record<string, unknown>>;

/** The response extension that carries Cohere's citations, verbatim. */
export const COHERE_CHAT_EXTENSION = 'cohere.chat';

const PROVIDER = 'cohere';

// The OpenAI Chat conventions Cohere's request matches: `max_tokens`, system
// instructions, and reasoning replayed as content chunks in order, which this
// codec turns into `thinking` blocks and `tool_plan`.
const CHAT_CONVENTIONS: OpenAiChatHostConventions = {
  maxTokensField: 'max_tokens',
  instructionsRole: 'system',
  reasoningReplayField: 'thinking-chunk',
  preserveEmptyAssistantContent: false,
};

// Marks the reasoning chunk that carries a tool plan through the OpenAI Chat
// encoder. A NUL never begins replayed reasoning text a model wrote.
const TOOL_PLAN_MARK = '\u0000tokedex.cohere.tool_plan\u0000';

const STOP_SEQUENCE_LIMIT = 5;

// The native Cohere fields a caller may set through providerOptions.other.cohere,
// each checked against Cohere's v2 Chat reference; every other native field is
// the codec's to write. safety_mode is further refused beside tools.
const NATIVE_OPTIONS: Readonly<Record<string, (value: unknown) => boolean>> = {
  safety_mode: (value) => value === 'CONTEXTUAL' || value === 'STRICT' || value === 'OFF',
  priority: (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 999,
};
const TOP_K_MAX = 500;

// ── Request ─────────────────────────────────────────────────────────────

// A reasoning item's summary becomes one chunk the encoder places in order on
// its assistant turn, marked so the reshaping lifts it out as `tool_plan`.
function withToolPlanChunks(items: readonly InputItem[]): readonly InputItem[] {
  return items.flatMap((item): InputItem[] => {
    if (item.type !== 'reasoning' || item.summary.length === 0) return [item];
    const plan: ReasoningItem = { ...item, content: [{ type: 'reasoning_text', text: `${TOOL_PLAN_MARK}${item.summary.map((part) => part.text).join('\n\n')}` }], summary: [] };
    return item.content.length > 0 ? [{ ...item, summary: [] }, plan] : [plan];
  });
}

// The request the OpenAI Chat codec sees: reasoning controls and `topK` are
// Cohere's own here, and tool plans ride as marked reasoning chunks. It sees no
// provider options, so no raw bag (other.openai included) reaches the body
// past Cohere's own checks; native Cohere options are placed by the reshape.
function chatShaped(request: CanonicalResponseRequest): CanonicalResponseRequest {
  const { reasoning: _reasoning, topK: _topK, providerOptions: _providerOptions, ...rest } = request;
  return {
    ...rest,
    input: Array.isArray(request.input) ? withToolPlanChunks(request.input as readonly InputItem[]) : request.input,
    ...(Array.isArray(request.instructions) ? { instructions: withToolPlanChunks(request.instructions as readonly InputItem[]) } : {}),
  };
}

function reasoningItems(request: CanonicalResponseRequest): readonly ReasoningItem[] {
  return [
    ...(Array.isArray(request.instructions) ? request.instructions as readonly InputItem[] : []),
    ...(Array.isArray(request.input) ? request.input as readonly InputItem[] : []),
  ].filter((item): item is ReasoningItem => item.type === 'reasoning');
}

function cohereIssues(request: CanonicalResponseRequest): FidelityIssue[] {
  const issues: FidelityIssue[] = [];
  // The tool plan's internal marker must never be read from a caller's text,
  // checked on each item's text joined as the Chat encoder joins it.
  if (reasoningItems(request).some((item) => item.content.map((part) => part.text).join('').startsWith(TOOL_PLAN_MARK) || item.summary.map((part) => part.text).join('\n\n').startsWith(TOOL_PLAN_MARK))) {
    issues.push({ path: '$.input', feature: 'reasoning text beginning with a reserved marker', fidelity: 'unsupported' });
  }
  // Only Cohere's own bag is read; every other provider's options are refused.
  for (const key of Object.keys(request.providerOptions ?? {})) {
    if (key !== 'other') issues.push({ path: `$.providerOptions.${key}`, feature: `${key} provider options on Cohere`, fidelity: 'unsupported' });
  }
  for (const key of Object.keys(request.providerOptions?.other ?? {})) {
    if (key !== PROVIDER) issues.push({ path: `$.providerOptions.other.${key}`, feature: `${key} provider options on Cohere`, fidelity: 'unsupported' });
  }
  const native = request.providerOptions?.other?.[PROVIDER];
  if (native !== undefined) {
    for (const [key, value] of Object.entries(native)) {
      const check = Object.hasOwn(NATIVE_OPTIONS, key) ? NATIVE_OPTIONS[key] : undefined;
      if (check === undefined) issues.push({ path: `$.providerOptions.other.${PROVIDER}.${key}`, feature: `native field ${key}`, fidelity: 'unsupported', reason: `Only ${Object.keys(NATIVE_OPTIONS).join(' and ')} may be set natively; the rest are written from canonical fields.` });
      else if (!check(value)) issues.push({ path: `$.providerOptions.other.${PROVIDER}.${key}`, feature: `native field ${key}`, fidelity: 'unsupported', reason: 'The value is not one Cohere documents.' });
      else if (key === 'safety_mode' && (request.tools?.length ?? 0) > 0) issues.push({ path: `$.providerOptions.other.${PROVIDER}.${key}`, relatedPaths: ['$.tools'], feature: 'safety mode beside tools', fidelity: 'unsupported', reason: 'Cohere does not take safety_mode together with tools.' });
    }
  }
  const reasoning = request.reasoning;
  if (reasoning != null) {
    const budget = reasoning.budgetTokens;
    if (budget != null && (!Number.isInteger(budget) || budget <= 0)) issues.push({ path: '$.reasoning.budgetTokens', feature: 'thinking token budget', fidelity: 'unsupported', reason: 'Cohere takes a positive integer thinking budget.' });
    const maxOutputTokens = request.maxOutputTokens;
    if (Number.isInteger(budget) && budget! > 0 && Number.isInteger(maxOutputTokens) && maxOutputTokens! > 0 && budget! > maxOutputTokens!) {
      issues.push({ path: '$.reasoning.budgetTokens', relatedPaths: ['$.maxOutputTokens'], feature: 'thinking budget above the output limit', fidelity: 'unsupported', reason: 'Cohere refuses a thinking budget above max_tokens; set reasoning.budgetTokens at or below maxOutputTokens.' });
    }
    const effort = reasoning.effort;
    if (effort != null && effort !== 'none' && budget == null) issues.push({
      code: 'provider.fidelity.cohere.reasoning_effort',
      path: '$.reasoning.effort',
      feature: 'reasoning effort level',
      fidelity: 'unsupported',
      reason: 'Cohere sets thinking by a token budget only, so a reasoning effort level is refused under every fidelity policy: set reasoning.budgetTokens, or effort "none" to turn thinking off.',
    });
    if (effort === 'none' && budget != null) issues.push({ path: '$.reasoning.budgetTokens', relatedPaths: ['$.reasoning.effort'], feature: 'thinking budget with thinking off', fidelity: 'unsupported' });
    if (effort != null && effort !== 'none' && budget != null) issues.push({ path: '$.reasoning.effort', relatedPaths: ['$.reasoning.budgetTokens'], feature: 'reasoning effort beside a token budget', fidelity: 'unsupported', reason: 'Cohere takes the budget alone; send one or the other.' });
    if (reasoning.mode != null && !(reasoning.mode === 'manual' && budget != null)) issues.push({ path: '$.reasoning.mode', feature: 'reasoning mode', fidelity: 'unsupported', reason: 'Cohere has no reasoning mode; a manual budget is sent as thinking.token_budget.' });
    for (const field of ['summary', 'context', 'display', 'includeThoughts'] as const) {
      if (reasoning[field] != null) issues.push({ path: `$.reasoning.${field}`, feature: `reasoning ${field}`, fidelity: 'unsupported' });
    }
  }
  if (request.topK != null && (!Number.isInteger(request.topK) || request.topK < 0 || request.topK > TOP_K_MAX)) issues.push({ path: '$.topK', feature: 'top-k sampling', fidelity: 'unsupported', reason: `Cohere's k is an integer from 0 to ${TOP_K_MAX}.` });
  if (Array.isArray(request.stop) && request.stop.length > STOP_SEQUENCE_LIMIT) issues.push({ path: '$.stop', feature: 'more than five stop sequences', fidelity: 'unsupported' });
  if (typeof request.toolChoice === 'object' && request.toolChoice !== null) issues.push({ path: '$.toolChoice', feature: 'named tool choice', fidelity: 'unsupported', reason: 'Cohere takes tool_choice REQUIRED or NONE only.' });
  if (request.text?.format != null && request.text.format.type !== 'text' && (request.tools?.length ?? 0) > 0) issues.push({ path: '$.text.format', relatedPaths: ['$.tools'], feature: 'structured output beside tools', fidelity: 'unsupported', reason: 'Cohere refuses response_format together with tools.' });
  if (request.logprobs != null) issues.push({ path: '$.logprobs', feature: 'token logprobs', fidelity: 'unsupported', reason: 'Cohere\'s logprobs are per token id, with no token text to map to canonical logprobs.' });
  if (request.parallelToolCalls === false) issues.push({ path: '$.parallelToolCalls', feature: 'serial tool calls', fidelity: 'unsupported' });
  if (request.candidateCount != null && request.candidateCount !== 1) issues.push({ path: '$.candidateCount', feature: 'several candidates', fidelity: 'unsupported' });
  if (request.logitBias != null) issues.push({ path: '$.logitBias', feature: 'logit bias', fidelity: 'unsupported' });
  if (request.user != null) issues.push({ path: '$.user', feature: 'end-user id', fidelity: 'unsupported' });
  if (request.streamOptions?.includeUsage === false) issues.push({ path: '$.streamOptions.includeUsage', feature: 'usage left out of the stream', fidelity: 'unsupported', reason: 'Cohere always ends a stream with its usage.' });
  return issues;
}

export function analyzeCohereRequest(
  request: CanonicalResponseRequest,
  profile: ProviderProfile = COHERE_PROFILE,
  policy: FidelityPolicy = 'strict',
): ProviderRequestAnalysis {
  const chat = analyzeOpenAiChatRequest(chatShaped(request), profile, policy, CHAT_CONVENTIONS);
  const issues = cohereIssues(request);
  // The reshaping refuses what the Chat codec emits with no Cohere carrier,
  // once nothing named above is refused already.
  if (chat.fidelity !== 'unsupported' && issues.length === 0) {
    try {
      reshape(request, encodeOpenAiChatRequest(chatShaped(request), chatContext(profile, policy), CHAT_CONVENTIONS), profile);
    } catch (error) {
      if (error instanceof FidelityError) issues.push(...error.issues); else throw error;
    }
  }
  return { ...mergeFidelityReports(chat, fidelityReport(issues, policy)), features: chat.features };
}

function chatContext(profile: ProviderProfile, policy: FidelityPolicy): ProviderEgressContext {
  return { profile, fidelity: { policy } } as unknown as ProviderEgressContext;
}

export function encodeCohereRequest(request: CanonicalResponseRequest, context: ProviderEgressContext): CohereChatBody {
  const profile = context.profile;
  const report = analyzeCohereRequest(request, profile, context.fidelity.policy);
  if (report.fidelity === 'unsupported') throw new FidelityError(report.issues);
  return reshape(request, encodeOpenAiChatRequest(chatShaped(request), context, CHAT_CONVENTIONS), profile);
}

// Each Chat body field Cohere takes, under its Cohere name or reshaped below.
const RENAMED: Readonly<Record<string, string>> = { top_p: 'p', stop: 'stop_sequences' };
const KEPT = new Set(['model', 'temperature', 'max_tokens', 'seed', 'frequency_penalty', 'presence_penalty', 'stream']);
// Cohere ends every stream with its usage, so the Chat stream option has nothing to set.
const DROPPED = new Set(['stream_options']);
// Cohere's own defaults: one candidate, and parallel tool calls allowed.
const DEFAULTS: Readonly<Record<string, unknown>> = { n: 1, parallel_tool_calls: true };

function refusal(path: string, feature: string, reason?: string): FidelityError {
  return new FidelityError([{ path, feature, fidelity: 'unsupported', ...(reason !== undefined ? { reason } : {}) }]);
}

function reshape(request: CanonicalResponseRequest, chat: Record<string, unknown>, profile: ProviderProfile): CohereChatBody {
  const native = request.providerOptions?.other?.[profile.provider ?? PROVIDER] ?? {};
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(chat)) {
    // Native options are checked above and placed last, never over a canonical field.
    if (Object.hasOwn(native, key) && Object.hasOwn(NATIVE_OPTIONS, key)) continue;
    if (KEPT.has(key)) { body[key] = value; continue; }
    if (DROPPED.has(key)) continue;
    if (Object.hasOwn(DEFAULTS, key) && DEFAULTS[key] === value) continue;
    const renamed = RENAMED[key];
    if (renamed !== undefined) { body[renamed] = key === 'stop' && typeof value === 'string' ? [value] : value; continue; }
    switch (key) {
      case 'messages': body['messages'] = (value as readonly Record<string, unknown>[]).map((message, index) => cohereMessage(message, `$.messages[${index}]`)); continue;
      case 'tools': Object.assign(body, cohereTools(value as readonly Record<string, unknown>[])); continue;
      case 'tool_choice': {
        if (value === 'required') body['tool_choice'] = 'REQUIRED';
        else if (value === 'none') body['tool_choice'] = 'NONE';
        else if (value !== 'auto') throw refusal('$.toolChoice', 'named tool choice', 'Cohere takes tool_choice REQUIRED or NONE only.');
        continue;
      }
      case 'response_format': body['response_format'] = cohereResponseFormat(value as Record<string, unknown>); continue;
      default: throw refusal('$', `request field ${key}`, 'Cohere\'s Chat API has no carrier for it.');
    }
  }
  if (request.topK != null) body['k'] = request.topK;
  for (const [key, value] of Object.entries(native)) {
    if (!Object.hasOwn(NATIVE_OPTIONS, key)) throw refusal(`$.providerOptions.other.${PROVIDER}.${key}`, `native field ${key}`);
    body[key] = value;
  }
  const reasoning = request.reasoning;
  if (reasoning?.budgetTokens != null) body['thinking'] = { type: 'enabled', token_budget: reasoning.budgetTokens };
  else if (reasoning?.effort === 'none') body['thinking'] = { type: 'disabled' };
  return body;
}

function cohereTools(tools: readonly Record<string, unknown>[]): Record<string, unknown> {
  const strict = new Set<boolean>();
  const encoded = tools.map((tool, index) => {
    const fn = object(tool['function'], `$.tools[${index}]`);
    if (tool['type'] !== 'function') throw refusal(`$.tools[${index}]`, `${String(tool['type'])} tool`, 'Cohere takes function tools only.');
    const { strict: toolStrict, ...rest } = fn;
    strict.add(toolStrict === true);
    if (rest['parameters'] === undefined) rest['parameters'] = { type: 'object', properties: {} };
    return { type: 'function', function: rest };
  });
  // Cohere's strict mode is one flag for every tool in the call.
  if (strict.size > 1) throw refusal('$.tools', 'strict and non-strict tools together', 'Cohere\'s strict_tools applies to every tool in the request.');
  return { tools: encoded, ...(strict.has(true) ? { strict_tools: true } : {}) };
}

function cohereResponseFormat(format: Record<string, unknown>): Record<string, unknown> {
  if (format['type'] === 'text' || format['type'] === 'json_object') return { type: format['type'] };
  if (format['type'] === 'json_schema') {
    const schema = object(format['json_schema'], '$.text.format');
    return { type: 'json_object', json_schema: schema['schema'] };
  }
  throw refusal('$.text.format', `${String(format['type'])} response format`);
}

function textBlocks(content: unknown, path: string, allowImages: boolean): unknown {
  if (typeof content === 'string' || content === null) return content;
  if (!Array.isArray(content)) throw refusal(path, 'message content');
  return content.map((part: Record<string, unknown>, index) => {
    if (part['type'] === 'text') return { type: 'text', text: part['text'] };
    if (allowImages && part['type'] === 'image_url') {
      const image = object(part['image_url'], `${path}[${index}].image_url`);
      return { type: 'image_url', image_url: { url: image['url'], ...(image['detail'] !== undefined ? { detail: image['detail'] } : {}) } };
    }
    throw refusal(`${path}[${index}]`, `${String(part['type'])} content`, allowImages ? 'Cohere takes text and images in a user turn.' : 'Cohere takes text only here.');
  });
}

function cohereMessage(message: Record<string, unknown>, path: string): Record<string, unknown> {
  if (message['name'] !== undefined) throw refusal(`${path}.name`, 'message name');
  switch (message['role']) {
    case 'system': return { role: 'system', content: textBlocks(message['content'], `${path}.content`, false) };
    case 'user': return { role: 'user', content: textBlocks(message['content'], `${path}.content`, true) };
    // A result goes as text blocks: Cohere reads a bare string as a JSON object.
    case 'tool': {
      const content = textBlocks(message['content'], `${path}.content`, false);
      return { role: 'tool', tool_call_id: message['tool_call_id'], content: typeof content === 'string' ? [{ type: 'text', text: content }] : content };
    }
    case 'assistant': return cohereAssistant(message, path);
    default: throw refusal(`${path}.role`, `${String(message['role'])} role`);
  }
}

function cohereAssistant(message: Record<string, unknown>, path: string): Record<string, unknown> {
  if (message['refusal'] !== undefined) throw refusal(`${path}.refusal`, 'assistant refusal');
  const content: unknown[] = [];
  let plan: string | undefined;
  const raw = message['content'];
  if (typeof raw === 'string') content.push({ type: 'text', text: raw });
  else if (Array.isArray(raw)) {
    for (const chunk of raw as readonly Record<string, unknown>[]) {
      if (chunk['type'] === 'text') { content.push({ type: 'text', text: chunk['text'] }); continue; }
      const text = (chunk['thinking'] as readonly { readonly text: string }[]).map((part) => part.text).join('');
      if (text.startsWith(TOOL_PLAN_MARK)) plan = `${plan === undefined ? '' : `${plan}\n\n`}${text.slice(TOOL_PLAN_MARK.length)}`;
      else content.push({ type: 'thinking', thinking: text });
    }
  }
  const calls = Array.isArray(message['tool_calls']) ? (message['tool_calls'] as readonly Record<string, unknown>[]) : [];
  const toolCalls = calls.map((call, index) => {
    if (call['extra_content'] !== undefined) throw refusal(`${path}.tool_calls[${index}]`, 'tool call replay state', 'Cohere\'s tool calls carry no provider replay state.');
    return { id: call['id'], type: 'function', function: call['function'] };
  });
  return {
    role: 'assistant',
    ...(content.length > 0 ? { content } : {}),
    ...(plan !== undefined ? { tool_plan: plan } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };
}

// ── Response ────────────────────────────────────────────────────────────

const FINISH_REASONS: Readonly<Record<string, Termination['reason']>> = {
  COMPLETE: 'stop',
  STOP_SEQUENCE: 'stop',
  MAX_TOKENS: 'length',
  TOOL_CALL: 'tool_calls',
  ERROR: 'error',
  TIMEOUT: 'error',
};

function termination(native: unknown): Termination {
  if (typeof native !== 'string') throw new TypeError('$.finish_reason: expected a string');
  return { reason: FINISH_REASONS[native] ?? 'unknown', nativeReason: native };
}

type RawUsage = { inputTokens?: number | undefined; outputTokens?: number | undefined; cachedTokens?: number | undefined };

// Cohere reports the tokens the model read and wrote under `tokens`, and what
// it billed under `billed_units`; the canonical counts are the former.
function rawUsage(value: unknown, path: string): RawUsage | undefined {
  if (value === undefined || value === null) return undefined;
  const usage = object(value, path);
  const tokens = usage['tokens'] === undefined || usage['tokens'] === null ? {} : object(usage['tokens'], `${path}.tokens`);
  const count = (raw: unknown, at: string): number | undefined => {
    const n = number(raw);
    if (n === undefined) return undefined;
    if (!Number.isInteger(n) || n < 0) throw new TypeError(`${at}: expected a non-negative integer`);
    return n;
  };
  return {
    inputTokens: count(tokens['input_tokens'], `${path}.tokens.input_tokens`),
    outputTokens: count(tokens['output_tokens'], `${path}.tokens.output_tokens`),
    cachedTokens: count(usage['cached_tokens'], `${path}.cached_tokens`),
  };
}

function usage(value: unknown, profile: ProviderProfile, path: string): Usage | undefined {
  const raw = rawUsage(value, path);
  if (raw?.inputTokens === undefined || raw.outputTokens === undefined) return undefined;
  return normalizeProviderUsage(raw, profile);
}

function citationsExtension(citations: readonly unknown[]): Readonly<Record<string, JsonObject>> | undefined {
  return citations.length === 0 ? undefined : { [COHERE_CHAT_EXTENSION]: { citations: citations as JsonObject[] } };
}

function contentBlocks(raw: unknown, path: string): readonly ({ type: 'text'; text: string } | { type: 'thinking'; text: string })[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'string') return raw === '' ? [] : [{ type: 'text', text: raw }];
  if (!Array.isArray(raw)) throw new TypeError(`${path}: expected a content block list`);
  return raw.map((entry, index) => {
    const block = object(entry, `${path}[${index}]`);
    if (block['type'] === 'text') return { type: 'text' as const, text: string(block['text'], `${path}[${index}].text`) };
    if (block['type'] === 'thinking') return { type: 'thinking' as const, text: string(block['thinking'], `${path}[${index}].thinking`) };
    throw new TypeError(`${path}[${index}].type: unsupported Cohere content block ${JSON.stringify(block['type'])}`);
  });
}

export function decodeCohereResponse(raw: unknown, context: ProviderIngressContext): ModelInvocationResult {
  const response = object(raw, '$');
  const providerResponseId = string(response['id'], '$.id');
  const message = object(response['message'], '$.message');
  if (message['role'] !== undefined && message['role'] !== 'assistant') throw new TypeError('$.message.role: expected "assistant"');
  const ids = createCanonicalIdGenerator();
  const assistantMessageId = ids.next('message');
  const output: OutputItem[] = [];
  // Consecutive blocks of one kind are one item, as the stream reads them.
  const runs: { type: 'text' | 'thinking'; text: string }[] = [];
  for (const block of contentBlocks(message['content'], '$.message.content')) {
    if (block.text === '') continue;
    const last = runs.at(-1);
    if (last?.type === block.type) last.text += block.text;
    else runs.push({ ...block });
  }
  for (const run of runs) {
    output.push(run.type === 'text'
      ? { type: 'message', id: ids.next('message'), idSource: 'router', assistantMessageId, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: run.text, annotations: [] }] }
      : { type: 'reasoning', id: ids.next('reasoning'), idSource: 'router', assistantMessageId, status: 'completed', content: [{ type: 'reasoning_text', text: run.text }], summary: [] });
  }
  const plan = message['tool_plan'];
  if (plan !== undefined && plan !== null && string(plan, '$.message.tool_plan') !== '') {
    output.push({ type: 'reasoning', id: ids.next('reasoning'), idSource: 'router', assistantMessageId, status: 'completed', content: [], summary: [{ type: 'summary_text', text: plan as string }] });
  }
  const calls = message['tool_calls'];
  if (calls !== undefined && calls !== null) {
    if (!Array.isArray(calls)) throw new TypeError('$.message.tool_calls: expected a list');
    const seen = new Set<string>();
    calls.forEach((rawCall, index) => {
      const at = `$.message.tool_calls[${index}]`;
      const call = object(rawCall, at);
      if (call['type'] !== undefined && call['type'] !== 'function') throw new TypeError(`${at}.type: expected "function"`);
      const callId = string(call['id'], `${at}.id`);
      if (seen.has(callId)) throw new TypeError(`${at}.id repeats a tool call id`);
      seen.add(callId);
      const fn = object(call['function'], `${at}.function`);
      output.push({
        type: 'function_call', id: ids.next('call'), idSource: 'router', assistantMessageId, status: 'completed',
        callId, callIdSource: 'provider', name: string(fn['name'], `${at}.function.name`),
        arguments: fn['arguments'] === undefined || fn['arguments'] === null ? '' : string(fn['arguments'], `${at}.function.arguments`),
      });
    });
  }
  const citations = message['citations'];
  if (citations !== undefined && citations !== null && !Array.isArray(citations)) throw new TypeError('$.message.citations: expected a list');
  const extensions = citationsExtension(Array.isArray(citations) ? citations : []);
  const term = termination(response['finish_reason']);
  const decodedUsage = usage(response['usage'], context.profile, '$.usage');
  const canonical: CanonicalResponse = {
    ...(extensions !== undefined ? { extensions } : {}),
    id: context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }, providerResponseId),
    providerResponseId, object: 'response', provider: context.profile.provider,
    model: context.requestModel ?? '', createdAt: Math.floor(Date.now() / 1000),
    status: responseStatus(term), output, ...(decodedUsage !== undefined ? { usage: decodedUsage } : {}), termination: term,
  };
  return { responses: [canonical], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
}

// ── Stream ──────────────────────────────────────────────────────────────

export interface CohereStreamDecoder {
  /** Decodes one SSE event's JSON payload; Cohere repeats the event name in its `type`. */
  decode(raw: unknown): readonly ModelStreamEvent[];
  finish(): readonly ModelStreamEvent[];
}

type ActivePart =
  | { readonly kind: 'text' | 'thinking'; readonly index: number; readonly outputIndex: number; item: OutputItem; text: string }
  | { readonly kind: 'plan'; readonly outputIndex: number; item: OutputReasoning; text: string };

type OutputReasoning = Extract<OutputItem, { type: 'reasoning' }>;

type ToolState = { readonly outputIndex: number; item: Extract<OutputItem, { type: 'function_call' }>; ended: boolean };

function delta(event: Record<string, unknown>, path: string): Record<string, unknown> {
  const value = event['delta'];
  return value === undefined || value === null ? {} : object(value, `${path}.delta`);
}

function deltaMessage(event: Record<string, unknown>, path: string): Record<string, unknown> {
  const message = delta(event, path)['message'];
  return message === undefined || message === null ? {} : object(message, `${path}.delta.message`);
}

function eventIndex(event: Record<string, unknown>, path: string): number {
  const index = number(event['index']);
  if (index === undefined || !Number.isInteger(index) || index < 0) throw new TypeError(`${path}.index: expected a non-negative integer`);
  return index;
}

export function createCohereStreamDecoder(context: ProviderIngressContext): CohereStreamDecoder {
  const accumulator = new CanonicalStreamAccumulator();
  const usageAccumulator = new ProviderUsageAccumulator(context.profile);
  const assistantMessageId = createCanonicalIdGenerator().next('message');
  const citations: unknown[] = [];
  const tools = new Map<number, ToolState>();
  const callIds = new Set<string>();
  let providerResponseId: string | undefined;
  let responseId = '';
  let sequence = 0;
  let nextOutputIndex = 0;
  let active: ActivePart | undefined;
  let term: Termination | undefined;
  let finalUsage: Usage | undefined;
  let streamError: string | undefined;
  const createdAt = Math.floor(Date.now() / 1000);
  const model = context.requestModel ?? '';

  const wrap = (event: CanonicalStreamEvent): ModelStreamEvent => {
    accumulator.apply(event);
    return { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event };
  };
  const base = () => ({ sequenceNumber: sequence++, responseId });
  const started = (path: string): void => { if (providerResponseId === undefined) throw new TypeError(`${path}: event before message-start`); };

  const closeActive = (out: ModelStreamEvent[]): void => {
    const part = active;
    if (part === undefined) return;
    active = undefined;
    if (part.kind === 'plan') {
      const summary = { type: 'summary_text' as const, text: part.text };
      out.push(wrap({ type: 'response.reasoning_summary_text.done', ...base(), itemId: part.item.id, outputIndex: part.outputIndex, contentIndex: 0, summaryIndex: 0, text: part.text }));
      out.push(wrap({ type: 'response.reasoning_summary_part.done', ...base(), itemId: part.item.id, outputIndex: part.outputIndex, summaryIndex: 0, part: summary }));
      out.push(wrap({ type: 'response.output_item.done', ...base(), outputIndex: part.outputIndex, item: { ...part.item, status: 'completed', summary: [summary] } }));
      return;
    }
    const contentPart = part.kind === 'text' ? { type: 'output_text' as const, text: part.text, annotations: [] } : { type: 'reasoning_text' as const, text: part.text };
    out.push(wrap({ type: part.kind === 'text' ? 'response.output_text.done' : 'response.reasoning_text.done', ...base(), itemId: part.item.id, outputIndex: part.outputIndex, contentIndex: 0, text: part.text }));
    out.push(wrap({ type: 'response.content_part.done', ...base(), itemId: part.item.id, outputIndex: part.outputIndex, contentIndex: 0, part: contentPart }));
    const done = part.item.type === 'reasoning'
      ? { ...part.item, status: 'completed' as const, content: [contentPart as { type: 'reasoning_text'; text: string }] }
      : { ...part.item, status: 'completed' as const, content: [contentPart] } as OutputItem;
    out.push(wrap({ type: 'response.output_item.done', ...base(), outputIndex: part.outputIndex, item: done }));
  };

  const openPart = (kind: 'text' | 'thinking', index: number, out: ModelStreamEvent[]): void => {
    closeActive(out);
    const id = createCanonicalIdGenerator().next(kind === 'text' ? 'message' : 'reasoning');
    const outputIndex = nextOutputIndex++;
    const contentPart = kind === 'text' ? { type: 'output_text' as const, text: '', annotations: [] } : { type: 'reasoning_text' as const, text: '' };
    const item: OutputItem = kind === 'text'
      ? { type: 'message', id, idSource: 'router', assistantMessageId, status: 'in_progress', role: 'assistant', content: [contentPart] }
      : { type: 'reasoning', id, idSource: 'router', assistantMessageId, status: 'in_progress', content: [contentPart as { type: 'reasoning_text'; text: string }], summary: [] };
    active = { kind, index, outputIndex, item, text: '' };
    out.push(wrap({ type: 'response.output_item.added', ...base(), outputIndex, item }));
    out.push(wrap({ type: 'response.content_part.added', ...base(), itemId: id, outputIndex, contentIndex: 0, part: contentPart }));
  };

  const appendPart = (kind: 'text' | 'thinking', index: number, text: string, out: ModelStreamEvent[]): void => {
    if (active === undefined || active.kind !== kind || active.index !== index) openPart(kind, index, out);
    const part = active as Extract<ActivePart, { kind: 'text' | 'thinking' }>;
    part.text += text;
    out.push(wrap({ type: kind === 'text' ? 'response.output_text.delta' : 'response.reasoning_text.delta', ...base(), itemId: part.item.id, outputIndex: part.outputIndex, contentIndex: 0, delta: text }));
  };

  const appendPlan = (text: string, out: ModelStreamEvent[]): void => {
    if (active?.kind !== 'plan') {
      closeActive(out);
      const outputIndex = nextOutputIndex++;
      const item: OutputReasoning = { type: 'reasoning', id: createCanonicalIdGenerator().next('reasoning'), idSource: 'router', assistantMessageId, status: 'in_progress', content: [], summary: [] };
      active = { kind: 'plan', outputIndex, item, text: '' };
      out.push(wrap({ type: 'response.output_item.added', ...base(), outputIndex, item }));
      out.push(wrap({ type: 'response.reasoning_summary_part.added', ...base(), itemId: item.id, outputIndex, summaryIndex: 0, part: { type: 'summary_text', text: '' } }));
    }
    const part = active as Extract<ActivePart, { kind: 'plan' }>;
    part.text += text;
    out.push(wrap({ type: 'response.reasoning_summary_text.delta', ...base(), itemId: part.item.id, outputIndex: part.outputIndex, contentIndex: 0, summaryIndex: 0, delta: text }));
  };

  return {
    decode(raw) {
      const event = object(raw, '$');
      const type = string(event['type'], '$.type');
      const out: ModelStreamEvent[] = [];
      if (term !== undefined) throw new TypeError(`$.type: ${type} after message-end`);
      switch (type) {
        case 'message-start': {
          if (providerResponseId !== undefined) throw new TypeError('$.type: a second message-start');
          providerResponseId = string(event['id'], '$.id');
          responseId = context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }, providerResponseId);
          out.push(wrap({ type: 'response.created', ...base(), response: { id: responseId, providerResponseId, object: 'response', provider: context.profile.provider, model, createdAt, status: 'in_progress', output: [] } }));
          return out;
        }
        case 'content-start': {
          started('$');
          const content = object(deltaMessage(event, '$')['content'], '$.delta.message.content');
          const kind = content['type'] === 'thinking' ? 'thinking' : content['type'] === 'text' || content['type'] === undefined ? 'text' : undefined;
          if (kind === undefined) throw new TypeError(`$.delta.message.content.type: unsupported Cohere content ${JSON.stringify(content['type'])}`);
          openPart(kind, eventIndex(event, '$'), out);
          const initial = kind === 'text' ? content['text'] : content['thinking'];
          if (typeof initial === 'string' && initial !== '') appendPart(kind, eventIndex(event, '$'), initial, out);
          return out;
        }
        case 'content-delta': {
          started('$');
          const content = object(deltaMessage(event, '$')['content'], '$.delta.message.content');
          const index = eventIndex(event, '$');
          if (typeof content['thinking'] === 'string' && content['thinking'] !== '') appendPart('thinking', index, content['thinking'], out);
          if (typeof content['text'] === 'string' && content['text'] !== '') appendPart('text', index, content['text'], out);
          return out;
        }
        case 'content-end': {
          started('$');
          if (active !== undefined && active.kind !== 'plan' && active.index === eventIndex(event, '$')) closeActive(out);
          return out;
        }
        case 'tool-plan-delta': {
          started('$');
          const plan = deltaMessage(event, '$')['tool_plan'];
          if (typeof plan === 'string' && plan !== '') appendPlan(plan, out);
          return out;
        }
        case 'tool-call-start': {
          started('$');
          closeActive(out);
          const index = eventIndex(event, '$');
          if (tools.has(index)) throw new TypeError(`$.index: tool call ${index} started twice`);
          const call = object(deltaMessage(event, '$')['tool_calls'], '$.delta.message.tool_calls');
          if (call['type'] !== undefined && call['type'] !== 'function') throw new TypeError('$.delta.message.tool_calls.type: expected "function"');
          const fn = object(call['function'], '$.delta.message.tool_calls.function');
          const args = fn['arguments'] === undefined || fn['arguments'] === null ? '' : string(fn['arguments'], '$.delta.message.tool_calls.function.arguments');
          // Calls are correlated by their provider id, so a repeat is refused before it is emitted.
          const callId = string(call['id'], '$.delta.message.tool_calls.id');
          if (callIds.has(callId)) throw new TypeError('$.delta.message.tool_calls.id repeats a tool call id');
          callIds.add(callId);
          const item: Extract<OutputItem, { type: 'function_call' }> = {
            type: 'function_call', id: createCanonicalIdGenerator().next('call'), idSource: 'router', assistantMessageId, status: 'in_progress',
            callId, callIdSource: 'provider', name: string(fn['name'], '$.delta.message.tool_calls.function.name'), arguments: '',
          };
          const tool: ToolState = { outputIndex: nextOutputIndex++, item, ended: false };
          tools.set(index, tool);
          out.push(wrap({ type: 'response.output_item.added', ...base(), outputIndex: tool.outputIndex, item }));
          if (args !== '') {
            tool.item = { ...tool.item, arguments: args };
            out.push(wrap({ type: 'response.function_call_arguments.delta', ...base(), itemId: item.id, outputIndex: tool.outputIndex, delta: args }));
          }
          return out;
        }
        case 'tool-call-delta': {
          started('$');
          const tool = tools.get(eventIndex(event, '$'));
          if (tool === undefined || tool.ended) throw new TypeError('$.index: tool-call-delta for no open tool call');
          const fn = object(object(deltaMessage(event, '$')['tool_calls'], '$.delta.message.tool_calls')['function'], '$.delta.message.tool_calls.function');
          const args = fn['arguments'] === undefined || fn['arguments'] === null ? '' : string(fn['arguments'], '$.delta.message.tool_calls.function.arguments');
          if (args !== '') {
            tool.item = { ...tool.item, arguments: tool.item.arguments + args };
            out.push(wrap({ type: 'response.function_call_arguments.delta', ...base(), itemId: tool.item.id, outputIndex: tool.outputIndex, delta: args }));
          }
          return out;
        }
        case 'tool-call-end': {
          started('$');
          const tool = tools.get(eventIndex(event, '$'));
          if (tool === undefined || tool.ended) throw new TypeError('$.index: tool-call-end for no open tool call');
          tool.ended = true;
          out.push(wrap({ type: 'response.function_call_arguments.done', ...base(), itemId: tool.item.id, outputIndex: tool.outputIndex, name: tool.item.name, value: tool.item.arguments }));
          out.push(wrap({ type: 'response.output_item.done', ...base(), outputIndex: tool.outputIndex, item: { ...tool.item, status: 'completed' } }));
          return out;
        }
        case 'citation-start': {
          started('$');
          const citation = deltaMessage(event, '$')['citations'];
          if (citation !== undefined && citation !== null) citations.push(object(citation, '$.delta.message.citations'));
          return out;
        }
        case 'citation-end':
        case 'debug':
          return out;
        case 'message-end': {
          started('$');
          const end = delta(event, '$');
          if (typeof end['error'] === 'string' && end['error'] !== '') streamError = end['error'];
          // A reported error ends the response as failed, whatever finish reason rides beside it.
          if (streamError !== undefined) term = { reason: 'error', ...(typeof end['finish_reason'] === 'string' ? { nativeReason: end['finish_reason'] } : {}) };
          else term = termination(end['finish_reason']);
          const snapshot = rawUsage(end['usage'], '$.delta.usage');
          if (snapshot?.inputTokens !== undefined && snapshot.outputTokens !== undefined) finalUsage = usageAccumulator.apply(snapshot);
          return out;
        }
        default:
          throw new TypeError(`$.type: unsupported Cohere stream event ${JSON.stringify(type)}`);
      }
    },
    finish() {
      if (providerResponseId === undefined) throw new TypeError('Cohere stream ended before message-start');
      if (term === undefined) throw new TypeError('Cohere stream ended before message-end');
      const out: ModelStreamEvent[] = [];
      closeActive(out);
      for (const tool of [...tools.values()].sort((a, b) => a.outputIndex - b.outputIndex)) {
        if (tool.ended) continue;
        throw new TypeError(`Cohere stream ended with tool call ${tool.item.callId} still open`);
      }
      const extensions = citationsExtension(citations);
      const response: CanonicalResponse = {
        ...(extensions !== undefined ? { extensions } : {}),
        id: responseId, providerResponseId, object: 'response', provider: context.profile.provider,
        model, createdAt, completedAt: Math.floor(Date.now() / 1000), status: responseStatus(term), output: accumulator.current()?.output ?? [],
        ...(finalUsage !== undefined ? { usage: finalUsage } : {}), termination: term,
        ...(streamError !== undefined ? { error: { code: 'provider_error', message: streamError } } : {}),
      };
      const status = response.status;
      out.push(wrap({ type: status === 'failed' ? 'response.failed' : status === 'incomplete' ? 'response.incomplete' : 'response.completed', ...base(), response }));
      return out;
    },
  };
}

export const COHERE_PROFILE: ProviderProfile = {
  id: 'cohere-chat-default', provider: PROVIDER, dialect: 'cohere.chat',
  capabilities: { text: 'native', multimodal: 'native', reasoning: 'lossless_transform', function_tools: 'native', structured_output: 'native', streaming: 'native' },
  usage: { inputTokens: 'cache_inclusive', outputTokens: 'infer_from_total', streaming: 'cumulative' },
  functionInputSchema: { presence: 'optional', nullability: 'non_null', topLevel: 'general_json_schema' },
  degradations: [],
};
