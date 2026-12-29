import type {
  AssistantMessage,
  AssistantReplayItem,
  BinarySource,
  ChatRequest,
  ReasoningEffort,
  ChatResponse,
  ContentPart,
  FinishReason,
  Message,
  MessageContent,
  ResponseFormat,
  ToolCall,
  ToolChoice,
  ToolDef,
  Usage,
} from '@tokedex/core';
import { ConfigurationError, ServerError } from '@tokedex/core';
import type { PromptCacheBreakpoint } from '@tokedex/core/ir';
import { OUTPUT_EFFORTS } from './efforts.js';
import { textFileMime } from '../shared/text-file.js';
import { utf8FromBase64 } from '../shared/wire.js';
import { providerFileUrlOwner } from '../shared/file-reference.js';
import type { CacheBreakpoint } from './cache-breakpoints.js';
import { withThinkingBudgetField, type AnthropicMessagesWire } from './messages-wire.js';
import { isSchemaFailure } from './schema-failure.js';

// ── Pure functions: canonical ChatRequest ⇄ Anthropic Messages API ────
//
// Reference: https://docs.anthropic.com/en/api/messages
//
// Anthropic differs from OpenAI in several load-bearing ways:
//   • `system` is top-level (not a message). Multiple canonical
//     SystemMessages get combined into the system field (array form
//     when there are multiple, to keep distinct cache_control hints
//     attachable).
//   • `messages` only contains user + assistant + tool results.
//   • Assistant text + tool_use + thinking are content blocks, not
//     separate fields. Tool results come back as user messages with
//     `tool_result` content blocks (one per tool call).
//   • `max_tokens` is REQUIRED. We default to a safe value when the
//     caller omits it (4096 — Claude's modern default ceiling for
//     non-Sonnet; specific models may accept higher).
//   • Image content lives at `{ type: "image", source: { type: "base64",
//     media_type, data } }` — no data: URL wrapping.

const DEFAULT_MAX_TOKENS = 4096;

export interface AnthropicMessagesBody {
  readonly model: string;
  readonly messages: ReadonlyArray<AnthropicWireMessage>;
  readonly system?: string | ReadonlyArray<AnthropicSystemBlock>;
  readonly max_tokens: number;
  readonly temperature?: number;
  readonly top_p?: number;
  readonly stop_sequences?: ReadonlyArray<string>;
  readonly stream?: boolean;
  readonly tools?: ReadonlyArray<AnthropicToolDef>;
  readonly tool_choice?: AnthropicToolChoice;
  readonly thinking?: AnthropicThinkingConfig;
  readonly output_config?: Readonly<Record<string, unknown>>;
  // Per-call providerOptions.anthropic + extra.anthropic shallow-merge here.
  readonly [extra: string]: unknown;
}

export interface AnthropicSystemBlock {
  readonly type: 'text';
  readonly text: string;
  readonly cache_control?: AnthropicCacheControl;
}

export type AnthropicCacheControl = { readonly type: 'ephemeral'; readonly ttl?: string; readonly [member: string]: unknown };

export type AnthropicThinkingConfig =
  | { readonly type: 'enabled'; readonly budget_tokens: number; readonly display?: 'summarized' | 'omitted' | null; readonly [key: string]: unknown }
  | { readonly type: 'adaptive'; readonly display?: 'summarized' | 'omitted' | null; readonly [key: string]: unknown }
  | { readonly type: 'disabled'; readonly [key: string]: unknown };

export interface AnthropicWireMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string | ReadonlyArray<AnthropicContentBlock>;
}

export type AnthropicContentBlock =
  | { readonly type: 'text'; readonly text: string; readonly cache_control?: AnthropicCacheControl }
  | {
      readonly type: 'image';
      readonly source: AnthropicImageSource;
      readonly cache_control?: AnthropicCacheControl;
    }
  | (AnthropicDocumentBlock & { readonly cache_control?: AnthropicCacheControl })
  | {
      readonly type: 'tool_use';
      readonly id: string;
      readonly name: string;
      readonly input: unknown;
      readonly cache_control?: AnthropicCacheControl;
    }
  | {
      readonly type: 'tool_result';
      // Anthropic's `tool_result` content is `string | Array<text | image |
      // document>` on the real API. A string is byte-identical to today; the
      // array form carries those blocks for multimodal tool output.
      readonly content: string | ReadonlyArray<AnthropicToolResultBlock>;
      readonly tool_use_id: string;
      readonly is_error?: boolean;
      readonly cache_control?: AnthropicCacheControl;
    }
  | {
      readonly type: 'thinking';
      readonly thinking: string;
      readonly signature?: string;
    };

// The block types Anthropic allows inside a `tool_result`'s array content —
// a subset of `AnthropicContentBlock` (text, image and document).
export type AnthropicToolResultBlock =
  | { readonly type: 'text'; readonly text: string; readonly cache_control?: AnthropicCacheControl }
  | { readonly type: 'image'; readonly source: AnthropicImageSource; readonly cache_control?: AnthropicCacheControl }
  | (AnthropicDocumentBlock & { readonly cache_control?: AnthropicCacheControl });

