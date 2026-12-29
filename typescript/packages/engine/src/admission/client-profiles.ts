import { mixesContinuationDomains } from '@tokedex/provider-configuration/vertex-hosts';
import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import type { CompiledDeployment, CompiledDeploymentGroup, CompiledGroupOperation, BehaviorContractBinding, BehaviorContractDefinition, ParameterDomainDefinition, ProjectionContract } from '@tokedex/provider-configuration';
import { offeredRankingEfforts, rankingsFromTable, rankEffortTable, type EffortBasis, type EffortRanking, type EffortRankings, type StrategyTreeEvaluation, type StrategyTreeMember } from '@tokedex/provider-configuration/strategy';
import { assertClassifiedChatControlBindings, isParameterDomainSubset } from '@tokedex/provider-configuration/behavior-coverage';
import { CHAT_CONTROL_REQUIREMENTS, pairedBehaviorBindings } from '../contracts/request-behavior.js';
import { REASONING_EFFORTS, type ReasoningEffort } from '@tokedex/core';
import { compiledNativeDefaultReasoningEffort } from '@tokedex/codecs/anthropic';
import { nativeRequestPreservationCapability, type CanonicalResponseRequest, type FidelityIssue, type FidelityPolicy, type ModelStreamEvent } from '@tokedex/core/ir';
import { approvedProviderHosted, type CompiledAdapterBinding } from '../bindings/compiled-bindings.js';
import { admitProviderManagedFallback } from '../contracts/provider-managed-fallback-authority.js';
import { deploymentMessagesWire } from '../bindings/messages-wire.js';
import { CompiledGroupError, unsupportedRequestError } from '../groups/compiled-group-errors.js';
import type { TrustedProjectionImplementation, TrustedStreamProjection } from '../host/engine-ports.js';
import { type CompiledGroupMember, type ApprovedCompiledGroup, APPROVED_GROUPS, type ApprovedModelGroup, FOREIGN_MEMBERS, deepFreeze, sameJson, CompiledPublicGroup, type CompiledPublicModelGroup } from '../groups/approved-groups.js';
import type { CompiledClientProfile, CompiledGroupInventory, CompiledGroupRoute, CompiledModelGroupRoute, CompiledDeploymentProfile } from '../host/inventory-types.js';
import { captureMethod } from '../groups/capture-method.js';
import type { FidelityAdmission } from './fidelity-decisions.js';
import { EFFORT_SELECTED_BY_ROUTER, EFFORT_NOT_SET_BY_ROUTER, REASONING_CONTROL_ORIGIN, carryRequestAdmission } from './request-admission-marks.js';
import { sameProtocolTarget, hasReasoningControl } from './request-state.js';
import { toolProjectionDecision } from './tool-projection.js';
import { clientEffortValues, memberFidelityAdmission } from './behaviour-admission.js';
import { groupContinuationDomain } from './replay-state.js';

/** The token count at which a client should compact: 55 percent of the context window, rounded down. */
export function autoCompactTokenLimit(contextWindowTokens: number): number {
  return Math.floor(contextWindowTokens * 55 / 100);
}

/** Project reviewed model/dialect entries onto the two public discovery views. */
export function compiledDiscoveryRows<E extends Pick<CompiledGroupInventory, 'publicModelId' | 'clientDialectId' | 'available' | 'contextWindowTokens' | 'readyProviderIds'>, B>(
  entries: readonly E[], batchCapabilities: (entry: E) => readonly B[],
) {
  const rows = entries.map((entry) => {
    const window = entry.contextWindowTokens;
    const native_batch = batchCapabilities(entry);
    return {
      data: {
        id: entry.publicModelId, object: 'model' as const, created: 0, owned_by: 'tokedex', client_dialect_id: entry.clientDialectId,
        native_batch, ...(window === undefined ? {} : { context_window: window, max_input_tokens: window }),
        ...(entry.readyProviderIds === undefined ? {} : { provider_ids: entry.readyProviderIds }),
      },
      profile: {
        slug: entry.publicModelId, display_name: entry.publicModelId, description: 'Tokedex compiled model',
        supported_in_api: true, visibility: 'list', client_dialect_id: entry.clientDialectId, available: entry.available,
        native_batch, ...(window === undefined ? {} : { context_window: window, max_context_window: window, auto_compact_token_limit: autoCompactTokenLimit(window) }),
      },
    };
  });
  return { object: 'list' as const, data: rows.map((row) => row.data), models: rows.map((row) => row.profile) };
}

// Reasoning efforts from least to most, so every SDK lists a provider's the same way.
const EFFORT_ORDER: readonly string[] = REASONING_EFFORTS;

function effortOrder(left: string, right: string): number {
  const rank = (effort: string): number => { const index = EFFORT_ORDER.indexOf(effort); return index === -1 ? EFFORT_ORDER.length : index; };
  return rank(left) - rank(right) || (left < right ? -1 : left > right ? 1 : 0);
}

/** How a model picks among its providers, as a model's details state it. */
export interface CompiledModelRouting {
  readonly strategy: string;
  /** Whether the catalogue or the operator chose the strategy. */
  readonly setBy: 'catalogue' | 'operator';
  /** The providers in member order, for an ordered strategy. */
  readonly order?: readonly string[];
}

/** One provider behind a model, as `GET /v1/models/{id}` lists it. */
export interface CompiledModelProvider {
  readonly id: string;
  readonly client_dialect_ids: readonly string[];
  readonly upstream_model_id: string;
  readonly context_window?: number;
  readonly max_output_tokens?: number;
  readonly reasoning_efforts: readonly string[];
  readonly native_batch: boolean;
  readonly price?: Readonly<Record<string, unknown>>;
}

/**
 * How a Group picks a provider, for a model's details. The catalogue authors
 * In order (`routing.ordered.v1`) for its multi-member Groups, and an
 * operator's provider order compiles to it too, so the strategy alone never
 * says who chose it: `setBy` is `operator` only when the host holds an
 * operator routing edit for the Group. An ordered Group lists its providers
 * in member order among those ready for the caller, whoever set it.
 */
