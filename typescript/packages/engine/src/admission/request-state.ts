import { requestsFileInput, requestsImageInput, requestsMediaInput } from '@tokedex/codecs/internal/input-modalities';
import type { CompiledGroupOperation } from '@tokedex/provider-configuration';
import { geminiBuiltInTools, type GeminiBuiltInTool } from '@tokedex/codecs/google';
import { TOOL_FAMILIES, admitsToolControl, assertToolFamilyReplay, chosenToolFamily, declaredToolFamily, inputToolFamily, nativeInputTypes, nestedLookupSearch, requestedRegistryCapability, toolDeclarations, unnestableTool, type ToolDeclaration } from '../contracts/tool-families.js';
import { hasCompiledAnthropicMessageEffort } from '@tokedex/codecs/anthropic';
import type { GatewayError } from '../contracts/errors.js';
import { chatReasoningReplay, encryptedReasoningRequested } from '@tokedex/codecs/openai-chat';
import { continuationLookupReferences, FidelityError, type CanonicalResponseRequest, type WireExtensions } from '@tokedex/core/ir';
import { CompiledGroupError, unsupportedRequestError, unsupportedToolControl, unsupportedDeclarationError, inputModalityRefusal } from '../groups/compiled-group-errors.js';
import type { CompiledPublicGroup } from '../groups/approved-groups.js';
import { requestsGeminiBuiltIn, namedSearch, admitsTranslatedSearch } from './hosted-search.js';

function inputItems(request: CanonicalResponseRequest): readonly Record<string, unknown>[] {
  return [request.input, request.instructions].flatMap((items) => Array.isArray(items)
    ? items.filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
    : []);
}

function hasReasoningState(request: CanonicalResponseRequest, matches: (state: Record<string, unknown>) => boolean): boolean {
  return inputItems(request).some((item) => item.type === 'reasoning' && Array.isArray(item.providerState) && item.providerState.some((state) => (
    state !== null && typeof state === 'object' && matches(state as Record<string, unknown>)
  )));
}

function hasSignedReasoningState(request: CanonicalResponseRequest): boolean {
  return hasReasoningState(request, (state) => (state.type === 'anthropic.thinking' || state.type === 'minimax.thinking' || state.type === 'bedrock.reasoning') && typeof state.signature === 'string');
}

function hasRedactedReasoningState(request: CanonicalResponseRequest): boolean {
  return hasReasoningState(request, (state) => (state.type === 'anthropic.redacted_thinking' || state.type === 'bedrock.redacted_reasoning') && typeof state.data === 'string');
}

function hasGoogleToolCallState(request: CanonicalResponseRequest): boolean {
  return inputItems(request).some((item) => item.type === 'function_call' && Array.isArray(item.providerState) && item.providerState.some((state) => (
    state !== null
    && typeof state === 'object'
    && (state as Record<string, unknown>).type === 'google.thought_signature'
    && typeof (state as Record<string, unknown>).signature === 'string'
  )));
}

function hasSignedToolContinuationState(request: CanonicalResponseRequest): boolean {
  // Google signs the function call itself, while Anthropic and Bedrock sign
  // the preceding reasoning block. Both are replay-sensitive only when a tool round-trip is
  // present, so bind this capability to that typed combination rather than a
  // provider/model-specific route choice.
  return hasGoogleToolCallState(request)
    || hasSignedReasoningState(request) && hasFunctionRoundtripHistory(request);
}

function hasProviderContinuationState(request: CanonicalResponseRequest): boolean {
  return inputItems(request).some((item) => item.type === 'reasoning' && (
    (typeof item.encryptedContent === 'string' && item.encryptedContent.length > 0)
    || (Array.isArray(item.providerState) && item.providerState.some((state) => (
      state !== null
      && typeof state === 'object'
      && (state as Record<string, unknown>).type === 'xai.reasoning'
    )))
  ));
}

// On a Chat target the router's plain reasoning envelope is history the codec
// replays (or refuses as a mismatched echo), not provider continuation state.
export function chatProviderContinuationStatePath(request: CanonicalResponseRequest): string | undefined {
  const includeRequested = encryptedReasoningRequested(request);
  for (const field of ['input', 'instructions'] as const) {
    const items = request[field];
    if (!Array.isArray(items)) continue;
    const index = items.findIndex((item) => item.type === 'reasoning'
      && typeof item.encryptedContent === 'string'
      && item.encryptedContent.length > 0
      && chatReasoningReplay(item, includeRequested) === undefined);
    if (index >= 0) return `$.${field}[${index}].encryptedContent`;
  }
  return undefined;
}