export interface AnthropicDocumentBlock {
  readonly type: 'document';
  readonly source: AnthropicDocumentSource;
  readonly title?: string;
}

export type AnthropicDocumentSource =
  | { readonly type: 'base64'; readonly media_type: string; readonly data: string }
  | { readonly type: 'url'; readonly url: string }
  | { readonly type: 'text'; readonly media_type: 'text/plain'; readonly data: string };

export type AnthropicImageSource =
  | { readonly type: 'base64'; readonly media_type: string; readonly data: string }
  | { readonly type: 'url'; readonly url: string };

export interface AnthropicToolDef {
  readonly name: string;
  readonly description: string;
  readonly input_schema: unknown;
  readonly strict?: boolean;
  readonly cache_control?: AnthropicCacheControl;
}

export type AnthropicToolChoice =
  | { readonly type: 'auto'; readonly disable_parallel_tool_use?: boolean }
  | { readonly type: 'none' }
  | { readonly type: 'any'; readonly disable_parallel_tool_use?: boolean }
  | { readonly type: 'tool'; readonly name: string; readonly disable_parallel_tool_use?: boolean };

// Internal key on `providerOptions.anthropic` carrying cache breakpoint
// hints emitted by `applyCacheBreakpoints`. Stripped before spreading
// providerOpts onto the wire body so it never reaches the Anthropic API.
const CACHE_BREAKPOINTS_KEY = '_cacheBreakpoints';

// Default name for the synthetic tool used to surface structured output
// via Anthropic's tool-use mechanism. Overridable via
// `responseFormat.name`. The client unwraps the tool's `input` back into
// `ChatResponse.text` so `structured()` sees the canonical JSON-in-text
// shape it expects.
export const STRUCTURED_OUTPUT_DEFAULT_TOOL_NAME = 'extract_structured_output';

/**
 * If the request opts into structured output (responseFormat is a
 * jsonSchema object — not the bare 'text' / 'json' strings), returns
 * the tool name we'll synthesize for the tool-use round-trip. The
 * client uses this name to match the model's `tool_use` block when
 * unwrapping the structured payload.
 */
export function structuredOutputToolName(req: ChatRequest): string | undefined {
  if (!isJsonSchemaResponseFormat(req.responseFormat)) return undefined;
  return req.responseFormat.name ?? STRUCTURED_OUTPUT_DEFAULT_TOOL_NAME;
}

function isJsonSchemaResponseFormat(rf: ResponseFormat | undefined): rf is Exclude<ResponseFormat, 'text' | 'json'> {
  return rf !== undefined && rf !== 'text' && rf !== 'json';
}