export function compiledModelRouting(
  routingStrategyId: string,
  deploymentIds: readonly string[],
  profiles: readonly CompiledDeploymentProfile[],
  setBy: CompiledModelRouting['setBy'] = 'catalogue',
): CompiledModelRouting {
  if (routingStrategyId !== 'routing.ordered.v1') return Object.freeze({ strategy: routingStrategyId, setBy });
  const providers = new Map(profiles.filter((profile) => profile.ready).map((profile) => [profile.deploymentId, profile.providerId]));
  const order = [...new Set(deploymentIds.flatMap((deploymentId) => providers.get(deploymentId) ?? []))];
  return Object.freeze({ strategy: routingStrategyId, setBy, order: Object.freeze(order) });
}

/**
 * The providers a caller can be routed to for a model, across its APIs, each
 * with the catalogue facts it is listed by, and how the model picks among
 * them. `profiles` come from `deploymentProfiles` under the caller's scope;
 * `price` names a deployment's price when the host knows one.
 */
export function compiledModelDetail(
  publicModelId: string,
  profiles: readonly CompiledDeploymentProfile[],
  routing: CompiledModelRouting | undefined,
  price?: (profile: CompiledDeploymentProfile) => Readonly<Record<string, unknown>> | undefined,
): { readonly routing?: { readonly strategy: string; readonly set_by: 'catalogue' | 'operator'; readonly order?: readonly string[] }; readonly providers: readonly CompiledModelProvider[] } {
  const byProvider = new Map<string, CompiledDeploymentProfile[]>();
  for (const profile of profiles) {
    if (!profile.ready || !profile.groups.some((group) => group.publicModelId === publicModelId)) continue;
    byProvider.set(profile.providerId, [...(byProvider.get(profile.providerId) ?? []), profile]);
  }
  const providers = [...byProvider.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([id, served]) => {
    const first = served[0]!;
    const window = largestKnown(served.map((profile) => profile.contextWindowTokens));
    const output = largestKnown(served.map((profile) => profile.maxOutputTokens));
    const priced = price?.(first);
    return Object.freeze({
      id,
      client_dialect_ids: Object.freeze([...new Set(served.flatMap((profile) => profile.groups
        .filter((group) => group.publicModelId === publicModelId).map((group) => group.clientDialectId)))].sort()),
      upstream_model_id: first.upstreamModelId,
      ...(window === undefined ? {} : { context_window: window }),
      ...(output === undefined ? {} : { max_output_tokens: output }),
      reasoning_efforts: Object.freeze([...new Set(served.flatMap((profile) => profile.reasoningEfforts))].sort(effortOrder)),
      native_batch: served.some((profile) => profile.nativeBatch),
      ...(priced === undefined ? {} : { price: priced }),
    });
  });
  return Object.freeze({
    ...(routing === undefined ? {} : { routing: Object.freeze({ strategy: routing.strategy, set_by: routing.setBy, ...(routing.order === undefined ? {} : { order: routing.order }) }) }),
    providers: Object.freeze(providers),
  });
}

/** A Gemini API `Model`, as Google's `models.list` and `models.get` return it. */
export interface CompiledGoogleModel {
  readonly name: string;
  readonly baseModelId: string;
  readonly displayName: string;
  readonly description: string;
  readonly inputTokenLimit?: number;
  readonly outputTokenLimit?: number;
  readonly supportedGenerationMethods: readonly string[];
}

/**
 * Project model entries onto Gemini API `Model`s. `servedRoutes` names the
 * Google URL routes (`/models/{model}:{method}`) a host serves for an entry,
 * whose verbs are its generation methods; an entry served by none is left
 * out. Limits come only from the catalogue: the context window as the input
 * limit, as `compiledDiscoveryRows` reports it, and the members' largest
 * output maximum, each omitted when unknown. `thinking` is left out: the
 * client profile lists the reasoning values a request may set, which does not
 * say whether the model thinks.
 */
export function compiledGoogleModels<E extends Pick<CompiledGroupInventory, 'publicModelId' | 'contextWindowTokens' | 'clientProfile'>>(
  entries: readonly E[], servedRoutes: (entry: E) => readonly { readonly route: { readonly suffix: string } }[],
  description = 'Tokedex compiled model',
): readonly CompiledGoogleModel[] {
  return entries.flatMap((entry) => {
    const methods = [...new Set(servedRoutes(entry).flatMap(({ route }) => route.suffix.startsWith(':') ? [route.suffix.slice(1)] : []))];
    if (methods.length === 0) return [];
    const input = entry.contextWindowTokens;
    const output = entry.clientProfile?.maxOutputTokens;
    return [{
      name: `models/${entry.publicModelId}`, baseModelId: entry.publicModelId,
      displayName: entry.publicModelId, description,
      ...(input === undefined ? {} : { inputTokenLimit: input }),
      ...(output === undefined ? {} : { outputTokenLimit: output }),
      supportedGenerationMethods: methods,
    }];
  });
}

/** Some ranking holds a member at a score. */
export function hasQualifyingMember(approved: ApprovedModelGroup): boolean {
  return approved.efforts === undefined ? approved.selection.ranked.length > 0 : approved.efforts.scored.length > 0;
}

export interface RequestRanking {
  readonly selection: StrategyTreeEvaluation<StrategyTreeMember>;
  /** The effort its ranking chose for a candidate, which its request must carry. */
  readonly sends?: ReadonlyMap<string, ReasoningEffort>;
  /** Candidates ranked at a score whose effort the router did not set. */
  readonly notes?: ReadonlySet<string>;
}

function fromRanking(ranking: EffortRanking<StrategyTreeMember>): RequestRanking {
  return { selection: ranking.selection, sends: new Map(ranking.sends.map((entry) => [entry.modelId, entry.effort])), notes: new Set(ranking.notes) };
}

/**
 * The ranking a request uses. An AA effort selects its own ranking, `none`
 * the scores measured with reasoning off, and any other effort only the
 * members that do not rank by effort. Without an effort each model ranks at
 * its best accepted effort, which is sent, unless the request runs at the
 * provider's default effort: when it carries another reasoning control, or
 * when a candidate replays a native request unchanged. The codec that
 * preserved such a request states that default.
 *
 * `budgetDropped` names the candidates whose best-effort preparation drops
 * the request's manual thinking budget. The budget does not reach them, so
 * unless they replay the native request they rank at their best accepted
 * effort, as without an effort; the request's other controls still go
 * through admission.
 *
 * `effortDropped`, present only when no member ranked in a stated effort's
 * slot can serve it, names the candidates whose best-effort preparation drops
 * that effort. They rank at their best accepted effort, as without one.
 */