function hasExplicitCacheBreakpoints(request: CanonicalResponseRequest): boolean {
  const promptCache = request.promptCache;
  if (promptCache !== undefined && promptCache !== null
    && (promptCache.mode != null || promptCache.ttl != null)) return true;
  return inputItems(request).some((item) => {
    const parts = item.type === 'message' && Array.isArray(item.content)
      ? item.content
      : item.type === 'function_call_output' && Array.isArray(item.output)
        ? item.output
        : item.type === 'custom_tool_call_output' && Array.isArray(item.output)
          ? item.output
          : [];
    return parts.some((part) => 'promptCacheBreakpoint' in part && part.promptCacheBreakpoint !== undefined);
  });
}

export function assertProviderContinuationMetadata(request: CanonicalResponseRequest): void {
  for (const item of inputItems(request)) {
    if (item.type !== 'reasoning' || typeof item.encryptedContent !== 'string' || item.encryptedContent.length === 0) continue;
    if (item.providerState === undefined) continue;
    if (!Array.isArray(item.providerState) || item.providerState.length !== 1) throw unsupportedRequestError('Group request has ambiguous provider continuation metadata');
    const state = item.providerState[0];
    if (state === null || typeof state !== 'object' || (state as Record<string, unknown>).type !== 'openai.reasoning' || (state as Record<string, unknown>).encryptedContent !== item.encryptedContent) {
      throw unsupportedRequestError('Group request has incoherent provider continuation metadata');
    }
  }
}

function hasFunctionRoundtripHistory(request: CanonicalResponseRequest): boolean {
  return inputItems(request).some((item) => nativeInputTypes(item).some((type) => type === 'function_call' || type === 'function_call_output'));
}

export function customRoundtripHistoryPath(request: CanonicalResponseRequest): string | undefined {
  for (const carrier of ['input', 'instructions'] as const) {
    const items = request[carrier];
    if (!Array.isArray(items)) continue;
    const index = items.findIndex((item) => nativeInputTypes(item).some((type) => type === 'custom_tool_call' || type === 'custom_tool_call_output'));
    if (index >= 0) return `$.${carrier}[${index}]`;
  }
  return undefined;
}

function hasCustomRoundtripHistory(request: CanonicalResponseRequest): boolean {
  return customRoundtripHistoryPath(request) !== undefined;
}

function declaresToolFamily(request: CanonicalResponseRequest, family: 'function' | 'custom'): boolean {
  return toolDeclarations(request).some(({ tool }) => tool.type === family);
}

// A namespace nests only direct members; a deeper namespace is refused as unnestable first.
export function namespaceNestingCustomTool(request: CanonicalResponseRequest): ToolDeclaration | undefined {
  return toolDeclarations(request).find(({ tool }) => tool.type === 'namespace' && Array.isArray(tool.config['tools'])
    && tool.config['tools'].some((member) => member !== null && typeof member === 'object' && (member as { type?: unknown }).type === 'custom'));
}

function hasNamespacedCustomRoundtrip(request: CanonicalResponseRequest): boolean {
  return namespaceNestingCustomTool(request) !== undefined
    || inputItems(request).some((item) => item.type === 'additional_tools'
      || item.type === 'custom_tool_call' && typeof item.namespace === 'string');
}

function hasNamespaceRoundtrip(request: CanonicalResponseRequest): boolean {
  return requestedRegistryCapability(request, 'tools.namespace')
    || inputItems(request).some((item) => (item.type === 'function_call' || item.type === 'function_call_output') && typeof item.namespace === 'string');
}

/** The first provider-executed tool declared alongside a tool_choice other than `auto`, or -1. */
export function hostedToolWithForcedChoice(request: CanonicalResponseRequest): number {
  const choice = request.toolChoice;
  if (choice === undefined || choice === null || choice === 'auto') return -1;
  return request.tools?.findIndex((tool) => declaredToolFamily(tool.type)?.executor === 'provider') ?? -1;
}

