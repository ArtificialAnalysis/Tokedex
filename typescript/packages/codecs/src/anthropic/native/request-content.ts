import {
  type BinarySource,
  type JsonObject,
  type InputContentPart,
  type PromptCacheBreakpoint,
  type InputItem,
  type createCanonicalIdGenerator,
  canonicalJson,
} from '@tokedex/core/ir';
import { object, onlyKeys, string, bad, type NativeObject, finiteJson } from './wire-values.js';
import { base64FromUtf8 } from '../../shared/wire.js';
import { cacheControl } from './cache-control.js';
import { AnthropicSearches, citationAnnotation } from '../web-search.js';
import { normalizeToolCallSignature } from '../../shared/tool-call-signature.js';
import { publicThinkingState, messagesThinkingCarrier, publicRedactedThinkingState } from '../thinking-origin.js';
import { withReasoningOrigin } from '../../shared/reasoning-origin.js';

// A `file` source is a file uploaded through Anthropic's Files API, by the ID
// it issued: an Anthropic-owned reference, which admission binds to the one
// Anthropic account the route reaches before anything is sent.
function nativeSource(value: unknown, path: string): BinarySource {
  const source = object(value, path);
  if (source.type === 'url') {
    onlyKeys(source, path, ['type', 'url']);
    return { type: 'url', url: string(source.url, `${path}.url`) };
  }
  if (source.type === 'base64') {
    onlyKeys(source, path, ['type', 'media_type', 'data']);
    return { type: 'base64', mediaType: string(source.media_type, `${path}.media_type`), data: string(source.data, `${path}.data`) };
  }
  if (source.type === 'file') {
    onlyKeys(source, path, ['type', 'file_id']);
    const fileId = string(source.file_id, `${path}.file_id`);
    if (fileId === '') bad(`${path}.file_id: expected a non-empty string`);
    return { type: 'file_id', fileId, provider: 'anthropic' };
  }
  bad(`${path}: expected { type:"url", url }, { type:"base64", media_type, data } or { type:"file", file_id }`);
}

// A plain-text document is UTF-8 text: canonically, that file's bytes.
function nativeDocumentSource(value: unknown, path: string): BinarySource {
  const source = object(value, path);
  if (source.type !== 'text') return nativeSource(source, path);
  onlyKeys(source, path, ['type', 'media_type', 'data']);
  if (source.media_type !== 'text/plain') bad(`${path}.media_type: expected "text/plain"`);
  return { type: 'base64', mediaType: 'text/plain', data: base64FromUtf8(string(source.data, `${path}.data`)) };
}

// A document's `context` and `citations` switch have no canonical field, so
// they ride the part for the Anthropic encoder to send back; other encoders
// send the context as text and refuse citations.
function documentFields(block: NativeObject, path: string): JsonObject {
  const fields: Record<string, JsonObject[string]> = {};
  if (block.context !== undefined && block.context !== null) fields.context = string(block.context, `${path}.context`);
  if (block.citations !== undefined && block.citations !== null) {
    const citations = object(block.citations, `${path}.citations`);
    onlyKeys(citations, `${path}.citations`, ['enabled']);
    if (citations.enabled !== undefined && typeof citations.enabled !== 'boolean') bad(`${path}.citations.enabled: expected a boolean`);
    fields.citations = citations.enabled === undefined ? {} : { enabled: citations.enabled };
  }
  return fields;
}

function withFields<T extends InputContentPart>(part: T, fields: JsonObject): T {
  return Object.keys(fields).length === 0 ? part : { ...part, extensions: { 'anthropic.messages': fields } };
}