export function requestRanking(handle: CompiledPublicModelGroup, approved: ApprovedModelGroup, request: CanonicalResponseRequest, pinned: string | undefined, budgetDropped: ReadonlySet<string>, effortDropped: ReadonlySet<string> | undefined): RequestRanking {
  const efforts = approved.efforts;
  if (efforts === undefined) return { selection: approved.selection };
  const requested = request.reasoning?.effort;
  let ranking: EffortRanking<StrategyTreeMember>;
  if (requested != null) {
    const slot = statedEffortSlot(efforts, requested);
    ranking = effortDropped === undefined || effortDropped.size === 0 ? slot.ranking
      : rankEffortTable(approved.tree, approved.modelGroup.models, efforts.table, (modelId) => effortDropped.has(modelId) ? { kind: 'best' } : slot.basis, approved.selection.explanation.strategy);
  } else {
    const nativeDefault = compiledNativeDefaultReasoningEffort(request);
    const replays = (modelId: string) => nativeDefault !== undefined
      && approved.candidates.some((candidate) => candidate.group.canonicalModelId === modelId && candidate.group.operations.some((slice) => sameProtocolTarget(candidate, slice)));
    const basis = (modelId: string): EffortBasis => budgetDropped.has(modelId) && !replays(modelId) ? { kind: 'best' }
      : hasReasoningControl(request) ? { kind: 'default', effort: replays(modelId) ? nativeDefault : undefined }
      : replays(modelId) ? { kind: 'default', effort: nativeDefault } : { kind: 'best' };
    ranking = !hasReasoningControl(request) && !approved.modelGroup.models.some((member) => replays(member.modelId)) ? efforts.best
      : rankEffortTable(approved.tree, approved.modelGroup.models, efforts.table, basis, approved.selection.explanation.strategy);
  }
  // The group exists, so a slot no member qualifies for is the request's to
  // change; a continuation stays on its pinned candidate instead, unless the
  // request requires an off score or the strategy filters out the pinned model.
  // With no effort offered there is no list to name.
  const filtered = approved.tree.strategy.pipeline.some((step) => 'filter' in step);
  if (pinned === undefined ? ranking.selection.ranked.length === 0
    : (filtered || requested === 'none') && !ranking.selection.ranked.some((member) => member.modelId === pinned)) {
    throw effortSlotRefusal(handle, efforts, request, pinned === undefined ? undefined : `the continued member ${pinned} fails the strategy filter there`);
  }
  return fromRanking(ranking);
}

/** The ranking a stated effort selects, and the basis each effort-aware member ranks on in it. */
export function statedEffortSlot(efforts: EffortRankings<StrategyTreeMember>, requested: NonNullable<NonNullable<CanonicalResponseRequest['reasoning']>['effort']>): { readonly ranking: EffortRanking<StrategyTreeMember>; readonly basis: EffortBasis } {
  if (requested === 'none') return { ranking: efforts.disabled, basis: { kind: 'disabled' } };
  const labelled = efforts.byEffort.find((entry) => entry.effort === requested);
  return labelled === undefined ? { ranking: efforts.other, basis: { kind: 'effort' } } : { ranking: labelled.ranking, basis: { kind: 'effort', effort: labelled.effort } };
}

/** The request's reasoning slot has no member that can serve it; the caller is told the efforts the group offers. */
export function effortSlotRefusal(handle: CompiledPublicModelGroup, efforts: EffortRankings<StrategyTreeMember>, request: CanonicalResponseRequest, why?: string): CompiledGroupError {
  return new CompiledGroupError(`ModelGroup ${handle.modelGroupId} ranks no member for the request's reasoning${why === undefined ? '' : `: ${why}`}`, {
    kind: 'UnsupportedRequest', publicReason: 'reasoning-effort-value-unadmitted',
    ...(efforts.offered.length === 0 ? {} : { publicValues: efforts.offered }), publicFieldOmitted: request.reasoning?.effort == null,
  });
}

/** A member refused only for the reasoning effort or its off switch, which define the request's slot. */
export function effortSlotAdmissionRefusal(error: unknown): boolean {
  return error instanceof CompiledGroupError
    && (error.publicReason === 'reasoning-effort-unadmitted' || error.publicReason === 'reasoning-effort-value-unadmitted');
}

/**
 * The candidate's projected request carrying the effort its ranking chose,
 * which member admission may refuse but never drop. A request still replayed
 * from its native body cannot carry a changed effort, so it is refused. A
 * candidate ranked at a score whose effort the router did not set is marked
 * for the informational disclosure.
 */
export function withRankedEffort(request: CanonicalResponseRequest, ranking: RequestRanking, modelId: string): CanonicalResponseRequest {
  const effort = ranking.sends?.get(modelId);
  if (effort === undefined) {
    if (ranking.notes?.has(modelId) !== true) return request;
    const noted = carryRequestAdmission(request, { ...request });
    EFFORT_NOT_SET_BY_ROUTER.add(noted);
    return noted;
  }
  if (nativeRequestPreservationCapability(request) !== undefined) throw unsupportedRequestError('the ranked reasoning effort cannot preserve the native request');
  const prepared = carryRequestAdmission(request, { ...request, reasoning: { ...request.reasoning, effort } });
  REASONING_CONTROL_ORIGIN.set(prepared, 'group-default');
  EFFORT_SELECTED_BY_ROUTER.set(prepared, effort);
  return prepared;
}

/** Informational, never a degradation, like the note below: a strict request is served with it. */
export function effortSelectedByRouterIssue(effort: ReasoningEffort): FidelityIssue {
  return {
    code: 'router.reasoning_effort.selected',
    path: '$.reasoning.effort',
    feature: 'reasoning effort',
    fidelity: 'native',
    reason: `effort selected by router: the ModelGroup sent ${effort}, the effort this model ranked at, in place of the request's effort or its absence`,
  };
}

/** Informational, never a degradation: it lowers no fidelity, so a strict request is not refused for it. */
export const EFFORT_NOT_SET_BY_ROUTER_ISSUE: FidelityIssue = Object.freeze({
  code: 'router.reasoning_effort.not_set',
  path: '$.reasoning.effort',
  feature: 'reasoning effort',
  fidelity: 'native',
  reason: 'effort not set by router: the ModelGroup ranked this model at a score measured without the effort it runs at being set by the router',
});

