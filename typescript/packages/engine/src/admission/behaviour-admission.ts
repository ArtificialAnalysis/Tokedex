import { CHAT_REASONING_OUTPUT, CHAT_REASONING_OUTPUT_STATES, ReasoningEffortSchema } from '@tokedex/provider-configuration/schemas';
import type { CompiledProviderConfiguration, CompiledDeployment, CompiledDeploymentGroup, CompiledGroupOperation, BehaviorContractBinding, BehaviorContractDefinition, ParameterDomainDefinition, ProjectionContract } from '@tokedex/provider-configuration';
import { admitsDefaultReasoningSummary, inParameterDomain } from '@tokedex/provider-configuration/behavior-coverage';
import { CHAT_CONTROL_REQUIREMENTS, SCHEMA_REMEDIES, evaluateMemberBehavior, heldChatControls, pairedBehaviorBindings, MESSAGES_SCHEMA, GOOGLE_SCHEMA } from '../contracts/request-behavior.js';
import type { ReasoningEffort } from '@tokedex/core';
import { acceptsClosedSchema } from '@tokedex/core/internal/structured-output';
import { TOOL_FAMILIES, declaredToolFamily, nativeInputTypes, toolDeclarations } from '../contracts/tool-families.js';
import { withCompiledAnthropicDefaultEffort } from '@tokedex/codecs/anthropic';
import { nativeRequestPreservationCapability, FidelityError, type CanonicalResponseRequest, type FidelityDegradation, type FidelityIssue, type FidelityPolicy, type InputItem, type ToolDefinition } from '@tokedex/core/ir';
import { approvedCompiledChatControls, approvedProviderHosted, approvedCompiledCustomToolLowering, approvedCompiledCustomGrammarRefused } from '../bindings/compiled-bindings.js';
import { PROVIDER_MANAGED_NAMED_FALLBACK, PROVIDER_MANAGED_DEFAULT_FALLBACK, SHARED_FALLBACK_TARGET_PARAMETERS } from '@tokedex/provider-configuration/provider-managed-fallback';
import { deploymentMessagesWire } from '../bindings/messages-wire.js';
import { CANONICAL_PARAMETER_EXTRACTORS, CANONICAL_PARAMETER_PATHS, CANONICAL_PARAMETER_REMOVERS } from '../contracts/canonical-parameters.js';
import { type CompiledGroupPublicReason, CompiledFidelityRefusal, CompiledGroupError, requestError, unadmittedReasoningControl, unsupportedRequestError, unsupportedToolControl, unsupportedToolError, unsupportedDeclarationError, admissionRefusal } from '../groups/compiled-group-errors.js';
import type { TrustedBehaviorRegistry } from '../host/engine-ports.js';
import { type CompiledGroupMember, type ApprovedCompiledGroup, sameJson, sameDecision, type CompiledPublicGroup } from '../groups/approved-groups.js';
import type { CompiledDegradationDecision, FidelityAdmission } from './fidelity-decisions.js';
import { DEFAULT_SUMMARY_BASE, REASONING_CONTROL_ORIGIN, carryRequestAdmission } from './request-admission-marks.js';
import { requestsGeminiBuiltIn, namedSearch, admitsTranslatedSearch } from './hosted-search.js';
import { chatProviderContinuationStatePath, namespaceNestingCustomTool, hostedToolWithForcedChoice, sameProtocolTarget, CANONICAL_REQUEST_CAPABILITIES, hasReasoningControl } from './request-state.js';
import { customToolApproximated } from './tool-projection.js';
import { readMessagesWire } from '@tokedex/provider-configuration/native-registry/anthropic-messages';

export function clientEffortValues(values: readonly string[], clientDialectId: string, providerHosted: boolean): readonly string[] {
  // Messages expresses `none` through disabled thinking. It has no field value for `minimal`.
  return providerHosted && clientDialectId === 'anthropic.messages'
    ? Object.freeze(values.filter((value) => value !== 'minimal'))
    : values;
}

/**
 * What one member admits under its Group's projection: its own compiled
 * admission narrowed to the projection's fidelity ceiling, as the compiler
 * narrows it before taking the Group's union.
 */
export function memberFidelityAdmission(deployment: FidelityAdmission, ceiling: ProjectionContract['fidelityCeiling']): FidelityAdmission {
  const requestModes = deployment.requestModes.filter((mode) => ceiling.allowedRequestModes.includes(mode));
  const degradationDecisions = requestModes.includes('best_effort')
    ? deployment.degradationDecisions.filter((decision) => ceiling.allowedDegradationIds.includes(decision.degradationId)
      && ceiling.reportCarriers.some((carrier) => carrier.clientDialectId === decision.clientDialectId && carrier.reportCarrierId === decision.reportCarrierId))
    : [];
  const defaultMode = requestModes.includes('best_effort') ? 'best_effort' : 'strict';
  return { defaultMode, requestModes, degradationDecisions };
}

// Some reviewed parameters are code-owned policy or typed-state witnesses.
// They are deliberately not decoded from an arbitrary public request field;
// kinds are witnessed by canonical items and their native codec invariant.
const CACHED_WEB_SEARCH = 'tools.cached-web-search';

const CODE_OWNED_BEHAVIOR_CAPABILITIES = new Set<string>([CHAT_REASONING_OUTPUT.capabilityId, PROVIDER_MANAGED_NAMED_FALLBACK, PROVIDER_MANAGED_DEFAULT_FALLBACK, CACHED_WEB_SEARCH, ...CHAT_CONTROL_REQUIREMENTS.map((control) => control.capabilityId)]);

const CODE_OWNED_BEHAVIOR_PARAMETERS = new Set([
  ...CHAT_REASONING_OUTPUT.parameterRequirements.map((parameter) => parameter.parameterId),
  ...SHARED_FALLBACK_TARGET_PARAMETERS,
  'control.honoring',
  'continuation.signed-state-kind',
  'continuation.provider-state-kind',
  'prompt-cache.mode',
  'prompt-cache.ttl',
  'prompt-cache.breakpoint-placement',
  'prompt-cache.breakpoint-count',
]);

const CODE_OWNED_ENUM_VALIDATORS: Readonly<Record<string, (values: readonly unknown[]) => boolean>> = {
  'continuation.signed-state-kind': (values) => values.length > 0 && values.every((value) => value === 'thinking-signature' || value === 'thought-signature'),
  'continuation.provider-state-kind': (values) => values.length > 0 && values.every((value) => value === 'encrypted-reasoning'),
  'prompt-cache.mode': (values) => exactCodeOwnedValues(values, ['explicit']),
  'prompt-cache.ttl': (values) => exactCodeOwnedValues(values, ['30m']),
  'prompt-cache.breakpoint-placement': (values) => exactCodeOwnedValues(values, ['message.input_text', 'message.input_image', 'function_call_output.input_text']),
};

function exactCodeOwnedValues(values: readonly unknown[], expected: readonly string[]) {
  return values.length === expected.length && expected.every((value) => values.includes(value));
}

function codeOwnedEnumAllowed(parameterId: string, values: readonly unknown[]) {
  if (CHAT_REASONING_OUTPUT.parameterRequirements.some((entry) => entry.parameterId === parameterId)) {
    return observationEnumAllowed(parameterId, values);
  }
  if (parameterId === 'control.honoring') return controlHonoringEnumAllowed(values);
  if (SHARED_FALLBACK_TARGET_PARAMETERS.includes(parameterId)) return values.length > 0
    && values.every((value) => typeof value === 'string') && new Set(values).size === values.length;
  return CODE_OWNED_ENUM_VALIDATORS[parameterId]?.(values) === true;
}

function observationEnumAllowed(parameterId: string, values: readonly unknown[]) {
  const allowed: readonly unknown[] = parameterId === 'observation.witness-effort'
    ? ReasoningEffortSchema.options : CHAT_REASONING_OUTPUT_STATES;
  return values.length > 0 && new Set(values).size === values.length && values.every((value) => allowed.includes(value));
}

function controlHonoringEnumAllowed(values: readonly unknown[]) {
  return values.length > 0 && values.length <= 2 && new Set(values).size === values.length
    && values.every((value) => value === 'EXACT' || value === 'LOSS_REQUIRED');
}

function assertCodeOwnedParameter(parameter: { readonly parameterId: string }, domain: ParameterDomainDefinition): void {
  if (parameter.parameterId === 'prompt-cache.breakpoint-count') {
    if (
      domain.domain.kind === 'integer-range'
      && domain.domain.minimum === 1
      && domain.domain.maximum === 4
      && domain.domain.step === 1
    ) return;
    throw new CompiledGroupError(`code-owned behavior parameter ${parameter.parameterId} has an untrusted witness domain`);
  }
  if (domain.domain.kind !== 'enum') throw new CompiledGroupError(`code-owned behavior parameter ${parameter.parameterId} requires an enum domain`);
  if (codeOwnedEnumAllowed(parameter.parameterId, domain.domain.values)) return;
  throw new CompiledGroupError(`code-owned behavior parameter ${parameter.parameterId} has an untrusted witness domain`);
}

function assertClosedBehaviorDefinition(
  definition: BehaviorContractDefinition | undefined,
  trustedDefinition: BehaviorContractDefinition | undefined,
  group: CompiledDeploymentGroup,
  slice: CompiledGroupOperation,
): asserts definition is BehaviorContractDefinition {
  assertChatOutputDefinition(definition);
  if (
    definition === undefined || trustedDefinition === undefined || !sameJson(definition, trustedDefinition)
    || definition.semanticOperationId !== slice.operationId
    || (!Object.hasOwn(CANONICAL_REQUEST_CAPABILITIES, definition.capabilityId)
      && definition.capabilityId !== 'reasoning.include-thoughts'
      && !CODE_OWNED_BEHAVIOR_CAPABILITIES.has(definition.capabilityId))
  ) throw new CompiledGroupError(`Group ${group.groupId} selects behavior without a closed Engine admission rule`);
}

