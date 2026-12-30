import { type InputContentPart, FidelityError, type JsonObject, type InputItem, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { refuseNonImageInImage } from '../../shared/image-carrier.js';
import { holdsOnlyAName } from '../../shared/message-name.js';
import { textFileMime, textFileContent } from '../../shared/text-file.js';
import { cacheControl } from './wire-values.js';
import type { MessagesThinkingOrigin } from '../thinking-origin.js';
import { isObject } from '../../shared/wire.js';
import { namesCaller } from '../../shared/tool-caller.js';
import type { ConversationPlaces } from '../../shared/conversation-details.js';
import { CUSTOM_TOOL_INPUT } from './custom-tools.js';

// An uploaded file goes by its Files API ID, as an image or a document; the
// request analysis refuses one another provider holds, and the client sends
// the Files API beta beside it.
function source(part: Extract<InputContentPart, { type: 'input_image' | 'input_file' }>): unknown {
  const source = part.source;
  if (source.type === 'base64') return { type: 'base64', media_type: source.mediaType, data: source.data };
  if (source.type === 'url') return { type: 'url', url: source.url };
  return { type: 'file', file_id: source.fileId };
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

/** Claude's own call and result, which an answer from it keeps beside the search it became. */
function nativeSearch(item: Extract<InputItem, { readonly type: 'web_search_call' }>): readonly [JsonObject, JsonObject] | undefined {
  const { call, result } = item.extensions?.['anthropic.messages'] ?? {};
  return isObject(call) && isObject(result) && call['type'] === 'server_tool_use' && call['name'] === 'web_search' && call['id'] === item.id
    && result['type'] === 'web_search_tool_result' && result['tool_use_id'] === item.id ? [call, result] : undefined;
}

/** What the Messages API has a place for in a conversation. */
export const MESSAGES_PLACES: ConversationPlaces = {
  dialect: 'anthropic.messages',
  customToolCalls: true,
  searches: (item) => nativeSearch(item) !== undefined,
  citations: (annotation) => annotation.type === 'provider_citation' && annotation.dialect === 'anthropic.messages',
};

function assistantBlocks(item: InputItem, path: string, origin: MessagesThinkingOrigin): unknown[] {
  if (item.type === 'web_search_call') {
    const pair = nativeSearch(item);
    if (pair !== undefined) return [...pair];
    throw new FidelityError([{ path, feature: 'missing native web search result', fidelity: 'unsupported' }]);
  }
  if (item.type === 'message' && item.role === 'assistant') {
    const content = typeof item.content === 'string' ? [{ type: 'output_text' as const, text: item.content, annotations: [] }] : item.content;
    return content.map((part, index) => {
      if (part.type === 'output_text') {
        if (part.providerState !== undefined) throw new FidelityError([{ path: `${path}.content[${index}].providerState`, feature: 'non-Anthropic text replay state', fidelity: 'unsupported' }]);
        if (part.logprobs !== undefined) throw new FidelityError([{ path: `${path}.content[${index}].logprobs`, feature: 'logprobs', fidelity: 'unsupported' }]);
        return { type: 'text', text: part.text, ...(part.annotations.length > 0 ? { citations: part.annotations.map((entry) => entry.type === 'provider_citation' && entry.dialect === 'anthropic.messages' ? entry.citation : (() => { throw new FidelityError([{ path: `${path}.content[${index}].annotations`, feature: entry.type, fidelity: 'unsupported' }]); })()) } : {}), ...cacheControl(part.promptCacheBreakpoint) };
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
    if (item.namespace !== undefined || namesCaller(item) || item.providerState !== undefined) throw new FidelityError([{ path, feature: 'function call metadata/replay state', fidelity: 'unsupported' }]);
    let input: unknown;
    try { input = item.arguments === '' ? {} : JSON.parse(item.arguments); }
    catch { throw new FidelityError([{ path: `${path}.arguments`, feature: 'malformed function arguments', fidelity: 'unsupported' }]); }
    return [{ type: 'tool_use', id: item.callId, name: item.name, input, ...cacheControl(item.promptCacheBreakpoint) }];
  }
  if (item.type === 'custom_tool_call') {
    if (item.namespace !== undefined || namesCaller(item)) throw new FidelityError([{ path, feature: 'custom tool call metadata', fidelity: 'unsupported' }]);
    return [{ type: 'tool_use', id: item.callId, name: item.name, input: { [CUSTOM_TOOL_INPUT]: item.input }, ...cacheControl(item.promptCacheBreakpoint) }];
  }
  if (item.type === 'opaque' && item.dialect === 'anthropic.messages') return [item.data];
  return [];
}

export function encodeHistory(request: CanonicalResponseRequest, origin: MessagesThinkingOrigin): { system?: unknown[]; messages: readonly unknown[] } {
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
      const parts = typeof item.content === 'string' ? [{ type: 'text', text: item.content }] : inputBlocks(item.content, `${path}.content`);
      if (conversationStarted) pendingInstructions.push(...parts.filter((part) => !isBlankTextBlock(part)));
      else system.push(...systemText(parts, path));
      return;
    }
    if (item.type !== 'context_compaction' || item.encryptedContent !== undefined) conversationStarted = true;
    if (item.type === 'message' && item.role === 'user') {
      append('user', typeof item.content === 'string' ? [{ type: 'text', text: item.content }] : inputBlocks(item.content, `${path}.content`));
      return;
    }
    if (item.type === 'function_call_output') {
      if (item.namespace !== undefined || namesCaller(item)) throw new FidelityError([{ path, feature: 'function result metadata', fidelity: 'unsupported' }]);
      const content = typeof item.output === 'string' ? item.output : inputBlocks(item.output, `${path}.output`);
      append('user', [{ type: 'tool_result', tool_use_id: item.callId, content, ...(item.isError != null ? { is_error: item.isError } : {}), ...cacheControl(item.promptCacheBreakpoint) }]);
      return;
    }
    if (item.type === 'custom_tool_call_output') {
      if (namesCaller(item)) throw new FidelityError([{ path, feature: 'custom tool result metadata', fidelity: 'unsupported' }]);
      const content = typeof item.output === 'string' ? item.output : inputBlocks(item.output, `${path}.output`);
      append('user', [{ type: 'tool_result', tool_use_id: item.callId, content, ...cacheControl(item.promptCacheBreakpoint) }]);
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
    if (holdsOnlyAName(item)) return;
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
