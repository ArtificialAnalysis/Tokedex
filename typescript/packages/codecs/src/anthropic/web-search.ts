import { canonicalJson, FidelityError, type Annotation, type CanonicalResponseRequest, type JsonObject, type OutputItem, type ToolDefinition, type WebSearchTool } from '@tokedex/core/ir';
import { isPublicSearchUrl } from '../shared/public-wire.js';
import { object, string } from '../shared/wire.js';

export const MESSAGES_SEARCH_TOOL = 'web_search_20250305';

// Retain only controls supported by the Messages search tool. The gateway
// must never drop a domain filter or replace a bounded search with an open one.
// Decoding has checked a cache breakpoint, which limits nothing.
export function validAnthropicSearchOptions(tool: ToolDefinition): JsonObject | undefined {
  if (tool.type !== 'web_search' || Object.keys(tool).some((key) => key !== 'type' && key !== 'extensions')
      || Object.keys(tool.extensions ?? {}).length !== 1) return undefined;
  const options = tool.extensions?.['anthropic.messages'];
  if (!options || Object.keys(options).length === 0
    || Object.keys(options).some((key) => !['max_uses', 'allowed_domains', 'blocked_domains', 'cache_control'].includes(key))
    || ('allowed_domains' in options && 'blocked_domains' in options)) return undefined;
  const limit = options['max_uses'];
  if ('max_uses' in options && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)) return undefined;
  for (const key of ['allowed_domains', 'blocked_domains']) {
    if (!(key in options)) continue;
    const domains = options[key];
    if (!Array.isArray(domains) || domains.length === 0
      || domains.some((domain) => typeof domain !== 'string' || !domain || /\s/u.test(domain))) return undefined;
  }
  return options;
}

/**
 * What Claude's search tool is sent beside its name, or undefined where the tool asks for a
 * control it has no name for. It takes a location in the canonical form.
 */
export function anthropicSearchOptions({ userLocation, ...tool }: WebSearchTool): JsonObject | undefined {
  const { extensions, ...controls } = tool;
  const options = extensions === undefined && Object.keys(controls).length === 1 ? {} : validAnthropicSearchOptions(tool);
  return options === undefined || userLocation == null ? options : { ...options, user_location: userLocation };
}

// Messages counts even failed searches across a paused turn and tool-result
// continuations. The router replaces prior server blocks with visible history,
// so the next provider request can spend only the rest of the caller's cap.
export function withRemainingSearchUses(request: CanonicalResponseRequest): CanonicalResponseRequest {
  const { input, tools } = request;
  if (!Array.isArray(input) || !tools?.some((tool) => validAnthropicSearchOptions(tool)?.['max_uses'] !== undefined)) return request;
  let used = 0;
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i];
    // The Messages decoder emits function_call_output for a tool_result
    // and a user message only when the user adds new content.
    if (item.type === 'message' && item.role === 'user') break;
    if (item.type === 'web_search_call') used++;
  }
  if (used === 0) return request;
  return { ...request, tools: tools.map((tool, index) => {
    const options = validAnthropicSearchOptions(tool);
    const limit = options?.['max_uses'];
    if (typeof limit !== 'number') return tool;
    if (used >= limit) throw new FidelityError([{
      path: `$.tools[${index}].max_uses`, feature: 'web search limit exhausted on this turn', fidelity: 'unsupported',
    }], 'request');
    return { ...tool, extensions: { 'anthropic.messages': { ...options, max_uses: limit - used } } };
  }) };
}

function searchUrl(value: unknown): string {
  const url = string(value, 'Anthropic web search URL');
  if (!isPublicSearchUrl(url)) throw new TypeError('Invalid Anthropic web search URL');
  return url;
}

export function citationAnnotation(raw: unknown, text: string, translateWebSearch: boolean): Annotation {
  const citation = canonicalJson(raw) as JsonObject;
  if (translateWebSearch && citation['type'] === 'web_search_result_location') {
    const url = searchUrl(citation['url']);
    return {
      type: 'url_citation', url, title: typeof citation['title'] === 'string' ? citation['title'] : url,
      startIndex: 0, endIndex: text.length,
    };
  }
  return { type: 'provider_citation', dialect: 'anthropic.messages', citation };
}

// A translated source has no Anthropic ciphertext or extract. Keep the
// required string fields empty rather than inventing replay handles or
// attributing the assistant's words to the source.
export function publicCitation(annotation: Annotation, path: string): JsonObject {
  if (annotation.type === 'provider_citation' && annotation.dialect === 'anthropic.messages') return annotation.citation;
  if (annotation.type === 'url_citation' && typeof annotation.title === 'string') {
    return {
      type: 'web_search_result_location', url: searchUrl(annotation.url), title: annotation.title,
      encrypted_index: '', cited_text: '',
    };
  }
  throw new FidelityError([{ path, feature: 'non-native Anthropic assistant content', fidelity: 'unsupported' }], 'response');
}