export function groupContextWindowTokens(group: CompiledPublicGroup): number | undefined {
  const windows = (APPROVED_GROUPS.get(group)?.members ?? []).map((member) => member.binding.deployment.limits.contextWindowTokens);
  return largestKnown(windows);
}

function sharedValues<Value>(sets: readonly (readonly Value[])[]): readonly Value[] {
  return Object.freeze([...new Set(sets[0] ?? [])].filter((value) => sets.every((values) => values.includes(value))));
}

function smallestKnown(values: readonly (number | undefined)[]): number | undefined {
  return values.length === 0 || values.some((value) => value === undefined) ? undefined : Math.min(...values as number[]);
}

/** The reasoning efforts one deployment's bound operation admits within its Group's own operation. */
export function deploymentEfforts(approved: ApprovedCompiledGroup, slice: CompiledGroupOperation, deployment: CompiledDeployment, operation: CompiledDeployment['operations'][number] | undefined): readonly string[] {
  if (operation === undefined) return [];
  const values = (bindings: readonly BehaviorContractBinding[]): readonly string[] => sharedValues(bindings
    .flatMap((binding) => binding.parameterBindings)
    .filter((binding) => binding.parameterId === 'reasoning.effort')
    .map((binding) => {
      const domain = approved.parameterDomains.get(binding.parameterDomainId)?.domain;
      return domain?.kind === 'enum' ? domain.values.filter((value): value is string => typeof value === 'string') : [];
    }));
  const ceiling = slice.effectiveBehaviorBindings;
  const efforts = sharedValues([values(ceiling), values(operation.effectiveBehaviorBindings)]);
  if (operation.providerDialectId !== 'anthropic.messages') return efforts;
  const acceptsOff = deploymentMessagesWire(deployment).disabledThinking === 'accepted'
    && pairedBehaviorBindings(ceiling, operation.effectiveBehaviorBindings).some((binding) =>
      approved.behaviorContracts.get(binding.behaviorContractId)?.capabilityId === 'reasoning.control');
  return [...(acceptsOff ? ['none'] : []), ...efforts.filter((value) => value !== 'none')];
}

// A Group advertises what its most capable member serves: a request over a
// member's output maximum is not admitted to it, and one too long for its
// window runs only on members it fits. A member with no reviewed limit cannot
// be filtered, so the Group then advertises none.
function largestKnown(values: readonly (number | undefined)[]): number | undefined {
  return values.length === 0 || values.some((value) => value === undefined) ? undefined : Math.max(...values as number[]);
}

/** A handle's approval is set once and frozen, so its profile is computed once. */
const CLIENT_PROFILES = new WeakMap<CompiledPublicGroup, CompiledClientProfile>();

export function groupClientProfile(group: CompiledPublicGroup, readyMembers?: readonly CompiledGroupMember[]): CompiledClientProfile {
  const members = APPROVED_GROUPS.get(group)!.members;
  if (readyMembers?.length && readyMembers.length !== members.length) return computedGroupClientProfile(group, readyMembers);
  let profile = CLIENT_PROFILES.get(group);
  if (profile === undefined) CLIENT_PROFILES.set(group, profile = computedGroupClientProfile(group, members));
  if (readyMembers?.length !== 0 || (profile.toolNamespaceModes === undefined && profile.supportsScopedChatCaching === undefined)) return profile;
  const { toolNamespaceModes: _modes, supportsScopedChatCaching: _cacheKey, ...rest } = profile;
  return Object.freeze(rest);
}

function toolNamespaceProfile(modes: readonly FidelityPolicy[]): Pick<CompiledClientProfile, 'toolNamespaceModes'> {
  return modes.length === 0 ? {} : { toolNamespaceModes: Object.freeze(modes) };
}

function groupToolNamespaceModes(group: CompiledPublicGroup, operation: CompiledGroupOperation, members: readonly CompiledGroupMember[]): readonly FidelityPolicy[] {
  if (group.group.clientDialectId !== 'openai.responses') return [];
  const decision = toolProjectionDecision(operation, 'operational.tool-namespace');
  const native = sameProtocolTarget(group, operation) && decision === undefined;
  if (!native && decision === undefined) return [];
  const capabilityId = native ? 'tools.namespace' : 'tools.function-roundtrip';
  const { behaviorContracts } = APPROVED_GROUPS.get(group)!;
  const contractIds = new Set(operation.effectiveBehaviorBindings.filter(({ behaviorContractId }) => (
    behaviorContracts.get(behaviorContractId)?.capabilityId === capabilityId
  )).map(({ behaviorContractId }) => behaviorContractId));
  if (contractIds.size === 0) return [];
  const admissions = members.flatMap(({ binding: { deployment } }) => {
    const target = deployment.operations.find(({ operationId }) => operationId === operation.operationId)!;
    return target.effectiveBehaviorBindings.some(({ behaviorContractId }) => contractIds.has(behaviorContractId))
      ? [memberFidelityAdmission(target.fidelityAdmission, group.group.projectionContract.fidelityCeiling)] : [];
  });
  return operation.fidelityAdmission.requestModes.filter((mode) => (native || mode === 'best_effort') && admissions.some((admission) => (
    admission.requestModes.includes(mode) && (decision === undefined || admission.degradationDecisions.some((memberDecision) => sameJson(memberDecision, decision)))
  )));
}

function attachmentProfile(accepts: (kind: 'image' | 'file') => boolean): Pick<CompiledClientProfile, 'inputModalities'> {
  const kinds = (['image', 'file'] as const).filter(accepts);
  return kinds.length ? { inputModalities: Object.freeze(kinds) } : {};
}

const FIDELITY_MODES = ['strict', 'best_effort'] as const;

