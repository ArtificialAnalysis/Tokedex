import * as z from 'zod';
import type {
  AssistantMessage,
  ChatRequest,
  ContentPart,
  Decoded,
  Message,
  ReasoningConfig,
  ToolCall,
  ToolChoice,
  ToolDef,
} from '@tokedex/core';
import { canonicalJson, type JsonObject, type PromptCacheBreakpoint } from '@tokedex/core/ir';
import { parseWireRequestEnvelope, WireParseError } from '../shared/errors.js';
import { normalizeToolCallSignature } from '../shared/tool-call-signature.js';

// Server direction (3): Anthropic Messages wire request → IR ChatRequest (+ the
// provider_params collection lane). Moved verbatim from the gateway's
// `ingress/anthropic.ts`; the only behavioral change is the thrown error type —
// `WireParseError` (codecs-owned) instead of the gateway's `GatewayError`,
// which the gateway re-maps at the edge with the SAME message string.
//
// The INVERSE of the codec's `toNative`: it turns Anthropic-shaped request
// bodies into the canonical engine IR. Anthropic differs from OpenAI in
// load-bearing ways:
//   • `system` is top-level, not a message (string OR text-block array).
//   • `messages` only carry user/assistant turns; tool results live as
//     `tool_result` content blocks INSIDE a user turn → engine tool messages.
//   • assistant text + tool_use + thinking are content blocks, not fields.
//   • Anthropic-only top-level knobs (`top_k`, `cache_control`, `container`)
//     have no portable engine home → the provider_params lane (merged
//     gateway-side). A block-level `cache_control` is a prompt-cache
//     breakpoint and rides the block it ends.
//   • `thinking` maps to the engine's native `reasoning.budgetTokens` (lossless
//     1:1 — `toNative` reconstructs it exactly).

// The legacy server codec still returns ChatRequest, so canonical controls that
// have no ChatRequest field ride in this typed side-band until the gateway
// composer consumes canonical requests directly. They must not be mislabeled
// as provider_params: context_management has a normative canonical home.
export interface AnthropicExtra {
  readonly contextManagement?: readonly JsonObject[] | null;
}
export type AnthropicDecoded = Decoded<AnthropicExtra>;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function isString(v: unknown): v is string {
  return typeof v === 'string';
}
function isNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}
function bad(message: string): never {
  throw new WireParseError(message);
}

// The gateway is a proxy: a tool's JSON Schema arrives already built on the
// wire and is forwarded verbatim via `ToolDef.jsonSchema`. The mandatory Zod
// `parameters` field is never consumed on the proxy path, so one shared
// `z.unknown()` satisfies the type (mirrors the OpenAI-Chat codec).
const PASSTHROUGH_TOOL_PARAMETERS = z.unknown();

// Keys this codec CONSUMES into the canonical engine request. Everything else on
// the body is an Anthropic-native knob with no portable engine field → collected
// route-blind into the provider_params lane (collect-all) and gated gateway-side
// (known→forward / conflict→reject / unknown→reject). Canonical keys are EXCLUDED
// — they already have an engine home (and `thinking` core-homes to
// reasoning.budgetTokens, so it must NOT be swept into the lane). The MERGE into
// the engine slot stays gateway-side — codec collects, gateway gates + merges.
const CANONICAL_KEYS: ReadonlySet<string> = new Set([
  'model',
  'system',
  'messages',
  'temperature',
  'top_p',
  'max_tokens',
  'stream',
  'stop_sequences',
  'tools',
  'tool_choice',
  'thinking',
  'output_config',
  'context_management',
  // The retained direct Messages codec ignores this Responses extension
  // rather than treating it as an unknown provider parameter. Gateways
  // use their canonical bindings and installed routing authority.
  'target_provider',
]);