function assertChatOutputDefinition(definition: BehaviorContractDefinition | undefined) {
  if (definition?.capabilityId === CHAT_REASONING_OUTPUT.capabilityId && !sameJson(definition, CHAT_REASONING_OUTPUT)) {
    throw new CompiledGroupError('Chat output observation requires its code-owned response contract');
  }
}

function assertFallbackTargetCapability(parameterId: string, capabilityId: string) {
  if (SHARED_FALLBACK_TARGET_PARAMETERS.includes(parameterId) && capabilityId !== PROVIDER_MANAGED_NAMED_FALLBACK) {
    throw new CompiledGroupError('fallback target parameter requires its code-owned named capability');
  }
}

function assertClosedBehaviorParameter(
  parameter: BehaviorContractBinding['parameterBindings'][number],
  definition: BehaviorContractDefinition,
  requirements: ReadonlySet<string>,
  domain: ParameterDomainDefinition | undefined,
  trustedDomain: ParameterDomainDefinition | undefined,
  group: CompiledDeploymentGroup,
) {
  assertFallbackTargetCapability(parameter.parameterId, definition.capabilityId);
  if (
    !requirements.has(parameter.parameterId)
    || (!Object.hasOwn(CANONICAL_PARAMETER_EXTRACTORS, parameter.parameterId) && !CODE_OWNED_BEHAVIOR_PARAMETERS.has(parameter.parameterId))
    || domain === undefined || trustedDomain === undefined || !sameJson(domain, trustedDomain) || domain.parameterId !== parameter.parameterId
  ) throw new CompiledGroupError(`Group ${group.groupId} selects an invalid behavior parameter binding`);
  if (CODE_OWNED_BEHAVIOR_PARAMETERS.has(parameter.parameterId)) assertCodeOwnedParameter(parameter, domain);
}

export function assertClosedBehaviorBindings(
  compiled: CompiledProviderConfiguration,
  group: CompiledDeploymentGroup,
  behaviors: TrustedBehaviorRegistry,
): void {
  const definitions = new Map(compiled.behaviorContractDefinitions.map((definition) => [definition.behaviorContractId, definition]));
  const domains = new Map(compiled.parameterDomainDefinitions.map((domain) => [domain.parameterDomainId, domain]));
  for (const slice of group.operations) {
    const selectedBehaviorContracts = new Set(slice.effectiveBehaviorBindings.map((binding) => binding.behaviorContractId));
    for (const binding of slice.effectiveBehaviorBindings) {
      const definition = definitions.get(binding.behaviorContractId);
      const trustedDefinition = behaviors.getBehaviorContract(binding.behaviorContractId);
      assertClosedBehaviorDefinition(definition, trustedDefinition, group, slice);
      const requirements = new Set(definition.parameterRequirements.map((parameter) => parameter.parameterId));
      const selectedParameters = new Set(binding.parameterBindings.map((parameter) => parameter.parameterId));
      if (definition.requiredBehaviorContractIds.some((behaviorContractId) => !selectedBehaviorContracts.has(behaviorContractId))) {
        throw new CompiledGroupError(`Group ${group.groupId} omits a required behavior contract`);
      }
      if (definition.parameterRequirements.some((parameter) => parameter.required && !selectedParameters.has(parameter.parameterId))) {
        throw new CompiledGroupError(`Group ${group.groupId} omits a required behavior parameter binding`);
      }
      for (const parameter of binding.parameterBindings) {
        assertClosedBehaviorParameter(parameter, definition, requirements, domains.get(parameter.parameterDomainId), behaviors.getParameterDomain(parameter.parameterDomainId), group);
      }
    }
  }
}

function requestedParameter(request: CanonicalResponseRequest, parameterId: string): unknown {
  const extractor = CANONICAL_PARAMETER_EXTRACTORS[parameterId];
  if (extractor === undefined) throw new CompiledGroupError(`parameter ${parameterId} has no closed Engine extractor`);
  return extractor(request);
}

function requestedBehaviorParameters(
  request: CanonicalResponseRequest,
  capabilityId: string,
): readonly (readonly [string, unknown])[] {
  if (capabilityId === 'reasoning.include-thoughts') {
    const value = request.reasoning?.includeThoughts;
    return value === undefined ? [] : [['reasoning.include-thoughts', value]];
  }
  if (capabilityId !== 'reasoning.control') return [];
  const reasoning = request.reasoning;
  if (reasoning === undefined || reasoning === null) return [];
  // The display policy has no selected behavior parameter/domain: it asks
  // for less thought output than the target would return anyway, so the
  // target's reviewed degradation decides.

  // Manual thinking with its explicit budget predates the mode parameter
  // binding. Keep that reviewed shape stable: its budget domain is the
  // authority. Every other explicit mode is a separately admitted parameter.
  // In particular this makes adaptive mode fail closed unless the selected
  // route binds both a trusted mode domain and its own compatible controls.
  const legacyManualMode = reasoning.mode === 'manual'
    && reasoning.budgetTokens !== undefined
    && reasoning.budgetTokens !== null;
  return Object.entries(CANONICAL_PARAMETER_EXTRACTORS)
    .map(([parameterId, extractor]) => [parameterId, extractor(request)] as const)
    .filter(([parameterId]) => parameterId !== 'reasoning.mode' || !legacyManualMode)
    .filter(([parameterId]) => parameterId !== 'reasoning.include-thoughts')
    .filter(([, value]) => value !== undefined && value !== null);
}

// A reviewed decision at a parameter's path either drops the control, leaving
// the target its own default, or approximates a control the Group admits.
// Neither stands in for the other.
function parameterDecision(
  slice: CompiledGroupOperation,
  parameterId: string,
  kind: 'drop' | 'approximate',
  admission: FidelityAdmission = slice.fidelityAdmission,
): CompiledDegradationDecision | undefined {
  const path = CANONICAL_PARAMETER_PATHS[parameterId];
  if (path === undefined) return undefined;
  return admission.degradationDecisions.find((decision) => (
    decision.when.canonicalPath === path && decision.action !== 'forward_unhonoured' && (decision.action === 'approximate') === (kind === 'approximate')
  ));
}

/** Whether best effort sends this effort on unchanged to a Messages model that ignores it; the codec reports the loss. */
function forwardsIgnoredEffort(slice: CompiledGroupOperation, member: CompiledGroupMember, request: CanonicalResponseRequest, effort: unknown): boolean {
  if (request.fidelity !== 'best_effort' || typeof effort !== 'string' || effort === 'none') return false;
  const wire = readMessagesWire(member.binding.deployment.native);
  return wire.kind === 'wire' && wire.wire.reasoningEffort === 'ignored'
    && slice.fidelityAdmission.degradationDecisions.some((decision) => decision.when.canonicalPath === '$.reasoning.effort' && decision.action === 'forward_unhonoured');
}

// The Group, not the target profile, owns this drop: the control is
// unrepresentable here because the client dialect selected no authority for it.
export function dropUnboundControls(
  slice: CompiledGroupOperation,
  request: CanonicalResponseRequest,
  dropped: readonly string[],
): { readonly request: CanonicalResponseRequest; readonly degradations: readonly FidelityDegradation[] } {
  if (dropped.length === 0 || request.reasoning === undefined) return { request, degradations: [] };
  const reasoning: Record<string, unknown> = { ...request.reasoning };
  const degradations: FidelityDegradation[] = [];
  for (const parameterId of dropped) {
    const path = CANONICAL_PARAMETER_PATHS[parameterId];
    const decision = parameterDecision(slice, parameterId, 'drop');
    if (decision === undefined || path === undefined) continue;
    CANONICAL_PARAMETER_REMOVERS[parameterId]?.(reasoning);
    // Manual mode only says the budget is the control, so it leaves with it.
    const manualMode = parameterId === 'reasoning.thinking-budget-tokens' && reasoning.mode === 'manual';
    if (manualMode) delete reasoning.mode;
    degradations.push({
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path,
      ...(manualMode ? { relatedPaths: [CANONICAL_PARAMETER_PATHS['reasoning.mode']!] } : {}),
      feature: `unbound reasoning control ${parameterId}`,
      action: decision.action,
      source: parameterId,
      target: 'provider_default',
      reason: 'This Group selects no reviewed authority for the control, so the target decides for itself.',
    });
  }
  const { reasoning: _reasoning, ...withoutReasoning } = request;
  const remaining: CanonicalResponseRequest = Object.keys(reasoning).length === 0
    ? withoutReasoning
    : { ...withoutReasoning, reasoning };
  return { request: remaining, degradations };
}

// A manual budget that reaches a Google target is Gemini's thinkingBudget
// itself. Its mode only says the budget is the control, and Gemini has no
// carrier for it, so it is left behind rather than refused.
export function withoutManualMode(slice: CompiledGroupOperation, request: CanonicalResponseRequest): CanonicalResponseRequest {
  const reasoning = request.reasoning;
  if (
    slice.providerDialectId !== 'google.generate-content'
    || reasoning?.mode !== 'manual'
    || reasoning.budgetTokens === undefined
    || reasoning.budgetTokens === null
  ) return request;
  const { mode: _mode, ...budget } = reasoning;
  return { ...request, reasoning: budget };
}