function computedGroupClientProfile(group: CompiledPublicGroup, profileMembers: readonly CompiledGroupMember[]): CompiledClientProfile {
  const approved = APPROVED_GROUPS.get(group)!;
  const parameterValues = (bindings: readonly BehaviorContractBinding[], parameterId: string): readonly string[] => sharedValues(bindings
    .flatMap((binding) => binding.parameterBindings)
    .filter((binding) => binding.parameterId === parameterId)
    .map((binding) => {
      const domain = approved.parameterDomains.get(binding.parameterDomainId)?.domain;
      return domain?.kind === 'enum' ? domain.values.filter((value): value is string => typeof value === 'string') : [];
    }));
  const members = profileMembers.map((member) => member.binding.deployment);
  const slices = group.group.operations.filter((slice) => members.some((member) => memberSlice(group.group, member) === slice));
  const groupValues = (parameterId: string): string[] => [...new Set(slices.flatMap((slice) => parameterValues(slice.effectiveBehaviorBindings, parameterId)))];
  const operations = members.map((member) => member.operations.find((entry) => entry.operationId === memberSlice(group.group, member).operationId)!);
  const sharedParameterValues = (parameterId: string): readonly string[] => sharedValues([
    groupValues(parameterId),
    ...operations.map((entry) => parameterValues(entry.effectiveBehaviorBindings, parameterId)),
  ]);
  const contextWindowTokens = largestKnown(members.map((member) => member.limits.contextWindowTokens));
  const maxOutputTokens = largestKnown(members.map((member) => member.limits.maxOutputTokens));
  const toolOperations = group.group.capabilities.includes('tools.function-roundtrip')
    ? operations.filter((entry) => entry.effectiveBehaviorBindings.some(({ behaviorContractId }) =>
      approved.behaviorContracts.get(behaviorContractId)?.capabilityId === 'tools.function-roundtrip'))
    : [];
  const requiresExplicitToolChoice = toolOperations.length > 0 && toolOperations.every((entry) => entry.requiresExplicitToolChoice);
  const maxToolDefinitions = largestKnown(operations.map((entry) => entry.maxToolDefinitions));
  const routing = group.group.routing;
  // Capability routes select an alternate for file or image input only.
  const noFunctionTools = toolOperations.length === 0
    && !routing.whenUnavailableGroupId && !routing.fallbackRules.length;
  const reasoningSummaries = sharedParameterValues('reasoning.summary');
  // The Group offers every effort some member admits; a request goes only to the members that admit its effort.
  const memberEffortSets = operations.map((entry, index) => deploymentEfforts(approved, memberSlice(group.group, members[index]!), members[index]!, entry));
  const memberEfforts = new Set(memberEffortSets.flat());
  const reasoningEfforts = groupValues('reasoning.effort').filter((effort) => memberEfforts.has(effort));
  if (memberEfforts.has('none') && !reasoningEfforts.includes('none')) reasoningEfforts.unshift('none');
  const sharedEfforts = sharedParameterValues('reasoning.effort');
  // Where members fixed at max narrow the shared efforts to max, a setup's default may pick from what the others share.
  const fixedAtMax = (efforts: readonly string[]) => efforts.length === 1 && efforts[0] === 'max';
  const setupEfforts = fixedAtMax(sharedEfforts) && memberEffortSets.some(fixedAtMax) && !memberEffortSets.every(fixedAtMax)
    ? sharedValues([groupValues('reasoning.effort'), ...memberEffortSets.filter((efforts) => !fixedAtMax(efforts))])
    : sharedEfforts;
  const providerHosted = profileMembers.some(({ binding }) => approvedProviderHosted(binding));
  const toolSearch = operations.every((entry) => entry.effectiveBehaviorBindings
    .some(({ behaviorContractId }) => approved.behaviorContracts.get(behaviorContractId)?.capabilityId === 'tools.tool-search'));
  return Object.freeze({
    providerDialectIds: Object.freeze(slices.map((slice) => slice.providerDialectId)),
    ...attachmentProfile((kind) => group.group.capabilities.includes(`input.${kind}`) && operations.some((entry) =>
      entry.effectiveBehaviorBindings.some(({ behaviorContractId }) => approved.behaviorContracts.get(behaviorContractId)?.capabilityId === `input.${kind}`))),
    ...(noFunctionTools ? { functionTools: false as const } : {}),
    reasoningEfforts: clientEffortValues(reasoningEfforts, group.group.clientDialectId, providerHosted),
    ...(sharedEfforts.length === reasoningEfforts.length ? {} : { sharedReasoningEfforts: clientEffortValues(sharedEfforts, group.group.clientDialectId, providerHosted) }),
    ...(setupEfforts.length === 0 || sameJson(setupEfforts, sharedEfforts) ? {} : { setupReasoningEfforts: clientEffortValues(setupEfforts, group.group.clientDialectId, providerHosted) }),
    reasoningModes: sharedParameterValues('reasoning.mode'),
    ...(reasoningSummaries.length === 0 ? {} : { reasoningSummaries }),
    ...toolNamespaceProfile(FIDELITY_MODES.filter((mode) => slices.some((slice) =>
      groupToolNamespaceModes(group, slice, profileMembers.filter((member) => memberSlice(group.group, member.binding.deployment) === slice)).includes(mode)))),
    ...(approved.group.clientDialectId === 'openai.chat-completions' && slices.every((slice) => slice.providerDialectId === 'openai.chat-completions')
      && profileMembers.length > 0 && profileMembers.every(({ binding }) => binding.implementation.supportsScopedChatCaching === true) ? { supportsScopedChatCaching: true as const } : {}),
    ...(toolSearch ? { toolSearch } : {}),
    fidelityModes: Object.freeze(FIDELITY_MODES.filter((mode) => slices.some((slice) => slice.fidelityAdmission.requestModes.includes(mode)))),
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
    ...(maxToolDefinitions === undefined ? {} : { maxToolDefinitions }),
    ...(requiresExplicitToolChoice ? { requiresExplicitToolChoice: true as const } : {}),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  });
}

export function scopedRanking(approved: ApprovedModelGroup, membersFor: (group: CompiledPublicGroup) => readonly CompiledGroupMember[]): ApprovedModelGroup {
  const rankings = approved.efforts;
  if (rankings === undefined) return approved;
  const profiles = new Map<string, readonly string[]>();
  for (const group of approved.candidates) {
    const all = APPROVED_GROUPS.get(group)!.members;
    if (all.length < 2) continue;
    const configured = groupClientProfile(group);
    const ready = membersFor(group);
    if (!ready.length || ready.length === all.length) continue;
    const efforts = groupClientProfile(group, ready).reasoningEfforts;
    if (efforts.length !== configured.reasoningEfforts.length) profiles.set(group.group.canonicalModelId, efforts);
  }
  if (!profiles.size) return approved;
  const table = { members: rankings.table.members.map((entry) => {
    const efforts = profiles.get(entry.modelId);
    if (efforts === undefined || entry.scores === undefined) return entry;
    return { ...entry, scores: { ...entry.scores, acceptsEffort: efforts.length > 0,
      labelled: entry.scores.labelled.map((slot) => ({ ...slot, accepted: efforts.includes(slot.effort) })) } };
  }) };
  const groups = new Map(approved.candidates.map((group) => [group.group.canonicalModelId, group]));
  const members = approved.modelGroup.models.filter((member) => table.members.some((entry) => entry.modelId === member.modelId));
  const scoped = rankingsFromTable(approved.tree, members, table, ({ modelId }) => {
    const group = groups.get(modelId);
    return profiles.get(modelId) ?? (group === undefined ? [] : groupClientProfile(group).reasoningEfforts);
  }, approved.selection.explanation.strategy);
  return { ...approved, efforts: scoped, selection: scoped.best.selection };
}