export function decodeRequest(value: unknown): AnthropicDecoded {
  const { body, model } = parseWireRequestEnvelope(value);
  const messages: Message[] = [];
  for (const sys of parseSystem(body['system'])) messages.push(sys);
  const rawMessages = body['messages'];
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    bad('"messages" is required and must be a non-empty array');
  }
  for (const m of rawMessages) for (const out of parseMessage(m)) messages.push(out);

  const temperature = body['temperature'];
  const topP = body['top_p'];
  const maxOutputTokens = body['max_tokens'];
  const stream = body['stream'];
  const stopSequences = parseStopSequences(body['stop_sequences']);
  const tools = parseTools(body['tools']);
  const toolChoice = parseToolChoice(body['tool_choice']);
  const thinking = parseThinking(body['thinking']);
  const outputConfig = parseOutputConfig(body['output_config']);
  const outputEffort = outputConfig.effort;
  // `output_config.effort` is the adaptive-thinking control used by current
  // Anthropic models. Some cross-provider clients still pair it with the legacy
  // `thinking.type=enabled` budget form. Normalize that mixed request to the
  // adaptive form rather than forwarding a combination the provider rejects.
  // The caller's budget stays beside it as a same-dialect thinking field, so
  // the Anthropic encoder can restore it for a model without adaptive thinking.
  const normalizedThinking = outputEffort !== undefined && thinking?.mode === 'manual' && thinking.budgetTokens !== undefined
    ? {
        mode: 'adaptive' as const,
        ...(thinking.display !== undefined ? { display: thinking.display } : {}),
        extensions: {
          ...thinking.extensions,
          'anthropic.messages': { ...thinking.extensions?.['anthropic.messages'], budget_tokens: thinking.budgetTokens },
        },
      }
    : thinking;
  // Without thinking, `output_config.effort` is Anthropic's plain output-effort
  // control rather than a reasoning request: it stays a raw provider knob so it
  // reaches the wire untouched.
  const plainOutputEffort = normalizedThinking === undefined || normalizedThinking.effort === 'none';
  const reasoning = plainOutputEffort
    ? normalizedThinking
    : { ...normalizedThinking, ...(outputEffort === undefined ? {} : { effort: outputEffort }) };
  const contextManagement = parseContextManagement(body['context_management']);
  // Anthropic carries parallel-tool-calls INVERTED + NESTED on
  // tool_choice (`disable_parallel_tool_use`). Source it to the core field as its
  // INVERSE so it round-trips back out via the egress.
  const parallelToolCalls = parseParallelToolCalls(body['tool_choice']);

  const request: ChatRequest = {
    model,
    messages,
    ...(isNumber(temperature) ? { temperature } : {}),
    ...(isNumber(topP) ? { topP } : {}),
    ...(isNumber(maxOutputTokens) ? { maxOutputTokens } : {}),
    ...(stream === true ? { stream: true } : {}),
    ...(stopSequences !== undefined ? { stopSequences } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(toolChoice !== undefined ? { toolChoice } : {}),
    ...(parallelToolCalls !== undefined ? { parallelToolCalls } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
  };

  const collectedProviderParams = collectProviderParams(body);
  const outputConfigParam = plainOutputEffort && outputEffort !== undefined
    ? { ...(outputConfig.providerParam ?? {}), effort: outputEffort }
    : outputConfig.providerParam;
  const providerParams = outputConfigParam === undefined
    ? collectedProviderParams
    : { ...(collectedProviderParams ?? {}), output_config: outputConfigParam };

  return {
    request,
    ...(providerParams !== undefined ? { providerParams } : {}),
    rawRequest: body,
    extra: {
      ...(contextManagement !== undefined ? { contextManagement } : {}),
    },
  };
}

interface ParsedOutputConfig {
  readonly effort?: NonNullable<ReasoningConfig['effort']>;
  readonly providerParam?: Record<string, unknown> | null;
}

function parseOutputConfig(value: unknown): ParsedOutputConfig {
  if (value === undefined) return {};
  if (value === null) return { providerParam: null };
  if (!isObject(value)) bad('$.output_config: expected object or null');
  const effort = value['effort'];
  if (effort !== undefined && (!isString(effort) || !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort))) {
    bad('$.output_config.effort: expected a supported effort level');
  }
  const providerParam = { ...value };
  delete providerParam['effort'];
  return {
    ...(effort !== undefined ? { effort: effort as NonNullable<ReasoningConfig['effort']> } : {}),
    ...(Object.keys(providerParam).length > 0 || Object.keys(value).length === 0 ? { providerParam } : {}),
  };
}

