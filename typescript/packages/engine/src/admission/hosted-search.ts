import type { CompiledGroupOperation } from '@tokedex/provider-configuration';
import { withCitedPages, searchMessage } from '@tokedex/codecs/internal/conversation-details';
import { GEMINI_BUILT_IN_TOOLS_EXTENSION, geminiBuiltInTools, type GeminiBuiltInTool } from '@tokedex/codecs/google';
import { declaredToolFamily, toolDeclarations } from '../contracts/tool-families.js';
import { validAnthropicSearchOptions } from '@tokedex/codecs/anthropic';
import { SIGNED_SEARCH_RECOVERY } from '../contracts/errors.js';
import type { CanonicalResponseRequest, FidelityDegradation, InputItem, ToolDefinition } from '@tokedex/core/ir';
import { CompiledGroupError, unsupportedRequestError } from '../groups/compiled-group-errors.js';
import { sameJson, type CompiledPublicGroup } from '../groups/approved-groups.js';
import { PROJECTION_DEGRADATIONS } from './request-admission-marks.js';
import type { FidelityAdmission } from './fidelity-decisions.js';

/** Whether a request hands the provider raw fields that enable tools of its own. No capability is asked of the Group for those, nor for what they return. */
export function sendsRawTools(request: CanonicalResponseRequest): boolean {
  const { [GEMINI_BUILT_IN_TOOLS_EXTENSION]: _builtIn, ...extensions } = request.extensions ?? {};
  return [...Object.values(request.providerOptions?.other ?? {}), ...Object.values(extensions)].some((bag) => bag?.['tools'] !== undefined || bag?.['mcp_servers'] !== undefined)
    || (request.providerOptions?.anthropic?.mcpServers ?? []).length > 0;
}

/** Whether a request enables one of Gemini's built-in tools. A Part that an earlier run left in the conversation needs none: Gemini reads it without the tool. */
export function requestsGeminiBuiltIn(request: CanonicalResponseRequest, tool: GeminiBuiltInTool): boolean {
  return geminiBuiltInTools(request).has(tool);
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

// A different provider cannot resume an opaque server tool invocation. Carry
// only completed, visible actions and cited URLs as assistant history. Never
// turn a past search into a tool declaration or another outbound request.
export function visibleSearchHistory(item: InputItem): InputItem {
  if (item.type === 'web_search_call') {
    if (item.status !== 'completed' && item.status !== 'failed') throw unsupportedRequestError('Unfinished web search cannot be translated', 'web-search-unsupported');
    return searchMessage(item);
  }
  if (item.type !== 'message' || item.role !== 'assistant' || typeof item.content === 'string') return item;
  return { ...item, content: item.content.map((part) => part.type === 'output_text' ? withCitedPages(part, (entry) => entry.type !== 'url_citation') : part) };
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
