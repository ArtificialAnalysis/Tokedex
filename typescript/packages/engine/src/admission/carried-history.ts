import type { CanonicalResponseRequest, FidelityDegradation, InputItem } from '@tokedex/core/ir';
import type { CompiledGroupOperation } from '@tokedex/provider-configuration';
import { CONVERSATION_DETAIL_FEATURE_ID, conversationAsText, isToolItem, namespacedCalls, withoutCacheBreakpoints } from '@tokedex/codecs/internal/conversation-details';
import type { CompiledPublicGroup } from '../groups/approved-groups.js';
import type { FidelityAdmission } from './fidelity-decisions.js';
import { admittedCapabilities } from './replay-state.js';
import { CACHED_WEB_SEARCH, sameProtocolTarget } from './request-state.js';

/** Whether this turn declares a tool of one of these types. */
export function declaresTool(request: CanonicalResponseRequest, ...types: readonly string[]): boolean {
  return request.tools?.some((tool) => types.includes(tool.type)) === true;
}

/** The reviewed permission to send a conversation without what this target has no place for. */
export function conversationDetailLoss(slice: CompiledGroupOperation) {
  return slice.fidelityAdmission.degradationDecisions.find((decision) => decision.when.semanticFeatureId === CONVERSATION_DETAIL_FEATURE_ID);
}

const conversationDecision = (slice: CompiledGroupOperation, request: CanonicalResponseRequest) => (request.fidelity === 'best_effort' ? conversationDetailLoss(slice) : undefined);

/**
 * Whether these members can take a past call only as text: they admit no such
 * tool, and this turn declares none. A tool the caller still offers is never
 * left out, so a request that declares one keeps its calls and is refused.
 */
function takenAsText(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): (item: InputItem) => boolean {
  const admitted = admittedCapabilities(group, slice);
  const replaysSearch = admitted.has('tools.web-search') || (admitted.has(CACHED_WEB_SEARCH) && sameProtocolTarget(group, slice));
  const search = !replaysSearch && !declaresTool(request, 'web_search', 'web_search_preview');
  const functions = !admitted.has('tools.function-roundtrip') && !declaresTool(request, 'function');
  const custom = !admitted.has('tools.custom-roundtrip') && !declaresTool(request, 'custom');
  const namespaced = declaresTool(request, 'namespace') ? new Set<string>() : namespacedCalls(request);
  return (item) => {
    if (item.type === 'web_search_call') return search;
    if (!isToolItem(item)) return false;
    const isCustom = item.type.startsWith('custom_');
    if (namespaced.has(item.callId) && !admitted.has(isCustom ? 'tools.namespaced-custom-roundtrip' : 'tools.namespace')) return true;
    return isCustom ? custom : functions;
  };
}

const cacheControls = (request: CanonicalResponseRequest): boolean => request.promptCache?.mode != null || request.promptCache?.ttl != null;
const cacheMarkDecision = (admission: FidelityAdmission, request: CanonicalResponseRequest) => request.fidelity !== 'best_effort' ? undefined
  : admission.degradationDecisions.find((decision) => decision.when.semanticFeatureId === 'advisory.prompt-cache-breakpoint');

/** Whether the codec can be left to place a conversation's cache marks: Messages has the same mark, and best effort may leave one out. */
export function codecTakesCacheMarks(slice: CompiledGroupOperation, admission: FidelityAdmission, request: CanonicalResponseRequest): boolean {
  return !cacheControls(request) && (slice.providerDialectId === 'anthropic.messages' || cacheMarkDecision(admission, request) !== undefined);
}

/** The request without the cache marks and controls of the Responses API, for a model that takes neither. */
export function withoutUnreadCacheControls(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): { readonly request: CanonicalResponseRequest; readonly degradations: readonly FidelityDegradation[] } {
  const decision = cacheMarkDecision(slice.fidelityAdmission, request);
  if (decision === undefined || !cacheControls(request)
    || admittedCapabilities(group, slice).has('conversation.explicit-cache-breakpoints')) return { request, degradations: [] };
  const { mode: _mode, ttl: _ttl, ...promptCache } = request.promptCache!;
  return { request: { ...withoutCacheBreakpoints(request), ...(Object.keys(promptCache).length === 0 ? {} : { promptCache }) }, degradations: [{
    code: decision.resultContract.reportCode as FidelityDegradation['code'], action: decision.action, path: decision.when.canonicalPath,
    feature: 'prompt-cache breakpoint', source: 'prompt_cache.breakpoint', target: 'provider_default',
    reason: 'This model takes no cache breakpoint, so every breakpoint is dropped and the provider caches as it would without one.',
  }] };
}

/** Whether a past call this conversation holds is sent as text. */
export function hasHistoryTakenAsText(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): boolean {
  return conversationDecision(slice, request) !== undefined && Array.isArray(request.input) && (request.input as readonly InputItem[]).some(takenAsText(group, slice, request));
}

/** The conversation with every past call these members can't be sent as text, before the capabilities it asks for are judged. */
export function historyTakenAsText(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): { readonly request: CanonicalResponseRequest; readonly degradations: readonly FidelityDegradation[] } {
  const decision = conversationDecision(slice, request);
  if (decision === undefined) return { request, degradations: [] };
  const { request: carried, relatedPaths } = conversationAsText(request, takenAsText(group, slice, request));
  return { request: carried, degradations: relatedPaths.length === 0 ? [] : [{
    code: decision.resultContract.reportCode as FidelityDegradation['code'], action: decision.action, path: decision.when.canonicalPath, relatedPaths,
    feature: 'conversation detail', source: 'input.conversation_detail', target: 'provider_default',
    reason: 'This model takes no such tool, so its earlier calls and results are sent as ordinary text.',
  }] };
}