function parseContextManagement(value: unknown): readonly JsonObject[] | null | undefined {
  if (value === undefined || value === null) return value;
  if (!isObject(value) || !Array.isArray(value['edits'])) bad('"context_management" must be an object with an edits array or null');
  return value['edits'].map((entry, index) => {
    if (!isObject(entry)) bad(`"context_management[${index}]" must be an object`);
    try {
      return canonicalJson(entry) as JsonObject;
    } catch {
      return bad(`"context_management[${index}]" must contain only JSON values`);
    }
  });
}

// `system` is either a plain string or an array of `{type:'text', text}`
// blocks. Each block becomes its own engine system message so boundaries (and
// each block's cache breakpoint) survive a round-trip.
function parseSystem(system: unknown): Message[] {
  if (system === undefined || system === null) return [];
  if (isString(system)) return system === '' ? [] : [{ role: 'system', content: system }];
  if (!Array.isArray(system)) bad('"system" must be a string or an array of text blocks');
  return system.map((block) => {
    if (!isObject(block) || block['type'] !== 'text' || !isString(block['text'])) {
      bad('each system block must be a { type:"text", text } object');
    }
    return { role: 'system', content: block['text'], ...parseCacheControl(block) };
  });
}

// A block's `cache_control` marks the end of a cacheable prefix. `type` and
// `ttl` have canonical homes; any other member is kept verbatim beside them
// so an Anthropic target receives the marker exactly as sent.
function parseCacheControl(block: Record<string, unknown>): { readonly promptCacheBreakpoint?: PromptCacheBreakpoint } {
  const value = block['cache_control'];
  if (value === undefined || value === null) return {};
  if (!isObject(value) || value['type'] !== 'ephemeral') bad('"cache_control" must be an object with type "ephemeral"');
  const { type: _type, ttl, ...rest } = value;
  if (ttl !== undefined && !isString(ttl)) bad('"cache_control.ttl" must be a string');
  let extensions: PromptCacheBreakpoint['extensions'];
  if (Object.keys(rest).length > 0) {
    try {
      extensions = { 'anthropic.messages': canonicalJson(rest) as JsonObject };
    } catch {
      bad('"cache_control" must contain only JSON values');
    }
  }
  return {
    promptCacheBreakpoint: {
      type: 'prompt_cache_breakpoint',
      ...(ttl !== undefined ? { ttl } : {}),
      ...(extensions !== undefined ? { extensions } : {}),
    },
  };
}

function parseStopSequences(value: unknown): ReadonlyArray<string> | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.every(isString)) return value;
  bad('"stop_sequences" must be an array of strings');
}

// One Anthropic message can expand into several engine messages: a user turn
// carrying `tool_result` blocks becomes engine tool messages (plus a user
// message for any remaining text/image blocks, in source order).
function parseMessage(raw: unknown): Message[] {
  if (!isObject(raw)) bad('each message must be an object');
  const role = raw['role'];
  if (role === 'user') return parseUserMessage(raw['content']);
  if (role === 'assistant') return [parseAssistantMessage(raw['content'])];
  // A mid-conversation instruction keeps its history position; only a target
  // without positional instructions hoists it, as a reported degradation.
  if (role === 'system') return parseSystem(raw['content']);
  return bad(`unsupported message role "${String(role)}"`);
}

function parseUserMessage(content: unknown): Message[] {
  if (isString(content)) return [{ role: 'user', content }];
  if (!Array.isArray(content)) bad('user message content must be a string or an array of content blocks');

  const out: Message[] = [];
  let pending: ContentPart[] = [];
  const flush = (): void => {
    if (pending.length > 0) {
      out.push({ role: 'user', content: pending });
      pending = [];
    }
  };
  for (const block of content) {
    if (!isObject(block)) bad('each content block must be an object');
    if (block['type'] === 'tool_result') {
      flush();
      const toolUseId = block['tool_use_id'];
      if (!isString(toolUseId)) bad('tool_result block requires a string "tool_use_id"');
      out.push({ role: 'tool', toolCallId: toolUseId, content: parseToolResultContent(block['content']), ...parseCacheControl(block) });
      continue;
    }
    pending.push(parseUserPart(block));
  }
  flush();
  return out;
}

