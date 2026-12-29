import type { CompiledGroupOperation } from '@tokedex/provider-configuration';
import { isPublicSearchUrl } from '@tokedex/codecs/internal/public-wire';
import { builtInToolOfPart, geminiBuiltInTools, isGeminiServerToolItem, type GeminiBuiltInTool } from '@tokedex/codecs/google';
import { declaredToolFamily, toolDeclarations } from '../contracts/tool-families.js';
import { messagesCacheBreakpoint, validAnthropicSearchOptions } from '@tokedex/codecs/anthropic';
import { SIGNED_SEARCH_RECOVERY } from '../contracts/errors.js';
import type { CanonicalResponseRequest, FidelityDegradation, InputItem, OutputContentPart, ToolDefinition } from '@tokedex/core/ir';
import { CompiledGroupError, unsupportedRequestError } from '../groups/compiled-group-errors.js';
import { sameJson, type CompiledPublicGroup } from '../groups/approved-groups.js';
import { PROJECTION_DEGRADATIONS } from './request-admission-marks.js';
import type { FidelityAdmission } from './fidelity-decisions.js';

/**
 * Whether a request enables one of Gemini's built-in tools, or replays a Part
 * one returned. Both reach Google's side of that tool, so either needs it.
 */
export function requestsGeminiBuiltIn(request: CanonicalResponseRequest, tool: GeminiBuiltInTool): boolean {
  if (geminiBuiltInTools(request).has(tool)) return true;
  return [request.input, request.instructions].some((items) => Array.isArray(items)
    && items.some((item) => isGeminiServerToolItem(item) && builtInToolOfPart(item) === tool));
}

export const TOOL_PROJECTION_PATH = '$.tools';

const CACHED_TRANSLATION = 'translate-cached-web-search';

export function searchTranslation(decision: FidelityAdmission['degradationDecisions'][number]): boolean {
  if (decision.action !== 'approximate' || decision.when.semanticFeatureId !== 'operational.hosted-tool-access'
    || decision.when.canonicalPath !== TOOL_PROJECTION_PATH) return false;
  const report = decision.resultContract.reportCode;
  if (decision.degradationId === CACHED_TRANSLATION) return report === 'provider.degradation.responses.cached_search_as_live_search';
  return report === 'provider.degradation.hosted_web_search_translated'
    && (decision.degradationId === 'translate-hosted-web-search'
      || (decision.degradationId === 'translate-hosted-web-search-explicit' && decision.defaultEligible === false));
}

export function searchDecision(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest, cached = false, admission = slice.fidelityAdmission) {
  return request.fidelity === 'best_effort' ? searchGrant(group, admission, cached) : undefined;
}

export function searchGrant(group: CompiledPublicGroup, admission: FidelityAdmission, cached = false) {
  return admission.degradationDecisions.find((decision) =>
    searchTranslation(decision) && (decision.degradationId === CACHED_TRANSLATION) === cached
    && decision.clientDialectId === group.group.clientDialectId);
}

export function namedSearch(request: CanonicalResponseRequest): boolean {
  return typeof request.toolChoice === 'object' && request.toolChoice?.type === 'web_search';
}

// Responses defaults to live access. Only the exact boolean option is
// redundant. A filter or any other extension still needs its own translation.
function plainSearchAccess(tool: ToolDefinition, access: boolean): boolean {
  return tool.type === 'web_search' && sameJson(tool, {
    type: 'web_search', extensions: { 'openai.responses': { external_web_access: access } },
  });
}

export function portableSearch(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest, tool: ToolDefinition): boolean {
  const messages = group.group.clientDialectId === 'anthropic.messages' && slice.providerDialectId === 'anthropic.messages';
  // A provider without an enforceable use limit must never receive an
  // unbounded search in its place. Preserve a caller's named choice as well.
  return (tool.type === 'web_search' || (tool.type === 'web_search_preview' && group.group.clientDialectId === 'openai.responses'))
    && (Object.keys(tool).length === 1 || (group.group.clientDialectId === 'openai.responses' && plainSearchAccess(tool, true))
      || (messages && validAnthropicSearchOptions(tool) !== undefined))
    && (request.toolChoice == null || request.toolChoice === 'auto' || (messages && namedSearch(request)))
    && !requestsGeminiBuiltIn(request, 'googleSearch')
    && !request.tools?.some((entry) => 'name' in entry && (entry.name === 'web_search' || entry.name === 'web_fetch'))
    && toolDeclarations(request).filter(({ tool: entry }) =>
      declaredToolFamily(entry.type)?.capabilityId === 'tools.web-search').length === 1;
}