// Some providers return several queries per invocation, only the sources, or
// an open-page action. Keep what they actually reported in the server input.
function searchInput(action: Record<string, unknown>): JsonObject {
  if (action['type'] === 'open_page' || action['type'] === 'find_in_page') {
    return {
      type: action['type'], url: searchUrl(action['url']),
      ...(action['type'] === 'find_in_page' ? { pattern: string(action['pattern'], 'search pattern') } : {}),
    };
  }
  if (action['type'] !== 'search') throw new TypeError('Unsupported web search action');
  const queries = action['queries'];
  const query = action['query'];
  if (queries !== undefined && (!Array.isArray(queries) || !queries.every((q) => typeof q === 'string' && q.trim()))) {
    throw new TypeError('Invalid web search queries');
  }
  if (query !== undefined && (typeof query !== 'string' || !query.trim())) throw new TypeError('Invalid web search query');
  return { ...(query === undefined ? {} : { query }), ...(queries === undefined ? {} : { queries }) };
}

export function publicSearchBlocks(item: Extract<OutputItem, { type: 'web_search_call' }>) {
  if (!item.id || (item.status !== 'completed' && item.status !== 'failed')) throw new TypeError('Incomplete web search call');
  const input = searchInput(item.action);
  const sources = item.action['sources'] ?? [];
  if (!Array.isArray(sources)) throw new TypeError('Invalid web search sources');
  const caller = { type: 'direct' } as const;
  const content = item.status === 'failed'
    ? { type: 'web_search_tool_result_error', error_code: 'unavailable' }
    : sources.map((entry) => {
      const source = object(entry, 'web search source');
      const url = searchUrl(source['url']);
      return {
        type: 'web_search_result', url, title: typeof source['title'] === 'string' ? source['title'] : url,
        encrypted_content: '', page_age: null,
      };
    });
  return [
    { type: 'server_tool_use', id: item.id, name: 'web_search', input, caller },
    { type: 'web_search_tool_result', tool_use_id: item.id, content, caller },
  ] as const;
}

// The server's input and result are two native blocks but only one hosted
// call. Never send either as a function call to be executed by the client,
// or expose the provider’s encrypted search results as public sources.
export class AnthropicSearches {
  readonly #actions = new Map<string, { action: JsonObject; call: JsonObject }>();
  readonly #seen = new Set<string>();
  #completed = false;

  get hasCompletedSearch(): boolean { return this.#completed; }

  /** An answer keeps the original pair beside the action, so that it can be sent back. The compiled host protects the pair before publishing the action. */
  constructor(private readonly source: 'provider' | 'history' = 'provider', private readonly retain = source === 'provider') {}

  capture(block: Record<string, unknown>, inputJson = ''): void {
    const id = string(block['id'], 'Anthropic web search id');
    if (!id || this.#seen.has(id)) throw new TypeError('Invalid or repeated Anthropic web search id');
    let input = block['input'];
    if (inputJson !== '') {
      try { input = JSON.parse(inputJson); } catch { throw new TypeError('Anthropic web search input is not JSON'); }
    }
    const data = object(input, 'Anthropic web search input');
    const action = searchInput({ type: 'search', ...data });
    if (this.source === 'provider' && (action['type'] !== undefined
      || (action['query'] === undefined && !(Array.isArray(action['queries']) && action['queries'].length > 0)))) {
      throw new TypeError('Missing Anthropic web search query');
    }
    this.#actions.set(id, { action: { type: 'search', ...action }, call: canonicalJson({ ...block, input }) as JsonObject });
    this.#seen.add(id);
  }

  result(block: Record<string, unknown>, assistantMessageId: string): OutputItem {
    const id = string(block['tool_use_id'], 'Anthropic web search result id');
    const pair = this.#actions.get(id);
    if (pair === undefined) throw new TypeError('Anthropic web search result has no matching call');
    this.#actions.delete(id);
    const content = block['content'];
    const { action } = pair;
    // The pair is one item, so it keeps one breakpoint, at its end.
    const mark = block['cache_control'] ?? pair.call['cache_control'];
    const fields: JsonObject = this.retain ? { call: pair.call, result: canonicalJson(block) } : mark == null ? {} : { cache_control: canonicalJson(mark) };
    const call = {
      type: 'web_search_call', id, idSource: 'provider', assistantMessageId,
      ...(Object.keys(fields).length === 0 ? {} : { extensions: { 'anthropic.messages': fields } }),
    } as const;
    if (!Array.isArray(content)) {
      if (object(content, 'Anthropic web search result')['type'] !== 'web_search_tool_result_error') {
        throw new TypeError('Invalid Anthropic web search result');
      }
      return { ...call, status: 'failed', action };
    }
    const sources = content.map((entry) => {
      const result = object(entry, 'Anthropic web search result');
      if (result['type'] !== 'web_search_result') throw new TypeError('Invalid Anthropic web search result type');
      return { type: 'url', url: searchUrl(result['url']) };
    });
    this.#completed = true;
    return { ...call, status: 'completed', action: { ...action, sources } };
  }

  finish(): void {
    if (this.#actions.size > 0) throw new TypeError('Anthropic web search call has no matching result');
  }
}