function requestedToolFamily(request: CanonicalResponseRequest, family: 'function' | 'custom'): boolean {
  if (request.tools?.some((tool) => tool.type === family)) return true;
  const choice = request.toolChoice;
  if (choice === undefined || choice === null || choice === 'none' || choice === 'auto') return false;
  if (choice === 'required') {
    const declared = request.tools ?? [];
    if (family === 'custom') return declared.some((tool) => tool.type === 'custom');
    return declared.length === 0 || declared.some((tool) => tool.type === 'function');
  }
  if (choice.type === 'allowed_tools') return choice.tools.some((target) => target.type === family);
  return choice.type === family;
}

/** The narrower authority of a Responses route to search a cache and take back earlier searches. */
export const CACHED_WEB_SEARCH = 'tools.cached-web-search';

export function sameProtocolTarget(group: CompiledPublicGroup, slice: CompiledGroupOperation): boolean {
  return slice.providerDialectId === group.group.clientDialectId;
}

// Items that carry tool declarations or a namespace, which only their typed
// form exposes to admission. The Responses decoders never emit them as opaque.
const OPAQUE_DECLARING_ITEM_TYPES: ReadonlySet<string> = new Set([
  'tool_search_output', 'additional_tools', 'function_call', 'function_call_output', 'custom_tool_call',
  'computer_call_output', 'custom_tool_call_output',
]);

const GEMINI_BUILT_IN_CAPABILITIES: Readonly<Record<GeminiBuiltInTool, string>> = {
  googleSearch: 'tools.web-search', urlContext: 'tools.url-context', codeExecution: 'tools.code-interpreter', googleMaps: 'tools.maps-grounding',
};

/**
 * The refusal of a Gemini built-in tool whose capability the Group does not
 * bind. It names the tool, as the caller wrote it, rather than the capability.
 */
function unboundGeminiBuiltInRefusal(group: CompiledPublicGroup, request: CanonicalResponseRequest): CompiledGroupError | undefined {
  const declared = [...geminiBuiltInTools(request)].find((tool) => !group.group.capabilities.includes(GEMINI_BUILT_IN_CAPABILITIES[tool]));
  return declared === undefined ? undefined
    : unsupportedToolControl(`Group request enables Gemini ${declared} without ${GEMINI_BUILT_IN_CAPABILITIES[declared]}`, '$.tools', declared);
}

export function assertRoundtripToolControls(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): void {
  assertToolFamilyReplay(request.input);
  assertToolFamilyReplay(request.instructions, '$.instructions');
  // Responses permits item-valued instructions, but no serving adapter
  // preserves hosted declarations or search actions on that carrier.
  if (Array.isArray(request.instructions)) {
    const instructions = { model: request.model, input: request.instructions };
    if (requestedRegistryCapability(instructions, 'tools.web-search') || nestedLookupSearch(instructions)) {
      throw unsupportedRequestError('Cannot carry web search in instructions', 'web-search-unsupported');
    }
  }
  const nestedSearch = nestedLookupSearch(request);
  if (nestedSearch) throw unsupportedToolControl('Cannot carry web search inside tool lookup', nestedSearch.path, nestedSearch.tool.type);
  for (const field of ['input', 'instructions'] as const) for (const [index, item] of (Array.isArray(request[field]) ? request[field] : []).entries()) {
    if (item.type !== 'opaque') continue;
    // A native message has typed content; opaque replay bypasses its admission.
    const message = typeof item.data === 'object' && item.data !== null && !Array.isArray(item.data)
      && (item.data.type === 'message' || (item.data.type === undefined && item.data.role !== undefined));
    const type = message ? 'message' : nativeInputTypes(item).find((entry) => OPAQUE_DECLARING_ITEM_TYPES.has(entry));
    if (type === undefined) continue;
    throw new CompiledGroupError(`Group request $.${field}[${index}] carries an opaque ${type} item`, {
      kind: 'UnsupportedRequest', publicReason: 'opaque-declaring-item', publicValues: [`$.${field}[${index}]`, type],
    });
  }
  const geminiBuiltIn = unboundGeminiBuiltInRefusal(group, request);
  if (geminiBuiltIn !== undefined) throw geminiBuiltIn;
  const unnestable = unnestableTool(request);
  if (unnestable !== undefined) {
    throw new CompiledGroupError(`Group request ${unnestable.path} nests a tool that only the top level can declare`, {
      kind: 'UnsupportedRequest', publicReason: 'unnestable-tool', publicValues: [unnestable.path, unnestable.type],
    });
  }
  const nativeResponses = sameProtocolTarget(group, slice) && slice.providerDialectId === 'openai.responses';
  const translated = admitsTranslatedSearch(group, slice, request, slice.fidelityAdmission);
  const unadmitted = toolDeclarations(request).find(({ tool }) => (
    !(translated && tool.type === 'web_search') && !admitsToolControl(declaredToolFamily(tool.type), 'declaration', nativeResponses)
  ));
  if (unadmitted !== undefined) throw unsupportedDeclarationError('Group request has an unadmitted tool family', 'unadmitted-tool', unadmitted);
  for (const [index, item] of (Array.isArray(request.input) ? request.input : []).entries()) {
    if (translated && item.type === 'web_search_call' && item.extensions?.['anthropic.messages'] !== undefined
      && slice.providerDialectId === 'anthropic.messages') continue;
    const type = nativeInputTypes(item).find((entry) => inputToolFamily(entry) !== undefined && !admitsToolControl(inputToolFamily(entry), 'input', nativeResponses));
    if (type !== undefined) throw unsupportedToolControl('Group request has an unadmitted input-contained tool family', `$.input[${index}]`, type);
  }
  const choice = request.toolChoice;
  if (choice !== undefined && choice !== null && typeof choice === 'object') {
    const targets = choice.type === 'allowed_tools' ? choice.tools : [choice];
    const unadmittedChoice = targets.findIndex((target) => !(translated && namedSearch(request) && target.type === 'web_search')
      && !admitsToolControl(chosenToolFamily(target.type), 'choice', nativeResponses));
    if (unadmittedChoice >= 0) {
      const path = choice.type === 'allowed_tools' ? `$.tool_choice.tools[${unadmittedChoice}]` : '$.tool_choice';
      throw unsupportedToolControl('Group request has an unadmitted tool choice family', path, targets[unadmittedChoice]!.type);
    }
  }
}