export function toNative(req: ChatRequest, messagesWire?: AnthropicMessagesWire): AnthropicMessagesBody {
  const providerOptsRaw = req.providerOptions?.['anthropic'] ?? {};
  const extra = req.extra?.['anthropic'] ?? {};
  const { breakpoints, providerOpts } = extractCacheBreakpoints(providerOptsRaw);

  const { system, messages, canonicalToWire } = splitSystemFromMessages(req.messages);
  const thinking = translateThinking(req.reasoning, req.model, messagesWire);
  const outputConfig = translateOutputConfig(req.reasoning, providerOpts['output_config']);
  const { tools, toolChoice } = buildToolsAndChoice(req);

  const decorated = applyBreakpointsToWire({ system, tools, messages }, breakpoints, canonicalToWire);

  // Anthropic counts manual Extended Thinking tokens AGAINST `max_tokens` and
  // requires `max_tokens > thinking.budget_tokens`. For `enabled` thinking
  // (including the effort→budget mapping that a caller never sees), guarantee
  // room for the budget AND a reply. Adaptive thinking has no caller budget, so
  // it preserves the requested/default `max_tokens`.
  const baseMaxTokens = req.maxOutputTokens ?? DEFAULT_MAX_TOKENS;
  const maxTokens =
    thinking?.type === 'enabled'
      ? Math.max(baseMaxTokens, thinking.budget_tokens + DEFAULT_MAX_TOKENS)
      : baseMaxTokens;

  return withThinkingBudgetField({
    model: req.model,
    messages: decorated.messages,
    ...(decorated.system !== undefined ? { system: decorated.system } : {}),
    max_tokens: maxTokens,
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.topP !== undefined ? { top_p: req.topP } : {}),
    ...(req.stopSequences !== undefined && req.stopSequences.length > 0 ? { stop_sequences: req.stopSequences } : {}),
    ...(req.stream === true ? { stream: true } : {}),
    ...(decorated.tools !== undefined ? { tools: decorated.tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...providerOpts,
    ...(outputConfig !== undefined ? { output_config: outputConfig } : {}),
    ...extra,
  }, messagesWire);
}

// Anthropic's "structured output" path goes through tool-use: a single
// synthetic tool with the user's schema as input_schema, plus a forced
// tool_choice so the model must call it. Translating user-supplied
// `tools` alongside is incoherent (forced tool_choice means user tools
// are unreachable) — we throw rather than silently drop them.
function buildToolsAndChoice(req: ChatRequest): {
  tools: ReadonlyArray<AnthropicToolDef> | undefined;
  toolChoice: AnthropicToolChoice | undefined;
} {
  const structuredName = structuredOutputToolName(req);
  if (structuredName !== undefined) {
    if (req.tools !== undefined && req.tools.length > 0) {
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'InvalidConfig',
        message:
          'Anthropic translator: structured output (responseFormat with jsonSchema) uses tool-use under the hood and cannot be combined with user-supplied tools. Drop the tools or drop the responseFormat.',
      });
    }
    if (!isJsonSchemaResponseFormat(req.responseFormat)) return { tools: undefined, toolChoice: undefined };
    const syntheticTool: AnthropicToolDef = {
      name: structuredName,
      description:
        req.responseFormat.description ?? 'Use this tool to emit a response that matches the provided JSON schema.',
      input_schema: req.responseFormat.jsonSchema,
      ...(req.responseFormat.strict == null ? {} : { strict: req.responseFormat.strict }),
    };
    return {
      tools: [syntheticTool],
      toolChoice: { type: 'tool', name: structuredName, disable_parallel_tool_use: true },
    };
  }
  const tools = req.tools !== undefined && req.tools.length > 0 ? req.tools.map(translateTool) : undefined;
  // parallelToolCalls maps to Anthropic's INVERTED, NESTED
  // `tool_choice.disable_parallel_tool_use` (= `!parallelToolCalls`), valid ONLY on
  // type {auto, any, tool} — type `none` 400s — and meaningless with no tools.
  // Decision table: toolChoice present → thread the flag onto it (none
  // omits); toolChoice ABSENT but tools present → SYNTHESIZE `{type:'auto'}` to host
  // the flag (auto IS Anthropic's permissive default → behavior-preserving; without
  // this, `parallelToolCalls:false` silently no-ops on the common path); no tools →
  // omit. A request with no parallelToolCalls is untouched (disable === undefined).
  // The flag is meaningless without tools, so gate `disableParallel` on tools-present
  // HERE — uniformly across BOTH branches (the synthesize branch AND the explicit
  // toolChoice branch). Without tools it stays undefined → neither branch threads it.
  const disableParallel =
    req.parallelToolCalls !== undefined && tools !== undefined ? !req.parallelToolCalls : undefined;
  const toolChoice: AnthropicToolChoice | undefined =
    req.toolChoice !== undefined
      ? translateToolChoice(req.toolChoice, disableParallel)
      : disableParallel !== undefined
        ? { type: 'auto', disable_parallel_tool_use: disableParallel }
        : undefined;
  return { tools, toolChoice };
}

function extractCacheBreakpoints(opts: Readonly<Record<string, unknown>>): {
  breakpoints: ReadonlyArray<CacheBreakpoint>;
  providerOpts: Record<string, unknown>;
} {
  const rest: Record<string, unknown> = {};
  let breakpoints: ReadonlyArray<CacheBreakpoint> = [];
  for (const [k, v] of Object.entries(opts)) {
    if (k === CACHE_BREAKPOINTS_KEY) {
      if (Array.isArray(v)) breakpoints = v.filter(isCacheBreakpoint);
      continue;
    }
    rest[k] = v;
  }
  return { breakpoints, providerOpts: rest };
}

function isCacheBreakpoint(v: unknown): v is CacheBreakpoint {
  if (!isRecord(v)) return false;
  const kind = v['kind'];
  const idx = v['index'];
  return (kind === 'system' || kind === 'tools' || kind === 'messages') && typeof idx === 'number';
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function applyBreakpointsToWire(
  wire: {
    system: string | ReadonlyArray<AnthropicSystemBlock> | undefined;
    tools: ReadonlyArray<AnthropicToolDef> | undefined;
    messages: ReadonlyArray<AnthropicWireMessage>;
  },
  breakpoints: ReadonlyArray<CacheBreakpoint>,
  canonicalToWire: ReadonlyMap<number, number>
): {
  system: string | ReadonlyArray<AnthropicSystemBlock> | undefined;
  tools: ReadonlyArray<AnthropicToolDef> | undefined;
  messages: ReadonlyArray<AnthropicWireMessage>;
} {
  if (breakpoints.length === 0) return wire;
  // Build mutable copies only where we'll mutate.
  let system = wire.system;
  let tools = wire.tools;
  const messages = wire.messages.slice();

  for (const bp of breakpoints) {
    switch (bp.kind) {
      case 'system': {
        // Promote string system to array form so we can attach cache_control.
        if (typeof system === 'string') {
          system = [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }];
        } else if (Array.isArray(system)) {
          const arr = system.slice();
          // The bp.index references the original canonical message index;
          // but Anthropic's system array is the system-only subsequence.
          // Mark the LAST block — `applyAnthropicCacheBreakpoints` picks
          // the LAST system anyway, so this is the intended target.
          const target = arr.length - 1;
          const block = arr[target];
          if (block !== undefined) {
            arr[target] = { ...block, cache_control: { type: 'ephemeral' } };
            system = arr;
          }
        }
        break;
      }
      case 'tools': {
        if (tools !== undefined && tools.length > 0) {
          const arr = tools.slice();
          const idx = Math.min(bp.index, arr.length - 1);
          const t = arr[idx];
          if (t !== undefined) {
            arr[idx] = { ...t, cache_control: { type: 'ephemeral' } };
            tools = arr;
          }
        }
        break;
      }
      case 'messages': {
        // `bp.index` is a canonical-message index (system messages still
        // counted). System hoisting AND tool-result coalescing both shift
        // wire positions, so resolve through the precomputed canonical→wire
        // map rather than guess by arithmetic.
        const wireIdx = canonicalToWire.get(bp.index);
        if (wireIdx === undefined) break;
        const msg = messages[wireIdx];
        if (msg === undefined) break;
        messages[wireIdx] = attachCacheControlToLastBlock(msg);
        break;
      }
    }
  }
  return { system, tools, messages };
}

