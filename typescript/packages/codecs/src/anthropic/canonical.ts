import { AnthropicSearches, citationAnnotation, validAnthropicSearchOptions } from './web-search.js';
import { encodeMcpServers } from './mcp-servers.js';
import {
  CanonicalStreamAccumulator,
  FidelityError,
  canonicalJson,
  analyzeFunctionInputSchemas,
  createCanonicalIdGenerator,
  applyProviderDegradations,
  evaluateProviderConstraints,
  fidelityReport,
  mergeFidelityReports,
  analyzeReasoningEffort,
  normalizeProviderUsage,
  ProviderUsageAccumulator,
  type CanonicalResponse,
  type CanonicalStreamEvent,
  type CanonicalResponseRequest,
  type FidelityIssue,
  type FidelityPolicy,
  type FunctionInputSchemaTarget,
  type InputContentPart,
  type InputItem,
  type JsonObject,
  type JsonValue,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type OutputContentPart,
  type OutputItem,
  type PromptCacheBreakpoint,
  type ProviderIngressContext,
  type ProviderEgressContext,
  type ProviderConstraint,
  type ProviderProfile,
  type ProviderRequestAnalysis,
  type ProviderRequestFeature,
  type Termination,
  type ToolDefinition,
  type Usage,
} from '@tokedex/core/ir';
import { createFromWire, finite, object, string, toWire } from '../shared/wire.js';
import { textFileContent, textFileMime } from '../shared/text-file.js';
import { hasNativeRequestEnvelope } from './compiled-native.js';
import type { MessagesThinkingOrigin } from './thinking-origin.js';
import { resolveAnthropicMaxOutputTokens } from './max-output-tokens.js';
export { resolveAnthropicMaxOutputTokens } from './max-output-tokens.js';
import {
  cappedManualBudget,
  MANUAL_EFFORT_BUDGET_LADDER,
  MANUAL_EFFORT_BUDGET_TOKENS,
  adaptiveManualBudgetTier,
  ADAPTIVE_DEFAULT_EFFORT,
} from './thinking-support.js';
import { messagesWireSupport, type AnthropicMessagesWire } from './messages-wire.js';
import { responseStatus } from '../shared/termination.js';
import { knownAnthropicErrorType } from './errors.js';
import { allowsEmptyAnthropicContent, validateAnthropicMessageResponse } from './response-validation.js';
import { streamReasoningCount, validateAnthropicStreamEvent, type AnthropicStreamHost } from './stream-validation.js';
import { unsupportedPdfDetailIssues } from '../shared/file-detail.js';
import { isImageFile, omittedFileNameIssues } from '../shared/file-name.js';
import { refuseNonImageInImage } from '../shared/image-carrier.js';
import { originalImageDetailIssues } from '../shared/original-image-detail.js';
import { foreignFileReferenceIssues } from '../shared/file-reference.js';

export type AnthropicCanonicalBody = Readonly<Record<string, unknown>>;

const fromWire = createFromWire('Anthropic wire value is not JSON');

// An uploaded file goes by its Files API ID, as an image or a document; the
// request analysis refuses one another provider holds, and the client sends
// the Files API beta beside it.
function source(part: Extract<InputContentPart, { type: 'input_image' | 'input_file' }>): unknown {
  const source = part.source;
  if (source.type === 'base64') return { type: 'base64', media_type: source.mediaType, data: source.data };
  if (source.type === 'url') return { type: 'url', url: source.url };
  return { type: 'file', file_id: source.fileId };
}

// Members a decoder kept beside `type` and `ttl` go back out verbatim, never
// over the two canonical ones.
function cacheControl(breakpoint: PromptCacheBreakpoint | undefined): { readonly cache_control?: Record<string, unknown> } {
  if (breakpoint === undefined) return {};
  return {
    cache_control: {
      ...breakpoint.extensions?.['anthropic.messages'],
      type: 'ephemeral',
      ...(breakpoint.ttl !== undefined ? { ttl: breakpoint.ttl } : {}),
    },
  };
}

// The `context` and `citations` a Messages document carried, sent back as they came.
function documentFields(part: InputContentPart): Record<string, unknown> {
  const fields = part.extensions?.['anthropic.messages'];
  const citations = fields?.['citations'];
  return {
    ...(typeof fields?.['context'] === 'string' ? { context: fields['context'] } : {}),
    ...(typeof citations === 'object' && citations !== null && !Array.isArray(citations) ? { citations } : {}),
  };
}

// Anthropic takes an image file as an image block, a PDF as a base64 or URL
// document and text as a text document; uploaded files keep their ID.
function fileBlock(part: Extract<InputContentPart, { type: 'input_file' }>, path: string): Record<string, unknown> {
  const mediaType = part.source.mediaType?.trim().toLowerCase() ?? '';
  // The request analysis reports the name an image block cannot carry.
  if (mediaType.startsWith('image/')) {
    refuseNonImageInImage(part.source, path);
    return { type: 'image', source: source(part) };
  }
  const title = part.filename ? { title: part.filename } : {};
  if (part.source.type !== 'base64' || mediaType === 'application/pdf') return { type: 'document', source: source(part), ...title, ...documentFields(part) };
  if (textFileMime(mediaType)) return { type: 'document', source: { type: 'text', media_type: 'text/plain', data: textFileContent(part.source.data, path) }, ...title, ...documentFields(part) };
  throw new FidelityError([{ path, feature: 'input_file', fidelity: 'unsupported', reason: `Anthropic documents accept PDF or UTF-8 text, not ${part.source.mediaType}` }]);
}

function inputBlock(part: InputContentPart, path: string): unknown {
  const cache = cacheControl('promptCacheBreakpoint' in part ? part.promptCacheBreakpoint : undefined);
  if (part.type === 'input_text') return { type: 'text', text: part.text, ...cache };
  if (part.type === 'input_image') {
    refuseNonImageInImage(part.source, path);
    return { type: 'image', source: source(part), ...cache };
  }
  if (part.type === 'input_file') return { ...fileBlock(part, path), ...cache };
  throw new FidelityError([{ path, feature: part.type, fidelity: 'unsupported' }]);
}

type ContentSourceBlock = Extract<InputContentPart, { type: 'input_image' | 'input_file' }>;

function contentSourcePlace(part: InputContentPart | undefined): { readonly block: number; readonly blocks: number; readonly text: boolean } | undefined {
  const place = part?.extensions?.['anthropic.messages']?.['contentSource'];
  if (typeof place !== 'object' || place === null || Array.isArray(place)) return undefined;
  const { block, blocks, text } = place as JsonObject;
  return typeof block === 'number' && typeof blocks === 'number' ? { block, blocks, text: text === true } : undefined;
}

// The parts of one `content` source document, while every block its decoder
// placed is still there in order; otherwise each part is sent as its own block.
function contentSourceDocument(parts: readonly InputContentPart[], start: number): readonly ContentSourceBlock[] | undefined {
  const first = contentSourcePlace(parts[start]);
  if (first?.block !== 0) return undefined;
  const members = parts.slice(start, start + first.blocks);
  const whole = members.length === first.blocks && members.every((part, index) => {
    const place = contentSourcePlace(part);
    return place?.block === index && place.blocks === first.blocks
      && (part.type === 'input_image' || (part.type === 'input_file' && part.source.type === 'base64' && part.source.mediaType === 'text/plain'));
  });
  return whole ? members as readonly ContentSourceBlock[] : undefined;
}

function contentSourceBlock(parts: readonly ContentSourceBlock[], path: (index: number) => string): Record<string, unknown> {
  const content = parts.map((part, index) => {
    if (part.type === 'input_file' && part.source.type === 'base64') return { type: 'text', text: textFileContent(part.source.data, path(index)) };
    // A content document's image is an image block like any other.
    refuseNonImageInImage(part.source, path(index));
    return { type: 'image', source: source(part) };
  });
  const [first] = parts;
  const title = first?.extensions?.['anthropic.messages']?.['title'];
  const last = parts.at(-1);
  return {
    type: 'document',
    source: { type: 'content', content: contentSourcePlace(first)?.text === true && content.length === 1 && content[0]!.type === 'text' ? content[0]!.text : content },
    ...(typeof title === 'string' ? { title } : {}),
    ...(first === undefined ? {} : documentFields(first)),
    ...cacheControl(last?.promptCacheBreakpoint),
  };
}

function inputBlocks(parts: readonly InputContentPart[], path: string): unknown[] {
  const blocks: unknown[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const start = index;
    const document = contentSourceDocument(parts, start);
    if (document === undefined) {
      blocks.push(inputBlock(parts[index]!, `${path}[${index}]`));
      continue;
    }
    blocks.push(contentSourceBlock(document, (offset) => `${path}[${start + offset}]`));
    index += document.length - 1;
  }
  return blocks;
}

function isToolResultBlock(block: unknown): boolean {
  return typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool_result';
}

function isBlankTextBlock(block: unknown): boolean {
  if (typeof block !== 'object' || block === null || (block as { type?: unknown }).type !== 'text') return false;
  const text = (block as { text?: unknown }).text;
  return typeof text === 'string' && text.trim() === '';
}

function assistantBlocks(item: InputItem, path: string, origin: MessagesThinkingOrigin): unknown[] {
  if (item.type === 'web_search_call') {
    const pair = item.extensions?.['anthropic.messages'];
    if (pair !== undefined) {
      const call = object(pair['call'], path);
      const result = object(pair['result'], path);
      if (call['type'] === 'server_tool_use' && call['name'] === 'web_search' && call['id'] === item.id
        && result['type'] === 'web_search_tool_result' && result['tool_use_id'] === item.id) return [call, result];
    }
    throw new FidelityError([{ path, feature: 'missing native web search result', fidelity: 'unsupported' }]);
  }
  if (item.type === 'message' && item.role === 'assistant') {
    if (item.name !== undefined) throw new FidelityError([{ path, feature: 'named assistant message', fidelity: 'unsupported' }]);
    const content = typeof item.content === 'string' ? [{ type: 'output_text' as const, text: item.content, annotations: [] }] : item.content;
    return content.map((part, index) => {
      if (part.type === 'output_text') {
        if (part.providerState !== undefined) throw new FidelityError([{ path: `${path}.content[${index}].providerState`, feature: 'non-Anthropic text replay state', fidelity: 'unsupported' }]);
        if (part.logprobs !== undefined) throw new FidelityError([{ path: `${path}.content[${index}].logprobs`, feature: 'logprobs', fidelity: 'unsupported' }]);
        return { type: 'text', text: part.text, ...(part.annotations.length > 0 ? { citations: part.annotations.map((entry) => entry.type === 'provider_citation' && entry.dialect === 'anthropic.messages' ? entry.citation : (() => { throw new FidelityError([{ path: `${path}.content[${index}].annotations`, feature: entry.type, fidelity: 'unsupported' }]); })()) } : {}) };
      }
      if (part.type === 'refusal') throw new FidelityError([{ path: `${path}.content[${index}]`, feature: 'refusal', fidelity: 'unsupported' }]);
      throw new FidelityError([{ path: `${path}.content[${index}]`, feature: part.type, fidelity: 'unsupported' }]);
    });
  }
  if (item.type === 'reasoning') {
    const replayStateHead = item.providerState?.[0];
    if (replayStateHead?.type === 'openai.reasoning') throw new FidelityError([{
      code: 'provider.fidelity.anthropic.encrypted_reasoning_replay',
      path: `${path}.providerState`,
      relatedPaths: [`${path}.id`],
      feature: 'OpenAI encrypted reasoning or compaction replay state',
      fidelity: 'unsupported',
      reason: 'Anthropic cannot interpret or replay OpenAI encrypted reasoning or compaction state.',
    }]);
    if (item.encryptedContent != null) throw new FidelityError([{
      code: 'provider.fidelity.anthropic.encrypted_reasoning_replay',
      path: item.providerState !== undefined ? `${path}.providerState` : `${path}.encryptedContent`,
      relatedPaths: [`${path}.id`],
      feature: 'OpenAI encrypted reasoning or compaction replay state',
      fidelity: 'unsupported',
      reason: 'Anthropic cannot interpret or replay OpenAI encrypted reasoning or compaction state.',
    }]);
    if (replayStateHead?.type === 'xai.reasoning') throw new FidelityError([{
      code: 'provider.fidelity.anthropic.encrypted_reasoning_replay',
      path: `${path}.providerState`,
      relatedPaths: [`${path}.id`],
      feature: 'xAI encrypted reasoning replay state',
      fidelity: 'unsupported',
      reason: 'Anthropic cannot interpret or replay xAI encrypted reasoning.',
    }]);
    if (replayStateHead !== undefined && replayStateHead.type !== `${origin}.thinking`
      && !(origin === 'anthropic' && replayStateHead.type === 'anthropic.redacted_thinking')) {
      throw new FidelityError([{ path: `${path}.providerState`, feature: 'foreign signed reasoning state', fidelity: 'unsupported' }]);
    }
    if (item.summary.length > 0 && replayStateHead?.type !== `${origin}.thinking` && replayStateHead?.type !== 'anthropic.redacted_thinking') throw new FidelityError([{
      code: 'provider.fidelity.anthropic.reasoning_summary_replay', path: `${path}.summary`, relatedPaths: [`${path}.id`], feature: 'OpenAI reasoning-summary replay', fidelity: 'unsupported',
      reason: 'Anthropic cannot replay an OpenAI Responses reasoning-summary item as native history.',
    }]);
    if (item.content.some((part) => part.providerState !== undefined)) throw new FidelityError([{ path: `${path}.content`, feature: 'content-level replay state on Anthropic reasoning', fidelity: 'unsupported' }]);
    const replayState = item.providerState;
    if (replayState === undefined) return [{ type: 'thinking', thinking: item.content.map((part) => part.text).join('') }];
    if (replayState.length !== 1) throw new FidelityError([{ path: `${path}.providerState`, feature: 'provider replay state cardinality', fidelity: 'unsupported' }]);
    const [state] = replayState;
    if (state.type === 'anthropic.thinking' || state.type === 'minimax.thinking') {
      // Public Responses egress projects the thinking text into summary parts
      // (public reasoning items carry no content), so a signed item that
      // round-tripped through the public wire arrives with empty content and
      // its text in summary. Accept both shapes; the text is identical, so
      // the signature stays valid.
      const [content] = item.content;
      const summaryText = item.summary.map((part) => part.text).join('');
      // An empty thinking text is a real provider shape: Anthropic emits
      // signature-only thinking blocks, and clients drop empty text parts on
      // passback, so empty content with an empty summary still replays.
      const thinking =
        item.content.length === 1 && content !== undefined ? content.text
        : item.content.length === 0 ? summaryText
        : undefined;
      if (thinking === undefined) throw new FidelityError([{ path: `${path}.content`, feature: 'signed Anthropic thinking block shape', fidelity: 'unsupported' }]);
      return [{ type: 'thinking', thinking, signature: state.signature }];
    }
    if (state.type === 'anthropic.redacted_thinking') {
      if (item.content.length !== 0) throw new FidelityError([{ path: `${path}.content`, feature: 'redacted Anthropic thinking with ordinary content', fidelity: 'unsupported' }]);
      return [{ type: 'redacted_thinking', data: state.data }];
    }
    throw new FidelityError([{ path: `${path}.providerState`, feature: 'non-Anthropic reasoning state', fidelity: 'unsupported' }]);
  }
  if (item.type === 'function_call') {
    if (item.namespace !== undefined || item.caller !== undefined || item.providerState !== undefined) throw new FidelityError([{ path, feature: 'function call metadata/replay state', fidelity: 'unsupported' }]);
    let input: unknown;
    try { input = item.arguments === '' ? {} : JSON.parse(item.arguments); }
    catch { throw new FidelityError([{ path: `${path}.arguments`, feature: 'malformed function arguments', fidelity: 'unsupported' }]); }
    return [{ type: 'tool_use', id: item.callId, name: item.name, input }];
  }
  if (item.type === 'custom_tool_call') {
    if (item.namespace !== undefined || item.caller !== undefined) throw new FidelityError([{ path, feature: 'custom tool call metadata', fidelity: 'unsupported' }]);
    return [{ type: 'tool_use', id: item.callId, name: item.name, input: { [CUSTOM_TOOL_INPUT]: item.input } }];
  }
  if (item.type === 'opaque' && item.dialect === 'anthropic.messages') return [item.data];
  return [];
}