// A Chat or Messages client cannot name a stored response, and neither API
// stores by default, so a translated Responses call keeps nothing upstream.
export function translatedStateless(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): CanonicalResponseRequest {
  if (slice.providerDialectId !== 'openai.responses' || group.group.projectionContract.clientDialectId === 'openai.responses') return request;
  return { ...request, store: false };
}

// On Google's replay contract a custody history the caller rewrote (for
// example by compacting it) goes on unrestored and unpinned. Its calls then
// reach the codec's loss point: strict refuses them, naming the call, and
// best effort sends Gemini's documented placeholder.
export function lossPointReplay(group: CompiledPublicGroup): boolean {
  return group.group.operations.every((slice) => slice.replayContractId === 'google.generate-content.replay.v1');
}

export interface RequestBehaviorAdmission {
  /** An implicit schema guarantee made explicit on this member's wire. */
  readonly strictOutput?: NonNullable<CanonicalResponseRequest['text']>;
  /** Controls the Group admits only by dropping them. */
  readonly dropped: readonly string[];
  /** Controls the Group admits only approximately, already cleared for best effort. */
  readonly approximated: readonly FidelityDegradation[];
  /** A tool request's reasoning effort the Group states as `none`, cleared for best effort. */
  readonly effortPinned?: FidelityDegradation;
  /** A thinking budget the member sends as its nearest named level, cleared for best effort. */
  readonly budgetLeveled?: { readonly effort: ReasoningEffort; readonly loss: FidelityDegradation };
  /** A seed the member's native operation has no field for, left out of the request, cleared for best effort. */
  readonly seedOmitted?: FidelityDegradation;
}

/**
 * The reviewed degradation a member carries when its upstream takes tools only
 * with reasoning effort `none`. It, not the member's effort domain, decides
 * whether a tool request's effort is pinned.
 */
export const TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID = 'pin-reasoning-effort-none-with-tools';

/**
 * The reviewed degradation a member carries when its upstream refuses a
 * required or named tool choice while it reasons. Best effort states effort
 * `none` for such a request; strict leaves the member out.
 */
export const FORCED_TOOL_CHOICE_REQUIRES_EFFORT_NONE_DEGRADATION_ID = 'pin-reasoning-effort-none-with-forced-tool-choice';

/**
 * The reviewed degradation a member carries when it takes named thinking
 * levels but no token budget. With the route's budget for each level, best
 * effort sends a requested budget as the nearest level; strict leaves the
 * member out.
 */
export const THINKING_BUDGET_AS_LEVEL_DEGRADATION_ID = 'approximate-thinking-budget-as-level';

/** The seed omission a native operation with no seed carries, whatever its degradation id. */
function seedDecision(decision: CompiledDegradationDecision): boolean {
  return decision.when.semanticFeatureId === 'operational.seed' && decision.when.canonicalPath === '$.seed' && decision.action === 'omit';
}

/** The request as sent once its seed is left out. */
export function withoutSeed(request: CanonicalResponseRequest): CanonicalResponseRequest {
  const { seed: _seed, ...rest } = request;
  return rest;
}

// The Messages codec refuses a forced choice only at dispatch, too late for a pin refusal that names other providers.
export function takesToolChoice(deployment: CompiledDeployment, request: CanonicalResponseRequest): boolean {
  if (!forcedToolChoice(request)) return true;
  const messages = readMessagesWire(deployment.native);
  return messages.kind !== 'wire' || messages.wire.toolChoice === undefined;
}

/** A required tool choice, or one naming a tool. */
function forcedToolChoice(request: CanonicalResponseRequest): boolean {
  const choice = request.toolChoice;
  return choice === 'required' || (typeof choice === 'object' && choice !== null && (choice.type === 'function' || choice.type === 'custom'));
}

function carriesDecision(operation: { readonly fidelityAdmission: FidelityAdmission } | undefined, degradationId: string): boolean {
  return operation?.fidelityAdmission.degradationDecisions.some((decision) => decision.degradationId === degradationId) === true;
}

/**
 * The level whose budget is nearest the requested one. A tie goes to the lower
 * level, because a budget is a ceiling on thinking.
 */
export function nearestThinkingLevel(levels: readonly { readonly effort: ReasoningEffort; readonly budgetTokens: number }[], budget: number): ReasoningEffort {
  let nearest = levels[0]!;
  for (const level of levels.slice(1)) {
    if (Math.abs(level.budgetTokens - budget) < Math.abs(nearest.budgetTokens - budget)) nearest = level;
  }
  return nearest.effort;
}

/** Whether these bindings take a thinking budget at all. */
function bindsThinkingBudget(bindings: readonly BehaviorContractBinding[]): boolean {
  return bindings.some((binding) => binding.parameterBindings.some((parameter) => parameter.parameterId === 'reasoning.thinking-budget-tokens'));
}

/** The request as sent once a budget becomes a level: manual mode leaves with the budget. */
export function withBudgetAsLevel(request: CanonicalResponseRequest, effort: ReasoningEffort): CanonicalResponseRequest {
  const { budgetTokens: _budget, mode, ...rest } = request.reasoning ?? {};
  return { ...request, reasoning: { ...rest, ...(mode === undefined || mode === 'manual' ? {} : { mode }), effort } };
}

/**
 * Apply an omitted effort when the Group requires an explicit default
 * or the member has a different known default. Client controls win.
 */
export function compiledGroupDefaultEffortRequest(
  group: Pick<CompiledPublicGroup['group'], 'defaultReasoningEffort' | 'alwaysSendDefaultReasoningEffort'>,
  memberOperation: Pick<CompiledDeployment['operations'][number], 'hostDefaultReasoningEffort'> | undefined,
  request: CanonicalResponseRequest,
): CanonicalResponseRequest {
  const effort = group.defaultReasoningEffort;
  const hostDefault = memberOperation?.hostDefaultReasoningEffort;
  if (effort === undefined || hasReasoningControl(request)) return request;
  if (!group.alwaysSendDefaultReasoningEffort && (hostDefault === undefined || effort === hostDefault)) return request;
  return { ...request, reasoning: { ...request.reasoning, effort } };
}

// A member's preserved request rebound to state its Group's default effort,
// by the capability it was admitted with: the one change made after admission.
const DEFAULT_EFFORT_REBINDS = new WeakMap<object, object>();

export function dispatchesAdmittedCapability(request: CanonicalResponseRequest, admitted: object | undefined): boolean {
  const capability = nativeRequestPreservationCapability(request);
  return capability === admitted || (capability !== undefined && admitted !== undefined && DEFAULT_EFFORT_REBINDS.get(capability) === admitted);
}

export function withMemberDefaultEffort(group: CompiledPublicGroup, slice: CompiledGroupOperation, member: CompiledGroupMember, request: CanonicalResponseRequest): CanonicalResponseRequest {
  // Native mode/budget controls, even after a reviewed drop, are not genuine client omission.
  if (REASONING_CONTROL_ORIGIN.get(request) === 'client') return request;
  const defaulted = compiledGroupDefaultEffortRequest(group.group,
    member.binding.deployment.operations.find((operation) => operation.operationId === slice.operationId), request);
  if (defaulted === request) return request;
  // A replayed native body states the default the way its caller could have,
  // in its own output effort, so the effort judged is the effort sent.
  const capability = sameProtocolTarget(group, slice) ? nativeRequestPreservationCapability(request) : undefined;
  const stated = capability === undefined ? defaulted : withCompiledAnthropicDefaultEffort(request, defaulted.reasoning!.effort!);
  if (capability !== undefined) DEFAULT_EFFORT_REBINDS.set(nativeRequestPreservationCapability(stated)!, capability);
  const prepared = carryRequestAdmission(request, stated);
  REASONING_CONTROL_ORIGIN.set(prepared, 'group-default');
  return prepared;
}

/** The Group's default summary on a member that admits it, outside the Group's own ceiling. */
export function withMemberDefaultSummary(
  group: CompiledPublicGroup,
  approved: ApprovedCompiledGroup,
  operation: CompiledDeployment['operations'][number],
  request: CanonicalResponseRequest,
): CanonicalResponseRequest {
  const summary = group.group.defaultReasoningSummary;
  // A preserved native body is forwarded as the caller sent it.
  if (summary === undefined || request.reasoning?.summary !== undefined || nativeRequestPreservationCapability(request) !== undefined) return request;
  if (!admitsDefaultReasoningSummary(operation.effectiveBehaviorBindings, summary, (id) => approved.parameterDomains.get(id)?.domain)) return request;
  const summarized = carryRequestAdmission(request, { ...request, reasoning: { ...request.reasoning, summary } });
  DEFAULT_SUMMARY_BASE.set(summarized, request);
  return summarized;
}

function exercisedBehaviorBindings(selected: readonly BehaviorContractBinding[], stated: readonly string[]): readonly BehaviorContractBinding[] {
  const exercised = selected.filter((binding) => binding.parameterBindings.some((parameter) => stated.includes(parameter.parameterId)));
  return exercised.length > 0 ? exercised : selected;
}

function closedWebSearch(tool: ToolDefinition): boolean {
  return (tool.extensions?.['openai.responses'] as Record<string, unknown> | undefined)?.['external_web_access'] === false;
}