// A `content` source document is its blocks in order: each text block a
// plain-text file under the document's title, each image block an image. Every
// part records its place, and the first the document's own fields, so the
// Anthropic encoder can send the one document back.
function contentDocumentParts(source: NativeObject, path: string, title: string | undefined, fields: JsonObject, breakpoint: PromptCacheBreakpoint | undefined): InputContentPart[] {
  onlyKeys(source, path, ['type', 'content']);
  const content = source.content;
  if (typeof content !== 'string' && (!Array.isArray(content) || content.length === 0)) bad(`${path}.content: expected a string or a non-empty array of text and image blocks`);
  const blocks: unknown[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  return blocks.map((entry, index): InputContentPart => {
    const blockPath = typeof content === 'string' ? `${path}.content` : `${path}.content[${index}]`;
    const block = object(entry, blockPath);
    const place: JsonObject = { block: index, blocks: blocks.length, ...(typeof content === 'string' ? { text: true } : {}) };
    const extension = { contentSource: place, ...(index === 0 ? { ...fields, ...(title === undefined ? {} : { title }) } : {}) };
    const marker = breakpoint !== undefined && index === blocks.length - 1 ? { promptCacheBreakpoint: breakpoint } : {};
    if (block.type === 'text') {
      onlyKeys(block, blockPath, ['type', 'text']);
      const data = base64FromUtf8(string(block.text, `${blockPath}.text`));
      return withFields({ type: 'input_file', source: { type: 'base64', mediaType: 'text/plain', data }, ...(title === undefined ? {} : { filename: title }), ...marker }, extension);
    }
    if (block.type === 'image') {
      onlyKeys(block, blockPath, ['type', 'source']);
      return withFields({ type: 'input_image', source: nativeSource(block.source, `${blockPath}.source`), ...marker }, extension);
    }
    bad(`${blockPath}: expected a text or image block`);
  });
}

// `cache_control` is admitted wherever Anthropic's public Messages API takes
// it: tools, system and user text, user images, tool results and their text
// blocks, and assistant text and tool_use blocks; never thinking blocks. A
// native lane sends the caller's own body. A translated web search sends the
// canonical request to a Messages host, breakpoints included; any other
// cross-dialect lane drops every breakpoint under its reviewed degradation.
function cacheMark(block: NativeObject, path: string): { readonly promptCacheBreakpoint?: PromptCacheBreakpoint } {
  const breakpoint = cacheControl(block.cache_control, `${path}.cache_control`);
  return breakpoint === undefined ? {} : { promptCacheBreakpoint: breakpoint };
}

function userParts(block: NativeObject, path: string): InputContentPart[] {
  if (block.type === 'text') {
    onlyKeys(block, path, ['type', 'text', 'cache_control']);
    const breakpoint = cacheControl(block.cache_control, `${path}.cache_control`);
    return [{ type: 'input_text', text: string(block.text, `${path}.text`), ...(breakpoint === undefined ? {} : { promptCacheBreakpoint: breakpoint }) }];
  }
  if (block.type === 'image') {
    onlyKeys(block, path, ['type', 'source', 'cache_control']);
    const breakpoint = cacheControl(block.cache_control, `${path}.cache_control`);
    const marker = breakpoint === undefined ? {} : { promptCacheBreakpoint: breakpoint };
    return [{ type: 'input_image', source: nativeSource(block.source, `${path}.source`), ...marker }];
  }
  if (block.type === 'document') {
    onlyKeys(block, path, ['type', 'source', 'title', 'context', 'citations', 'cache_control']);
    const breakpoint = cacheControl(block.cache_control, `${path}.cache_control`);
    const marker = breakpoint === undefined ? {} : { promptCacheBreakpoint: breakpoint };
    const title = block.title === undefined || block.title === null ? undefined : string(block.title, `${path}.title`);
    const fields = documentFields(block, path);
    const raw = object(block.source, `${path}.source`);
    if (raw.type === 'content') return contentDocumentParts(raw, `${path}.source`, title, fields, breakpoint);
    const source = nativeDocumentSource(raw, `${path}.source`);
    // Anthropic URL documents are PDFs; naming the type keeps them file input
    // rather than bytes of unknown type. An uploaded document is named one
    // the same way: the Messages wire carries no type beside its ID.
    return [withFields({
      type: 'input_file', source: source.type === 'url' || source.type === 'file_id' ? { ...source, mediaType: 'application/pdf' } : source,
      ...(title === undefined ? {} : { filename: title }), ...marker,
    }, fields)];
  }
  bad(`${path}: unsupported user content block type "${String(block.type)}"`);
}

function toolResultContent(value: unknown, path: string): string | readonly InputContentPart[] {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) bad(`${path}: expected a string or an array of content blocks`);
  const typed = value.some((entry) => typeof entry === 'object' && entry !== null && !Array.isArray(entry)
    && ((entry as NativeObject).type === 'image' || (entry as NativeObject).type === 'document'));
  if (!typed) {
    const parts = value.map((entry, index): Extract<InputContentPart, { type: 'input_text' }> => {
      const block = object(entry, `${path}[${index}]`);
      onlyKeys(block, `${path}[${index}]`, ['type', 'text', 'cache_control']);
      const mark = cacheMark(block, `${path}[${index}]`);
      if (block.type !== 'text') bad(`${path}[${index}]: expected a text block`);
      return { type: 'input_text', text: string(block.text, `${path}[${index}].text`), ...mark };
    });
    return parts.some((part) => part.promptCacheBreakpoint !== undefined) ? parts : parts.map((part) => part.text).join('');
  }
  return value.flatMap((entry, index) => userParts(object(entry, `${path}[${index}]`), `${path}[${index}]`));
}