function attachCacheControlToLastBlock(msg: AnthropicWireMessage): AnthropicWireMessage {
  if (typeof msg.content === 'string') {
    if (msg.content === '') return msg;
    return {
      role: msg.role,
      content: [{ type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } }],
    };
  }
  const blocks = msg.content.slice();
  const lastIdx = blocks.length - 1;
  const last = blocks[lastIdx];
  if (last === undefined) return msg;
  blocks[lastIdx] = attachCacheControlToBlock(last);
  return { role: msg.role, content: blocks };
}

function attachCacheControlToBlock(block: AnthropicContentBlock): AnthropicContentBlock {
  if (block.type === 'thinking') return block; // not cacheable
  return { ...block, cache_control: { type: 'ephemeral' } };
}

function splitSystemFromMessages(messages: ReadonlyArray<Message>): {
  system: string | ReadonlyArray<AnthropicSystemBlock> | undefined;
  messages: ReadonlyArray<AnthropicWireMessage>;
  canonicalToWire: ReadonlyMap<number, number>;
} {
  const systems: AnthropicSystemBlock[] = [];
  const translated: { msg: AnthropicWireMessage; origin: number }[] = [];
  for (const [i, m] of messages.entries()) {
    if (m.role === 'system') {
      systems.push({ type: 'text', text: m.content, ...cacheControl(m.promptCacheBreakpoint) });
      continue;
    }
    translated.push({ msg: translateChatMessage(m), origin: i });
  }
  // Coalesce consecutive `tool` messages: Anthropic groups tool_result
  // blocks under a single user message. Coalescing (and the system
  // hoisting above) shift wire positions, so this also returns the
  // canonical→wire index map that cache breakpoints resolve against.
  const { messages: coalesced, canonicalToWire } = coalesceToolResults(translated);
  if (systems.length === 0) return { system: undefined, messages: coalesced, canonicalToWire };
  const [only] = systems;
  if (systems.length === 1 && only !== undefined && only.cache_control === undefined) {
    return { system: only.text, messages: coalesced, canonicalToWire };
  }
  // Several system messages, or a marked one, → an array of text blocks.
  // `applyCacheBreakpoints` hints can mark a block downstream too.
  return { system: systems, messages: coalesced, canonicalToWire };
}

function translateChatMessage(message: Exclude<Message, { role: 'system' }>): AnthropicWireMessage {
  switch (message.role) {
    case 'user':
      return { role: 'user', content: translateUserContent(message.content) };
    case 'assistant':
      return translateAssistantMessage(message);
    case 'tool':
      // Single tool_result → wrap as user message with one content block.
      // Adjacent tool messages get coalesced afterwards. A string content
      // stays a string (byte-identical to today); an array maps to
      // text + image tool_result blocks.
      return {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: message.toolCallId,
            content: translateToolResultContent(message.content),
            ...cacheControl(message.promptCacheBreakpoint),
          },
        ],
      };
  }
}

function translateToolResultContent(content: MessageContent): string | ReadonlyArray<AnthropicToolResultBlock> {
  if (typeof content === 'string') return content;
  return content.map(translateToolResultPart);
}

// A tool result carries the same text, image and file blocks a user turn does.
function translateToolResultPart(part: ContentPart): AnthropicToolResultBlock {
  if (part.type === 'audio' || part.type === 'video') {
    // Tool-result video is DEFERRED (out of scope).
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: `Anthropic translator: ${part.type} content parts are not supported in tool results`,
    });
  }
  return translateUserPart(part);
}