// Native Responses can have the narrower authority to search a cache and
// replay web_search_call items. Check every declaration, including those in
// history, against the same member. A full search binding always takes precedence.
function requestBindings(
  capabilityId: string,
  request: CanonicalResponseRequest,
  nativeResponses: boolean,
  bindings: readonly BehaviorContractBinding[],
  contracts: ReadonlyMap<string, BehaviorContractDefinition>,
): { selected: readonly BehaviorContractBinding[]; refusedSearchPath?: string } {
  const matching = (id: string) => bindings.filter((binding) => contracts.get(binding.behaviorContractId)?.capabilityId === id);
  const selected = matching(capabilityId);
  if (selected.length > 0 || capabilityId !== 'tools.web-search' || !nativeResponses || requestsGeminiBuiltIn(request, 'googleSearch')) return { selected };
  const cached = matching(CACHED_WEB_SEARCH);
  if (cached.length === 0) return { selected };
  const unsupported = toolDeclarations(request).find(({ tool }) => declaredToolFamily(tool.type)?.capabilityId === capabilityId
    && (tool.type !== 'web_search' || !closedWebSearch(tool)));
  if (unsupported !== undefined) return { selected, refusedSearchPath: unsupported.path };
  if (request.toolChoice != null && request.toolChoice !== 'auto') return { selected, refusedSearchPath: '$.tool_choice' };
  return { selected: cached };
}

/** The exact identities request admission exercises, including implicit effort pinning. */
export function compiledRequestBehaviorBindings(
  request: CanonicalResponseRequest,
  operation: CompiledDeployment['operations'][number],
  contracts: ReadonlyMap<string, BehaviorContractDefinition>,
): readonly BehaviorContractBinding[] {
  const tools = CANONICAL_REQUEST_CAPABILITIES['tools.function-roundtrip']!(request)
    || CANONICAL_REQUEST_CAPABILITIES['tools.custom-roundtrip']!(request);
  const pinned = tools && carriesDecision(operation, TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID)
    || forcedToolChoice(request) && carriesDecision(operation, FORCED_TOOL_CHOICE_REQUIRES_EFFORT_NONE_DEGRADATION_ID);
  const budget = request.reasoning?.budgetTokens;
  const levelled = !pinned && operation.thinkingBudgetLevels !== undefined && typeof budget === 'number' && request.reasoning?.effort == null
    && carriesDecision(operation, THINKING_BUDGET_AS_LEVEL_DEGRADATION_ID) && !bindsThinkingBudget(operation.effectiveBehaviorBindings);
  const effective = pinned ? { ...request, reasoning: { ...request.reasoning, effort: 'none' as const } }
    : levelled ? withBudgetAsLevel(request, nearestThinkingLevel(operation.thinkingBudgetLevels!, budget)) : request;
  const controls = CHAT_CONTROL_REQUIREMENTS.filter((control) => control.requested(effective));
  const capabilities = new Set(Object.entries(CANONICAL_REQUEST_CAPABILITIES)
    .filter(([, requested]) => requested(effective, operation.providerDialectId)).map(([id]) => id));
  controls.forEach((control) => capabilities.add(control.capabilityId));
  return [...capabilities].flatMap((capabilityId) => {
    const { selected } = requestBindings(capabilityId, effective, operation.providerDialectId === 'openai.responses', operation.effectiveBehaviorBindings, contracts);
    const stated = controls.some((control) => control.capabilityId === capabilityId)
      ? ['control.honoring'] : requestedBehaviorParameters(effective, capabilityId).map(([id]) => id);
    return exercisedBehaviorBindings(selected, stated);
  });
}

/**
 * Request-side dependency selection for offline member proofs. Unknown and
 * response-side losses remain dependencies: absence from a request is not
 * evidence that a response handler cannot use them.
 */
export function compiledRequestDecisionRelevant(
  request: CanonicalResponseRequest,
  decision: CompiledDegradationDecision,
  operation: CompiledDeployment['operations'][number],
  projection?: Pick<CompiledDeployment['operations'][number], 'fidelityAdmission' | 'reviewedDegradationApprovals'>,
): boolean {
  const tools = CANONICAL_REQUEST_CAPABILITIES['tools.function-roundtrip']!(request)
    || CANONICAL_REQUEST_CAPABILITIES['tools.custom-roundtrip']!(request);
  // This trigger is read from the member before consulting projected losses.
  if (decision.degradationId === TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID) return tools;
  if (decision.degradationId === FORCED_TOOL_CHOICE_REQUIRES_EFFORT_NONE_DEGRADATION_ID) return forcedToolChoice(request);
  if (seedDecision(decision)) return request.seed != null;
  if (projection && ![...projection.fidelityAdmission.degradationDecisions, ...projection.reviewedDegradationApprovals ?? []].some((entry) => sameJson(entry, decision))) return false;
  // The custom-tool projection reshapes only a declared custom tool or custom-tool history.
  if (decision.when.semanticFeatureId === 'operational.custom-tool') return CANONICAL_REQUEST_CAPABILITIES['tools.custom-roundtrip']!(request);
  const control = CHAT_CONTROL_REQUIREMENTS.find((entry) => entry.semanticFeatureId === decision.when.semanticFeatureId);
  if (control) return control.requested(request);
  const parameter = Object.entries(CANONICAL_PARAMETER_PATHS).find(([, path]) => path === decision.when.canonicalPath)?.[0];
  if (parameter && Object.hasOwn(CANONICAL_PARAMETER_EXTRACTORS, parameter)) {
    const pinned = tools && carriesDecision(operation, TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID)
      || forcedToolChoice(request) && carriesDecision(operation, FORCED_TOOL_CHOICE_REQUIRES_EFFORT_NONE_DEGRADATION_ID);
    return requestedParameter(request, parameter) != null || parameter === 'reasoning.effort' && pinned;
  }
  return true;
}

/** The parts of a request refusal raised for more than one setting. */
export type CompiledCombinedRefusal = {
  /** The refusal of the settings admission judged first, as it was raised. */
  readonly first: FidelityError;
  /** The refusal the rest of the request met once those settings were left out. */
  readonly rest: unknown;
};

/**
 * A request refusal raised for more than one setting, whose issues name every
 * refused path, keyed to the refusals it joins.
 */
const ALSO_REFUSED = new WeakMap<object, CompiledCombinedRefusal>();

/**
 * The refusals a combined request refusal joins, so a caller hears what to
 * change for each setting in one answer.
 */
export function alsoRefused(error: unknown): CompiledCombinedRefusal | undefined {
  return typeof error === 'object' && error !== null ? ALSO_REFUSED.get(error) : undefined;
}

/** The request without the classified controls a refusal names, so admission can judge the rest of it. */
const REFUSED_CONTROLS = new WeakMap<object, readonly string[]>();

function implicitSchemaPath(dialect: string): string | undefined {
  if (dialect === 'anthropic.messages') return MESSAGES_SCHEMA;
  if (dialect === 'google.generate-content') return GOOGLE_SCHEMA;
  return undefined;
}

function fitsStrictMode(schema: unknown, fields: 'required' | 'optional', op: CompiledDeployment['operations'][number]): boolean {
  return acceptsClosedSchema(schema, fields, { responses: op.providerDialectId === 'openai.responses', refuses: op.strictSchemaRefuses });
}

// Decide per candidate. Approval to accept a JSON schema does not by itself
// prove that the provider enforces optional fields on an OpenAI wire.
export function schemaTranslation(
  dialect: string,
  request: CanonicalResponseRequest,
  op: CompiledDeployment['operations'][number],
): 'with-strict' | 'without-strict' | 'unverified' | undefined {
  const format = request.text?.format;
  if (format?.type !== 'json_schema' || format.strict !== undefined || !implicitSchemaPath(dialect)
    || !['openai.chat-completions', 'openai.responses'].includes(op.providerDialectId)) return undefined;
  if (fitsStrictMode(format.schema, 'required', op)) return 'with-strict';
  if (op.optionalSchemaProperties && fitsStrictMode(format.schema, 'optional', op)) return op.optionalSchemaProperties;
  return 'unverified';
}

function withoutRefusedControls(request: CanonicalResponseRequest, paths: readonly string[]): CanonicalResponseRequest {
  const { parallelToolCalls, toolChoice, text, ...rest } = request;
  return carryRequestAdmission(request, {
    ...rest,
    ...(paths.includes('$.parallelToolCalls') || parallelToolCalls === undefined ? {} : { parallelToolCalls }),
    ...(paths.includes('$.toolChoice') || toolChoice === undefined ? {} : { toolChoice }),
    ...(text === undefined ? {} : text !== null && paths.some((path) => ['$.text.format.type', MESSAGES_SCHEMA, GOOGLE_SCHEMA].includes(path)) ? (({ format: _format, ...kept }) => ({ text: kept }))(text) : { text }),
  });
}

// Clients can supply instructions separately or as leading messages. Neither
// form is conversation history. State or additional turns invalidate the default.
function freshUserTurn({ input, instructions }: CanonicalResponseRequest): boolean {
  const instruction = (item: InputItem) => item.type === 'message' && (item.role === 'system' || item.role === 'developer');
  if (instructions != null && typeof instructions !== 'string' && !instructions.every(instruction)) return false;
  if (!Array.isArray(input)) return typeof input === 'string';
  const user: InputItem | undefined = input.at(-1);
  return user?.type === 'message' && user.role === 'user' && input.slice(0, -1).every(instruction);
}

/**
 * Generic, closed request-to-behavior admission. It deliberately recognizes
 * canonical capabilities and parameters, never provider IDs or data-authored
 * transforms. New public behavior needs an explicit Engine admission rule.
 *
 * A refusal of controls the member cannot honour (such as
 * `parallel_tool_calls: false`) does not stop at those controls: the rest of
 * the request is judged without them, and a further refusal is reported in
 * the same error, so following one refusal's advice never meets another.
 */
