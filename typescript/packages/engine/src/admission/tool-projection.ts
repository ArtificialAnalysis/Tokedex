import { restoreSearch, signedSearch } from '../continuation/search-replay.js';
import type { CompiledGroupOperation } from '@tokedex/provider-configuration';
import { assertCompiledOpenAiResponsesNamespacedCustomTools } from '@tokedex/codecs/responses';
import { declaredToolFamily } from '../contracts/tool-families.js';
import { validAnthropicSearchOptions } from '@tokedex/codecs/anthropic';
import { FidelityError, type CanonicalResponseRequest, type FidelityDecision, type FidelityDegradation, type InputItem, type ToolDefinition } from '@tokedex/core/ir';
import { CompiledGroupError, unsupportedRequestError, unsupportedToolError } from '../groups/compiled-group-errors.js';
import { sameJson, type CompiledPublicGroup } from '../groups/approved-groups.js';
import { TOOL_PROJECTION_PATH, searchDecision, portableSearch, plainCachedSearch, visibleSearchHistory, signedSearchRefusal } from './hosted-search.js';
import { customRoundtripHistoryPath, sameProtocolTarget } from './request-state.js';
import { foreignSignedReasoningItem } from './replay-state.js';

const NAMESPACED_TOOL_SEPARATOR = '__';

function namespacedToolName(namespace: string, name: string): string {
  return `${namespace}${NAMESPACED_TOOL_SEPARATOR}${name}`;
}

// Only reviewed projections may translate an unconstrained custom tool to
// a function taking one string and map its calls back.
function customToolProjectionFeature(): string | undefined {
  const rule = declaredToolFamily('custom')?.crossDialect;
  return typeof rule === 'object' ? rule.semanticFeatureId : undefined;
}

export function customToolApproximated(slice: Pick<CompiledGroupOperation, 'fidelityAdmission'>): boolean {
  const semanticFeatureId = customToolProjectionFeature();
  return semanticFeatureId !== undefined && toolProjectionDecision(slice, semanticFeatureId) !== undefined;
}

// Continuation domains whose upstream has no custom tool: its codec sends one
// as a string function, so a Group serves it only by declaring that
// approximation, and a catalogue that drops the decision narrows it away.
const NO_NATIVE_CUSTOM_TOOL_DOMAINS = new Set<string>(['xai.responses.conversation']);

function assertCustomToolAuthority(slice: CompiledGroupOperation, declared: readonly ToolDefinition[]): void {
  if (!NO_NATIVE_CUSTOM_TOOL_DOMAINS.has(slice.continuationDomainId) || customToolApproximated(slice)) return;
  const index = declared.findIndex((tool) => {
    const rule = declaredToolFamily(tool.type)?.crossDialect;
    return typeof rule === 'object' && rule.semanticFeatureId === 'operational.custom-tool';
  });
  if (index >= 0) throw unsupportedToolError('Group request has an unadmitted tool family', 'unadmitted-tool', index, declared[index]!);
}

function declaresToolProjection(slice: CompiledGroupOperation): boolean {
  return slice.fidelityAdmission.degradationDecisions.some((decision) => decision.when.canonicalPath === TOOL_PROJECTION_PATH);
}

export function toolProjectionDecision(slice: Pick<CompiledGroupOperation, 'fidelityAdmission'>, semanticFeatureId: string) {
  return slice.fidelityAdmission.degradationDecisions.find((decision) => (
    decision.when.canonicalPath === TOOL_PROJECTION_PATH && decision.when.semanticFeatureId === semanticFeatureId
  ));
}

/** The target has only a current tool list. Never promote a previous turn's tools into it. */
function replayedNamespaceDeclarations(input: readonly InputItem[]): readonly number[] {
  const user = input.findLastIndex((item) => item.type === 'message' && item.role === 'user');
  const previousTurn = input.slice(0, user < 0 ? 0 : user).findLastIndex((item) => (
    item.type === 'function_call' || item.type === 'custom_tool_call' || (item.type === 'message' && item.role === 'assistant')
  ));
  return input.flatMap((item, index) => (
    index < previousTurn && item.type === 'additional_tools' && item.role === 'developer'
      && item.tools.length > 0 && item.tools.every((tool) => tool.type === 'namespace') ? [index] : []
  ));
}

// Remember what was sent unchanged before normalising a Responses tool to web_search.
// The translation grant itself is still required during admission.
const UNCHANGED_SEARCH = new WeakSet<FidelityDegradation>();