type GroupMembers = (group: CompiledPublicGroup) => readonly CompiledGroupMember[];

// Clients choose an output budget before the router selects an effort. A
// Group's largest member may be unable to serve that effort. Keep the largest
// budget available at each ranked effort, then advertise their shared limit.
function rankedOutputMaximum(group: CompiledPublicGroup, maximum: number | undefined, efforts: ReadonlySet<string>,
  members: readonly CompiledGroupMember[]): number | undefined {
  if (members.length < 2) return maximum;
  const approved = APPROVED_GROUPS.get(group)!;
  const limits = members.map(({ binding: { deployment } }) => {
    const slice = memberSlice(group.group, deployment);
    return {
      efforts: deploymentEfforts(approved, slice, deployment, deployment.operations.find((op) => op.operationId === slice.operationId)),
      maximum: deployment.limits.maxOutputTokens,
    };
  });
  for (const effort of efforts) {
    const available = largestKnown(limits.filter((entry) => entry.efforts.includes(effort)).map((entry) => entry.maximum));
    if (available !== undefined && (maximum === undefined || available < maximum)) maximum = available;
  }
  return maximum;
}

// A ModelGroup may send a request to any candidate Group, with no limit filter
// across them, so it keeps the smallest of their advertised limits. A candidate
// refuses output over its own maximum, whatever the others leave unstated.
function modelGroupClientProfile(approved: ApprovedModelGroup, readyProfileFor: (group: CompiledPublicGroup) => CompiledClientProfile | undefined,
  membersFor: GroupMembers): CompiledClientProfile {
  const configured = approved.candidates.map((group) => groupClientProfile(group));
  const ready = new Map<string, CompiledClientProfile>();
  for (const group of approved.candidates) {
    const profile = readyProfileFor(group);
    if (profile !== undefined) ready.set(group.group.canonicalModelId, profile);
  }
  const profiles = ready.size ? [...ready.values()] : configured;
  const allConfigured = approved.candidates.every((group, index) => ready.get(group.group.canonicalModelId) === configured[index]);
  const efforts = approved.efforts;
  const reasoningEfforts = efforts === undefined ? sharedValues(profiles.map((profile) => profile.reasoningEfforts))
    // Unavailable inventory rows retain their configured profile for inspection.
    : ready.size === 0 || allConfigured ? efforts.offered
    : offeredRankingEfforts(efforts, (id, effort) => ready.get(id)?.reasoningEfforts.includes(effort) === true);
  const contextWindowTokens = smallestKnown(profiles.map((profile) => profile.contextWindowTokens));
  const ranked = new Map<string, Set<string>>();
  if (efforts) {
    for (const slot of [efforts.best, efforts.disabled, efforts.other, ...efforts.byEffort.map(({ ranking }) => ranking)]) {
      for (const { modelId, effort } of slot.sends) {
        if (!ranked.has(modelId)) ranked.set(modelId, new Set());
        ranked.get(modelId)!.add(effort);
      }
    }
  }
  const maximums = approved.candidates.map((group, index) => {
    const id = group.group.canonicalModelId;
    const profile = ready.size ? ready.get(id) : configured[index];
    const levels = ranked.get(id);
    return profile && levels ? rankedOutputMaximum(group, profile.maxOutputTokens, levels,
      ready.size ? membersFor(group) : APPROVED_GROUPS.get(group)!.members) : profile?.maxOutputTokens;
  });
  const maxOutputTokens = smallestKnown(maximums.filter((value) => value !== undefined));
  // A text-only candidate cannot supply automatic selection for a different candidate's tools.
  const toolProfiles = profiles.filter((profile) => profile.functionTools !== false);
  const requiresExplicitToolChoice = toolProfiles.length > 0 && toolProfiles.every((profile) => profile.requiresExplicitToolChoice);
  const maxToolDefinitions = largestKnown(profiles.map((profile) => profile.maxToolDefinitions));
  const fidelityModes = sharedValues(profiles.map((profile) => profile.fidelityModes));
  const reasoningSummaries = sharedValues(profiles.map((profile) => profile.reasoningSummaries ?? []));
  return Object.freeze({
    providerDialectIds: Object.freeze([...new Set(profiles.flatMap((profile) => profile.providerDialectIds))]),
    ...attachmentProfile((kind) => profiles.some((profile) => profile.inputModalities?.includes(kind))),
    reasoningEfforts,
    reasoningModes: sharedValues(profiles.map((profile) => profile.reasoningModes)),
    ...(reasoningSummaries.length === 0 ? {} : { reasoningSummaries }),
    // Each candidate is admitted on its own, so namespaced tools reach one that takes them.
    ...toolNamespaceProfile(fidelityModes.filter((mode) => [...ready.values()].some((profile) => profile.toolNamespaceModes?.includes(mode)))),
    ...(ready.size > 0 && profiles.every((profile) => profile.supportsScopedChatCaching) ? { supportsScopedChatCaching: true as const } : {}),
    ...(profiles.length > 0 && toolProfiles.length === 0 ? { functionTools: false as const } : {}),
    ...(profiles.every((profile) => profile.toolSearch) ? { toolSearch: true as const } : {}),
    fidelityModes,
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
    ...(maxToolDefinitions === undefined ? {} : { maxToolDefinitions }),
    ...(requiresExplicitToolChoice ? { requiresExplicitToolChoice: true as const } : {}),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  });
}

export function exceedsDeploymentOutputMaximum(request: CanonicalResponseRequest, deployment: CompiledDeployment): boolean {
  const maximum = deployment.limits.maxOutputTokens;
  return request.maxOutputTokens != null && maximum !== undefined && request.maxOutputTokens > maximum;
}