/** Whether a request asks for a capability; a few depend on the Group's provider dialect. */
type CanonicalRequestCapability = ((request: CanonicalResponseRequest, providerDialectId?: string) => boolean) & { readonly refusal?: (group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest) => GatewayError };

// The raw fields that set how a model reasons. Any other raw field beside
// `reasoning` is its codec's to send or refuse.
const RAW_REASONING_CONTROLS = ['effort', 'mode', 'summary', 'context', 'budget_tokens'] as const;
const setsReasoning = (raw: WireExtensions): boolean => Object.values(raw).some((bag) => RAW_REASONING_CONTROLS.some((field) => bag?.[field] !== undefined));

export const CANONICAL_REQUEST_CAPABILITIES: Readonly<Record<string, CanonicalRequestCapability>> = {
  'reasoning.per-message-effort': hasCompiledAnthropicMessageEffort,
  ...Object.fromEntries(TOOL_FAMILIES.flatMap(({ capabilityId, bindingControls }) => capabilityId === undefined || bindingControls.length === 0 ? [] : [[
    capabilityId, (request: CanonicalResponseRequest) => requestedRegistryCapability(request, capabilityId),
  ]])),
  'tools.namespace': hasNamespaceRoundtrip,
  // Gemini's built-in tools: Search and code execution answer to the hosted
  // web-search and code-interpreter capabilities; URL context and Maps have their own.
  'tools.web-search': (request: CanonicalResponseRequest) => requestedRegistryCapability(request, 'tools.web-search') || requestsGeminiBuiltIn(request, 'googleSearch'),
  'tools.code-interpreter': (request: CanonicalResponseRequest) => requestedRegistryCapability(request, 'tools.code-interpreter') || requestsGeminiBuiltIn(request, 'codeExecution'),
  'tools.url-context': (request: CanonicalResponseRequest) => requestsGeminiBuiltIn(request, 'urlContext'),
  'tools.maps-grounding': (request: CanonicalResponseRequest) => requestsGeminiBuiltIn(request, 'googleMaps'),
  'tools.hosted-tool-choice': (request: CanonicalResponseRequest) => hostedToolWithForcedChoice(request) >= 0,
  'conversation.history': (request: CanonicalResponseRequest) => (
    Array.isArray(request.input)
    || request.previousResponseId !== undefined && request.previousResponseId !== null
    || request.conversation !== undefined && request.conversation !== null
  ),
  'conversation.explicit-cache-breakpoints': hasExplicitCacheBreakpoints,
  // Retention controls keep their refusal precedence on image-bearing requests.
  'input.image': Object.assign((request: CanonicalResponseRequest) => requestsImageInput(request), { refusal: inputModalityRefusal('input.image') }),
  'input.file': Object.assign((request: CanonicalResponseRequest, providerDialectId?: string) => requestsFileInput(request, providerDialectId), { refusal: inputModalityRefusal('input.file') }),
  'input.audio': Object.assign((request: CanonicalResponseRequest) => requestsMediaInput(request, 'audio'), { refusal: inputModalityRefusal('input.audio') }),
  'input.video': Object.assign((request: CanonicalResponseRequest) => requestsMediaInput(request, 'video'), { refusal: inputModalityRefusal('input.video') }),
  'streaming.lifecycle': (request: CanonicalResponseRequest) => request.stream === true,
  'tools.function-roundtrip': (request: CanonicalResponseRequest) => (
    requestedToolFamily(request, 'function')
    || declaresToolFamily(request, 'function')
    || request.parallelToolCalls === true
    || request.maxToolCalls !== undefined && request.maxToolCalls !== null
    || hasFunctionRoundtripHistory(request)
    || continuationLookupReferences(request).length > 0
  ),
  'tools.custom-roundtrip': (request: CanonicalResponseRequest) => (
    requestedToolFamily(request, 'custom')
    || declaresToolFamily(request, 'custom')
    || hasCustomRoundtripHistory(request)
  ),
  'tools.namespaced-custom-roundtrip': hasNamespacedCustomRoundtrip,
  // An empty reasoning object states no control (Codex sends one when its
  // summary is off). Display alone is likewise not a behavior parameter:
  // the target projection owns its reviewed omission, including when member
  // admission rechecks the prepared request after mode has been dropped.
  'reasoning.control': (request: CanonicalResponseRequest) => request.reasoning !== undefined && request.reasoning !== null
    && Object.entries(request.reasoning).some(([key, value]) => key !== 'display' && value !== undefined && value !== null
      && (key !== 'extensions' || setsReasoning(request.reasoning!.extensions!))),
  'reasoning.include-thoughts': (request: CanonicalResponseRequest) => request.reasoning?.includeThoughts != null,
  // These are typed-item replay obligations, not synthetic caller controls.
  // The selected native projection/codec validates its exact state family.
  'reasoning.signed-state': hasSignedReasoningState,
  'reasoning.redacted-state': hasRedactedReasoningState,
  'continuation.signed-tool-state': hasSignedToolContinuationState,
  'continuation.provider-state': hasProviderContinuationState,
} as const;