export function assertRequestBehavior(
  group: CompiledPublicGroup,
  slice: CompiledGroupOperation,
  approved: ApprovedCompiledGroup,
  member: CompiledGroupMember,
  incoming: CanonicalResponseRequest,
  effectiveBindings: readonly BehaviorContractBinding[] = slice.effectiveBehaviorBindings,
): RequestBehaviorAdmission {
  try {
    return admitRequestBehavior(group, slice, approved, member, incoming, effectiveBindings);
  } catch (error) {
    const paths = typeof error === 'object' && error !== null ? REFUSED_CONTROLS.get(error) : undefined;
    if (paths === undefined || !(error instanceof FidelityError)) throw error;
    let rest: unknown;
    try {
      admitRequestBehavior(group, slice, approved, member, withoutRefusedControls(incoming, paths), effectiveBindings);
    } catch (next) {
      // Only another refusal of the request adds to the answer; any other failure leaves it as it was.
      // A refusal only of what leaving the controls out changed (such as a member that needs an
      // explicit tool choice once it is gone) is not one the request as sent meets.
      if (admissionRefusal(next) && !(next instanceof FidelityError && next.issues.every((issue) => paths.includes(issue.path)))) rest = next;
    }
    if (rest === undefined) throw error;
    const issues = [...error.issues, ...(rest instanceof FidelityError ? rest.issues.filter((issue) => !paths.includes(issue.path)) : [])];
    const combined = error instanceof CompiledFidelityRefusal ? new CompiledFidelityRefusal(issues, error.publicReason) : new FidelityError(issues, 'request');
    ALSO_REFUSED.set(combined, { first: error, rest });
    throw combined;
  }
}