function sharedBySlices(group: CompiledDeploymentGroup, field: 'operationId' | 'nativeOperationId'): string | undefined {
  const values = new Set(group.operations.map((slice) => slice[field]));
  return values.size === 1 ? [...values][0] : undefined;
}

export function groupRoute(group: CompiledPublicGroup, readyMembers?: readonly CompiledGroupMember[], serving = group): CompiledGroupRoute {
  const clientProfile = groupClientProfile(serving, readyMembers);
  const nativeOperationId = sharedBySlices(group.group, 'nativeOperationId');
  const { contextWindowTokens } = clientProfile;
  const providerManagedFallback = APPROVED_GROUPS.get(group)?.providerManagedFallback;
  return Object.freeze({
    providerIds: Object.freeze([...new Set((APPROVED_GROUPS.get(group)?.members ?? []).map((member) => member.binding.deployment.providerId))].sort()),
    ...(group.group.routing.whenUnavailableGroupId === undefined ? {} : { whenUnavailableGroupId: group.group.routing.whenUnavailableGroupId }),
    routingStrategyId: group.group.routingStrategy.routingStrategyId,
    clientProfile,
    configurationRevision: group.configurationRevision,
    configurationContentDigest: group.configurationContentDigest,
    tenantId: group.tenantId,
    groupId: group.group.groupId,
    clientDialectId: group.group.clientDialectId,
    publicModelId: group.group.publicModelId,
    addressable: group.group.addressable !== false,
    semanticOperationId: sharedBySlices(group.group, 'operationId')!,
    ...(nativeOperationId === undefined ? {} : { nativeOperationId }),
    continuationDomainId: groupContinuationDomain(group.group),
    continuationPolicyId: group.group.continuationPolicyId,
    requestContractId: group.group.projectionContract.requestContractId,
    enabled: group.group.enabled,
    listed: group.group.discovery.listed,
    projectionContractId: group.group.projectionContract.projectionContractId,
    projectionContractVersion: group.group.projectionContract.projectionContractVersion,
    trustedProjectionImplementationId: group.group.projectionContract.trustedImplementationId,
    trustedProjectionImplementationVersion: group.group.projectionContract.trustedImplementationVersion,
    deploymentIds: Object.freeze([...group.deploymentIds]),
    ...(providerManagedFallback?.defaultEnabled || providerManagedFallback?.targetModelIds.length
      ? { providerManagedFallback } : {}),
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
  });
}

export function modelGroupRoute(handle: CompiledPublicModelGroup, approved: ApprovedModelGroup,
  readyProfileFor: (group: CompiledPublicGroup) => CompiledClientProfile | undefined = groupClientProfile,
  membersFor: GroupMembers = (group) => APPROVED_GROUPS.get(group)!.members): CompiledModelGroupRoute {
  return Object.freeze({
    clientProfile: modelGroupClientProfile(approved, readyProfileFor, membersFor),
    configurationRevision: handle.configurationRevision,
    configurationContentDigest: handle.configurationContentDigest,
    tenantId: handle.tenantId,
    modelGroupId: handle.modelGroupId,
    ...(approved.modelGroup.candidateCoverage === undefined ? {} : { candidateCoverage: approved.modelGroup.candidateCoverage }),
    clientDialectId: handle.clientDialectId,
    publicModelId: handle.publicModelId,
    enabled: handle.enabled,
    listed: handle.listed,
    strategySource: approved.modelGroup.strategySource,
    strategyExplanation: approved.selection.explanation, strategyExclusions: approved.selection.excluded,
    ...(approved.strategyErrors === undefined ? {} : { strategyErrors: approved.strategyErrors }),
    modelGroupStrategyId: approved.modelGroup.modelGroupStrategy.modelGroupStrategyId,
    modelGroupStrategyVersion: approved.modelGroup.modelGroupStrategy.modelGroupStrategyVersion,
    maxRequestNativeAttempts: approved.modelGroup.maxRequestNativeAttempts,
    fallbackEligibleFailureClasses: approved.modelGroup.fallbackEligibleFailureClasses,
    candidateGroupIds: handle.candidateGroupIds,
    candidates: approved.dialect.candidates,
    capabilities: approved.dialect.capabilities,
    ...(approved.dialect.contextWindowTokens === undefined ? {} : { contextWindowTokens: approved.dialect.contextWindowTokens }),
    ...FOREIGN_MEMBERS.get(handle),
  });
}

function behaviorBindingsWithin(
  selected: readonly BehaviorContractBinding[],
  ceiling: readonly BehaviorContractBinding[],
  domains: ReadonlyMap<string, ParameterDomainDefinition>,
): boolean {
  return selected.every((binding) => {
    const candidate = ceiling.find((value) => value.behaviorContractId === binding.behaviorContractId);
    if (candidate === undefined) return false;
    return binding.parameterBindings.every((parameter) => {
      const ceilingParameter = candidate.parameterBindings.find((value) => value.parameterId === parameter.parameterId);
      const narrower = domains.get(parameter.parameterDomainId);
      const broader = ceilingParameter === undefined ? undefined : domains.get(ceilingParameter.parameterDomainId);
      if (ceilingParameter === undefined || narrower === undefined || broader === undefined || narrower.parameterId !== broader.parameterId) return false;
      return isParameterDomainSubset(narrower.domain, broader.domain);
    });
  });
}

/**
 * A Group admits at most what some member admits under its projection: every
 * mode and decision it keeps is one a member admits, and it defaults to best
 * effort only when a member does. A member never narrows another; per request
 * a member that cannot honour the request's degradations is skipped.
 */
export function fidelityAdmissionWithinMembers(group: FidelityAdmission, members: readonly FidelityAdmission[]): boolean {
  if (group.defaultMode !== (group.requestModes.includes('best_effort') ? 'best_effort' : 'strict')) return false;
  if (group.defaultMode !== 'strict' && !members.some((member) => member.defaultMode === group.defaultMode)) return false;
  if (group.requestModes.some((mode) => !members.some((member) => member.requestModes.includes(mode)))) return false;
  if (!group.requestModes.includes('best_effort') && group.degradationDecisions.length !== 0) return false;
  return group.degradationDecisions.every((decision) => members.some((member) => member.degradationDecisions.some((candidate) => sameJson(candidate, decision))));
}