function coalesceToolResults(translated: ReadonlyArray<{ msg: AnthropicWireMessage; origin: number }>): {
  messages: ReadonlyArray<AnthropicWireMessage>;
  canonicalToWire: ReadonlyMap<number, number>;
} {
  const out: AnthropicWireMessage[] = [];
  const canonicalToWire = new Map<number, number>();
  for (const { msg, origin } of translated) {
    const last = out[out.length - 1];
    if (
      last !== undefined &&
      last.role === 'user' &&
      msg.role === 'user' &&
      isToolResultBlocks(last.content) &&
      isToolResultBlocks(msg.content)
    ) {
      out[out.length - 1] = { role: 'user', content: [...last.content, ...msg.content] };
      canonicalToWire.set(origin, out.length - 1);
      continue;
    }
    out.push(msg);
    canonicalToWire.set(origin, out.length - 1);
  }
  return { messages: out, canonicalToWire };
}

function isToolResultBlocks(content: AnthropicWireMessage['content']): content is ReadonlyArray<AnthropicContentBlock> {
  if (typeof content === 'string') return false;
  return content.length > 0 && content.every((b) => b.type === 'tool_result');
}

function translateUserContent(content: MessageContent): string | ReadonlyArray<AnthropicContentBlock> {
  if (typeof content === 'string') return content;
  return content.map(translateUserPart);
}

function translateUserPart(part: ContentPart): AnthropicToolResultBlock {
  switch (part.type) {
    case 'text':
      return { type: 'text', text: part.text, ...cacheControl(part.promptCacheBreakpoint) };
    case 'image':
      if (part.detail === 'original') {
        throw new ConfigurationError({
          kind: 'Configuration',
          subkind: 'InvalidConfig',
          message: 'Anthropic translator: image detail "original" has no native carrier',
        });
      }
      return { type: 'image', source: binarySourceToAnthropicImage(inlineOrUrlSource(part.source)), ...cacheControl(part.promptCacheBreakpoint) };
    case 'audio':
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'InvalidConfig',
        message: 'Anthropic translator: audio content parts are not supported by the Messages API',
      });
    case 'file':
      return { ...translateFilePart(part), ...cacheControl(part.promptCacheBreakpoint) };
    case 'video':
      // The Messages API is a text/vision adapter with no video content-part
      // shape — reject at the wire boundary.
      throw new ConfigurationError({
        kind: 'Configuration',
        subkind: 'InvalidConfig',
        message: 'Anthropic translator: video content parts are not supported by this provider',
      });
  }
}

// Wire-boundary contract: convert bytes → base64
// before serializing. Anthropic uses a structured `source` envelope,
// not a data: URL.
function binarySourceToAnthropicImage(source: InlineOrUrlSource): AnthropicImageSource {
  switch (source.type) {
    case 'url':
      return { type: 'url', url: source.url };
    case 'base64':
      return { type: 'base64', media_type: source.mediaType, data: source.data };
    case 'bytes':
      return { type: 'base64', media_type: source.mediaType, data: bytesToBase64(source.data) };
  }
}

type InlineOrUrlSource = Exclude<BinarySource, { type: 'file_id' }>;

// This translator predates provider file references and sends no Files API
// beta, so it refuses them; the canonical lane serves them.
function inlineOrUrlSource(source: BinarySource): InlineOrUrlSource {
  if (source.type !== 'file_id' && !(source.type === 'url' && providerFileUrlOwner(source.url) !== undefined)) return source;
  throw new ConfigurationError({
    kind: 'Configuration',
    subkind: 'InvalidConfig',
    message: 'Anthropic translator: provider file references are not supported on this lane; send the file inline or by URL',
  });
}

// As the canonical encoder sends a file: an image file as an image block, a
// PDF or any URL as a document, and UTF-8 text as a text document.
function translateFilePart(
  part: Extract<ContentPart, { type: 'file' }>
): Extract<AnthropicToolResultBlock, { type: 'image' | 'document' }> {
  const given = inlineOrUrlSource(part.source);
  const source: Exclude<InlineOrUrlSource, { type: 'bytes' }> =
    given.type === 'bytes'
      ? { type: 'base64', mediaType: given.mediaType, data: bytesToBase64(given.data) }
      : given;
  const mediaType = source.mediaType?.trim().toLowerCase() ?? '';
  if (mediaType.startsWith('image/')) return { type: 'image', source: binarySourceToAnthropicImage(source) };
  const title = part.filename ? { title: part.filename } : {};
  if (source.type === 'url') return { type: 'document', source: { type: 'url', url: source.url }, ...title };
  if (mediaType === 'application/pdf') {
    return { type: 'document', source: { type: 'base64', media_type: source.mediaType, data: source.data }, ...title };
  }
  if (textFileMime(mediaType)) {
    return { type: 'document', source: { type: 'text', media_type: 'text/plain', data: textFileData(source.data) }, ...title };
  }
  throw new ConfigurationError({
    kind: 'Configuration',
    subkind: 'InvalidConfig',
    message: `Anthropic translator: file content parts must be PDF or UTF-8 text, not ${source.mediaType}`,
  });
}