function admitRequestBehavior(
  group: CompiledPublicGroup,
  slice: CompiledGroupOperation,
  approved: ApprovedCompiledGroup,
  member: CompiledGroupMember,
  incoming: CanonicalResponseRequest,
  effectiveBindings: readonly BehaviorContractBinding[],
): RequestBehaviorAdmission {
  effectiveBindings = pairedBehaviorBindings(slice.effectiveBehaviorBindings, effectiveBindings);
  // A member's own decisions, not the Group's union, say what it serves.
  const memberOperation = member.binding.deployment.operations.find((operation) => operation.operationId === slice.operationId);
  if (memberOperation === undefined) throw new CompiledGroupError('admitted member operation is missing');
  const choice = incoming.toolChoice;
  const automatic = choice === undefined || choice === null || choice === 'auto' || (typeof choice === 'object' && choice.type === 'allowed_tools' && choice.mode === 'auto');
  if (memberOperation.requiresExplicitToolChoice && incoming.tools?.length && automatic) {
    throw new FidelityError([{ path: '$.toolChoice', feature: 'Tool declarations require an explicit tool choice', fidelity: 'unsupported' }], 'request');
  }
  if (memberOperation.maxToolDefinitions !== undefined && (incoming.tools?.length ?? 0) > memberOperation.maxToolDefinitions) {
    throw new FidelityError([{ path: '$.tools', feature: 'Declared tool count exceeds the deployment maximum', fidelity: 'unsupported' }], 'request');
  }
  const providerHosted = approvedProviderHosted(member.binding);
  if (providerHosted || member.binding.deployment.providerId === 'operator') {
    if (Object.keys(incoming.reasoning?.extensions ?? {}).length > 0) {
      throw unsupportedRequestError('This custom model accepts only typed reasoning controls');
    }
    if (!providerHosted) {
      const nullControl = Object.entries(CANONICAL_PARAMETER_EXTRACTORS).find(([, extract]) => extract(incoming) === null);
      if (nullControl !== undefined) throw unadmittedReasoningControl('This custom model requires a value for an explicit reasoning control', nullControl[0]);
    }
  }
  const own = memberFidelityAdmission(memberOperation.fidelityAdmission, group.group.projectionContract.fidelityCeiling);
  let request = withMemberDefaultEffort(group, slice, member, incoming);
  const synthesized = REASONING_CONTROL_ORIGIN.get(request) === 'group-default';
  if (synthesized) {
    // A synthesized semantic default is not a caller control we can drop or
    // approximate. Refuse the member before ranking or dispatch if either its
    // domain or the public selection cannot state it faithfully.
    for (const bindings of [slice.effectiveBehaviorBindings, effectiveBindings]) {
      const domains = bindings.filter((binding) => approved.behaviorContracts.get(binding.behaviorContractId)?.capabilityId === 'reasoning.control')
        .flatMap((binding) => binding.parameterBindings.filter((parameter) => parameter.parameterId === 'reasoning.effort'))
        .map((parameter) => approved.parameterDomains.get(parameter.parameterDomainId)?.domain);
      if (domains.length === 0 || !domains.every((domain) => domain !== undefined && inParameterDomain(request.reasoning!.effort!, domain))) {
        throw unsupportedRequestError('The selected member cannot state the Group default reasoning effort');
      }
    }
  }
  const dropped: string[] = [];
  const approximated: FidelityDegradation[] = [];
  let effortPinned: FidelityDegradation | undefined;
  const lowersCustom = approvedCompiledCustomToolLowering(member.binding, slice.operationId);
  // Without custom authority, the capability admission below owns the refusal
  // and its original declaration/history/choice location. Representation and
  // effective named-control checks apply only after that authority exists.
  const customBound = effectiveBindings.some((binding) => approved.behaviorContracts.get(binding.behaviorContractId)?.capabilityId === 'tools.custom-roundtrip');
  if (lowersCustom && customBound && CANONICAL_REQUEST_CAPABILITIES['tools.custom-roundtrip']!(request) && !customToolApproximated(slice)) {
    throw unsupportedRequestError('The selected encoder requires approved custom tool representation loss');
  }
  // A member that can't carry a custom tool's grammar refuses it here, so
  // routing passes over it before ranking and on fallback, and refuses the
  // request before dispatch only when no member can. Strict already refuses
  // every translated custom tool, and a member without custom authority
  // leaves the refusal to the capability admission below.
  if (request.fidelity === 'best_effort' && lowersCustom && customBound
    && approvedCompiledCustomGrammarRefused(member.binding, slice.operationId)) {
    const index = request.tools?.findIndex((tool) => tool.type === 'custom' && tool.format != null && tool.format['type'] !== 'text') ?? -1;
    if (index >= 0) {
      throw new FidelityError([{ path: `$.tools[${index}].format`, feature: 'custom tool grammar', fidelity: 'unsupported',
        reason: 'This model receives custom tools as a function taking one string, which cannot carry a grammar.' }], 'request');
    }
  }
  const translation = schemaTranslation(group.group.clientDialectId, request, memberOperation);
  const heldControls = heldChatControls(approvedCompiledChatControls(member.binding, slice.operationId), !providerHosted && member.binding.deployment.providerId !== 'operator');
  if (heldControls.length > 0) {
    // The selected custom projection carries this choice as a named function.
    // Its representation approval is not evidence of the control guarantee.
    // Native custom projections keep their own choice and need no such fact.
    const controlRequest = typeof request.toolChoice === 'object' && request.toolChoice?.type === 'custom' && lowersCustom && customBound
      ? { ...request, toolChoice: { ...request.toolChoice, type: 'function' as const } }
      : request;
    const controls = heldControls.filter((control) => control.requested(controlRequest));
    const results = evaluateMemberBehavior(controls.map((control) => ({
      capabilityId: control.capabilityId, parameters: [['control.honoring', 'EXACT']] as const,
      parameterPaths: { 'control.honoring': control.path },
    })), slice.effectiveBehaviorBindings, effectiveBindings, approved.behaviorContracts,
    approved.parameterDomains, { 'control.honoring': 'EXACT' }, slice.operationId);
    const issues: FidelityIssue[] = [];
    // Whether best effort would serve every refused control: each has a reviewed loss.
    let bestEffortServes = true;
    let schemaRefusal: 'schema-shape-unsupported' | 'schema-guarantee-unavailable' | undefined;
    for (const result of results) {
      // Only an otherwise exact route can lose just the shape guarantee.
      // A route known to ignore schemas still needs its existing approval.
      const shapeLoss = result.kind === 'supported' && result.capabilityId === 'output.json-schema' && translation === 'unverified';
      if (result.kind === 'supported' && !shapeLoss) continue;
      if (result.kind === 'invalid-authority') throw new CompiledGroupError('Invalid classified control authority');
      const control = controls.find((entry) => entry.capabilityId === result.capabilityId);
      if (control === undefined) throw new CompiledGroupError('Invalid classified control authority');
      const feature = shapeLoss ? 'operational.json-schema-enforcement' : control.semanticFeatureId;
      const path = shapeLoss ? '$.text.format.schema' : control.path;
      const decision = own.degradationDecisions.find((candidate) => (
        candidate.operationId === slice.operationId && candidate.when.semanticFeatureId === feature
        && candidate.when.canonicalPath === path && candidate.semanticClass === 'operational'
        && (!shapeLoss || (candidate.degradationId === 'forward-unverified-json-schema'
          && candidate.clientDialectId === group.group.clientDialectId))
        && candidate.action === 'forward_unhonoured' && candidate.resultContract.kind === 'reported-degradation'
        && candidate.resultContract.reportCode === control.reportCode
        && slice.reviewedDegradationApprovals?.some((retained) => sameDecision(retained, candidate))
        && memberOperation.reviewedDegradationApprovals?.some((retained) => sameJson(retained, candidate)) === true
      ));
      const canForward = (shapeLoss || result.kind === 'domain-mismatch') && decision !== undefined;
      if (request.fidelity === 'best_effort' && canForward) {
        approximated.push({ code: control.reportCode, path,
          feature: control.capabilityId, action: 'forward_unhonoured', source: 'requested', target: 'unchanged',
          reason: 'The target receives the unchanged control without its honoring guarantee.' });
        continue;
      }
      bestEffortServes &&= canForward;
      const incomingPath = control.capabilityId === 'output.json-schema' ? implicitSchemaPath(group.group.clientDialectId) : undefined;
      if (incomingPath) schemaRefusal = shapeLoss ? 'schema-shape-unsupported' : 'schema-guarantee-unavailable';
      const reason = incomingPath && schemaRefusal ? SCHEMA_REMEDIES[schemaRefusal] : result.kind === 'domain-mismatch'
        ? 'The target requires an approved loss of this control guarantee.' : 'This control has no reviewed exact authority.';
      issues.push({ code: control.reportCode, path: incomingPath ?? path, feature: incomingPath ? reason : control.capabilityId,
        fidelity: 'unsupported', reason });
    }
    if (issues.length > 0) {
      // A strict parallel_tool_calls: false that best effort would forward
      // without its guarantee says so, as any other refusal best effort serves.
      const refusal = bestEffortServes && issues.every((issue) => issue.path === '$.parallelToolCalls')
        ? new CompiledFidelityRefusal(issues, 'parallel-tool-calls-false-requires-best-effort')
        : schemaRefusal
          ? new CompiledFidelityRefusal(issues, schemaRefusal)
          : new FidelityError(issues, 'request');
      REFUSED_CONTROLS.set(refusal, [...new Set(issues.map((issue) => issue.path))]);
      throw refusal;
    }
  }
  const format = request.text?.format;
  let strictOutput: RequestBehaviorAdmission['strictOutput'];
  if (format?.type === 'json_schema' && format.strict === undefined) {
    // A Responses host reads an omitted flag as true and refuses a schema that
    // does not fit. No other client API means that by leaving the flag out.
    const strict = translation === 'with-strict' ? true
      : memberOperation.providerDialectId === 'openai.responses' && group.group.clientDialectId !== 'openai.responses'
        && !fitsStrictMode(format.schema, 'required', memberOperation) ? false : undefined;
    if (strict !== undefined) strictOutput = { ...request.text, format: { ...format, strict } };
  }
  if (
    slice.requestContractId === 'google.generate-content.request.v2'
    && request.reasoning?.effort !== undefined
    && request.reasoning?.budgetTokens !== undefined
  ) {
    throw unsupportedRequestError(`Group ${group.group.groupId} does not admit simultaneous Google thinking level and token budget`);
  }
  const effortDomains = effectiveBindings
    .filter((binding) => approved.behaviorContracts.get(binding.behaviorContractId)?.capabilityId === 'reasoning.control')
    .flatMap((binding) => binding.parameterBindings.filter((parameter) => parameter.parameterId === 'reasoning.effort'))
    .map((parameter) => approved.parameterDomains.get(parameter.parameterDomainId)?.domain);
  // Anthropic's output effort applies to text and tool calls whether or not the
  // model thinks, so it rides beside the off switch as a native option. Only a
  // same-protocol Group replays it, and only inside its reviewed effort domain.
  const outputEffort = request.providerOptions?.anthropic?.outputConfig?.['effort'];
  if (request.reasoning?.effort === 'none' && memberOperation.effectiveBehaviorBindings.some(
    (binding) => binding.behaviorContractId === 'behavior.chat.reasoning-off-by-default.v1',
  )) {
    // Only a fresh user turn is covered by the reviewed default. Never infer
    // the same behavior for a tool continuation or provider-specific override.
    // OpenAI-compatible hosts can merge both namespaces before encoding.
    // A Chat target is also sent the raw Chat fields beside the canonical ones.
    const raw = request.providerOptions?.other;
    const overrides = [raw?.[member.binding.deployment.providerId], raw?.['openai'], request.extensions?.['openai.chat']]
      .some((bag) => Object.keys(bag ?? {}).length > 0);
    if (request.tools?.length || request.previousResponseId != null || request.providerOptions?.openai !== undefined
      || overrides || !freshUserTurn(request)) {
      throw unsupportedRequestError('The selected deployment cannot guarantee reasoning off for this turn', 'reasoning-effort-unadmitted');
    }
  }
  if (outputEffort !== undefined) {
    if (!sameProtocolTarget(group, slice)) {
      throw requestError(`Group ${group.group.groupId} has no carrier for output_config.effort with thinking.type disabled`);
    }
    if (!forwardsIgnoredEffort(slice, member, request, outputEffort) && (effortDomains.length === 0 || !effortDomains.every((domain) => domain !== undefined && inParameterDomain(outputEffort, domain)))) {
      throw unsupportedRequestError(`Group ${group.group.groupId} rejects behavior parameter reasoning.effort`);
    }
  }
  // A member whose reviewed fidelity admission carries this pin is on an
  // upstream that refuses tools unless effort `none` is stated, and its
  // provider default is not `none`. The claim is the member's own; an effort
  // domain of only `none` says nothing about tools.
  const toolsRequireEffortNone = member.binding.deployment.operations
    .find((operation) => operation.operationId === slice.operationId)
    ?.fidelityAdmission.degradationDecisions.some((decision) => decision.degradationId === TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID) === true;
  if (
    toolsRequireEffortNone
    && (CANONICAL_REQUEST_CAPABILITIES['tools.function-roundtrip']!(request)
      || (customToolApproximated(slice) && CANONICAL_REQUEST_CAPABILITIES['tools.custom-roundtrip']!(request)))
    && request.reasoning?.effort !== 'none'
  ) {
    // The rule itself is the same on every dialect, but the caller-facing reasons name
    // Chat and point at Responses, so only a Chat Group may carry them.
    const chat = group.group.clientDialectId === 'openai.chat-completions';
    // Best effort may state `none` for the caller, where the Group reviews
    // that approximation at the effort's own path; the rest of admission then
    // judges the request as it will be sent.
    const decision = parameterDecision(slice, 'reasoning.effort', 'approximate', own);
    if (decision === undefined) {
      throw unsupportedRequestError(
        `Group ${group.group.groupId} admits tools only with reasoning effort none`,
        chat ? 'chat-tools-require-effort-none' : undefined,
      );
    }
    if (request.fidelity !== 'best_effort') {
      // Strict refuses that reviewed degradation, as it refuses any other.
      const issues = [{
        code: decision.resultContract.reportCode, path: decision.when.canonicalPath,
        feature: 'reasoning effort with tools', fidelity: 'unsupported' as const,
        reason: 'This model takes tools here only with reasoning effort none; best effort states it, and its Responses dialect serves reasoning with tools.',
      }];
      throw chat ? new CompiledFidelityRefusal(issues, 'chat-tools-require-effort-none-or-best-effort') : new FidelityError(issues, 'request');
    }
    effortPinned = {
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path: decision.when.canonicalPath,
      feature: 'reasoning effort with tools',
      action: 'approximate',
      source: request.reasoning?.effort === undefined ? 'provider_default' : String(request.reasoning.effort),
      target: 'none',
      reason: 'This model takes tools here only with reasoning effort none; its Responses dialect serves reasoning with tools.',
    };
    request = { ...request, reasoning: { ...request.reasoning, effort: 'none' } };
  }
  // A member carrying this pin is on an upstream that refuses a required or
  // named tool choice while it reasons, and honours one exactly with effort
  // `none`. Strict leaves it to the Group's other members.
  const forcedChoiceRequiresEffortNone = carriesDecision(memberOperation, FORCED_TOOL_CHOICE_REQUIRES_EFFORT_NONE_DEGRADATION_ID);
  if (forcedChoiceRequiresEffortNone && forcedToolChoice(request) && request.reasoning?.effort !== 'none') {
    const decision = own.degradationDecisions.find((candidate) => candidate.degradationId === FORCED_TOOL_CHOICE_REQUIRES_EFFORT_NONE_DEGRADATION_ID && candidate.action === 'approximate');
    const reason = 'This model takes a required or named tool choice here only with reasoning effort none.';
    if (decision === undefined || request.fidelity !== 'best_effort') {
      // Best effort can state `none` only for an effort the caller left to
      // the provider: a Group default it must send is never changed.
      throw new CompiledFidelityRefusal([{
        code: decision?.resultContract.reportCode ?? 'provider.parameter.unsupported', path: CANONICAL_PARAMETER_PATHS['reasoning.effort']!,
        feature: 'reasoning effort with forced tool choice', fidelity: 'unsupported', reason: `${reason} Best effort states it.`,
      }], decision === undefined || synthesized ? 'forced-tool-choice-requires-effort-none' : 'forced-tool-choice-requires-effort-none-or-best-effort');
    }
    effortPinned = {
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path: decision.when.canonicalPath,
      feature: 'reasoning effort with forced tool choice',
      action: 'approximate',
      source: request.reasoning?.effort == null ? 'provider_default' : String(request.reasoning.effort),
      target: 'none',
      reason,
    };
    request = { ...request, reasoning: { ...request.reasoning, effort: 'none' } };
  }
  // Such a member never receives a seed: best effort omits it where approved for this caller.
  let seedOmitted: FidelityDegradation | undefined;
  if (request.seed != null && memberOperation.fidelityAdmission.degradationDecisions.some(seedDecision)) {
    const decision = own.degradationDecisions.find(seedDecision);
    const reason = 'This model takes no seed here, so it is left out and sampling is not repeatable.';
    if (decision === undefined || request.fidelity !== 'best_effort') {
      throw new FidelityError([{
        code: 'provider.parameter.unsupported', path: '$.seed',
        feature: 'seed', fidelity: 'unsupported', reason: `${reason} Best effort sends the request without it.`,
      }], 'request');
    }
    seedOmitted = {
      code: decision.resultContract.reportCode as FidelityDegradation['code'],
      path: decision.when.canonicalPath,
      feature: 'seed',
      action: 'omit',
      source: 'seed',
      target: 'provider_default',
      reason,
    };
  }
  // A member that takes named levels but no budget, with the budget each level
  // stands for, serves a budget at best effort as the nearest level. Without
  // that permission the budget is admitted, dropped or refused below.
  let budgetLeveled: RequestBehaviorAdmission['budgetLeveled'];
  const budget = request.reasoning?.budgetTokens;
  const budgetDecision = own.degradationDecisions.find((candidate) => candidate.degradationId === THINKING_BUDGET_AS_LEVEL_DEGRADATION_ID && candidate.action === 'approximate');
  if (
    memberOperation.thinkingBudgetLevels !== undefined && typeof budget === 'number' && request.reasoning?.effort == null
    && budgetDecision !== undefined && request.fidelity === 'best_effort' && !bindsThinkingBudget(effectiveBindings)
  ) {
    const effort = nearestThinkingLevel(memberOperation.thinkingBudgetLevels, budget);
    budgetLeveled = { effort, loss: {
      code: budgetDecision.resultContract.reportCode as FidelityDegradation['code'],
      path: budgetDecision.when.canonicalPath,
      feature: 'thinking budget as level',
      action: 'approximate',
      source: String(budget),
      target: effort,
      reason: 'This model takes named thinking levels here but no token budget, so the budget is sent as the level it is nearest.',
    } };
    request = withBudgetAsLevel(request, effort);
  }
  const bindings = [...new Map(effectiveBindings.map((binding) => [binding.behaviorContractId, binding])).values()];
  const nativeResponses = sameProtocolTarget(group, slice) && slice.providerDialectId === 'openai.responses';
  for (const [capabilityId, requested] of Object.entries(CANONICAL_REQUEST_CAPABILITIES)) {
    // Cache markers are shared canonical retention data. Only an immutable
    // public Responses Group interprets their presence as the compiled
    // Responses capability; Anthropic-native and cross-dialect paths retain
    // their existing target-codec classification.
    if (capabilityId === 'conversation.explicit-cache-breakpoints' && group.group.clientDialectId !== 'openai.responses') continue;
    const chatContinuation = capabilityId === 'continuation.provider-state'
      && slice.providerDialectId === 'openai.chat-completions';
    const chatStatePath = chatContinuation ? chatProviderContinuationStatePath(request) : undefined;
    if (chatContinuation && chatStatePath === undefined) continue;
    // This native-only feature verifies the original envelope fingerprint;
    // synthesized canonical effort does not change its presence or authority.
    const capabilityRequest = capabilityId === 'reasoning.per-message-effort' ? incoming : request;
    if (!requested(capabilityRequest, slice.providerDialectId)) continue;
    if (capabilityId === 'tools.web-search' && admitsTranslatedSearch(group, slice, incoming, own)) continue;
    // Only a caller-selected Messages search can keep its native named
    // choice. This never grants any other hosted tool a forced selection.
    if (capabilityId === 'tools.hosted-tool-choice' && namedSearch(incoming)
      && admitsTranslatedSearch(group, slice, incoming, own)
      && incoming.tools?.every((tool) => tool.type === 'web_search' || declaredToolFamily(tool.type)?.executor !== 'provider')
      && deploymentMessagesWire(member.binding.deployment).toolChoice !== 'ignored') continue;
    const { selected, refusedSearchPath } = requestBindings(capabilityId, capabilityRequest, nativeResponses, bindings, approved.behaviorContracts);
    if (refusedSearchPath !== undefined) {
      throw new CompiledGroupError('The selected member admits only automatic cached web search', {
        kind: 'UnsupportedRequest', publicReason: 'cached-web-search-only', publicValues: [refusedSearchPath],
      });
    }
    const requestedParameters = [...requestedBehaviorParameters(request, capabilityId)].map(([parameterId]) => parameterId);
    // Messages has a separate thinking switch. It does not exercise a
    // named output effort or a manual budget. Keep any other controls bound.
    const nativeOff = capabilityId === 'reasoning.control' && selected.length > 0
      && request.reasoning?.effort === 'none' && memberOperation.providerDialectId === 'anthropic.messages'
      && deploymentMessagesWire(member.binding.deployment).disabledThinking === 'accepted';
    if (nativeOff && requestedParameters.length === 1 && requestedParameters[0] === 'reasoning.effort') continue;
    const droppable = (parameterId: string): boolean => (
      !(parameterId === 'reasoning.effort' && request.reasoning?.effort === 'none')
      && request.fidelity === 'best_effort' && parameterDecision(slice, parameterId, 'drop', own) !== undefined
    );
    if (selected.length === 0) {
      if (requestedParameters.length === 0 || !requestedParameters.every(droppable)) {
        if (chatStatePath !== undefined) throw new FidelityError([{
          path: chatStatePath, feature: 'encrypted reasoning history', fidelity: 'unsupported',
          reason: 'This route cannot replay encrypted reasoning history.',
        }], 'request');
        const refusal = requested.refusal?.(group, slice, request);
        if (refusal !== undefined) throw refusal;
        const message = `Group ${group.group.groupId} does not admit requested behavior ${capabilityId}`;
        if (requestedParameters.includes('reasoning.effort') && !droppable('reasoning.effort')) {
          throw unsupportedRequestError(request.reasoning?.effort === 'none' ? `${message} ($.reasoning.effort cannot be disabled)` : message, 'reasoning-effort-unadmitted');
        }
        const control = requestedParameters.find((parameterId) => !droppable(parameterId) && CANONICAL_PARAMETER_PATHS[parameterId] !== undefined);
        if (control !== undefined) throw unadmittedReasoningControl(message, control);
        const hosted = capabilityId === 'tools.hosted-tool-choice' ? hostedToolWithForcedChoice(request) : -1;
        if (hosted >= 0) throw unsupportedToolError(message, 'hosted-tool-choice-auto-only', hosted, request.tools![hosted]!);
        const nesting = capabilityId === 'tools.namespaced-custom-roundtrip' ? namespaceNestingCustomTool(request) : undefined;
        if (nesting !== undefined) throw unsupportedDeclarationError(message, 'unadmitted-nested-tool', nesting);
        const family = TOOL_FAMILIES.find((entry) => entry.capabilityId === capabilityId && entry.bindingControls.includes('declaration'));
        if (family !== undefined) {
          const familyType = (type: string) => family.callItemTypes.includes(type) || family.outputItemTypes.includes(type);
          const input: readonly unknown[] = Array.isArray(request.input) ? request.input : [];
          const replay = family.bindingControls.includes('input') ? input.findIndex((item) => nativeInputTypes(item).some(familyType)) : -1;
          if (replay >= 0) throw unsupportedToolControl(message, `$.input[${replay}]`, nativeInputTypes(input[replay]).find(familyType)!);
          const declaration = toolDeclarations(request).find(({ tool }) => family.declarationTypes.includes(tool.type));
          if (declaration !== undefined) throw unsupportedDeclarationError(message, 'unadmitted-tool', declaration);
          const choice = request.toolChoice;
          if (choice !== undefined && choice !== null && typeof choice === 'object') {
            const targets = choice.type === 'allowed_tools' ? choice.tools : [choice];
            const target = targets.findIndex((entry) => family.toolChoiceTargets.includes(entry.type));
            if (target >= 0) {
              const path = choice.type === 'allowed_tools' ? `$.tool_choice.tools[${target}]` : '$.tool_choice';
              throw unsupportedToolControl(message, path, targets[target]!.type);
            }
          }
        }
        // A declared custom tool is what asks for custom round trips, so the
        // refusal names it; history or a tool choice alone stays unnamed.
        const custom = capabilityId === 'tools.custom-roundtrip' ? toolDeclarations(request).find(({ tool }) => tool.type === 'custom') : undefined;
        if (custom !== undefined) throw unsupportedDeclarationError(message, 'unadmitted-tool', custom);
        throw new CompiledGroupError(message, { kind: 'UnsupportedRequest', publicReason: 'capability-unadmitted', publicValues: [capabilityId] });
      }
      dropped.push(...requestedParameters);
      continue;
    }
    const admittedParameterIds = new Set(selected.flatMap((binding) => binding.parameterBindings.map((parameter) => parameter.parameterId)));
    const effortValues = (): readonly string[] => {
      const values = [...new Set(selected.flatMap((binding) => binding.parameterBindings
        .filter((parameter) => parameter.parameterId === 'reasoning.effort')
        .flatMap((parameter) => {
          const domain = approved.parameterDomains.get(parameter.parameterDomainId)?.domain;
          return domain?.kind === 'enum' ? domain.values.map(String) : [];
        })))].filter((value) => selected.every((binding) => binding.parameterBindings
          .filter((parameter) => parameter.parameterId === 'reasoning.effort')
          .every((parameter) => inParameterDomain(value, approved.parameterDomains.get(parameter.parameterDomainId)?.domain ?? { kind: 'enum', values: [] }))));
      return clientEffortValues(values, group.group.clientDialectId, providerHosted);
    };
    // A standalone switch grants no positive effort levels. Preserve a
    // reviewed unbound-effort drop for those levels only.
    const switchOnly = request.reasoning?.effort != null && request.reasoning.effort !== 'none'
      && (memberOperation.providerDialectId === 'anthropic.messages'
        ? deploymentMessagesWire(member.binding.deployment).disabledThinking === 'accepted'
        : memberOperation.effectiveBehaviorBindings.some(({ behaviorContractId: id }) =>
          id === 'behavior.chat.disable-thinking-switch.v1' || id === 'behavior.chat.reasoning-off-by-default.v1'))
      && effortValues().every((value) => value === 'none');
    const capabilityDropped: string[] = [];
    for (const parameterId of requestedParameters) {
      if (nativeOff && parameterId === 'reasoning.effort') continue;
      const offSwitch = parameterId === 'reasoning.effort' && request.reasoning?.effort === 'none';
      // Native Messages fallback analysis checks each wire separately and
      // identifies the failing target. Translated requests lack that envelope.
      const refusedSwitch = offSwitch && memberOperation.providerDialectId === 'anthropic.messages' && !sameProtocolTarget(group, slice);
      if (admittedParameterIds.has(parameterId) && !refusedSwitch
        && !(switchOnly && parameterId === 'reasoning.effort' && droppable(parameterId))) continue;
      if (!droppable(parameterId)) {
        if (offSwitch) {
          // The model cannot turn thinking off, so the caller is told which
          // efforts it does take.
          throw new CompiledGroupError(`Group ${group.group.groupId} rejects behavior parameter ${parameterId}`, {
            kind: 'UnsupportedRequest',
            publicReason: 'reasoning-effort-value-unadmitted',
            publicValues: effortValues(),
          });
        }
        // Codex asks for a summary on every model it has no metadata for, so
        // a Responses caller is told which control to stop sending.
        const message = `Group ${group.group.groupId} does not admit behavior parameter ${parameterId}`;
        if (parameterId === 'reasoning.summary' && group.group.clientDialectId === 'openai.responses') {
          throw unsupportedRequestError(message, 'reasoning-summary-unadmitted');
        }
        throw unadmittedReasoningControl(message, parameterId);
      }
      capabilityDropped.push(parameterId);
    }
    dropped.push(...capabilityDropped);
    // Every control the caller sent here is dropped, so this Group is not
    // exercising the behavior and its required parameters do not apply.
    if (requestedParameters.length > 0 && capabilityDropped.length === requestedParameters.length) continue;
    const stated = requestedParameters.filter((parameterId) => !capabilityDropped.includes(parameterId) && !(nativeOff && parameterId === 'reasoning.effort'));
    // A request exercises a binding by stating one of its parameters. Once it
    // exercises some, the bindings it leaves untouched are alternatives it did
    // not choose, so their required parameters do not apply. A request that
    // exercises none is still held to every binding.
    // Do not collapse same-label contracts: every exact exercised trusted
    // identity gets its own required-parameter/domain admission.
    for (const binding of exercisedBehaviorBindings(selected, stated)) {
      const definition = approved.behaviorContracts.get(binding.behaviorContractId);
      if (definition === undefined) throw new CompiledGroupError(`Group ${group.group.groupId} selects an unknown behavior contract`);
      const required = new Map(definition.parameterRequirements.map((parameter) => [parameter.parameterId, parameter.required]));
      for (const parameter of binding.parameterBindings) {
        const domain = approved.parameterDomains.get(parameter.parameterDomainId);
        if (domain === undefined || domain.parameterId !== parameter.parameterId) {
          throw new CompiledGroupError(`Group ${group.group.groupId} has an unknown behavior parameter domain`);
        }
        if (!Object.hasOwn(CANONICAL_PARAMETER_EXTRACTORS, parameter.parameterId)) continue;
        if (capabilityDropped.includes(parameter.parameterId) || (nativeOff && parameter.parameterId === 'reasoning.effort')) continue;
        const value = requestedParameter(request, parameter.parameterId);
        if (value === undefined || value === null) {
          if (required.get(parameter.parameterId) === true) {
            throw requestError(`Group ${group.group.groupId} requires behavior parameter ${parameter.parameterId}`);
          }
          continue;
        }
        if (parameter.parameterId === 'reasoning.effort' && forwardsIgnoredEffort(slice, member, request, value)) continue;
        if (!inParameterDomain(value, domain.domain)) {
          const message = `Group ${group.group.groupId} rejects behavior parameter ${parameter.parameterId}`;
          // A Responses caller asking for a summary style the Group doesn't
          // take is told which one it does.
          if (
            parameter.parameterId === 'reasoning.summary'
            && group.group.clientDialectId === 'openai.responses'
            && domain.domain.kind === 'enum'
          ) {
            throw new CompiledGroupError(message, {
              kind: 'UnsupportedRequest',
              publicReason: 'reasoning-summary-value-unadmitted',
              publicValues: domain.domain.values.map(String),
            });
          }
          if (parameter.parameterId === 'reasoning.effort' && domain.domain.kind === 'enum') {
            throw new CompiledGroupError(message, {
              kind: 'UnsupportedRequest',
              publicReason: 'reasoning-effort-value-unadmitted',
              publicValues: effortValues(),
            });
          }
          throw unsupportedRequestError(message);
        }
      }
    }
    // A reviewed approximation at an admitted control's path means the target
    // serves it only approximately, for example a named effort on a model that
    // takes only a manual thinking budget. Stating it is the degradation.
    for (const parameterId of stated) {
      // The pins above own this path's approximation on such a member.
      if (parameterId === 'reasoning.effort' && (toolsRequireEffortNone || forcedChoiceRequiresEffortNone)) continue;
      const decision = parameterDecision(slice, parameterId, 'approximate', own);
      if (decision === undefined) continue;
      approximated.push({
        code: decision.resultContract.reportCode as FidelityDegradation['code'],
        path: decision.when.canonicalPath,
        feature: `reasoning control ${parameterId}`,
        action: 'approximate',
        source: parameterId,
        reason: 'This Group serves the control only approximately on its target.',
      });
    }
  }
  if (synthesized && (effortPinned !== undefined || dropped.includes('reasoning.effort') || approximated.some((loss) => loss.path === CANONICAL_PARAMETER_PATHS['reasoning.effort']))) {
    // A pin names what the caller can send instead of the Group's default.
    const pinReason: CompiledGroupPublicReason | undefined = effortPinned?.feature === 'reasoning effort with forced tool choice' ? 'forced-tool-choice-requires-effort-none'
      : effortPinned !== undefined && group.group.clientDialectId === 'openai.chat-completions' ? 'chat-tools-require-effort-none' : undefined;
    throw unsupportedRequestError(pinReason === 'forced-tool-choice-requires-effort-none'
      ? 'a required or named tool_choice on this model needs reasoning effort "none"; send "none", or send tool_choice "auto"'
      : 'The selected member cannot preserve the exact Group default reasoning effort', pinReason);
  }
  if (approximated.length > 0 && request.fidelity !== 'best_effort') {
    const issues = approximated.map(({ code, path, feature, reason }) => ({ code, path, feature, reason, fidelity: 'unsupported' as const }));
    // An effort the Group serves only approximately is the refusal a strict
    // caller most often meets, so it says how to get the request served.
    if (approximated.some((issue) => issue.path === CANONICAL_PARAMETER_PATHS['reasoning.effort'])) {
      throw new CompiledFidelityRefusal(issues, 'reasoning-effort-requires-best-effort');
    }
    throw new FidelityError(issues, 'request');
  }
  return {
    dropped, approximated,
    ...(strictOutput === undefined ? {} : { strictOutput }),
    ...(effortPinned === undefined ? {} : { effortPinned }),
    ...(budgetLeveled === undefined ? {} : { budgetLeveled }),
    ...(seedOmitted === undefined ? {} : { seedOmitted }),
  };
}