function encodeHistory(request: CanonicalResponseRequest, origin: MessagesThinkingOrigin): { system?: unknown[]; messages: readonly unknown[] } {
  const input: InputItem[] = [];
  if (Array.isArray(request.instructions)) input.push(...request.instructions as readonly InputItem[]);
  else if (typeof request.instructions === 'string' && request.instructions !== '') input.push({ type: 'message', role: 'developer', content: request.instructions });
  if (typeof request.input === 'string') input.push({ type: 'message', role: 'user', content: request.input });
  else if (Array.isArray(request.input)) input.push(...request.input as readonly InputItem[]);
  else throw new FidelityError([{ path: '$.input', feature: (request.input as { readonly type: string }).type, fidelity: 'unsupported' }]);

  const system: unknown[] = [];
  const messages: { role: 'user' | 'assistant'; content: unknown[]; assistantMessageId?: string }[] = [];
  const closedAssistantGroups = new Set<string>();
  // Anthropic has no mid-conversation instruction. Hoisting one into `system`
  // changes the prompt prefix whenever a client adds one (Claude Code does on
  // every turn), so none of the history behind it caches. A non-leading
  // instruction therefore becomes text in the adjacent user turn, after any
  // tool results that turn opens with, since Anthropic requires those first.
  let conversationStarted = false;
  let pendingInstructions: unknown[] = [];
  const append = (role: 'user' | 'assistant', blocks: unknown[], assistantMessageId?: string): void => {
    blocks = blocks.map((block) => typeof block === 'object' && block !== null ? { ...block } : block);
    if (pendingInstructions.length > 0) {
      if (role === 'user' && !blocks.every(isToolResultBlock)) {
        blocks = [...pendingInstructions, ...blocks];
        pendingInstructions = [];
      } else if (role === 'assistant' && messages.at(-1)?.role === 'user') {
        messages.at(-1)!.content.push(...pendingInstructions);
        pendingInstructions = [];
      }
    }
    const prior = messages.at(-1);
    if (role === 'assistant') {
      if (assistantMessageId === undefined) throw new FidelityError([{ path: '$.input', feature: 'assistant item without assistantMessageId', fidelity: 'unsupported' }]);
      if (prior?.role === 'assistant' && prior.assistantMessageId === assistantMessageId) {
        prior.content.push(...blocks);
        return;
      }
      if (closedAssistantGroups.has(assistantMessageId)) throw new FidelityError([{ path: '$.input', feature: 'split assistantMessageId group', fidelity: 'unsupported' }]);
      if (prior?.role === 'assistant' && prior.assistantMessageId !== undefined) closedAssistantGroups.add(prior.assistantMessageId);
      messages.push({ role, content: [...blocks], assistantMessageId });
      return;
    }
    if (prior?.role === 'assistant' && prior.assistantMessageId !== undefined) closedAssistantGroups.add(prior.assistantMessageId);
    if (prior?.role === role) prior.content.push(...blocks);
    else messages.push({ role, content: [...blocks] });
  };
  // Anthropic's `system` takes text blocks only.
  const systemText = (blocks: readonly unknown[], path: string): readonly unknown[] => {
    if (blocks.some((block) => (block as { type?: unknown }).type !== 'text')) throw new FidelityError([{ path, feature: 'non-text system instruction', fidelity: 'unsupported' }]);
    return blocks;
  };
  input.forEach((item, index) => {
    const path = `$.input[${index}]`;
    if (item.type === 'message' && (item.role === 'system' || item.role === 'developer')) {
      if (item.name !== undefined) throw new FidelityError([{ path, feature: 'named system message', fidelity: 'unsupported' }]);
      const parts = typeof item.content === 'string' ? [{ type: 'text', text: item.content }] : inputBlocks(item.content, `${path}.content`);
      if (conversationStarted) pendingInstructions.push(...parts.filter((part) => !isBlankTextBlock(part)));
      else system.push(...systemText(parts, path));
      return;
    }
    if (item.type !== 'context_compaction' || item.encryptedContent !== undefined) conversationStarted = true;
    if (item.type === 'message' && item.role === 'user') {
      if (item.name !== undefined) throw new FidelityError([{ path, feature: 'named user message', fidelity: 'unsupported' }]);
      append('user', typeof item.content === 'string' ? [{ type: 'text', text: item.content }] : inputBlocks(item.content, `${path}.content`));
      return;
    }
    if (item.type === 'function_call_output') {
      if (item.namespace !== undefined || item.caller !== undefined) throw new FidelityError([{ path, feature: 'function result metadata', fidelity: 'unsupported' }]);
      const content = typeof item.output === 'string' ? item.output : inputBlocks(item.output, `${path}.output`);
      append('user', [{ type: 'tool_result', tool_use_id: item.callId, content, ...(item.isError != null ? { is_error: item.isError } : {}), ...cacheControl(item.promptCacheBreakpoint) }]);
      return;
    }
    if (item.type === 'custom_tool_call_output') {
      if (item.caller !== undefined) throw new FidelityError([{ path, feature: 'custom tool result metadata', fidelity: 'unsupported' }]);
      const content = typeof item.output === 'string' ? item.output : inputBlocks(item.output, `${path}.output`);
      append('user', [{ type: 'tool_result', tool_use_id: item.callId, content }]);
      return;
    }
    if (item.type === 'compaction') throw new FidelityError([{
      code: 'provider.fidelity.anthropic.openai_compaction_state', path, relatedPaths: [`${path}.id`], feature: 'OpenAI encrypted compaction state', fidelity: 'unsupported',
      reason: 'Anthropic cannot interpret or replay OpenAI encrypted compaction state.',
    }]);
    if (item.type === 'context_compaction') {
      if (item.encryptedContent !== undefined) throw new FidelityError([{
        code: 'provider.fidelity.anthropic.openai_compaction_state', path, relatedPaths: [`${path}.id`], feature: 'OpenAI encrypted context-compaction state', fidelity: 'unsupported',
        reason: 'Anthropic cannot interpret or replay OpenAI encrypted compaction state.',
      }]);
      return;
    }
    const blocks = assistantBlocks(item, path, origin);
    if (blocks.length === 0) throw new FidelityError([{ path, feature: item.type, fidelity: 'unsupported' }]);
    const assistantMessageId = 'assistantMessageId' in item && typeof item.assistantMessageId === 'string'
      ? item.assistantMessageId
      : undefined;
    append('assistant', blocks, assistantMessageId);
  });
  if (pendingInstructions.length > 0) {
    // A trailing assistant turn is a prefill; a user turn after it would end
    // the prefill, so only then does the instruction fall back to `system`.
    const last = messages.at(-1);
    if (last?.role === 'user') last.content.push(...pendingInstructions);
    else system.push(...systemText(pendingInstructions, '$.input'));
  }
  if (request.text?.verbosity != null) {
    const instruction = request.text.verbosity === 'low'
      ? 'Keep the response concise.'
      : request.text.verbosity === 'high'
        ? 'Provide a detailed response.'
        : 'Use a moderate level of detail.';
    system.push({ type: 'text', text: instruction });
  }
  if (request.promptCache != null) {
    const cacheControl = {
      type: 'ephemeral',
      ...(request.promptCache.ttl != null ? { ttl: request.promptCache.ttl } : {}),
    };
    const target = messages.at(-1)?.content.at(-1) ?? system.at(-1);
    if (typeof target === 'object' && target !== null) Object.assign(target, { cache_control: cacheControl });
  }
  return { ...(system.length > 0 ? { system } : {}), messages: messages.map(({ assistantMessageId: _assistantMessageId, ...message }) => message) };
}

// Anthropic has no custom tool, so one is sent as a function tool taking a
// single string. Its calls come back as `tool_use` blocks under the same name,
// which the decoders turn back into custom tool calls; the names are what tie
// the two together, so a request may not declare one name twice.
const CUSTOM_TOOL_INPUT = 'input';

function duplicateToolNames(tools: readonly ToolDefinition[] | null | undefined): readonly FidelityIssue[] {
  const seen = new Set<string>();
  const issues: FidelityIssue[] = [];
  (tools ?? []).forEach((tool, index) => {
    if (tool.type !== 'function' && tool.type !== 'custom') return;
    if (seen.has(tool.name)) issues.push({ path: `$.tools[${index}].name`, feature: 'tool name declared twice', fidelity: 'unsupported' });
    seen.add(tool.name);
  });
  return issues;
}

/** The custom tool names a request declares, for the decoders. */
export function anthropicCustomToolNames(request: CanonicalResponseRequest): ReadonlySet<string> {
  return new Set((request.tools ?? []).flatMap((tool) => tool.type === 'custom' ? [tool.name] : []));
}

/** A declared custom tool's call: the string its single input carries. */
function customToolInput(input: unknown, name: string): string {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new TypeError(`Anthropic custom tool ${name} call input is not an object`);
  const keys = Object.keys(input);
  const value = (input as Record<string, unknown>)[CUSTOM_TOOL_INPUT];
  if (keys.length !== 1 || typeof value !== 'string') throw new TypeError(`Anthropic custom tool ${name} call input is not a single string`);
  return value;
}