/** Requested capabilities with a stable refusal; a member lacking one is excluded before admission. */
export function refusingRequestCapabilities(request: CanonicalResponseRequest, providerDialectId: string): readonly (readonly [string, NonNullable<CanonicalRequestCapability['refusal']>])[] {
  return Object.entries(CANONICAL_REQUEST_CAPABILITIES).flatMap(([capabilityId, capability]) => (
    capability.refusal !== undefined && capability(request, providerDialectId) ? [[capabilityId, capability.refusal] as const] : []
  ));
}

/**
 * Stable per-capability refusal when no member can admit the complete
 * request: that of the first requested kind the Group does not bind.
 */
/**
 * Stop sequences a provider-managed fallback cannot keep. The provider applies
 * the stop to whichever model serves, and a model whose host matches a stop in
 * its reasoning ends the answer there; the Router cannot cut instead, because
 * a delegated reply is published as the provider sent it.
 */
export function fallbackStopRefusal(): FidelityError {
  return new FidelityError([{ path: '$.stop', feature: 'stop sequences with provider-managed fallback', fidelity: 'unsupported',
    reason: 'a model the fallback chain can serve ends its answer at a stop sequence found in its reasoning, and the Router cannot cut a reply the provider delegates' }], 'request');
}

export function requestCapabilityRefusal(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): GatewayError | undefined {
  const requested = refusingRequestCapabilities(request, slice.providerDialectId);
  const [, refusal] = requested.find(([capabilityId]) => !group.group.capabilities.includes(capabilityId)) ?? requested[0] ?? [];
  return refusal?.(group, slice, request);
}

export function hasReasoningControl(request: CanonicalResponseRequest): boolean {
  return request.reasoning?.effort != null || request.reasoning?.mode != null || request.reasoning?.budgetTokens != null
    || request.providerOptions?.anthropic?.outputConfig?.['effort'] !== undefined;
}