/**
 * The fidelity policy a Group serves a request under. `best_effort` unlocks
 * only the Group's reviewed degradations, so a Group that admits none serves
 * it exactly as strict.
 */
export function admittedFidelityPolicy(group: CompiledPublicGroup, requested: FidelityPolicy | undefined): FidelityPolicy {
  const { operations } = group.group;
  return sliceFidelityPolicy(group, operations.find((slice) => slice.fidelityAdmission.requestModes.includes(requested ?? 'best_effort')) ?? operations[0]!, requested);
}

function sliceFidelityPolicy(group: CompiledPublicGroup, slice: CompiledGroupOperation, requested: FidelityPolicy | undefined): FidelityPolicy {
  const admission = slice.fidelityAdmission;
  const policy = requested ?? 'best_effort';
  if (admission.requestModes.includes(policy)) return policy;
  if (policy === 'best_effort' && admission.requestModes.includes('strict')) return 'strict';
  throw unsupportedRequestError(`Group ${group.group.groupId} rejects fidelity policy ${policy}`);
}

export function assertedRequest(group: CompiledPublicGroup, slice: CompiledGroupOperation, request: CanonicalResponseRequest): CanonicalResponseRequest {
  // The public alias comes solely from the resolved Group. Core replaces it
  // with the admitted upstream model for the singleton native route.
  return { ...request, model: group.group.publicModelId, fidelity: sliceFidelityPolicy(group, slice, request.fidelity) };
}