export function systemItems(value: unknown, path: string): InputItem[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return value === '' ? [] : [{ type: 'message', role: 'system', content: value }];
  if (!Array.isArray(value)) bad(`${path}: expected a string or an array of text blocks`);
  return value.map((entry, index) => {
    const block = object(entry, `${path}[${index}]`);
    onlyKeys(block, `${path}[${index}]`, ['type', 'text', 'cache_control']);
    const breakpoint = cacheControl(block.cache_control, `${path}[${index}].cache_control`);
    if (block.type !== 'text') bad(`${path}[${index}]: expected a text block`);
    const text = string(block.text, `${path}[${index}].text`);
    return {
      type: 'message',
      role: 'system',
      content: breakpoint === undefined ? text : [{ type: 'input_text', text, promptCacheBreakpoint: breakpoint }],
    };
  });
}

export function userItems(content: unknown, path: string): InputItem[] {
  if (typeof content === 'string') return [{ type: 'message', role: 'user', content }];
  if (!Array.isArray(content)) bad(`${path}: expected a string or an array of content blocks`);
  const output: InputItem[] = [];
  let parts: InputContentPart[] = [];
  const flush = (): void => {
    if (parts.length > 0) {
      output.push({ type: 'message', role: 'user', content: parts });
      parts = [];
    }
  };
  content.forEach((entry, index) => {
    const block = object(entry, `${path}[${index}]`);
    if (block.type !== 'tool_result') {
      parts.push(...userParts(block, `${path}[${index}]`));
      return;
    }
    onlyKeys(block, `${path}[${index}]`, ['type', 'tool_use_id', 'content', 'is_error', 'cache_control']);
    const mark = cacheMark(block, `${path}[${index}]`);
    flush();
    const callId = string(block.tool_use_id, `${path}[${index}].tool_use_id`);
    if (block.is_error !== undefined && typeof block.is_error !== 'boolean') bad(`${path}[${index}].is_error: expected a boolean`);
    output.push({
      type: 'function_call_output', callId, output: toolResultContent(block.content, `${path}[${index}].content`),
      ...(block.is_error === undefined ? {} : { isError: block.is_error }), ...mark,
    });
  });
  flush();
  return output;
}