// The engine has already admitted the target and disclosed any change to
// search access. Raw native requests keep their original response blocks.
export function translatesAnthropicWebSearch(request: CanonicalResponseRequest, policy: FidelityPolicy): boolean {
  if (policy !== 'best_effort' || hasNativeRequestEnvelope(request)) return false;
  const searches = request.tools?.filter((tool) => tool.type === 'web_search' || tool.type === 'web_search_preview');
  return searches?.length === 1 && searches[0]?.type === 'web_search'
    && (Object.keys(searches[0]).length === 1 || validAnthropicSearchOptions(searches[0]) !== undefined);
}

function encodeTool(tool: ToolDefinition, index: number): unknown {
  if (tool.type === 'function') {
    if (tool.outputSchema != null || tool.allowedCallers != null || tool.deferLoading != null) throw new FidelityError([{ path: `$.tools[${index}]`, feature: 'Responses-only function tool controls', fidelity: 'unsupported' }]);
    return { name: tool.name, ...(tool.description != null ? { description: tool.description } : {}), input_schema: tool.parameters, ...(tool.strict != null ? { strict: tool.strict } : {}), ...cacheControl(tool.promptCacheBreakpoint) };
  }
  if (tool.type === 'custom') {
    return {
      name: tool.name,
      ...(tool.description != null ? { description: tool.description } : {}),
      input_schema: {
        type: 'object',
        properties: {
          [CUSTOM_TOOL_INPUT]: {
            type: 'string',
            ...(tool.format != null ? { description: `Input constrained by the caller's custom format: ${JSON.stringify(canonicalJson(tool.format))}` } : {}),
          },
        },
        required: [CUSTOM_TOOL_INPUT],
        additionalProperties: false,
      },
    };
  }
  if (tool.type === 'web_search' || tool.type === 'web_search_preview') {
    if (tool.extensions !== undefined) {
      const options = validAnthropicSearchOptions(tool);
      if (options === undefined) throw new FidelityError([{ path: `$.tools[${index}]`, feature: 'unsupported web search controls', fidelity: 'unsupported' }]);
      return { type: 'web_search_20250305', name: 'web_search', ...options };
    }
    const { type: _type, ...fields } = tool;
    return { ...(toWire(fields as unknown as JsonValue) as object), type: 'web_search_20250305', name: 'web_search' };
  }
  throw new FidelityError([{ path: `$.tools[${index}]`, feature: tool.type, fidelity: 'unsupported' }]);
}

const UNSUPPORTED: readonly (keyof CanonicalResponseRequest)[] = [
  'background', 'conversation', 'previousResponseId', 'prompt', 'store', 'truncation',
  'candidateCount', 'logprobs', 'modalities', 'audio', 'bestOf', 'echo', 'suffix', 'frequencyPenalty',
  'presencePenalty', 'logitBias', 'seed', 'maxToolCalls', 'include',
];

function anthropicToolChoice(request: CanonicalResponseRequest, policy: FidelityPolicy): Record<string, unknown> | undefined {
  let choice: Record<string, unknown> | undefined;
  if (request.toolChoice != null) {
    if (typeof request.toolChoice === 'string') choice = { type: request.toolChoice === 'required' ? 'any' : request.toolChoice };
    else if (request.toolChoice.type === 'web_search' && translatesAnthropicWebSearch(request, policy)) choice = { type: 'tool', name: 'web_search' };
    else if ((request.toolChoice.type === 'function' || request.toolChoice.type === 'custom') && request.toolChoice.name !== undefined) choice = { type: 'tool', name: request.toolChoice.name };
    else throw new FidelityError([{ path: '$.toolChoice', feature: request.toolChoice.type, fidelity: 'unsupported' }]);
  }
  if (request.parallelToolCalls != null && request.tools != null && request.tools.length > 0) {
    choice ??= { type: 'auto' };
    // Structured output forces a single call regardless of parallelToolCalls.
    const structured = request.text?.format?.type === 'json_schema';
    if (choice['type'] !== 'none') choice = { ...choice, disable_parallel_tool_use: structured || !request.parallelToolCalls };
  }
  return choice;
}

function anthropicMetadata(request: CanonicalResponseRequest): Record<string, string> | undefined {
  const metadata = request.metadata ?? undefined;
  if (metadata !== undefined && Object.keys(metadata).some((key) => key !== 'user_id')) {
    throw new FidelityError([{ path: '$.metadata', feature: 'Anthropic metadata keys other than user_id', fidelity: 'unsupported' }]);
  }
  const metadataUser = metadata?.['user_id'];
  if (metadataUser !== undefined && request.user != null && metadataUser !== request.user) {
    throw new FidelityError([{ path: '$.user', feature: 'conflicting Anthropic metadata.user_id', fidelity: 'unsupported' }]);
  }
  const userId = request.user ?? metadataUser;
  return userId == null ? undefined : { user_id: userId };
}

type AnthropicThinking = Readonly<Record<string, JsonValue>>;

// A named effort on a model that 400s on `output_config.effort` becomes the
// equivalent manual thinking budget, so analysis, constraints and the wire
// body all see one manual-thinking request. Effort-capable models, explicit
// modes and explicit budgets pass through untouched.
//
// Refusals are FidelityErrors so the analyzer can report them as candidate
// admission issues rather than aborting a Group; only `encodeAnthropicRequest`
// lets them escape, and only after the analysis has already cleared the route.
function withManualEffortBudget(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): CanonicalResponseRequest {
  const reasoning = request.reasoning;
  if (reasoning == null || reasoning.mode != null || reasoning.budgetTokens != null) return request;
  const effort = reasoning.effort;
  // A numeric effort has no named tier and no Anthropic mapping at all; the
  // profile's own reasoning-effort analysis owns that refusal.
  if (effort == null || effort === 'none' || typeof effort !== 'string') return request;
  if (messagesWireSupport(wire, 'outputEffort', '$.reasoning') === 'accepted') return request;
  const refusal = (feature: string, relatedPaths?: readonly string[]): FidelityError => new FidelityError([{
    path: '$.reasoning.effort',
    ...(relatedPaths === undefined ? {} : { relatedPaths }),
    feature,
    fidelity: 'unsupported',
  }]);
  // With neither `output_config.effort` nor a `thinking` block, a named
  // effort cannot be expressed at all.
  if (messagesWireSupport(wire, 'thinkingBlock', '$.reasoning') === 'absent') {
    throw refusal(`reasoning effort "${effort}" on "${request.model}", which carries neither an output effort nor a thinking budget`);
  }
  const tier = MANUAL_EFFORT_BUDGET_TOKENS[effort as keyof typeof MANUAL_EFFORT_BUDGET_TOKENS];
  if (tier === undefined) {
    throw refusal(`reasoning effort "${effort}" on "${request.model}", which has no manual thinking tier for it`);
  }
  const budgetTokens = cappedManualBudget(tier, request.maxOutputTokens);
  if (budgetTokens === undefined) {
    throw refusal(
      `reasoning effort "${effort}" under a ${String(request.maxOutputTokens)}-token output maximum on "${request.model}", which leaves no room for the ${String(MANUAL_EFFORT_BUDGET_LADDER[0])}-token minimum thinking budget`,
      ['$.maxOutputTokens'],
    );
  }
  const { effort: _effort, ...rest } = reasoning;
  return { ...request, reasoning: { ...rest, budgetTokens } };
}

const ADAPTIVE_MANUAL_BUDGET_DEGRADATION = 'provider.degradation.anthropic.adaptive_thinking_manual_budget';

// Adaptive thinking bound for a model that takes only a manual budget. Effort
// `none` contradicts the mode and a numeric effort has no tier, so both keep
// the refusals they already get instead of falling back.
function adaptiveOnManualThinkingModel(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): boolean {
  const reasoning = request.reasoning;
  return reasoning?.mode === 'adaptive'
    && reasoning.budgetTokens == null
    && reasoning.effort !== 'none'
    && typeof reasoning.effort !== 'number'
    && messagesWireSupport(wire, 'adaptiveThinking', '$.reasoning') === 'absent';
}

// Adaptive thinking on a model without it becomes the manual budget of the
// requested effort, or of Anthropic's default effort when none is named,
// capped under a stated maximum exactly like a named effort's budget. The
// effort itself stays on the wire only where the model carries
// `output_config.effort`. This is lossy — the model thinks up to a fixed
// budget instead of choosing how much — so the analysis reports it as a
// degradation best effort has to approve.
//
// Refusals are FidelityErrors for the same reason as the named-effort
// fallback: the analysis turns them into candidate issues.
function withAdaptiveManualBudget(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): CanonicalResponseRequest {
  const reasoning = request.reasoning;
  if (reasoning == null || !adaptiveOnManualThinkingModel(request, wire)) return request;
  const { mode: _mode, effort: requested, ...rest } = reasoning;
  // A model without a thinking block has no fallback for adaptive thinking.
  if (messagesWireSupport(wire, 'thinkingBlock', '$.reasoning') === 'absent') {
    throw new FidelityError([{
      path: '$.reasoning.mode',
      feature: `adaptive thinking on "${request.model}", which carries no thinking block`,
      fidelity: 'unsupported',
    }]);
  }
  const effort = requested ?? ADAPTIVE_DEFAULT_EFFORT;
  const tier = adaptiveManualBudgetTier(String(effort), requested != null && messagesWireSupport(wire, 'outputEffort', '$.reasoning') === 'accepted');
  if (tier === undefined) {
    throw new FidelityError([{
      path: '$.reasoning.effort',
      relatedPaths: ['$.reasoning.mode'],
      feature: `adaptive thinking at reasoning effort "${String(effort)}" on "${request.model}", which has no manual thinking tier for it`,
      fidelity: 'unsupported',
    }]);
  }
  const budgetTokens = cappedManualBudget(tier, request.maxOutputTokens);
  if (budgetTokens === undefined) {
    throw new FidelityError([{
      path: '$.reasoning.mode',
      relatedPaths: ['$.maxOutputTokens'],
      feature: `adaptive thinking under a ${String(request.maxOutputTokens)}-token output maximum on "${request.model}", which leaves no room for the ${String(MANUAL_EFFORT_BUDGET_LADDER[0])}-token minimum thinking budget`,
      fidelity: 'unsupported',
    }]);
  }
  const outputEffort = requested != null && messagesWireSupport(wire, 'outputEffort', '$.reasoning') === 'accepted' ? { effort: requested } : {};
  return { ...request, reasoning: { ...rest, mode: 'manual', budgetTokens, ...outputEffort } };
}

const OUTPUT_EFFORT_OMITTED_DEGRADATION = 'provider.degradation.anthropic.output_effort_omitted';

const THINKING_BUDGET_OMITTED_DEGRADATION = 'provider.degradation.anthropic.thinking_budget_omitted';

interface ThinkingRewrite {
  readonly request: CanonicalResponseRequest;
  readonly adaptiveBudgeted: boolean;
  readonly outputEffortOmitted: boolean;
  /** A thinking budget beside an output effort left out for a host that refuses the pair. */
  readonly budgetOmitted?: boolean;
}

// The output effort a request carries beside its thinking: the canonical
// effort, or the native output effort a manual budget keeps as an option.
function statedOutputEffort(request: CanonicalResponseRequest): unknown {
  return request.reasoning?.effort ?? request.providerOptions?.anthropic?.outputConfig?.['effort'];
}

// A host that refuses a thinking budget beside an output effort gets adaptive
// thinking at that effort instead, the form Messages ingress gives the pair.
// Losing the budget is the degradation.
function budgetBesideEffortRefused(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): boolean {
  const effort = statedOutputEffort(request);
  return wire?.budgetWithEffort === 'refused' && request.reasoning?.budgetTokens != null
    && typeof effort === 'string' && effort !== 'none';
}

function withAdaptiveForRefusedPair(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): CanonicalResponseRequest {
  if (!budgetBesideEffortRefused(request, wire)) return request;
  if (messagesWireSupport(wire, 'adaptiveThinking', '$.reasoning') !== 'accepted') {
    throw new FidelityError([{ path: '$.reasoning.budgetTokens', feature: `a thinking budget beside an output effort on "${request.model}", which takes neither the pair nor adaptive thinking`, fidelity: 'unsupported' }]);
  }
  const { budgetTokens: _budget, ...rest } = request.reasoning!;
  return { ...request, reasoning: { ...rest, mode: 'adaptive' } };
}