function textFileData(data: string): string {
  try {
    return utf8FromBase64(data);
  } catch {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'Anthropic translator: text file data is not base64 UTF-8',
    });
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

function translateAssistantMessage(message: AssistantMessage): AnthropicWireMessage {
  if (message.replay !== undefined) return translateReplayAssistantMessage(message);
  const blocks: AnthropicContentBlock[] = [];
  // Anthropic requires `thinking` blocks at the START of an assistant
  // turn when present (Extended Thinking) so the signature round-trips
  // for the next call's verification.
  if (message.reasoning !== undefined && message.reasoning !== '') {
    blocks.push({
      type: 'thinking',
      thinking: message.reasoning,
      ...(message.reasoningSignature !== undefined ? { signature: message.reasoningSignature } : {}),
    });
  }
  if (typeof message.content === 'string') {
    if (message.content !== '') blocks.push({ type: 'text', text: message.content });
  } else {
    for (const part of message.content) {
      if (part.type === 'text' && part.text !== '') {
        blocks.push({ type: 'text', text: part.text });
      }
      // Anthropic assistant turns only emit text or tool_use (or
      // thinking, handled above). Multimodal assistant inputs are not
      // a thing on the wire — drop image/audio/file from assistant
      // messages silently; they'd never originate from a real
      // Anthropic response.
    }
  }
  // Anthropic has no refusal-history field. Preserve the refusal value through
  // its supported assistant-text lane as an explicit provider-boundary downgrade.
  if (message.refusal !== undefined && message.refusal !== '') {
    blocks.push({ type: 'text', text: message.refusal });
  }
  if (message.toolCalls !== undefined) {
    for (const call of message.toolCalls) {
      // `call.signature` (a Google-signed turn replayed cross-provider) is
      // deliberately NOT emitted: Anthropic's API rejects unknown tool_use
      // fields, and the signature only means something to the provider that
      // minted it.
      blocks.push({
        type: 'tool_use',
        id: call.id,
        name: call.name,
        input: typeof call.arguments === 'string' ? safeParseJson(call.arguments) : call.arguments,
      });
    }
  }
  if (blocks.length === 0) {
    // Empty assistant turn — keep as empty-string content rather than
    // an empty content array. Anthropic rejects empty content arrays.
    return { role: 'assistant', content: '' };
  }
  return { role: 'assistant', content: blocks };
}

function translateReplayAssistantMessage(message: AssistantMessage): AnthropicWireMessage {
  const blocks: AnthropicContentBlock[] = [];
  for (const item of message.replay?.items ?? []) {
    if (item.type === 'message') {
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (part.type !== 'output_text') throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'Anthropic translator: unsupported replay message content' });
        blocks.push({ type: 'text', text: part.text });
      }
    } else if (item.type === 'reasoning') {
      const state = item.providerState?.find((entry) => entry.type === 'anthropic.thinking');
      if (state?.type !== 'anthropic.thinking') throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'Anthropic translator: unsupported replay reasoning state' });
      blocks.push({ type: 'thinking', thinking: item.content.map((part) => part.text).join(''), signature: state.signature });
    } else {
      blocks.push({ type: 'tool_use', id: item.callId, name: item.name, input: safeParseJson(item.arguments) });
    }
  }
  if (blocks.length === 0) throw new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message: 'Anthropic translator: empty assistant replay' });
  return { role: 'assistant', content: blocks };
}

function safeParseJson(s: string): unknown {
  try {
    return s === '' ? {} : JSON.parse(s);
  } catch {
    return s;
  }
}

function translateTool(tool: ToolDef): AnthropicToolDef {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.jsonSchema,
    ...(tool.strictCompatible === undefined ? {} : { strict: tool.strictCompatible }),
    ...cacheControl(tool.promptCacheBreakpoint),
  };
}

// A breakpoint the caller placed goes out as the canonical encoder sends it:
// members a decoder kept beside `type` and `ttl`, never over those two.
function cacheControl(breakpoint: PromptCacheBreakpoint | undefined): { readonly cache_control?: AnthropicCacheControl } {
  if (breakpoint === undefined) return {};
  return {
    cache_control: {
      ...breakpoint.extensions?.['anthropic.messages'],
      type: 'ephemeral',
      ...(breakpoint.ttl !== undefined ? { ttl: breakpoint.ttl } : {}),
    },
  };
}

// `disableParallel` (= `!parallelToolCalls`, undefined when
// unset) threads onto the result as the INVERTED `disable_parallel_tool_use` flag.
// Each branch builds the literal directly with a conditional spread (no spread of
// the union — keeps it `exactOptionalPropertyTypes`-clean, zero `as`). Type `none`
// NEVER carries the flag — Anthropic 400s `tool_choice.none.disable_parallel_tool_use`.
function translateToolChoice(choice: ToolChoice, disableParallel?: boolean): AnthropicToolChoice {
  const flag = disableParallel !== undefined ? { disable_parallel_tool_use: disableParallel } : {};
  if (choice === 'auto') return { type: 'auto', ...flag };
  if (choice === 'none') return { type: 'none' };
  if (choice === 'required') return { type: 'any', ...flag };
  return { type: 'tool', name: choice.name, ...flag };
}