export function assertBoundOperation(
  group: CompiledDeploymentGroup,
  projection: ProjectionContract,
  binding: CompiledAdapterBinding,
  domains: ReadonlyMap<string, ParameterDomainDefinition>,
): void {
  const slice = memberSlice(group, binding.deployment);
  const operation = binding.deployment.operations.find((candidate) => candidate.operationId === slice.operationId);
  if (
    operation === undefined
    || operation.nativeOperationId !== slice.nativeOperationId
    || operation.requestContractId !== slice.requestContractId
    || operation.responseContractId !== slice.responseContractId
    || operation.streamContractId !== slice.streamContractId
    || operation.replayContractId !== slice.replayContractId
    || operation.replayRetentionMs !== slice.replayRetentionMs
    || operation.errorContractId !== slice.errorContractId
    || (operation.continuationDomainId !== slice.continuationDomainId && !mixesContinuationDomains(slice.providerDialectId))
    || operation.continuationPolicyId !== group.continuationPolicyId
    || slice.reviewedDegradationApprovals?.length === 0
    || (slice.reviewedDegradationApprovals ?? []).some((decision, index, decisions) => (
      decision.operationId !== slice.operationId
      || decision.clientDialectId !== projection.clientDialectId
      // A decision's identity is its (degradation, dialect, carrier): two
      // members may approve one degradation through different carriers.
      || decisions.slice(0, index).some((candidate) => candidate.degradationId === decision.degradationId && candidate.clientDialectId === decision.clientDialectId && candidate.reportCarrierId === decision.reportCarrierId)
      || (index > 0 && `${decisions[index - 1]!.degradationId}\0${decisions[index - 1]!.clientDialectId}\0${decisions[index - 1]!.reportCarrierId}`
        >= `${decision.degradationId}\0${decision.clientDialectId}\0${decision.reportCarrierId}`)
      || !projection.fidelityCeiling.allowedDegradationIds.includes(decision.degradationId)
      || !projection.fidelityCeiling.reportCarriers.some((carrier) => carrier.clientDialectId === decision.clientDialectId
        && carrier.reportCarrierId === decision.reportCarrierId && carrier.contractVersion === 'degradation-report.v1')
    ))
    || slice.fidelityAdmission.degradationDecisions.some((decision) =>
      !slice.reviewedDegradationApprovals?.some((candidate) => sameJson(candidate, decision)))
    || !behaviorBindingsWithin(slice.effectiveBehaviorBindings, projection.behaviorCeiling, domains)
  ) {
    throw new CompiledGroupError(`Group ${group.groupId} does not exactly match admitted deployment ${binding.deployment.deploymentId}`);
  }
}

export function approvedGroup(
  configurationRevision: string,
  configurationContentDigest: string,
  tenantId: string,
  group: CompiledDeploymentGroup,
  projection: TrustedProjectionImplementation,
  members: readonly CompiledGroupMember[],
  behaviorContractDefinitions: readonly BehaviorContractDefinition[],
  parameterDomainDefinitions: readonly ParameterDomainDefinition[],
  definitions: Pick<ApprovedCompiledGroup, 'behaviorContracts' | 'parameterDomains'>,
): CompiledPublicGroup {
  const contracts = new Map(behaviorContractDefinitions.map((definition) => [definition.behaviorContractId, definition]));
  const domains = new Map(parameterDomainDefinitions.map((definition) => [definition.parameterDomainId, definition]));
  for (const slice of group.operations) {
    assertClassifiedChatControlBindings(slice.effectiveBehaviorBindings, {
      getBehaviorContract: (id) => contracts.get(id), getParameterDomain: (id) => domains.get(id),
    }, 'ceiling/group-union', slice.operationId);
    for (const control of CHAT_CONTROL_REQUIREMENTS) {
      const selected = slice.effectiveBehaviorBindings.find((binding) => contracts.get(binding.behaviorContractId)?.capabilityId === control.capabilityId);
      const domain = selected === undefined ? undefined : domains.get(selected.parameterBindings[0]!.parameterDomainId)?.domain;
      if (domain?.kind === 'enum' && domain.values.length === 1 && domain.values[0] === 'EXACT'
        && slice.reviewedDegradationApprovals?.some((decision) => decision.when.semanticFeatureId === control.semanticFeatureId)) {
        throw new CompiledGroupError(`Group ${group.groupId}: exact Chat control contradicts its retained loss approval`);
      }
    }
  }
  let providerManagedFallback: ReturnType<typeof admitProviderManagedFallback>;
  try { providerManagedFallback = admitProviderManagedFallback(group, members.map((member) => member.binding.deployment), contracts, domains); }
  catch (error) { throw new CompiledGroupError('Group provider-managed fallback authority is invalid', { cause: error }); }
  const record: ApprovedCompiledGroup = Object.freeze({
    providerManagedFallback,
    configurationRevision,
    tenantId,
    group: deepFreeze(structuredClone(group)),
    projection: snapshotProjection(projection),
    members: Object.freeze([...members]),
    behaviorContracts: definitions.behaviorContracts,
    parameterDomains: definitions.parameterDomains,
  });
  const admitted = new CompiledPublicGroup(
    record.configurationRevision, configurationContentDigest, record.tenantId, record.group, record.members.map((member) => member.deploymentId),
  );
  APPROVED_GROUPS.set(admitted, record);
  return admitted;
}

export function snapshotProjection(projection: TrustedProjectionImplementation): TrustedProjectionImplementation {
  return Object.freeze({
    implementationId: projection.implementationId,
    implementationVersion: projection.implementationVersion,
    assertProjection: captureMethod(projection, projection.assertProjection, 'trusted projection.assertProjection'),
    prepareCanonicalRequest: captureMethod(projection, projection.prepareCanonicalRequest, 'trusted projection.prepareCanonicalRequest'),
    admitFidelity: captureMethod(projection, projection.admitFidelity, 'trusted projection.admitFidelity'),
    createStreamProjection: captureMethod(projection, projection.createStreamProjection, 'trusted projection.createStreamProjection'),
  });
}

/** A request session is trusted code too: capture its method before the first event. */
export function approvedStreamProjection(projection: TrustedStreamProjection): TrustedStreamProjection {
  const project = projection.project;
  if (typeof project !== 'function') throw new CompiledGroupError('trusted stream projection must provide project()');
  return Object.freeze({
    project: Object.freeze((event: ModelStreamEvent): readonly unknown[] => Reflect.apply(project, projection, [event])),
  });
}