// Messages ingress turns `enabled` + `output_config.effort` into adaptive
// thinking at that effort and keeps the caller's budget beside it as a
// same-dialect thinking field. A model with adaptive thinking takes the
// adaptive form, as it always has. A model without it gets the caller's own
// budget back as manual thinking, and the effort only where the model
// carries `output_config.effort`: dropping it elsewhere is the degradation.
function withPairedManualBudget(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): ThinkingRewrite {
  const unchanged = { request, adaptiveBudgeted: false, outputEffortOmitted: false };
  const reasoning = request.reasoning;
  const thinking = reasoning?.extensions?.['anthropic.messages'];
  const budgetTokens = thinking?.['budget_tokens'];
  if (reasoning == null || reasoning.mode !== 'adaptive' || typeof budgetTokens !== 'number') return unchanged;
  const { budget_tokens: _budget, ...thinkingFields } = thinking ?? {};
  const { 'anthropic.messages': _thinking, ...otherExtensions } = reasoning.extensions ?? {};
  const extensions = Object.keys(thinkingFields).length > 0 ? { ...otherExtensions, 'anthropic.messages': thinkingFields } : otherExtensions;
  const { extensions: _extensions, ...rest } = reasoning;
  const kept = { ...rest, ...(Object.keys(extensions).length > 0 ? { extensions } : {}) };
  if (messagesWireSupport(wire, 'adaptiveThinking', '$.reasoning') === 'accepted') {
    return { ...unchanged, request: { ...request, reasoning: kept }, budgetOmitted: wire?.budgetWithEffort === 'refused' };
  }
  const { effort, ...manual } = kept;
  const outputEffortOmitted = effort != null && messagesWireSupport(wire, 'outputEffort', '$.reasoning') === 'absent';
  return {
    request: { ...request, reasoning: { ...manual, mode: 'manual', budgetTokens, ...(effort == null || outputEffortOmitted ? {} : { effort }) } },
    adaptiveBudgeted: false,
    outputEffortOmitted,
  };
}

// The thinking rewrites the selected model's carriers need, in order. A
// preserved native request is replayed as its original body with the same
// manual-budget rewrite (see `rehydrateCompiledAnthropicRequest`), and its
// grammar never pairs a budget with an effort.
function rewriteThinking(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): ThinkingRewrite {
  if (hasNativeRequestEnvelope(request)) {
    // The replay makes the same change to the body (see `rehydrateCompiledAnthropicRequest`).
    const budgetOmitted = budgetBesideEffortRefused(request, wire);
    const adapted = withAdaptiveForRefusedPair(request, wire);
    const adaptiveBudgeted = adaptiveOnManualThinkingModel(adapted, wire);
    return { request: withManualEffortBudget(withAdaptiveManualBudget(adapted, wire), wire), adaptiveBudgeted, outputEffortOmitted: false, budgetOmitted };
  }
  const paired = withPairedManualBudget(request, wire);
  const budgetOmitted = paired.budgetOmitted === true || budgetBesideEffortRefused(paired.request, wire);
  const adapted = withAdaptiveForRefusedPair(paired.request, wire);
  const adaptiveBudgeted = adaptiveOnManualThinkingModel(adapted, wire);
  return { ...paired, request: withManualEffortBudget(withAdaptiveManualBudget(adapted, wire), wire), adaptiveBudgeted, budgetOmitted };
}

/** The same budget, effort and mode used by the encoder after admission. */
export function effectiveAnthropicThinking(request: CanonicalResponseRequest, wire: AnthropicMessagesWire): CanonicalResponseRequest {
  return rewriteThinking(request, wire).request;
}

function anthropicThinking(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): AnthropicThinking | undefined {
  const mode = request.reasoning?.mode;
  const budget = request.reasoning?.budgetTokens;
  const display = request.reasoning?.display;
  const extension = request.reasoning?.extensions?.['anthropic.messages'];
  if (request.reasoning?.effort === 'none') {
    const contradiction = mode != null
      ? { path: '$.reasoning.mode', feature: `${mode} thinking with reasoning effort none` }
      : budget != null
        ? { path: '$.reasoning.budgetTokens', feature: 'a thinking budget with reasoning effort none' }
        : Object.keys(request.reasoning.extensions ?? {}).length > 0
          ? { path: '$.reasoning.extensions', feature: 'a reasoning extension with reasoning effort none' }
          : undefined;
    if (contradiction !== undefined) throw new FidelityError([{ ...contradiction, fidelity: 'unsupported' }]);
  }
  const mergeExtension = (typed: AnthropicThinking | undefined): AnthropicThinking | undefined => {
    if (extension === undefined) return typed;
    if (typed === undefined) {
      throw new FidelityError([{
        path: '$.reasoning.extensions.anthropic.messages',
        feature: 'reasoning extension without an Anthropic thinking mode',
        fidelity: 'unsupported',
      }]);
    }
    for (const key of Object.keys(extension)) {
      if (key in typed) {
        throw new FidelityError([{
          path: `$.reasoning.extensions.anthropic.messages.${key}`,
          feature: 'canonical field override',
          fidelity: 'unsupported',
        }]);
      }
    }
    return { ...typed, ...extension };
  };
  const typed = (type: 'enabled' | 'adaptive', budgetTokens?: number): AnthropicThinking => {
    const result: Record<string, JsonValue> = { type };
    if (budgetTokens !== undefined) result['budget_tokens'] = budgetTokens;
    if (display !== undefined) result['display'] = display;
    return result;
  };
  if (mode === 'adaptive') {
    if (budget != null) {
      throw new FidelityError([{
        path: '$.reasoning',
        feature: 'adaptive thinking with a manual token budget',
        fidelity: 'unsupported',
      }]);
    }
    return mergeExtension(typed('adaptive'));
  }
  if (budget != null) return mergeExtension(typed('enabled', budget));
  if (mode === 'manual') {
    throw new FidelityError([{
      path: '$.reasoning.budgetTokens',
      feature: 'manual thinking without a token budget',
      fidelity: 'unsupported',
    }]);
  }
  if (request.reasoning?.display !== undefined) {
    throw new FidelityError([{
      path: '$.reasoning.display',
      feature: 'Anthropic thinking display without a thinking mode',
      fidelity: 'unsupported',
    }]);
  }
  if (request.reasoning?.effort === 'none' && extension === undefined) {
    const support = messagesWireSupport(wire, 'disabledThinking', '$.reasoning');
    if (support === 'refused') {
      throw new FidelityError([{
        path: '$.reasoning.effort',
        feature: `turning thinking off on "${request.model}"`,
        fidelity: 'unsupported',
      }]);
    }
    if (support === 'accepted') return { type: 'disabled' };
  }
  if (wire?.omittedReasoning === 'adaptive' && request.reasoning?.effort !== 'none' && extension === undefined) return typed('adaptive');
  return mergeExtension(undefined);
}

function extensionRecord(request: CanonicalResponseRequest): JsonObject | undefined {
  return request.extensions?.['anthropic.messages'];
}

function extensionObject(value: JsonValue | undefined): JsonObject | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as JsonObject;
}

function hasSyntheticStructuredOutput(request: CanonicalResponseRequest, profile: ProviderProfile): boolean {
  return request.text?.format?.type === 'json_schema'
    && profile.capabilities['structured_output'] === 'lossless_transform';
}

function deriveAnthropicRequestFeatures(
  request: CanonicalResponseRequest,
  profile: ProviderProfile,
): ReadonlySet<ProviderRequestFeature> {
  const features = new Set<ProviderRequestFeature>();
  const extension = extensionRecord(request);
  const extensionThinking = extensionObject(extension?.['thinking']);
  const thinkingType = request.reasoning?.mode === 'adaptive' && request.reasoning.budgetTokens == null
    ? 'adaptive'
    : request.reasoning?.budgetTokens != null
      ? 'enabled'
      : extensionThinking?.['type'];
  if (thinkingType === 'enabled') features.add('reasoning.manual');
  else if (thinkingType === 'adaptive') features.add('reasoning.adaptive');

  const syntheticStructuredOutput = hasSyntheticStructuredOutput(request, profile);
  if (syntheticStructuredOutput) features.add('structured_output.synthetic_forced_tool');
  else if (request.text?.format?.type === 'json_schema') features.add('structured_output.native');

  const extensionToolChoice = extensionObject(extension?.['toolChoice'] ?? extension?.['tool_choice']);
  const choice = request.toolChoice;
  if (choice === 'required' || extensionToolChoice?.['type'] === 'any') features.add('tool_choice.required');
  else if (choice === 'auto' || extensionToolChoice?.['type'] === 'auto') features.add('tool_choice.auto');
  else if (choice === 'none' || extensionToolChoice?.['type'] === 'none') features.add('tool_choice.none');
  else if (
    (choice !== null && typeof choice === 'object' && choice.type === 'function' && 'name' in choice && choice.name !== undefined)
    || (choice !== null && typeof choice === 'object' && choice.type === 'web_search')
    || extensionToolChoice?.['type'] === 'tool'
  ) features.add('tool_choice.named');
  else if (choice == null && extensionToolChoice === undefined && request.tools != null && request.tools.length > 0) {
    features.add('tool_choice.auto');
  }
  return features;
}

function syntheticStructuredOutputPlan(request: CanonicalResponseRequest): {
  readonly tools: readonly Record<string, unknown>[];
  readonly toolChoice: Record<string, unknown>;
} | undefined {
  const format = request.text?.format;
  if (format?.type !== 'json_schema') return undefined;
  return {
    tools: [{
      name: format.name,
      description: format.description ?? 'Use this tool to emit a response that matches the provided JSON schema.',
      input_schema: format.schema,
    }],
    toolChoice: { type: 'tool', name: format.name, disable_parallel_tool_use: true },
  };
}

export const ANTHROPIC_MANUAL_THINKING_CONSTRAINTS = [
  {
    code: 'provider.constraint.anthropic.manual_thinking_forced_tool_choice',
    when: {
      all: ['reasoning.manual'],
      any: ['tool_choice.required', 'tool_choice.named'],
    },
    fidelity: 'unsupported',
    diagnostic: {
      path: '$.toolChoice',
      relatedPaths: ['$.reasoning'],
      feature: 'manual thinking with forced tool choice',
      reason: 'This Anthropic profile accepts manual thinking only with auto or none tool choice.',
    },
  },
  {
    code: 'provider.constraint.anthropic.manual_thinking_synthetic_forced_tool',
    when: {
      all: ['reasoning.manual', 'structured_output.synthetic_forced_tool'],
    },
    fidelity: 'unsupported',
    diagnostic: {
      path: '$.text.format',
      relatedPaths: ['$.reasoning'],
      feature: 'manual thinking with forced-tool structured output',
      reason: 'This Anthropic structured-output strategy forces a tool and is incompatible with manual thinking.',
    },
  },
] as const satisfies readonly ProviderConstraint[];

// Controls a model's reviewed wire takes but ignores. Each keeps the report
// code the Chat hosts use for the same loss, so one disclosure names it.
const IGNORED_WIRE_CONTROLS = [
  {
    capability: 'parallelToolUse', signal: 'tools.parallel_false_ignored', code: 'provider.degradation.tools.parallel_false_unhonoured',
    path: '$.parallelToolCalls', feature: 'disabled parallel tool use',
    requested: (request: CanonicalResponseRequest) => request.parallelToolCalls === false && (request.tools?.length ?? 0) > 0,
  },
  {
    capability: 'stopSequences', signal: 'output.stop_sequences_ignored', code: 'provider.degradation.output.stop_sequences_unhonoured',
    path: '$.stop', feature: 'stop sequences',
    requested: (request: CanonicalResponseRequest) => typeof request.stop === 'string' ? request.stop.length > 0 : (request.stop?.length ?? 0) > 0,
  },
] as const;

/**
 * A choice the Messages wire sends as `any` (required) or `tool` (named): the
 * canonical choice, or one a native carrier merges into the body when the
 * canonical choice is absent.
 */
function forcedToolChoice(request: CanonicalResponseRequest): boolean {
  if (request.toolChoice === 'required' || (typeof request.toolChoice === 'object' && request.toolChoice !== null)) return true;
  return [extensionRecord(request), request.providerOptions?.other?.['anthropic']].some((carrier) => {
    const native = extensionObject(carrier?.['toolChoice'] ?? carrier?.['tool_choice']);
    return native?.['type'] === 'any' || native?.['type'] === 'tool';
  });
}

function ignoredWireControls(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined) {
  return IGNORED_WIRE_CONTROLS.filter((control) => wire?.[control.capability] === 'ignored' && control.requested(request));
}