// Effort-mode budgets from AA's `_AnthropicMixin.translate_workload` reasoning
// defaults; `minimal` sits on Anthropic's 1024 floor. `xhigh`/`max` have no
// manual tier — they need adaptive thinking (`output_config.effort`). Provider
// authors who need richer mapping should declare `reasoningEffortMap` and
// expose `mapReasoningEffort`; v0.1 ships the static table.
const EFFORT_BUDGET_TOKENS: Readonly<Partial<Record<ReasoningEffort, number>>> = {
  minimal: 1024,
  low: 1024,
  medium: 4096,
  high: 16384,
};

// `output_config.effort` levels Anthropic accepts alongside adaptive thinking.
const ADAPTIVE_EFFORTS: ReadonlySet<ReasoningEffort> = new Set(OUTPUT_EFFORTS);

function unsupportedRequest(message: string): ConfigurationError {
  return new ConfigurationError({
    kind: 'Configuration',
    subkind: 'UnsupportedRequest',
    message: `Anthropic translator: ${message}`,
  });
}

function translateThinking(
  reasoning: ChatRequest['reasoning'],
  model: string,
  messagesWire: AnthropicMessagesWire | undefined
): AnthropicThinkingConfig | undefined {
  // `includeThoughts` is a Google control, addressed to another route.
  if (reasoning === undefined) return messagesWire?.omittedReasoning === 'adaptive' ? { type: 'adaptive' } : undefined;
  const extension = reasoning.extensions?.['anthropic.messages'] ?? {};
  const mergeExtension = (typed: AnthropicThinkingConfig): AnthropicThinkingConfig => {
    for (const key of Object.keys(extension)) {
      if (key in typed) throw unsupportedRequest(`reasoning extension cannot override "${key}"`);
    }
    return { ...typed, ...extension };
  };
  const display = reasoning.display !== undefined ? { display: reasoning.display } : {};
  if (reasoning.mode === 'adaptive') {
    if (reasoning.budgetTokens !== undefined) {
      throw unsupportedRequest('adaptive thinking cannot include a manual token budget');
    }
    if (reasoning.effort !== undefined && !ADAPTIVE_EFFORTS.has(reasoning.effort)) {
      throw unsupportedRequest(
        `reasoning.effort "${reasoning.effort}" is not an output_config.effort level; use ${[...ADAPTIVE_EFFORTS].join(', ')}`
      );
    }
    return mergeExtension({ type: 'adaptive', ...display });
  }
  // Anthropic Extended Thinking takes an explicit `budget_tokens`.
  // Canonical `reasoning.budgetTokens` maps 1:1.
  if (reasoning.budgetTokens !== undefined) {
    return mergeExtension({ type: 'enabled', budget_tokens: reasoning.budgetTokens, ...display });
  }
  if (reasoning.effort === undefined || reasoning.effort === 'none') {
    if (reasoning.display !== undefined || Object.keys(extension).length > 0) {
      throw unsupportedRequest('reasoning display/extensions require a thinking mode');
    }
    if (reasoning.effort !== 'none') return undefined;
    if (messagesWire === undefined) {
      throw unsupportedRequest(`turning thinking off on "${model}" needs a reviewed Anthropic wire capability for this deployment`);
    }
    const support = messagesWire.disabledThinking;
    if (support === 'refused') {
      throw unsupportedRequest(`"${model}" cannot turn thinking off; drop reasoning.effort "none" or choose another model`);
    }
    return support === 'accepted' ? { type: 'disabled' } : undefined;
  }
  const budget = EFFORT_BUDGET_TOKENS[reasoning.effort];
  if (budget === undefined) {
    throw unsupportedRequest(
      `reasoning.effort "${reasoning.effort}" has no manual thinking budget; use adaptive thinking or reasoning.budgetTokens`
    );
  }
  return mergeExtension({ type: 'enabled', budget_tokens: budget, ...display });
}

function translateOutputConfig(
  reasoning: ChatRequest['reasoning'],
  existing: unknown
): Readonly<Record<string, unknown>> | undefined {
  if (reasoning?.mode !== 'adaptive' || reasoning.effort === undefined) return undefined;
  return { ...(isRecord(existing) ? existing : {}), effort: reasoning.effort };
}

// ── Response side ─────────────────────────────────────────────────────

export interface AnthropicMessagesResponse {
  readonly id: string;
  readonly model: string;
  readonly role: 'assistant';
  readonly content: ReadonlyArray<AnthropicResponseBlock>;
  readonly stop_reason: string | null;
  readonly stop_sequence?: string | null;
  readonly usage: AnthropicUsage;
}