export function plainCachedSearch(request: CanonicalResponseRequest, tool: ToolDefinition): boolean {
  return plainSearchAccess(tool, false) && !requestsGeminiBuiltIn(request, 'googleSearch')
    && (request.toolChoice == null || request.toolChoice === 'auto')
    && !request.tools?.some((entry) => 'name' in entry && (entry.name === 'web_search' || entry.name === 'web_fetch'))
    && toolDeclarations(request).filter(({ tool: entry }) =>
      declaredToolFamily(entry.type)?.capabilityId === 'tools.web-search').length === 1;
}

// Keep the translated tool in the request at every stage, including
// admission, tool-count checks, credential selection, custody and retries.
// Each deployment must independently authorize this caller and translation.
export function admitsTranslatedSearch(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest, own: FidelityAdmission): boolean {
  const tool = request.tools?.find((entry) => entry.type === 'web_search');
  if (tool === undefined || !portableSearch(group, slice, request, tool)) return false;
  return [searchDecision(group, slice, request, false, own), searchDecision(group, slice, request, true, own)].some((decision) =>
    decision !== undefined && PROJECTION_DEGRADATIONS.get(request)?.some((loss) => loss.code === decision.resultContract.reportCode
      && loss.path === TOOL_PROJECTION_PATH && admittedDegradation(own, loss)) === true);
}

// A Messages caller's cache breakpoint on the search stays at the end of its text.
function searchText(item: Extract<InputItem, { type: 'web_search_call' }>, text: string): string | readonly OutputContentPart[] {
  const mark = messagesCacheBreakpoint(item.extensions?.['anthropic.messages']?.['cache_control'], '$.input');
  return mark === undefined ? text : [{ type: 'output_text', text, annotations: [], promptCacheBreakpoint: mark }];
}

// A different provider cannot resume an opaque server tool invocation. Carry
// only completed, visible actions and cited URLs as assistant history. Never
// turn a past search into a tool declaration or another outbound request.
export function visibleSearchHistory(item: InputItem): InputItem {
  if (item.type === 'web_search_call') {
    if (item.status !== 'completed' && item.status !== 'failed') throw unsupportedRequestError('Unfinished web search cannot be translated', 'web-search-unsupported');
    const { type, query, queries, url, sources } = item.action;
    const urls = Array.isArray(sources) ? sources.flatMap((source) =>
      typeof source === 'object' && source !== null && 'url' in source && isPublicSearchUrl(source.url) ? [source.url] : []) : [];
    const action = {
      type: typeof type === 'string' ? type : undefined, query: typeof query === 'string' ? query : undefined,
      queries: Array.isArray(queries) ? queries.filter((entry) => typeof entry === 'string') : undefined,
      url: isPublicSearchUrl(url) ? url : undefined, urls,
    };
    return { type: 'message', role: 'assistant', assistantMessageId: item.assistantMessageId, content: searchText(item, `Web search (${item.status}): ${JSON.stringify(action)}`) };
  }
  if (item.type !== 'message' || item.role !== 'assistant' || typeof item.content === 'string') return item;
  return { ...item, content: item.content.map((part) => {
    if (part.type !== 'output_text') return part;
    const urls = part.annotations.flatMap((entry) => entry.type === 'url_citation' && isPublicSearchUrl(entry.url) && !part.text.includes(entry.url) ? [entry.url] : []);
    return { ...part, text: [part.text, ...new Set(urls)].join('\n'), annotations: part.annotations.filter((entry) => entry.type !== 'url_citation') };
  }) };
}

export function signedSearchRefusal(): CompiledGroupError {
  return new CompiledGroupError(SIGNED_SEARCH_RECOVERY, {
    kind: 'UnsupportedRequest', publicReason: 'web-search-unsupported', publicValues: ['signed-history'],
  });
}

export function admittedDegradation(admission: FidelityAdmission, degradation: FidelityDegradation): boolean {
  return admission.degradationDecisions.some((candidate) => (
    candidate.resultContract.reportCode === degradation.code
    && candidate.action === degradation.action
    && (candidate.when.canonicalPath === degradation.path || degradation.relatedPaths?.includes(candidate.when.canonicalPath) === true)
  ));
}