export function analyzeAnthropicRequest(
  request: CanonicalResponseRequest,
  profile: ProviderProfile = ANTHROPIC_MESSAGES_PROFILE,
  policy: FidelityPolicy = 'strict',
  messagesWire?: AnthropicMessagesWire,
  origin: MessagesThinkingOrigin = 'anthropic',
): ProviderRequestAnalysis {
  const issues: FidelityIssue[] = [];
  // Rewriting a named effort onto the manual budget has to happen before the
  // rest of the analysis reads the request. A refusal here is a verdict on
  // this candidate, so it joins the issues and leaves the report unsupported
  // instead of escaping the analyzer and aborting the whole Group.
  // Adaptive thinking on a manual-only model is rewritten the same way, as is
  // an output effort beside a manual budget on a model without one, and each
  // rewrite is itself a degradation: strict refuses it by name, best effort
  // approves it through the profile rule.
  let adaptiveBudgeted = false;
  let outputEffortOmitted = false;
  let budgetOmitted: boolean | undefined = false;
  try {
    ({ request, adaptiveBudgeted, outputEffortOmitted, budgetOmitted } = rewriteThinking(request, messagesWire));
  } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  if (adaptiveBudgeted) issues.push({
    code: ADAPTIVE_MANUAL_BUDGET_DEGRADATION,
    path: '$.reasoning.mode',
    feature: `adaptive thinking on "${request.model}", which takes only a manual thinking budget`,
    fidelity: 'unsupported',
    reason: 'The model has no adaptive thinking; best effort sends a manual thinking budget sized from the requested effort instead.',
  });
  // Reported at the mode, the reviewed advisory leaf: the canonical request
  // is adaptive, and only the caller's paired effort is lost on the way back.
  if (outputEffortOmitted) issues.push({
    code: OUTPUT_EFFORT_OMITTED_DEGRADATION,
    path: '$.reasoning.mode',
    feature: `a manual thinking budget with an output effort on "${request.model}", which has no output_config.effort`,
    fidelity: 'unsupported',
    reason: 'The model has no output effort; best effort sends the caller\'s manual thinking budget without it.',
  });
  // Reported at the mode, as the omitted output effort is: the reasoning leaf a
  // provider may approve, which adaptive thinking replaces the budget with.
  if (budgetOmitted === true) issues.push({
    code: THINKING_BUDGET_OMITTED_DEGRADATION,
    path: '$.reasoning.mode',
    feature: `a thinking budget beside an output effort on "${request.model}", whose host refuses the pair`,
    fidelity: 'unsupported',
    reason: 'The host refuses a thinking budget beside an output effort; best effort sends adaptive thinking at the effort without the budget.',
  });
  const contextCompactionMarkerWithoutState = Array.isArray(request.input) && request.input.some((item) => item.type === 'context_compaction' && item.encryptedContent === undefined);
  let sawConversationItem = false;
  const nonLeadingInstruction = Array.isArray(request.input) && request.input.some((item) => {
    const isInstruction = item.type === 'message' && (item.role === 'system' || item.role === 'developer');
    if (isInstruction) return sawConversationItem;
    if (item.type === 'context_compaction' && item.encryptedContent === undefined) return false;
    sawConversationItem = true;
    return false;
  });
  // A preserved native request is replayed as its original body, so a
  // mid-conversation system message keeps its position unless the model takes
  // none, when the replay hoists it as the encoder does.
  let hasNonLeadingInstruction = false;
  try {
    hasNonLeadingInstruction = nonLeadingInstruction
      && (!hasNativeRequestEnvelope(request) || messagesWireSupport(messagesWire, 'midConversationSystem', '$.input') === 'absent');
  } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  const encryptedReasoningInclude = request.include?.length === 1 && request.include[0] === 'reasoning.encrypted_content';
  const functionSchemas: FunctionInputSchemaTarget[] = (request.tools ?? []).flatMap((tool, index) => tool.type === 'function'
    ? [{ tool, path: `$.tools[${index}].parameters` }]
    : []);
  if (hasSyntheticStructuredOutput(request, profile) && request.text?.format?.type === 'json_schema') {
    functionSchemas.push({
      tool: { type: 'function', name: request.text.format.name, parameters: request.text.format.schema },
      path: '$.text.format.schema',
      relatedPaths: ['$.tools[0].input_schema'],
    });
  }
  for (const key of UNSUPPORTED) if (
    request[key] != null
    && !(key === 'store' && request.store === false)
    && !(key === 'truncation' && request.truncation === 'disabled')
    && !(key === 'include' && encryptedReasoningInclude)
  ) issues.push({
    path: `$.${key}`, feature: key, fidelity: 'unsupported',
  });
  if (request.streamOptions?.includeObfuscation != null) issues.push({ path: '$.streamOptions.includeObfuscation', feature: 'stream obfuscation', fidelity: 'unsupported' });
  if (request.text?.format != null && !['text', 'json_schema', 'grammar'].includes(request.text.format.type)) issues.push({ path: '$.text.format', feature: 'text format', fidelity: 'unsupported' });
  if (request.text?.format?.type === 'grammar') issues.push({
    code: 'provider.fidelity.anthropic.grammar_tool',
    path: '$.text.format',
    feature: 'grammar-backed structured output',
    fidelity: 'unsupported',
    reason: 'Anthropic has no exact carrier for the grammar response format.',
  });
  if (request.reasoning?.summary != null && request.reasoning.summary !== 'auto') issues.push({ path: '$.reasoning.summary', feature: 'reasoning summary', fidelity: 'unsupported' });
  if (request.reasoning?.context != null) issues.push({ path: '$.reasoning.context', feature: 'reasoning context', fidelity: 'unsupported' });
  if (request.reasoning?.includeThoughts !== undefined) issues.push({ path: '$.reasoning.includeThoughts', feature: 'Google thought-summary inclusion', fidelity: 'unsupported', reason: 'Anthropic Messages has no caller-controlled thought-summary request field.' });
  if (request.reasoning?.effort === 'minimal') issues.push({
    code: 'provider.fidelity.anthropic.reasoning_effort_raised',
    path: '$.reasoning.effort',
    feature: 'minimal reasoning effort',
    fidelity: 'lossy_transform',
    reason: 'Anthropic output_config.effort names no tier below low, so minimal is raised to it.',
  });
  if (contextCompactionMarkerWithoutState) issues.push({
    code: 'provider.degradation.anthropic.context_compaction_marker_omitted', path: '$.input', feature: 'Codex context-compaction marker without encrypted state', fidelity: 'unsupported',
    reason: 'Anthropic has no native history item for a state-free Codex compaction checkpoint.',
  });
  if (hasNonLeadingInstruction) issues.push({
    code: 'provider.degradation.anthropic.non_leading_instruction_hoisted', path: '$.input', feature: 'non-leading system or developer instruction', fidelity: 'unsupported',
    reason: 'Anthropic accepts instructions only in its top-level system field, so a later instruction is sent as text in the adjacent user turn.',
  });
  const translatesSearch = translatesAnthropicWebSearch(request, policy);
  request.tools?.forEach((tool, index) => {
    if (messagesWire?.webSearchClient === 'cli' && tool.type === 'web_search') {
      const options = validAnthropicSearchOptions(tool);
      if (options?.['allowed_domains'] || options?.['blocked_domains'] || (request.toolChoice != null && request.toolChoice !== 'auto')) {
        issues.push({ path: `$.tools[${index}]`, feature: 'web search with domain filters or non-automatic tool choice', fidelity: 'unsupported' });
      }
    }
    if (request.stream === true && !translatesSearch && (tool.type === 'web_search' || tool.type === 'web_search_preview')) issues.push({
      path: `$.tools[${index}]`,
      feature: 'streamed Anthropic server tools',
      fidelity: 'unsupported',
      reason: 'Streaming server tools require a best-effort web search translation with supported controls.',
    });
  });
  if (request.reasoning?.mode != null && !['manual', 'adaptive'].includes(request.reasoning.mode)) issues.push({ path: '$.reasoning.mode', feature: request.reasoning.mode, fidelity: 'unsupported' });
  if (request.providerOptions?.openai !== undefined) issues.push({ path: '$.providerOptions.openai', feature: 'OpenAI options on Anthropic target', fidelity: 'unsupported' });
  if (request.providerOptions?.google !== undefined) issues.push({ path: '$.providerOptions.google', feature: 'Google options on Anthropic target', fidelity: 'unsupported' });
  const foreignOptions = Object.keys(request.providerOptions?.other ?? {}).filter((key) => key !== 'anthropic');
  if (foreignOptions.length > 0) issues.push({ path: '$.providerOptions.other', feature: `provider options for another dialect: ${foreignOptions.join(', ')}`, fidelity: 'unsupported' });
  request.providerOptions?.anthropic?.betas?.forEach((beta, index) => {
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(beta)) issues.push({ path: `$.providerOptions.anthropic.betas[${index}]`, feature: 'invalid Anthropic beta header token', fidelity: 'unsupported' });
  });
  if (request.stream === true && (request.providerOptions?.anthropic?.mcpServers?.length ?? 0) > 0) issues.push({
    path: '$.providerOptions.anthropic.mcpServers',
    feature: 'streamed Anthropic MCP connectors',
    fidelity: 'unsupported',
    reason: 'The reviewed Anthropic stream decoder does not yet preserve MCP tool-use and result blocks.',
  });
  const extension = request.extensions?.['anthropic.messages'];
  if (request.stream === true && extension !== undefined && 'mcp_servers' in extension) issues.push({
    path: '$.extensions.anthropic.messages.mcp_servers',
    feature: 'streamed Anthropic MCP connectors',
    fidelity: 'unsupported',
    reason: 'The reviewed Anthropic stream decoder does not yet preserve MCP tool-use and result blocks.',
  });
  if (request.stream === true && extension !== undefined && 'tools' in extension) issues.push({
    path: '$.extensions.anthropic.messages.tools',
    feature: 'streamed raw Anthropic tools',
    fidelity: 'unsupported',
    reason: 'Raw Anthropic tool extensions can select server-owned streamed block families outside the reviewed decoder subset.',
  });
  if (request.stream === true && extension !== undefined && ('fallbacks' in extension || 'fallback_credit_token' in extension)) issues.push({
    path: '$.extensions.anthropic.messages',
    feature: 'streamed Anthropic server-side fallback',
    fidelity: 'unsupported',
    reason: 'The reviewed Anthropic stream decoder does not yet preserve fallback boundary blocks.',
  });
  if (request.text?.format?.type === 'json_schema' && profile.capabilities['structured_output'] === 'unsupported') issues.push({ path: '$.text.format', feature: 'structured output', fidelity: 'unsupported', reason: `${profile.id} does not support structured output` });
  if (hasSyntheticStructuredOutput(request, profile)) {
    issues.push({ path: '$.text.format', feature: 'forced-tool structured output', fidelity: 'lossless_transform' });
    if (request.tools != null && request.tools.length > 0) issues.push({ path: '$.tools', feature: 'user tools with forced-tool structured output', fidelity: 'unsupported' });
    if (request.toolChoice != null) issues.push({ path: '$.toolChoice', feature: 'explicit tool choice with forced-tool structured output', fidelity: 'unsupported' });
  }
  try { encodeHistory(request, origin); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  request.tools?.forEach((entry, index) => { try { encodeTool(entry, index); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; } });
  issues.push(...duplicateToolNames(request.tools));
  try { anthropicToolChoice(request, policy); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  try { anthropicMetadata(request); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  try { anthropicThinking(request, messagesWire); } catch (error) { if (error instanceof FidelityError) issues.push(...error.issues); else throw error; }
  issues.push(...originalImageDetailIssues(request, 'Anthropic Messages'));
  issues.push(...unsupportedPdfDetailIssues(request, 'Anthropic Messages'));
  issues.push(...omittedFileNameIssues(request, 'provider.anthropic.file_name_omitted', 'Anthropic sends an image file as an image block, which has no title', isImageFile));
  issues.push(...foreignFileReferenceIssues(request, profile.provider, 'Anthropic Messages'));
  if (request.maxOutputTokens == null) {
    issues.push({
      code: 'provider.max_output_tokens.provider_default',
      path: '$.maxOutputTokens',
      feature: 'maximum output tokens',
      // Disclosure, not a degradation: a degradation would refuse every strict
      // request that omits the field, and no requested semantics are lost.
      fidelity: 'native',
      reason: 'the request states no maximum and the Anthropic wire requires one, so the selected model\'s reviewed ceiling is sent',
      providerProfileId: profile.id,
    });
  }
  const toolChoiceSupport = messagesWire?.toolChoice;
  if (toolChoiceSupport !== undefined && forcedToolChoice(request)) issues.push({
    path: '$.toolChoice', feature: 'a forced tool choice', fidelity: 'unsupported',
    reason: toolChoiceSupport === 'refused'
      ? `"${request.model}" refuses a tool choice of type tool or any; only auto and none can be sent.`
      : toolChoiceSupport === 'ignored'
        ? `"${request.model}" takes a tool choice of type tool or any but does not honour it, so it could answer in text instead of making the call.`
        : 'The reviewed Messages contract does not support a required or named tool choice.',
  });
  const ignoredControls = ignoredWireControls(request, messagesWire);
  for (const control of ignoredControls) issues.push({
    code: control.code, path: control.path, feature: control.feature, fidelity: 'unsupported',
    reason: `"${request.model}" takes ${control.feature} on the wire but does not honour it; best effort sends it unchanged.`,
  });
  const features = new Set(deriveAnthropicRequestFeatures(request, profile));
  for (const control of ignoredControls) features.add(control.signal);
  if (adaptiveBudgeted) features.add('reasoning.adaptive_manual_budget');
  if (outputEffortOmitted) features.add('reasoning.output_effort_omitted');
  if (budgetOmitted === true) features.add('reasoning.thinking_budget_omitted');
  if (contextCompactionMarkerWithoutState) features.add('responses.context_compaction_marker');
  if (hasNonLeadingInstruction) features.add('responses.non_leading_instruction');
  const report = mergeFidelityReports(
    fidelityReport(issues),
    analyzeFunctionInputSchemas(profile, functionSchemas),
    analyzeReasoningEffort(request, profile),
    evaluateProviderConstraints(profile, features),
  );
  const degraded = applyProviderDegradations(profile, features, report.issues, policy);
  return { ...degraded, features };
}


function resolveMaxOutputTokens(
  request: CanonicalResponseRequest,
  thinking: AnthropicThinking | undefined,
  ceiling: number | undefined,
): number {
  return resolveAnthropicMaxOutputTokens({
    model: request.model,
    stated: request.maxOutputTokens,
    ...(thinking?.['type'] === 'enabled' && typeof thinking['budget_tokens'] === 'number'
      ? { thinkingBudget: thinking['budget_tokens'] }
      : {}),
    ...(ceiling === undefined ? {} : { ceiling }),
  });
}

export function encodeAnthropicRequest(
  request: CanonicalResponseRequest,
  context: ProviderEgressContext,
  messagesWire?: AnthropicMessagesWire,
  origin: MessagesThinkingOrigin = 'anthropic',
  purpose: 'generate' | 'count' = 'generate',
): AnthropicCanonicalBody {
  const profile = context.profile;
  const report = analyzeAnthropicRequest(request, profile, context.fidelity.policy, messagesWire, origin);
  if (report.fidelity === 'unsupported') throw new FidelityError(report.issues);
  // Cleared by the analysis above, so no rewrite can refuse any more.
  request = rewriteThinking(request, messagesWire).request;
  const history = encodeHistory(request, origin);
  if (messagesWire?.webSearchClient === 'cli' && translatesAnthropicWebSearch(request, context.fidelity.policy)) {
    const text = 'x-anthropic-billing-header: cc_entrypoint=cli;';
    const first = history.system?.[0] as { text?: string } | undefined;
    if (first?.text !== text) history.system = [{ type: 'text', text }, ...history.system ?? []];
  }
  const synthetic = hasSyntheticStructuredOutput(request, profile) ? syntheticStructuredOutputPlan(request) : undefined;
  const toolChoice = synthetic?.toolChoice ?? anthropicToolChoice(request, context.fidelity.policy);
  const metadata = anthropicMetadata(request);
  const thinking = anthropicThinking(request, messagesWire);
  const result: Record<string, unknown> = {
    model: request.model,
    ...history,
    max_tokens: purpose === 'count' ? undefined : resolveMaxOutputTokens(request, thinking, context.maxOutputTokens),
    ...(request.temperature != null ? { temperature: request.temperature } : {}),
    ...(request.topP != null ? { top_p: request.topP } : {}),
    ...(request.topK != null ? { top_k: request.topK } : {}),
    ...(request.stop != null ? { stop_sequences: typeof request.stop === 'string' ? [request.stop] : request.stop } : {}),
    ...(request.stream === true ? { stream: true } : {}),
    ...(synthetic !== undefined ? { tools: synthetic.tools } : request.tools != null ? { tools: request.tools.map(encodeTool) } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(request.serviceTier != null ? { service_tier: request.serviceTier } : {}),
    ...(request.contextManagement !== undefined
      ? { context_management: request.contextManagement === null ? null : { edits: request.contextManagement.map(toWire) } }
      : {}),
  };
  const options = request.providerOptions?.anthropic;
  const outputConfig = options?.outputConfig == null ? {} : toWire(options.outputConfig) as Record<string, unknown>;
  const outputEffort = request.reasoning?.effort;
  if (outputEffort != null && outputEffort !== 'none') outputConfig['effort'] = outputEffort === 'minimal' ? 'low' : outputEffort;
  if (request.text?.format?.type === 'json_schema' && synthetic === undefined) outputConfig['format'] = { type: 'json_schema', schema: request.text.format.schema };
  if (Object.keys(outputConfig).length > 0) result['output_config'] = outputConfig;
  if (options !== undefined) {
    if (options.container != null) result['container'] = toWire(options.container as JsonValue);
    if (options.mcpServers != null) {
      result['mcp_servers'] = encodeMcpServers(options.mcpServers, context.sensitiveValues);
    }
  }
  // Provider-native knobs with no canonical home (top_k, mcp_servers passed
  // raw, cache_control, ...) ride the residual `other.anthropic` lane and are
  // shallow-merged onto the wire body, never overriding a canonical field.
  const providerExtensions = request.providerOptions?.other?.['anthropic'] ?? {};
  // Guard the WIRE names: `toWire` snake-cases the keys, so a camelCase
  // spelling (maxTokens) would otherwise slip past a check on the raw key and
  // overwrite the canonical field it renames to.
  const wireProviderExtensions = toWire(providerExtensions) as Record<string, unknown>;
  for (const key of Object.keys(wireProviderExtensions)) {
    if (key in result) throw new FidelityError([{ path: `$.providerOptions.other.anthropic.${key}`, feature: 'canonical field override', fidelity: 'unsupported' }]);
  }
  Object.assign(result, wireProviderExtensions);
  const extension = request.extensions?.['anthropic.messages'];
  if (extension !== undefined) {
    const wireExtension = toWire(extension) as Record<string, unknown>;
    for (const key of Object.keys(wireExtension)) {
      if (key in result) throw new FidelityError([{ path: `$.extensions.anthropic.messages.${key}`, feature: 'canonical field override', fidelity: 'unsupported' }]);
    }
    Object.assign(result, wireExtension);
  }
  return result;
}

function termination(stopReason: unknown, hasCalls: boolean, stopDetails?: unknown): Termination {
  const nativeReason = typeof stopReason === 'string' ? stopReason : null;
  // Anthropic's explicit terminal reason is authoritative. A message can
  // legitimately contain client-visible tool calls while ending for another
  // native reason (for example a server-tool loop); do not rewrite that
  // reason merely because output contains calls. The call-shape fallback is
  // only for an absent native reason.
  const reason = nativeReason === 'max_tokens' || nativeReason === 'model_context_window_exceeded' ? 'length' : nativeReason === 'tool_use' ? 'tool_calls' : nativeReason === 'pause_turn' ? 'pause' : nativeReason === 'refusal' ? 'content_filter' : nativeReason === 'end_turn' || nativeReason === 'stop_sequence' ? 'stop' : nativeReason === null ? (hasCalls ? 'tool_calls' : 'stop') : 'unknown';
  return { reason, ...(nativeReason !== null ? { nativeReason } : {}), ...(typeof stopDetails === 'object' && stopDetails !== null ? { details: fromWire(stopDetails) as JsonObject } : {}) };
}

function usage(raw: unknown, profile: ProviderProfile): Usage {
  const value = object(raw, '$.usage');
  const outputDetails = value['output_tokens_details'];
  const reasoningTokens = typeof outputDetails === 'object' && outputDetails !== null && !Array.isArray(outputDetails)
    ? finite((outputDetails as Record<string, unknown>)['thinking_tokens'])
    : undefined;
  return normalizeProviderUsage({
    inputTokens: finite(value['input_tokens']),
    outputTokens: finite(value['output_tokens']),
    cachedTokens: finite(value['cache_read_input_tokens']),
    cacheWriteTokens: finite(value['cache_creation_input_tokens']),
    reasoningTokens,
  }, profile);
}

function block(raw: unknown, index: number, assistantMessageId: string, customToolNames: ReadonlySet<string> = new Set(), origin: MessagesThinkingOrigin = 'anthropic', searches?: AnthropicSearches): OutputItem {
  const value = object(raw, `$.content[${index}]`);
  const type = value['type'];
  const ids = createCanonicalIdGenerator();
  if (searches && type === 'web_search_tool_result') return searches.result(value, assistantMessageId);
  if (type === 'text') {
    const text = typeof value['text'] === 'string' ? value['text'] : '';
    const annotations = Array.isArray(value['citations']) ? value['citations'].map((citation) => citationAnnotation(citation, text, searches !== undefined)) : [];
    return { type: 'message', id: ids.next('message'), idSource: 'router', assistantMessageId, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations }] };
  }
  if (type === 'thinking') {
    const thinking = typeof value['thinking'] === 'string' ? value['thinking'] : '';
    return { type: 'reasoning', id: ids.next('reasoning'), idSource: 'router', assistantMessageId, status: 'completed', content: [{ type: 'reasoning_text', text: thinking }], summary: [], ...(typeof value['signature'] === 'string' && value['signature'] !== '' ? { providerState: [{ type: origin === 'minimax' ? 'minimax.thinking' : 'anthropic.thinking', signature: value['signature'] }] } : {}) };
  }
  if (type === 'redacted_thinking' && origin !== 'anthropic') throw new TypeError('MiniMax has no admitted redacted thinking state');
  if (type === 'redacted_thinking') return { type: 'reasoning', id: ids.next('reasoning'), idSource: 'router', assistantMessageId, status: 'completed', content: [], summary: [], providerState: [{ type: 'anthropic.redacted_thinking', data: typeof value['data'] === 'string' ? value['data'] : '' }] };
  if (type === 'tool_use' && typeof value['name'] === 'string' && customToolNames.has(value['name'])) {
    return {
      type: 'custom_tool_call', id: ids.next('call'), idSource: 'router', assistantMessageId, status: 'completed',
      callId: typeof value['id'] === 'string' ? value['id'] : ids.next('call'), callIdSource: typeof value['id'] === 'string' ? 'provider' : 'router',
      name: value['name'], input: customToolInput(value['input'], value['name']),
    };
  }
  if (type === 'tool_use') return { type: 'function_call', id: ids.next('call'), idSource: 'router', assistantMessageId, status: 'completed', callId: typeof value['id'] === 'string' ? value['id'] : ids.next('call'), callIdSource: typeof value['id'] === 'string' ? 'provider' : 'router', name: typeof value['name'] === 'string' ? value['name'] : '', arguments: JSON.stringify(value['input'] ?? {}) };
  const nativeType = typeof type === 'string' ? type : 'unknown';
  return { type: 'opaque', id: typeof value['id'] === 'string' ? value['id'] : ids.next('item'), assistantMessageId, dialect: 'anthropic.messages', nativeType, data: canonicalJson(value) as JsonObject };
}

// Capture only validated provider usage fields. Keep their native key spelling
// and own-field presence; optional undefined is absent from native JSON.
function selectedNativeUsage(raw: Record<string, unknown>): JsonObject {
  const selected: Record<string, JsonValue> = {};
  for (const key of ['iterations', 'fallback_credit']) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) selected[key] = canonicalJson(raw[key]);
  }
  return selected;
}