// A real Anthropic client already puts `image` blocks in `tool_result` content;
// we previously flattened them to text and discarded the images. Now we read
// the shape the wire always allowed: an all-text (or bare-string) content stays
// a string (byte-identical); any `image` block promotes the content to a
// `ContentPart[]`, REUSING `parseUserPart` (which maps Anthropic image blocks to
// the IR `image` part).
// A cache breakpoint inside all-text content keeps its text blocks too, since a
// flattened string has nowhere to carry it; any other block is dropped exactly
// as flattening drops it.
function parseToolResultContent(content: unknown): string | ReadonlyArray<ContentPart> {
  if (!Array.isArray(content)) return toolResultContentToString(content);
  const hasImage = content.some((b) => isObject(b) && b['type'] === 'image');
  if (!hasImage) {
    const marked = content.some((b) => isObject(b) && b['cache_control'] !== undefined && b['cache_control'] !== null);
    if (!marked) return toolResultContentToString(content);
    return content.filter((b) => isObject(b) && b['type'] === 'text' && isString(b['text'])).map((b) => parseUserPart(b as Record<string, unknown>));
  }
  return content.map((b) => {
    if (!isObject(b)) bad('each content block must be an object');
    return parseUserPart(b);
  });
}

function toolResultContentToString(content: unknown): string {
  if (content === null || content === undefined) return '';
  if (isString(content)) return content;
  // Anthropic tool_result content can be an array of blocks (usually text).
  if (Array.isArray(content)) {
    return content.map((b) => (isObject(b) && isString(b['text']) ? b['text'] : '')).join('');
  }
  bad('tool_result "content" must be a string or an array of content blocks');
}

function parseUserPart(block: Record<string, unknown>): ContentPart {
  const type = block['type'];
  if (type === 'text') {
    const text = block['text'];
    if (!isString(text)) bad('text block requires a string "text"');
    return { type: 'text', text, ...parseCacheControl(block) };
  }
  if (type === 'image') {
    const source = block['source'];
    if (!isObject(source)) bad('image block requires a "source" object');
    if (source['type'] === 'url' && isString(source['url'])) {
      return { type: 'image', source: { type: 'url', url: source['url'] }, ...parseCacheControl(block) };
    }
    if (source['type'] === 'base64' && isString(source['media_type']) && isString(source['data'])) {
      return { type: 'image', source: { type: 'base64', mediaType: source['media_type'], data: source['data'] }, ...parseCacheControl(block) };
    }
    return bad('image source must be { type:"url", url } or { type:"base64", media_type, data }');
  }
  return bad(`unsupported content block type "${String(type)}"`);
}

function parseAssistantMessage(content: unknown): AssistantMessage {
  if (isString(content)) return { role: 'assistant', content };
  if (!Array.isArray(content)) bad('assistant message content must be a string or an array of content blocks');

  let text = '';
  let reasoning: string | undefined;
  let reasoningSignature: string | undefined;
  const toolCalls: ToolCall[] = [];
  for (const block of content) {
    if (!isObject(block)) bad('each content block must be an object');
    switch (block['type']) {
      case 'text':
        if (isString(block['text'])) text += block['text'];
        break;
      case 'thinking':
        if (isString(block['thinking'])) reasoning = (reasoning ?? '') + block['thinking'];
        if (isString(block['signature'])) reasoningSignature = block['signature'];
        break;
      case 'tool_use': {
        const id = block['id'];
        const name = block['name'];
        if (!isString(id)) bad('tool_use block requires a string "id"');
        if (!isString(name)) bad('tool_use block requires a string "name"');
        // Read back the opaque tool-call signature (this dialect's `signature`
        // field on tool_use, mirroring thinking.signature — see
        // `shared/tool-call-signature.ts`) so a replayed signed call
        // round-trips it to the signing provider's translator. Empty means
        // absent — the same shared presence rule the OpenAI-family reads use.
        const signature = normalizeToolCallSignature(block['signature']);
        toolCalls.push({
          id,
          name,
          arguments: block['input'] ?? {},
          ...(signature !== undefined ? { signature } : {}),
        });
        break;
      }
      default:
        bad(`unsupported assistant content block type "${String(block['type'])}"`);
    }
  }
  return {
    role: 'assistant',
    content: text,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(reasoningSignature !== undefined ? { reasoningSignature } : {}),
  };
}

function parseTools(value: unknown): ReadonlyArray<ToolDef> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) bad('"tools" must be an array');
  if (value.length === 0) return undefined;
  return value.map(parseTool);
}