export function assistantItems(content: unknown, path: string, ids: ReturnType<typeof createCanonicalIdGenerator>): (InputItem | undefined)[] {
  const assistantMessageId = ids.next('message');
  if (typeof content === 'string') {
    return [{ type: 'message', role: 'assistant', assistantMessageId, content: [{ type: 'output_text', text: content, annotations: [] }] }];
  }
  if (!Array.isArray(content)) bad(`${path}: expected a string or an array of content blocks`);
  const signed = content.some((entry) => (entry?.type === 'thinking' && entry.signature) || entry?.type === 'redacted_thinking');
  const searches = new AnthropicSearches('history', signed);
  const hasSearch = content.some((entry) => (entry as NativeObject | null)?.type === 'web_search_tool_result');
  const items = content.map((entry, index): InputItem | undefined => {
    const block = object(entry, `${path}[${index}]`);
    const itemId = ids.next('item');
    if ((block.type === 'server_tool_use' && block.name === 'web_search') || block.type === 'web_search_tool_result') {
      const at = `${path}[${index}]`;
      onlyKeys(block, at, block.type === 'server_tool_use'
        ? ['type', 'id', 'name', 'input', 'caller', 'cache_control']
        : ['type', 'tool_use_id', 'content', 'caller', 'cache_control']);
      cacheControl(block.cache_control, `${at}.cache_control`);
      if (block.caller !== undefined && object(block.caller, `${at}.caller`).type !== 'direct') bad(`${at}: only direct web search is supported`);
      // Collapsing a non-adjacent pair into one item would reorder the signed prefix.
      if (signed && block.type === 'web_search_tool_result' && content[index - 1]?.id !== block.tool_use_id) {
        bad(`${at}: signed web search history requires adjacent calls and results`);
      }
      try {
        if (block.type === 'web_search_tool_result') return searches.result(block, assistantMessageId);
        searches.capture(block);
        // Keep the original block indices for signed thinking slots.
        return undefined;
      } catch { bad(`${at}: invalid web search history`); }
    }
    if (block.type === 'text') {
      onlyKeys(block, `${path}[${index}]`, ['type', 'text', 'citations', 'cache_control']);
      const mark = cacheMark(block, `${path}[${index}]`);
      // Only a search replay takes visible URLs out of native citations.
      const text = string(block.text, `${path}[${index}].text`);
      if (block.citations !== undefined && block.citations !== null && !Array.isArray(block.citations)) bad(`${path}[${index}].citations: expected an array`);
      const annotations = Array.isArray(block.citations)
        ? block.citations.map((citation, citationIndex) => {
          const at = `${path}[${index}].citations[${citationIndex}]`;
          try {
            // A native citation can be replayed as-is. Translated Messages
            // carry an empty handle, which is only a public URL annotation.
            const original = signed && typeof citation?.encrypted_index === 'string' && citation.encrypted_index !== '';
            return citationAnnotation(finiteJson(citation, at), text, hasSearch && !original);
          }
          catch { bad(`${at}: invalid citation`); }
        })
        : [];
      return { type: 'message', id: itemId, idSource: 'router', role: 'assistant', assistantMessageId, content: [{ type: 'output_text', text, annotations, ...mark }] };
    }
    if (block.type === 'thinking') {
      onlyKeys(block, `${path}[${index}]`, ['type', 'thinking', 'signature']);
      const thinking = string(block.thinking, `${path}[${index}].thinking`);
      if (block.signature !== undefined && typeof block.signature !== 'string') bad(`${path}[${index}].signature: expected a string`);
      // shared/tool-call-signature.ts: an empty signature is ABSENT, so a
      // client echoing the `signature: ""` placeholder does not mint replay custody.
      const signature = normalizeToolCallSignature(block.signature);
      const state = signature === undefined ? undefined : publicThinkingState(signature);
      const carrier = signature && messagesThinkingCarrier(signature, 'signature');
      const item: Extract<InputItem, { type: 'reasoning' }> = {
        type: 'reasoning', id: itemId, idSource: 'router', assistantMessageId, content: [{ type: 'reasoning_text', text: thinking }], summary: [],
        ...(state === undefined ? {} : { providerState: [state] }),
      };
      return carrier ? withReasoningOrigin(item, carrier.origin) : item;
    }
    if (block.type === 'redacted_thinking') {
      onlyKeys(block, `${path}[${index}]`, ['type', 'data']);
      const data = string(block.data, `${path}[${index}].data`);
      const carrier = messagesThinkingCarrier(data, 'data');
      const item: Extract<InputItem, { type: 'reasoning' }> = {
        type: 'reasoning', id: itemId, idSource: 'router', assistantMessageId, content: [], summary: [],
        providerState: [publicRedactedThinkingState(data)],
      };
      return carrier ? withReasoningOrigin(item, carrier.origin) : item;
    }
    if (block.type === 'tool_use') {
      onlyKeys(block, `${path}[${index}]`, ['type', 'id', 'name', 'input', 'signature', 'cache_control', 'caller', 'toolset_name']);
      if (block.caller !== undefined) {
        const caller = object(block.caller, `${path}[${index}].caller`);
        onlyKeys(caller, `${path}[${index}].caller`, ['type']);
        if (caller.type !== 'direct') bad(`${path}[${index}].caller: expected direct caller metadata`);
      }
      if (block.toolset_name !== undefined && block.toolset_name !== null) bad(`${path}[${index}].toolset_name: only null toolset metadata is admitted`);
      const mark = cacheMark(block, `${path}[${index}]`);
      const callId = string(block.id, `${path}[${index}].id`);
      const name = string(block.name, `${path}[${index}].name`);
      // Messages carries an opaque Google tool-call signature in this native
      // `tool_use.signature` field.  It is the same normalized public carrier
      // used by the Messages stream projector, not an Anthropic reasoning
      // signature or a provider-selected interpretation of user input.
      const signature = normalizeToolCallSignature(block.signature);
      return {
        type: 'function_call', id: itemId, idSource: 'router', assistantMessageId, callId, callIdSource: 'provider', name,
        arguments: JSON.stringify(canonicalJson(block.input ?? {})),
        ...(signature === undefined ? {} : { providerState: [{ type: 'google.thought_signature', signature, encoding: 'base64' }] }),
        ...mark,
      };
    }
    if (block.type === 'fallback') {
      onlyKeys(block, `${path}[${index}]`, ['type', 'from', 'to', 'trigger']);
      for (const key of ['from', 'to']) {
        const endpoint = object(block[key], `${path}[${index}].${key}`);
        onlyKeys(endpoint, `${path}[${index}].${key}`, ['model']);
        const model = string(endpoint.model, `${path}[${index}].${key}.model`);
        if (model.length === 0) bad(`${path}[${index}].${key}.model: expected a nonempty string`);
      }
      // Replay parameters permit an optional object/null trigger; response
      // blocks have a distinct required typed trigger contract.
      if (block.trigger !== undefined && block.trigger !== null) object(block.trigger, `${path}[${index}].trigger`);
      return { type: 'opaque', id: itemId, idSource: 'router', assistantMessageId, dialect: 'anthropic.messages', nativeType: 'fallback', data: canonicalJson(block) as JsonObject };
    }
    bad(`${path}[${index}]: unsupported assistant content block type "${String(block.type)}"`);
  });
  try { searches.finish(); } catch { bad(`${path}: missing web search result`); }
  return items;
}