function nativeUsageMetadata(effective: JsonObject, start?: JsonObject, delta?: JsonObject): JsonObject {
  // Publication must not expose the decoder's private snapshots to mutation.
  return canonicalJson({ effective, ...(start === undefined ? {} : { message_start: start }), ...(delta === undefined ? {} : { message_delta: delta }) }) as JsonObject;
}

export function decodeAnthropicResponse(raw: unknown, context: ProviderIngressContext, origin: MessagesThinkingOrigin = 'anthropic', options: AnthropicDecoderOptions = {}): ModelInvocationResult {
  validateAnthropicMessageResponse(raw);
  const value = object(raw, '$');
  const providerResponseId = typeof value['id'] === 'string' ? value['id'] : '';
  const id = context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }, providerResponseId || undefined);
  const assistantMessageId = createCanonicalIdGenerator().next('message');
  const searches = options.translateWebSearch ? new AnthropicSearches('provider', options.retainSearch) : undefined;
  const output: OutputItem[] = [];
  let answer: OutputContentPart[] | undefined;
  if (Array.isArray(value['content'])) value['content'].forEach((entry, index) => {
    const native = object(entry, '$.content[]');
    if (searches && native['type'] === 'server_tool_use' && native['name'] === 'web_search') {
      answer = undefined;
      searches.capture(native);
      return;
    }
    const item = block(entry, index, assistantMessageId, context.customToolNames, origin, searches);
    // Messages splits a single answer at citation boundaries. Keep each
    // part's citation offsets local, but publish one assistant message.
    if (searches?.hasCompletedSearch && item.type === 'message' && typeof item.content !== 'string') {
      if (!answer) {
        answer = [];
        output.push({ ...item, content: answer });
      }
      answer.push(...item.content);
    } else {
      answer = undefined;
      output.push(item);
    }
  });
  searches?.finish();
  const term = termination(value['stop_reason'], output.some((item) => item.type === 'function_call' || item.type === 'custom_tool_call'), value['stop_details']);
  const nativeUsage = selectedNativeUsage(object(value['usage'], '$.usage'));
  const response: CanonicalResponse = {
    id, ...(providerResponseId !== '' ? { providerResponseId } : {}), object: 'response', provider: context.profile.provider,
    model: typeof value['model'] === 'string' ? value['model'] : '', createdAt: Math.floor(Date.now() / 1000), completedAt: Math.floor(Date.now() / 1000), status: responseStatus(term), output,
    usage: usage(value['usage'], context.profile), termination: term,
    extensions: { 'anthropic.messages': { ...(typeof value['stop_sequence'] === 'string' ? { stopSequence: value['stop_sequence'] } : {}), ...(Object.keys(nativeUsage).length === 0 ? {} : { usage: nativeUsageMetadata(nativeUsage) }) } },
  };
  return { responses: [response], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }] };
}