function parseTool(raw: unknown): ToolDef {
  if (!isObject(raw) || !isString(raw['name'])) bad('each tool requires a string "name"');
  const inputSchema = raw['input_schema'];
  if (!isObject(inputSchema) || inputSchema['type'] !== 'object') {
    bad('each tool requires an "input_schema" object with top-level type "object"');
  }
  return {
    name: raw['name'],
    description: isString(raw['description']) ? raw['description'] : '',
    parameters: PASSTHROUGH_TOOL_PARAMETERS,
    jsonSchema: inputSchema,
    strictCompatible: false,
    ...parseCacheControl(raw),
  };
}

function parseToolChoice(value: unknown): ToolChoice | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) bad('"tool_choice" must be an object');
  switch (value['type']) {
    case 'auto':
      return 'auto';
    case 'none':
      return 'none';
    case 'any':
      // Anthropic `any` (must call some tool) ≈ engine `required`.
      return 'required';
    case 'tool':
      if (isString(value['name'])) return { type: 'tool', name: value['name'] };
      return bad('tool_choice {type:"tool"} requires a string "name"');
    default:
      return bad(`unsupported tool_choice type "${String(value['type'])}"`);
  }
}

// Extract the INVERTED parallel-tool-calls flag off the
// tool_choice object → core `parallelToolCalls = !disable_parallel_tool_use`. A
// tool_choice with no flag (or a non-object) leaves the core field unset.
function parseParallelToolCalls(toolChoice: unknown): boolean | undefined {
  if (!isObject(toolChoice)) return undefined;
  const disable = toolChoice['disable_parallel_tool_use'];
  return typeof disable === 'boolean' ? !disable : undefined;
}

// Anthropic's thinking discriminator must survive the legacy Chat bridge:
// `enabled` is caller-budgeted/manual, `adaptive` is provider-managed, and
// `disabled` asks for no reasoning at all — canonical `effort: "none"`, the
// spelling every target codec already reads as "turn thinking off".
function parseThinking(value: unknown): ReasoningConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) bad('$.thinking: expected object');
  const type = value['type'];
  if (type !== 'enabled' && type !== 'adaptive' && type !== 'disabled') {
    bad('$.thinking.type: expected "enabled", "adaptive", or "disabled"');
  }
  const displayValue = value['display'];
  const hasDisplay = Object.prototype.hasOwnProperty.call(value, 'display');
  if (hasDisplay && displayValue !== null && displayValue !== 'summarized' && displayValue !== 'omitted') {
    bad('$.thinking.display: expected "summarized", "omitted", or null');
  }
  const extensionEntries = Object.entries(value).filter(([key]) => !['type', 'budget_tokens', 'display'].includes(key));
  let extensions: ReasoningConfig['extensions'];
  if (extensionEntries.length > 0) {
    try {
      extensions = { 'anthropic.messages': canonicalJson(Object.fromEntries(extensionEntries)) as JsonObject };
    } catch {
      bad('$.thinking: unknown fields must contain valid JSON values');
    }
  }
  const display = hasDisplay ? { display: displayValue as 'summarized' | 'omitted' | null } : {};
  const retained = extensions !== undefined ? { extensions } : {};
  if (type === 'adaptive' || type === 'disabled') {
    if (Object.prototype.hasOwnProperty.call(value, 'budget_tokens')) bad(`$.thinking.budget_tokens: must be omitted when thinking.type is "${type}"`);
    if (type === 'disabled') return { effort: 'none', ...display, ...retained };
    return { mode: 'adaptive', ...display, ...retained };
  }
  const budget = value['budget_tokens'];
  if (!isNumber(budget)) bad('$.thinking.budget_tokens: required finite number when thinking.type is "enabled"');
  return { mode: 'manual', budgetTokens: budget, ...display, ...retained };
}

function collectProviderParams(body: Record<string, unknown>): Record<string, unknown> | undefined {
  const params: Record<string, unknown> = {};
  for (const key of Object.keys(body)) {
    if (CANONICAL_KEYS.has(key)) continue;
    if (body[key] !== undefined) params[key] = body[key];
  }
  return Object.keys(params).length > 0 ? params : undefined;
}