export type AnthropicResponseBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'tool_use'; readonly id: string; readonly name: string; readonly input: unknown }
  | { readonly type: 'thinking'; readonly thinking: string; readonly signature?: string };

export interface AnthropicUsage {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_creation_input_tokens?: number;
  readonly cache_read_input_tokens?: number;
  readonly output_tokens_details?: { readonly thinking_tokens: number } | null;
}

export function fromNative(raw: AnthropicMessagesResponse, providerName: string, keepRaw: boolean): ChatResponse {
  if (raw.content.length === 0 && raw.stop_reason !== 'refusal' && !isSchemaFailure(raw.stop_reason)) {
    // 200 OK with no content blocks — upstream malformation. Surface
    // as ServerError so the retry policy can engage; omit `statusCode`
    // since HTTP succeeded (attaching 200 would be a contradiction).
    throw new ServerError({
      kind: 'Provider',
      subkind: 'ServerError',
      provider: providerName,
      model: raw.model,
      message: `${providerName}: upstream returned 200 with no content blocks`,
    });
  }
  let text = '';
  let reasoning: string | undefined;
  let reasoningSignature: string | undefined;
  const toolCalls: ToolCall[] = [];
  const replayItems: AssistantReplayItem[] = [];
  const assistantMessageId = `assistant_${raw.id}`;
  for (const block of raw.content) {
    switch (block.type) {
      case 'text':
        text += block.text;
        replayItems.push({ type: 'message', id: `message_${replayItems.length}`, idSource: 'router', assistantMessageId, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: block.text, annotations: [] }] });
        break;
      case 'thinking':
        // Anthropic streams thinking as its own block-type. Concatenate
        // across blocks if multiple appear (rare; usually one per turn).
        reasoning = (reasoning ?? '') + block.thinking;
        if (block.signature !== undefined) reasoningSignature = block.signature;
        replayItems.push({ type: 'reasoning', id: `reasoning_${replayItems.length}`, idSource: 'router', assistantMessageId, status: 'completed', content: [{ type: 'reasoning_text', text: block.thinking }], summary: [], ...(block.signature === undefined ? {} : { providerState: [{ type: 'anthropic.thinking', signature: block.signature }] }) });
        break;
      case 'tool_use':
        toolCalls.push({ id: block.id, name: block.name, arguments: block.input });
        replayItems.push({ type: 'function_call', id: `call_${replayItems.length}`, idSource: 'router', assistantMessageId, status: 'completed', callId: block.id, callIdSource: 'provider', name: block.name, arguments: JSON.stringify(block.input) });
        break;
    }
  }
  const usage = translateUsage(raw.usage);
  const finishReason = mapStopReason(raw.stop_reason);
  const assistant = completeAssistant(text, toolCalls, reasoning, reasoningSignature, finishReason, assistantMessageId, replayItems);

  const response: ChatResponse = {
    id: raw.id,
    provider: providerName,
    model: raw.model,
    text,
    assistant,
    toolCalls,
    finishReason,
    usage,
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(reasoningSignature !== undefined ? { reasoningSignature } : {}),
    ...(keepRaw ? { raw } : {}),
  };
  return response;
}

/** The native Messages response is complete only for ordinary and tool turns. */
function completeAssistant(
  content: string,
  toolCalls: ReadonlyArray<ToolCall>,
  reasoning: string | undefined,
  reasoningSignature: string | undefined,
  finishReason: FinishReason,
  assistantMessageId: string,
  replayItems: ReadonlyArray<AssistantReplayItem>,
): AssistantMessage | null {
  if (finishReason !== 'stop' && finishReason !== 'tool_calls') return null;
  return {
    role: 'assistant',
    content,
    toolCalls,
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(reasoningSignature !== undefined ? { reasoningSignature } : {}),
    replay: { schemaVersion: 1, assistantMessageId, items: replayItems },
  };
}

export function mapStopReason(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'max_tokens':
    case 'model_context_window_exceeded':
    case 'schema_enforcement_failed':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'refusal':
      return 'content_filter';
    default:
      return 'stop';
  }
}

function translateUsage(usage: AnthropicUsage): Usage {
  const outputTokens = usage.output_tokens;
  // Anthropic's "input_tokens" excludes cache reads/writes (the cached
  // tokens billed at a separate rate). Sum them into the canonical
  // total so usage accounting reflects what the request actually cost
  // to send.
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheCreation = usage.cache_creation_input_tokens ?? 0;
  const inputTokens = usage.input_tokens + cacheRead + cacheCreation;
  const totalTokens = inputTokens + outputTokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(usage.cache_read_input_tokens !== undefined ? { cachedInputTokens: usage.cache_read_input_tokens } : {}),
    ...(usage.output_tokens_details?.thinking_tokens !== undefined
      ? { reasoningOutputTokens: usage.output_tokens_details.thinking_tokens }
      : {}),
    ...(usage.cache_creation_input_tokens !== undefined
      ? { cacheCreationInputTokens: usage.cache_creation_input_tokens }
      : {}),
  };
}