interface BlockState {
  readonly outputIndex: number;
  readonly contentIndex: number;
  item: OutputItem;
  content?: OutputContentPart;
  reasoningSignature?: string;
  citations?: unknown[];
  /** A custom tool call's input JSON, held until its block stops. */
  customInputJson?: string;
}
export interface AnthropicStreamDecoder {
  decode(eventName: string | undefined, raw: unknown): readonly ModelStreamEvent[];
  finish(): readonly ModelStreamEvent[];
}

interface AnthropicDecoderOptions {
  /** Convert paired native search blocks only for an admitted translation. */
  readonly translateWebSearch?: boolean;
  /** The compiled host protects the original pair before publishing the action. */
  readonly retainSearch?: boolean;
}

export interface AnthropicStreamDecoderOptions extends AnthropicDecoderOptions {
  /** Final usage once the stream is ready for `message_stop`. */
  readonly onUsage?: (usage: Usage) => void;
  /** What this host's stream may leave out that Anthropic's always sends. */
  readonly host?: AnthropicStreamHost;
}

export function createAnthropicStreamDecoder(context: ProviderIngressContext, origin: MessagesThinkingOrigin = 'anthropic', options: AnthropicStreamDecoderOptions = {}): AnthropicStreamDecoder {
  const accumulator = new CanonicalStreamAccumulator();
  const blocks = new Map<number, BlockState>();
  const searches = options.translateWebSearch ? new AnthropicSearches('provider', options.retainSearch) : undefined;
  let searchInput: { block: Record<string, unknown>; json: string } | undefined;
  const activeBlocks = new Set<number>();
  let sequenceNumber = 0;
  let responseId = '';
  let providerResponseId = '';
  let model = '';
  const assistantMessageId = createCanonicalIdGenerator().next('message');
  const usageAccumulator = new ProviderUsageAccumulator(context.profile);
  let currentUsage: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  let initialNativeUsage: JsonObject = {};
  let latestNativeUsageDelta: JsonObject | undefined;
  let effectiveNativeUsage: JsonObject = {};
  let sawNativeUsage = false;
  let currentTermination: Termination = { reason: 'unknown' };
  let currentStopSequence: string | undefined;
  let started = false;
  let messageDeltaPhase = false;
  let sawTerminalStopReason = false;
  let terminal = false;
  let nextContentIndex = 0;
  let nextOutputIndex = 0;
  let answer: { outputIndex: number; contentIndex: number; item: OutputItem } | undefined;
  const canStop = () => sawTerminalStopReason && activeBlocks.size === 0
    && (nextContentIndex > 0 || allowsEmptyAnthropicContent(currentTermination.nativeReason));
  const emit = (event: CanonicalStreamEvent): ModelStreamEvent => { accumulator.apply(event); return { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event }; };
  const common = () => ({ sequenceNumber: sequenceNumber++, responseId });
  const closeAnswer = (out: ModelStreamEvent[]) => {
    if (!answer) return;
    out.push(emit({ type: 'response.output_item.done', ...common(), outputIndex: answer.outputIndex, item: answer.item }));
    answer = undefined;
  };
  const emitCitation = (state: BlockState, citation: unknown) => {
    const { outputIndex, contentIndex } = state;
    const current = accumulator.current()?.output[outputIndex];
    if (current?.type !== 'message' || !Array.isArray(current.content) || current.content[contentIndex]?.type !== 'output_text') throw new TypeError('Anthropic citation delta does not address output text');
    const part = current.content[contentIndex];
    return emit({
      type: 'response.output_text.annotation.added', ...common(), itemId: current.id, outputIndex, contentIndex,
      annotationIndex: part.annotations.length, annotation: citationAnnotation(citation, part.text, searches !== undefined),
    });
  };
  return {
    decode(eventName, raw) {
      validateAnthropicStreamEvent(eventName, raw, options.host);
      const value = object(raw, '$');
      const type = eventName ?? (typeof value['type'] === 'string' ? value['type'] : '');
      const out: ModelStreamEvent[] = [];
      if (terminal) throw new TypeError('Anthropic stream event arrived after a terminal event');
      if (type !== 'message_start' && type !== 'ping' && type !== 'error' && !started) {
        throw new TypeError('Anthropic stream event arrived before message_start');
      }
      if (type === 'message_start') {
        if (started) throw new TypeError('Anthropic stream repeated message_start');
        started = true;
        const message = object(value['message'], '$.message');
        providerResponseId = typeof message['id'] === 'string' ? message['id'] : '';
        responseId = context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }, providerResponseId || undefined);
        model = typeof message['model'] === 'string' ? message['model'] : '';
        const rawUsage = object(message['usage'], '$.message.usage');
        initialNativeUsage = selectedNativeUsage(rawUsage);
        effectiveNativeUsage = { ...initialNativeUsage };
        sawNativeUsage = Object.keys(initialNativeUsage).length > 0;
        currentUsage = usageAccumulator.apply({
          inputTokens: finite(rawUsage['input_tokens']),
          outputTokens: finite(rawUsage['output_tokens']),
          cachedTokens: finite(rawUsage['cache_read_input_tokens']),
          cacheWriteTokens: finite(rawUsage['cache_creation_input_tokens']),
          reasoningTokens: outputReasoningTokens(rawUsage, options.host),
        });
        out.push(emit({ type: 'response.created', ...common(), response: { id: responseId, ...(providerResponseId !== '' ? { providerResponseId } : {}), object: 'response', provider: context.profile.provider, model, createdAt: Math.floor(Date.now() / 1000), status: 'in_progress', output: [], usage: currentUsage, ...(sawNativeUsage ? { extensions: { 'anthropic.messages': { usage: nativeUsageMetadata(effectiveNativeUsage, initialNativeUsage) } } } : {}) } }));
      } else if (type === 'content_block_start') {
        if (messageDeltaPhase) throw new TypeError('Anthropic content block arrived after message_delta');
        const nativeIndex = finite(value['index']) ?? nextContentIndex;
        if (nativeIndex !== nextContentIndex || activeBlocks.size !== 0 || activeBlocks.has(nativeIndex) || blocks.has(nativeIndex)) {
          throw new TypeError('Anthropic stream content block index is out of order');
        }
        nextContentIndex += 1;
        const rawBlock = object(value['content_block'], '$.content_block');
        activeBlocks.add(nativeIndex);
        if (rawBlock['type'] !== 'text') closeAnswer(out);
        if (searches && rawBlock['type'] === 'server_tool_use' && rawBlock['name'] === 'web_search') {
          searchInput = { block: rawBlock, json: '' };
          return out;
        }
        // Only a new item advances the public index. Adjacent search answer
        // blocks stream as successive content parts on the same message.
        const outputIndex = answer?.outputIndex ?? nextOutputIndex++;
        const contentIndex = answer ? answer.contentIndex + 1 : 0;
        const custom = rawBlock['type'] === 'tool_use' && typeof rawBlock['name'] === 'string' && context.customToolNames?.has(rawBlock['name']) === true;
        const decoded = block({ ...rawBlock, ...(rawBlock['type'] === 'text' ? { text: '' } : {}), ...(rawBlock['type'] === 'thinking' ? { thinking: '' } : {}), ...(rawBlock['type'] === 'tool_use' ? { input: custom ? { [CUSTOM_TOOL_INPUT]: '' } : {} } : {}) }, nativeIndex, assistantMessageId, context.customToolNames, origin, searches);
        const item = answer ? { ...decoded, id: answer.item.id } : decoded;
        let inProgress = {
          ...item,
          ...(item.type === 'function_call' ? { arguments: '' } : {}),
          // An opaque item is carried whole and has no lifecycle status field.
          ...(item.type === 'opaque' ? {} : { status: 'in_progress' as const }),
        } as OutputItem;
        let openingSignature: string | undefined;
        if (inProgress.type === 'reasoning' && (inProgress.providerState?.[0]?.type === 'anthropic.thinking' || inProgress.providerState?.[0]?.type === 'minimax.thinking')) {
          openingSignature = inProgress.providerState[0].signature;
          const { providerState: _providerState, ...withoutProviderState } = inProgress;
          inProgress = withoutProviderState as OutputItem;
        }
        const state: BlockState = {
          outputIndex,
          contentIndex,
          item,
          ...(openingSignature !== undefined ? { reasoningSignature: openingSignature } : {}),
          ...(custom ? { customInputJson: '' } : {}),
        };
        if (inProgress.type === 'message' && inProgress.role === 'assistant' && Array.isArray(inProgress.content) && inProgress.content[0] !== undefined) state.content = inProgress.content[0];
        if (inProgress.type === 'reasoning' && inProgress.content[0] !== undefined) state.content = inProgress.content[0];
        blocks.set(nativeIndex, state);
        if (!answer) out.push(emit({ type: 'response.output_item.added', ...common(), outputIndex, item: inProgress }));
        answer = undefined;
        if (state.content !== undefined) out.push(emit({ type: 'response.content_part.added', ...common(), itemId: inProgress.id, outputIndex, contentIndex, part: state.content }));
      } else if (type === 'content_block_delta') {
        if (messageDeltaPhase) throw new TypeError('Anthropic content delta arrived after message_delta');
        const nativeIndex = finite(value['index']) ?? 0;
        const state = blocks.get(nativeIndex);
        const delta = object(value['delta'], '$.delta');
        if (searchInput && activeBlocks.has(nativeIndex)) {
          if (delta['type'] !== 'input_json_delta' || typeof delta['partial_json'] !== 'string') throw new TypeError('Invalid Anthropic web search input delta');
          searchInput.json += delta['partial_json'];
          return [];
        }
        if (state === undefined || !activeBlocks.has(nativeIndex)) throw new TypeError('Anthropic delta outside an active content block');
        if (state.item.type === 'web_search_call') throw new TypeError('Unexpected Anthropic web search result delta');
        if (state.item.type === 'opaque' && state.item.nativeType === 'fallback') {
          throw new TypeError('Anthropic fallback content block must not contain deltas');
        }
        // An opaque block's payload is provider-shaped; projecting its deltas
        // onto canonical text or tool arguments would invent structure.
        if (state.item.type === 'opaque') { /* carried whole at block stop */ }
        // Partial JSON cannot be cut into string deltas safely, escapes
        // included, so a custom tool's input is decoded once its block stops.
        else if (state.customInputJson !== undefined) {
          if (delta['type'] !== 'input_json_delta' || typeof delta['partial_json'] !== 'string') throw new TypeError('Anthropic custom tool call delta is not tool input');
          state.customInputJson += delta['partial_json'];
        }
        else if (delta['type'] === 'text_delta' && typeof delta['text'] === 'string') out.push(emit({ type: 'response.output_text.delta', ...common(), itemId: state.item.id, outputIndex: state.outputIndex, contentIndex: state.contentIndex, delta: delta['text'] }));
        else if (delta['type'] === 'thinking_delta' && typeof delta['thinking'] === 'string') out.push(emit({ type: 'response.reasoning_text.delta', ...common(), itemId: state.item.id, outputIndex: state.outputIndex, contentIndex: 0, delta: delta['thinking'] }));
        else if (delta['type'] === 'input_json_delta' && typeof delta['partial_json'] === 'string') out.push(emit({ type: 'response.function_call_arguments.delta', ...common(), itemId: state.item.id, outputIndex: state.outputIndex, delta: delta['partial_json'] }));
        else if (delta['type'] === 'signature_delta' && typeof delta['signature'] === 'string') state.reasoningSignature = (state.reasoningSignature ?? '') + delta['signature'];
        else if (delta['type'] === 'citations_delta' && delta['citation'] !== undefined) {
          // Search citations can precede the text they cover. Wait for
          // the block's final length before publishing their URL ranges.
          if (searches) (state.citations ??= []).push(delta['citation']);
          else out.push(emitCitation(state, delta['citation']));
        }
      } else if (type === 'content_block_stop') {
        if (messageDeltaPhase) throw new TypeError('Anthropic content block stop arrived after message_delta');
        const nativeIndex = finite(value['index']) ?? 0;
        const state = blocks.get(nativeIndex);
        if (searches && searchInput && activeBlocks.delete(nativeIndex)) {
          searches.capture(searchInput.block, searchInput.json);
          searchInput = undefined;
          return [];
        }
        if (state === undefined || !activeBlocks.delete(nativeIndex)) throw new TypeError('Anthropic block stop before start');
        const { outputIndex, contentIndex } = state;
        for (const citation of state.citations ?? []) out.push(emitCitation(state, citation));
        if (state.item.type === 'reasoning' && state.reasoningSignature !== undefined && state.reasoningSignature !== '') {
          out.push(emit({ type: 'response.provider_replay_state.added', ...common(), itemId: state.item.id, outputIndex: state.outputIndex, state: { type: origin === 'minimax' ? 'minimax.thinking' : 'anthropic.thinking', signature: state.reasoningSignature } }));
        }
        const current = accumulator.current()?.output[outputIndex];
        if (current === undefined) throw new TypeError('Anthropic accumulator lost output block');
        let completedItem = current;
        if (current.type === 'custom_tool_call' && state.customInputJson !== undefined) {
          let parsed: unknown;
          try { parsed = JSON.parse(state.customInputJson === '' ? '{}' : state.customInputJson); } catch { throw new TypeError(`Anthropic custom tool ${current.name} call input is not JSON`); }
          const input = customToolInput(parsed, current.name);
          if (input !== '') out.push(emit({ type: 'response.custom_tool_call_input.delta', ...common(), itemId: current.id, outputIndex, delta: input }));
          out.push(emit({ type: 'response.custom_tool_call_input.done', ...common(), itemId: current.id, outputIndex, value: input }));
          const updated = accumulator.current()?.output[outputIndex];
          if (updated?.type !== 'custom_tool_call') throw new TypeError('Anthropic accumulator lost completed custom tool input');
          completedItem = updated;
        }
        if (current.type === 'function_call') {
          const completeArguments = current.arguments === '' ? '{}' : current.arguments;
          validateCanonicalToolArguments(completeArguments);
          out.push(emit({ type: 'response.function_call_arguments.done', ...common(), itemId: current.id, outputIndex, name: current.name, value: completeArguments }));
          const updated = accumulator.current()?.output[outputIndex];
          if (updated?.type !== 'function_call') throw new TypeError('Anthropic accumulator lost completed tool input');
          completedItem = updated;
        }
        if (completedItem.type === 'message' && completedItem.role === 'assistant' && Array.isArray(completedItem.content) && completedItem.content[contentIndex] !== undefined) out.push(emit({ type: 'response.content_part.done', ...common(), itemId: completedItem.id, outputIndex, contentIndex, part: completedItem.content[contentIndex] }));
        if (completedItem.type === 'reasoning' && completedItem.content[0] !== undefined) out.push(emit({ type: 'response.content_part.done', ...common(), itemId: completedItem.id, outputIndex, contentIndex: 0, part: completedItem.content[0] }));
        const done: OutputItem = state.item.type === 'web_search_call' ? state.item
          : 'status' in completedItem ? { ...completedItem, status: 'completed' } : completedItem;
        if (searches?.hasCompletedSearch && done.type === 'message') answer = { outputIndex, contentIndex, item: done };
        else out.push(emit({ type: 'response.output_item.done', ...common(), outputIndex, item: done }));
      } else if (type === 'message_delta') {
        if (activeBlocks.size > 0) throw new TypeError('Anthropic message_delta arrived before content blocks stopped');
        searches?.finish();
        closeAnswer(out);
        if (sawTerminalStopReason) throw new TypeError('Anthropic stream repeated terminal message_delta');
        messageDeltaPhase = true;
        const delta = typeof value['delta'] === 'object' && value['delta'] !== null ? value['delta'] as Record<string, unknown> : {};
        if (typeof delta['stop_reason'] === 'string') {
          const hasToolUse = [...blocks.values()].some((entry) => entry.item.type === 'function_call' || entry.item.type === 'custom_tool_call');
          if (delta['stop_reason'] === 'tool_use' && !hasToolUse) {
            throw new TypeError('Anthropic stream tool_use blocks and stop reason are inconsistent');
          }
          sawTerminalStopReason = true;
        }
        currentStopSequence = typeof delta['stop_sequence'] === 'string' ? delta['stop_sequence'] : undefined;
        currentTermination = termination(delta['stop_reason'], [...blocks.values()].some((entry) => entry.item.type === 'function_call' || entry.item.type === 'custom_tool_call'), delta['stop_details']);
        if (typeof delta['stop_sequence'] === 'string') currentStopSequence = delta['stop_sequence'];
        const update = typeof value['usage'] === 'object' && value['usage'] !== null ? value['usage'] as Record<string, unknown> : {};
        latestNativeUsageDelta = selectedNativeUsage(update);
        sawNativeUsage ||= Object.keys(latestNativeUsageDelta).length > 0;
        // Match the provider SDK's final snapshot: a non-null delta replaces a
        // field (including an empty iterations list), while null/omission keeps
        // its prior value. The separate raw delta preserves that distinction.
        for (const [key, incoming] of Object.entries(latestNativeUsageDelta)) {
          if (incoming !== null) effectiveNativeUsage = { ...effectiveNativeUsage, [key]: incoming };
        }
        currentUsage = usageAccumulator.apply({
          inputTokens: finite(update['input_tokens']),
          outputTokens: finite(update['output_tokens']),
          cachedTokens: finite(update['cache_read_input_tokens']),
          cacheWriteTokens: finite(update['cache_creation_input_tokens']),
          reasoningTokens: outputReasoningTokens(update, options.host),
        });
        if (canStop()) options.onUsage?.(currentUsage);
      } else if (type === 'message_stop') {
        if (!canStop()) {
          throw new TypeError('Anthropic message_stop arrived before terminal message_delta');
        }
        const output = accumulator.current()?.output ?? [];
        const status = responseStatus(currentTermination);
        const response: CanonicalResponse = { id: responseId, ...(providerResponseId !== '' ? { providerResponseId } : {}), object: 'response', provider: context.profile.provider, model, createdAt: accumulator.current()?.createdAt ?? Math.floor(Date.now() / 1000), completedAt: Math.floor(Date.now() / 1000), status, output, usage: currentUsage, termination: currentTermination, extensions: { 'anthropic.messages': { ...(currentStopSequence !== undefined ? { stopSequence: currentStopSequence } : {}), ...(sawNativeUsage ? { usage: nativeUsageMetadata(effectiveNativeUsage, initialNativeUsage, latestNativeUsageDelta) } : {}) } } };
        const lifecycle = status === 'failed' ? 'response.failed' : status === 'incomplete' ? 'response.incomplete' : 'response.completed';
        out.push(emit({ type: lifecycle, ...common(), response }));
        terminal = true;
      } else if (type === 'error') {
        // An error before `message_start` has no response yet; the failure is
        // still addressed by a public response id, minted as `message_start`
        // would have minted it, so the event is a valid canonical event.
        if (responseId === '') responseId = context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }, undefined);
        const error = object(value['error'], '$.error');
        const nativeType = string(error['type'], '$.error.type');
        string(error['message'], '$.error.message');
        out.push(emit({
          type: 'error',
          ...common(),
          error: {
            code: knownAnthropicErrorType(nativeType) ?? 'provider_error',
            message: 'anthropic: provider response failed',
          },
        }));
        terminal = true;
      }
      return out;
    },
    finish() {
      if (responseId !== '' && !terminal) throw new TypeError('Anthropic stream ended before message_stop');
      return [];
    },
  };
}