export function projectUnsupportedToolFamilies(
  group: CompiledPublicGroup,
  slice: CompiledGroupOperation,
  request: CanonicalResponseRequest,
  basicMessagesSearch: boolean,
): {
  readonly request: CanonicalResponseRequest;
  readonly degradations: readonly FidelityDegradation[];
  /** The first caller tool the projection reshaped, which a strict caller is told about. */
  readonly projected?: { readonly index: number; readonly tool: ToolDefinition };
} {
  const declared = request.tools ?? [];
  assertCustomToolAuthority(slice, declared);
  // A target that speaks the public protocol keeps the caller's tools unless
  // its Group declares a reshaping, as one whose upstream lacks a family does.
  const native = sameProtocolTarget(group, slice);
  // The wire determines how to reconstruct a signed prefix. Only the
  // deployment that issued a protected result may receive it on replay.
  const replay = signedSearch(request);
  if (replay && (slice.providerDialectId !== 'anthropic.messages'
    || (Array.isArray(request.input) && request.input.some((item) => foreignSignedReasoningItem(slice, item, false))))) {
    throw signedSearchRefusal();
  }
  if (native && !declaresToolProjection(slice)) return { request, degradations: [] };
  const degradations: FidelityDegradation[] = [];
  let projected: { readonly index: number; readonly tool: ToolDefinition } | undefined;
  const declare = (index: number | undefined, tool: ToolDefinition | undefined, semanticFeatureId: string, feature: string, target: string, reason: string, path = TOOL_PROJECTION_PATH): void => {
    if (index !== undefined && tool !== undefined) projected ??= { index, tool };
    const decision = toolProjectionDecision(slice, semanticFeatureId);
    if (decision === undefined) {
      if (index !== undefined && tool !== undefined) throw unsupportedToolError('Group request has an unadmitted tool family', 'unadmitted-tool', index, tool);
      throw unsupportedRequestError('Group request has unadmitted custom tool history');
    }
    if (degradations.some((entry) => entry.source === feature)) return;
    degradations.push({
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path, ...(path === TOOL_PROJECTION_PATH ? {} : { relatedPaths: [TOOL_PROJECTION_PATH] }),
      feature, action: decision.action, source: feature, target, reason,
    });
  };
  const tools: ToolDefinition[] = [];
  const live = searchDecision(group, slice, request);
  const cached = searchDecision(group, slice, request, true);
  let translatedSearch: typeof live;
  const flattenedNames = new Set<string>();
  declared.forEach((tool, index) => {
    const rule = declaredToolFamily(tool.type)?.crossDialect;
    const semanticFeatureId = typeof rule === 'object' ? rule.semanticFeatureId : undefined;
    if (semanticFeatureId === 'operational.hosted-tool-access') {
      const translateCache = cached !== undefined && plainCachedSearch(request, tool);
      const translation = translateCache ? cached : live !== undefined && portableSearch(group, slice, request, tool) ? live : undefined;
      if (translation !== undefined) {
        const loss: FidelityDegradation = {
          code: translation.resultContract.reportCode as FidelityDegradation['code'], action: translation.action, path: TOOL_PROJECTION_PATH,
          feature: 'hosted web search', source: translateCache ? 'cached_search' : group.group.clientDialectId,
          target: translateCache ? 'live_search' : 'provider_web_search',
          reason: translateCache
            ? 'The provider may query the public web instead of a cache and incur fees. Only available queries and sources can be returned.'
            : 'The provider runs its own web search. Dynamic filtering, rankings, citations and available source details may differ.',
        };
        if (group.group.clientDialectId === slice.providerDialectId && (
          (slice.providerDialectId === 'anthropic.messages' && basicMessagesSearch)
          || (slice.providerDialectId === 'openai.responses' && sameJson(tool, { type: 'web_search' })))) {
          UNCHANGED_SEARCH.add(loss);
        }
        degradations.push(loss);
        tools.push(translateCache || group.group.clientDialectId === 'openai.responses' ? { type: 'web_search' } : tool);
        translatedSearch = translation;
      } else if (native && group.group.clientDialectId === 'openai.responses') {
        // Same dialect is not a grant. Check the original options and choice
        // against each member's native full or cached-only binding below.
        tools.push(tool);
      } else {
        if (group.group.clientDialectId === 'anthropic.messages' && slice.providerDialectId !== 'anthropic.messages'
          && validAnthropicSearchOptions(tool)?.['max_uses'] !== undefined) {
          throw new CompiledGroupError('Cannot enforce the requested web search limit', {
            kind: 'UnsupportedRequest', publicReason: 'web-search-unsupported', publicTool: { index, type: tool.type }, publicValues: ['max_uses'],
          });
        }
        throw unsupportedToolError(`Group request tool ${index} requires hosted web search`, 'web-search-unsupported', index, tool);
      }
      return;
    }
    if (native && semanticFeatureId !== undefined && toolProjectionDecision(slice, semanticFeatureId) === undefined) {
      tools.push(tool);
      return;
    }
    if (semanticFeatureId === 'operational.tool-namespace') {
      declare(
        index, tool, semanticFeatureId, 'tool namespace', 'name_prefixed_function_tools',
        'The target declares no tool namespace, so each nested tool keeps its identity in a prefixed name.',
      );
      const namespace = 'config' in tool ? tool.config['name'] : undefined;
      const nested = 'config' in tool ? tool.config['tools'] : undefined;
      if (typeof namespace !== 'string' || namespace.length === 0 || !Array.isArray(nested)) {
        throw unsupportedRequestError(`Group request tool ${index} declares an incomplete tool namespace`);
      }
      for (const entry of nested as readonly ToolDefinition[]) {
        if (entry.type !== 'function') {
          throw unsupportedToolError(`Group request tool ${index} nests an unadmitted ${entry.type} tool`, 'unadmitted-nested-tool', index, tool);
        }
        const name = namespacedToolName(namespace, entry.name);
        flattenedNames.add(name);
        tools.push({ ...entry, name });
      }
      return;
    }
    // Only a Group that approves the custom-tool approximation projects one;
    // any other leaves it to the custom round-trip capability check.
    if (semanticFeatureId === 'operational.custom-tool' && customToolApproximated(slice)) {
      declare(
        index, tool, semanticFeatureId, 'custom tool', 'string_input_function_tool',
        'The target has no custom tool, so supported unconstrained or text custom tools use a function tool with one string input; this adaptation does not support custom grammars.',
      );
      tools.push(tool);
      return;
    }
    tools.push(tool);
  });
  // History uses the same custom carrier even when this turn declares no
  // tools. Only the reviewed approximation decision identifies that loss;
  // native custom round trips remain untouched.
  const historyPath = customRoundtripHistoryPath(request);
  if (historyPath !== undefined && customToolApproximated(slice)) {
    declare(
      undefined, undefined, customToolProjectionFeature()!, 'custom tool', 'string_input_function_tool',
      'The target has no custom tool, so supported unconstrained or text custom tools use a function tool with one string input; this adaptation does not support custom grammars.',
      historyPath,
    );
  }
  let input = request.input;
  // Only a cached tool on this turn can trigger the cached-to-live warning.
  const search = translatedSearch ?? live;
  if (replay && Array.isArray(input)) {
    if (translatedSearch === undefined) throw signedSearchRefusal();
    input = input.map((item: InputItem) => {
      if (item.type === 'web_search_call') {
        const restored = restoreSearch(item, request);
        if (!restored) throw signedSearchRefusal();
        return restored;
      }
      if (item.type !== 'message' || item.role !== 'assistant' || typeof item.content === 'string') return item;
      // Public URL annotations have no Messages citation handle. Keep the
      // assistant's text unchanged instead of appending URLs to its prefix.
      return { ...item, content: item.content.map((part) => part.type !== 'output_text' ? part : {
        ...part, annotations: part.annotations.filter((entry) => entry.type !== 'url_citation'),
      }) };
    });
  } else if (search !== undefined && Array.isArray(input) && input.some((item) => item.type === 'web_search_call')) {
    input = input.map(visibleSearchHistory);
    degradations.push({
      code: search.resultContract.reportCode as FidelityDegradation['code'], action: search.action, path: '$.input', relatedPaths: [TOOL_PROJECTION_PATH],
      feature: 'web search history', source: 'web_search_call', target: 'assistant_text',
      reason: 'Only visible search actions and sources are carried forward, without provider state.',
    });
  }
  let replayedNamespaces = false;
  if (!sameProtocolTarget(group, slice) && request.fidelity === 'best_effort' && Array.isArray(input)
    && toolProjectionDecision(slice, 'operational.tool-namespace') !== undefined) {
    const indices = replayedNamespaceDeclarations(input);
    const replayed = new Set(indices);
    if (replayed.size > 0) {
      try {
        assertCompiledOpenAiResponsesNamespacedCustomTools({ ...request, input: input.filter((_item, index) => replayed.has(index)) }, true);
      } catch (error) {
        if (error instanceof FidelityError) throw new FidelityError(error.issues.map((issue) => ({
          ...issue, path: issue.path.replace(/^\$\.input\[(\d+)\]/u, (_match, index: string) => `$.input[${indices[Number(index)]}]`),
        })), 'request', { cause: error });
        throw error;
      }
      declare(
        undefined, undefined, 'operational.tool-namespace', 'replayed tool namespaces', 'name_prefixed_tool_history',
        'The target has no declaration carrier in replayed turns, so historical calls keep prefixed names and only current tools can be called.',
        `$.input[${indices[0]}].tools`,
      );
      input = input.filter((_item, index) => !replayed.has(index));
      replayedNamespaces = true;
    }
  }
  if (degradations.length === 0) return { request, degradations: [] };
  // Two tools of the same name reach the target as one ambiguous declaration,
  // so a flattened name that a sibling tool already holds is refused here
  // rather than dispatched.
  const names = tools.flatMap((tool) => 'name' in tool && typeof tool.name === 'string' ? [tool.name] : []);
  const collision = names.find((name, index) => flattenedNames.has(name) && names.indexOf(name) !== index);
  if (collision !== undefined) {
    throw unsupportedRequestError(`Group request declares tool ${collision} twice once its namespace is flattened`);
  }
  if ((flattenedNames.size > 0 || replayedNamespaces) && Array.isArray(input)) input = input.map(flattenedNamespacedItem);
  const projectedRequest = { ...request, ...(request.tools == null ? {} : { tools }), input };
  if (translatedSearch && request.include?.includes('web_search_call.action.sources')) {
    const include = request.include.filter((entry) => entry !== 'web_search_call.action.sources');
    if (include.length === 0) delete projectedRequest.include;
    else projectedRequest.include = include;
  }
  return { request: projectedRequest, degradations, ...(projected === undefined ? {} : { projected }) };
}

// A client may echo a tool call back in either the flattened name it was given
// or the namespace/name pair it declared. Both name the same target tool, and
// a pair whose name is already flattened is the same name, not a nested one.
function flattenedNamespacedItem(item: InputItem): InputItem {
  if (item.type !== 'function_call' && item.type !== 'function_call_output' && item.type !== 'custom_tool_call') return item;
  if (typeof item.namespace !== 'string' || item.namespace.length === 0) return item;
  const { namespace, ...flattened } = item;
  if (typeof flattened.name !== 'string') return flattened;
  const name = flattened.name.startsWith(`${namespace}${NAMESPACED_TOOL_SEPARATOR}`)
    ? flattened.name
    : namespacedToolName(namespace, flattened.name);
  return { ...flattened, name };
}

// Disclose the uncertainty only after the actual member admitted the tool.
// Its shared API rules describe the wire format, not what this model executes.
export function reportCustomSearch(decision: FidelityDecision, dialect: string): FidelityDecision {
  const search = decision.degradations.find((loss) => loss.path === TOOL_PROJECTION_PATH
    && (loss.code === 'provider.degradation.hosted_web_search_translated'
      || loss.code === 'provider.degradation.responses.cached_search_as_live_search'));
  if (!search) return decision;
  const unverified: FidelityDegradation = {
    code: 'provider.degradation.hosted_web_search_unverified', path: TOOL_PROJECTION_PATH,
    feature: 'hosted web search', action: 'approximate', source: 'web_search', target: 'custom_model',
    reason: 'Tokedex has no evidence that this custom model runs web search.',
  };
  const change = search.code === 'provider.degradation.hosted_web_search_translated'
    ? { ...search, reason: dialect === 'anthropic.messages' && search.source === dialect
      ? 'The basic Messages search tool does not support dynamic filtering.'
      : 'The provider may use its own web search. Dynamic filtering, rankings, citations and available source details may differ.' } : search;
  return { ...decision, degradations: decision.degradations.flatMap((loss) =>
    loss !== search ? [loss] : UNCHANGED_SEARCH.has(search) ? [unverified] : [change, unverified]) };
}