function outputReasoningTokens(usage: Record<string, unknown>, host?: AnthropicStreamHost): number | undefined {
  const details = usage['output_tokens_details'];
  if (typeof details !== 'object' || details === null || Array.isArray(details)) return undefined;
  return finite(streamReasoningCount(details as Record<string, unknown>, host));
}

function validateCanonicalToolArguments(value: string): void {
  if (value === '') return;
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { throw new TypeError('Anthropic tool input JSON is incomplete'); }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new TypeError('Anthropic tool input JSON must be an object');
  }
}

export const ANTHROPIC_MESSAGES_PROFILE: ProviderProfile = {
  id: 'anthropic:messages', provider: 'anthropic', dialect: 'anthropic.messages',
  capabilities: { ordered_blocks: 'native', reasoning: 'native', reasoning_effort: 'native', function_tools: 'native', structured_output: 'native', streaming: 'native', mcp: 'native' },
  usage: { inputTokens: 'cache_exclusive', outputTokens: 'reasoning_inclusive', streaming: 'cumulative' },
  reasoningEffort: { named: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
  functionInputSchema: { presence: 'required', nullability: 'non_null', topLevel: 'object' },
  constraints: ANTHROPIC_MANUAL_THINKING_CONSTRAINTS,
  degradations: [
    {
      code: 'provider.degradation.anthropic.prompt_cache_hint_omitted',
      when: { all: ['prompt_cache.transport_hint'] },
      path: '$.promptCache',
      feature: 'prompt cache transport hint',
      action: 'omit',
      semantic: 'advisory',
      source: 'prompt_cache.transport_hint',
      target: 'provider_default',
      reason: 'Anthropic has no exact carrier for the portable prompt-cache transport hint.',
    },
    {
      code: 'provider.degradation.anthropic.reasoning_encrypted_content_omitted',
      when: { all: ['responses.reasoning_encrypted_content'] },
      path: '$.include', feature: 'encrypted reasoning output request', action: 'omit', semantic: 'operational',
      source: 'responses.reasoning_encrypted_content', target: 'router_continuation_store',
      reason: 'Anthropic replay state is retained by the router instead of exposed as OpenAI encrypted reasoning.',
    },
    {
      code: 'provider.degradation.anthropic.reasoning_summary_omitted',
      when: { all: ['reasoning.summary.auto'] },
      path: '$.reasoning.summary', feature: 'automatic reasoning summary', action: 'omit', semantic: 'advisory',
      source: 'reasoning.summary.auto', target: 'provider_default',
      reason: 'Anthropic cannot produce the OpenAI Responses automatic summary contract for this portable request.',
    },
    {
      code: 'provider.degradation.anthropic.context_compaction_marker_omitted',
      when: { all: ['responses.context_compaction_marker'] },
      path: '$.input', feature: 'Codex context-compaction marker without encrypted state', action: 'omit', semantic: 'operational',
      source: 'responses.context_compaction_marker', target: 'provider_history_without_marker',
      reason: 'The marker has no provider state or model-visible content, so best-effort routing omits it.',
    },
    {
      code: 'provider.degradation.anthropic.non_leading_instruction_hoisted',
      when: { all: ['responses.non_leading_instruction'] },
      path: '$.input', feature: 'non-leading system or developer instruction', action: 'approximate', semantic: 'operational',
      source: 'responses.non_leading_instruction', target: 'anthropic.user_turn',
      reason: 'Anthropic has no mid-conversation instruction, so a later system or developer instruction is sent as text in the adjacent user turn, which keeps the system prefix cacheable.',
    },
    ...IGNORED_WIRE_CONTROLS.map((control) => ({
      code: control.code, when: { all: [control.signal] }, path: control.path, feature: control.feature,
      action: 'forward_unhonoured' as const, semantic: 'operational' as const, source: control.signal, target: 'unchanged',
      reason: 'The model takes this control on the wire but does not honour it, so it is sent unchanged without its guarantee.',
    })),
    {
      code: ADAPTIVE_MANUAL_BUDGET_DEGRADATION,
      when: { all: ['reasoning.adaptive_manual_budget'] },
      path: '$.reasoning.mode', feature: 'adaptive thinking on a manual-budget model', action: 'approximate', semantic: 'advisory',
      source: 'reasoning.adaptive_manual_budget', target: 'anthropic.thinking.enabled',
      reason: 'The model accepts only a manual thinking budget, so it gets the budget of the requested effort (high when none is named), capped below the output maximum, and no output effort it cannot carry.',
    },
    {
      code: OUTPUT_EFFORT_OMITTED_DEGRADATION,
      when: { all: ['reasoning.output_effort_omitted'] },
      path: '$.reasoning.mode', feature: 'output effort paired with a manual thinking budget', action: 'omit', semantic: 'advisory',
      source: 'reasoning.output_effort_omitted', target: 'provider_default',
      reason: 'The model has no output_config.effort, so it gets the caller\'s manual thinking budget at its default output effort.',
    },
    {
      code: THINKING_BUDGET_OMITTED_DEGRADATION,
      when: { all: ['reasoning.thinking_budget_omitted'] },
      path: '$.reasoning.mode', feature: 'a thinking budget beside an output effort', action: 'omit', semantic: 'advisory',
      source: 'reasoning.thinking_budget_omitted', target: 'anthropic.thinking.adaptive',
      reason: 'The host refuses a thinking budget beside an output effort, so it gets adaptive thinking at the caller\'s effort without the budget.',
    },
  ],
};
