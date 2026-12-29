import type { ProviderConfinementLayer } from '../contracts/provider-confinement.js';
import { FidelityError, type CanonicalResponseRequest, type FidelityIssue, type ProviderContinuationLease } from '@tokedex/core/ir';
import type { CompiledGroupOperation, CompiledDeployment, CompiledModelGroup } from '@tokedex/provider-configuration';
import { strategyTreeProviderSelections, type StrategyTreeSelectionKeys } from '@tokedex/provider-configuration/strategy';
import type { CompiledServingSelection } from '../contracts/serving-selection.js';
import type { CompiledAnthropicFallbackTarget } from '@tokedex/codecs/anthropic';
import type { NativeFallbackMemberPlan } from './named-fallback-observation.js';
import type { CompiledAdapterBinding } from '../bindings/compiled-bindings.js';
import type { CompiledExecutionContext } from '../host/execution-context.js';
import type { CredentialContext } from '../credentials/call-context.js';
import type { ApprovedModelGroup, CompiledPublicGroup, CompiledPublicModelGroup } from './approved-groups.js';
import type { LeaseHome } from '../admission/router-continuation.js';
import type { ReachableCredentials } from '../continuation/unleased-tool-results.js';
import type { CompiledServingReceipt } from '../contracts/receipts.js';
import type { RequestAttemptBudget } from '../contracts/attempt-budget.js';

/** The slice a provider-managed fallback runs on: only Messages carries one. */
export function messagesSlice(group: CompiledPublicGroup): CompiledGroupOperation | undefined {
  return group.group.operations.find((slice) => slice.providerDialectId === 'anthropic.messages');
}

/** A candidate's execution inside the ModelGroup that selected it. */
export interface NamedFallbackPlan {
  readonly kind: 'named' | 'default' | 'credit';
  readonly capability: object;
  readonly association: { readonly clientDialectId: string; readonly requestContractId: string };
  readonly targets: readonly CompiledAnthropicFallbackTarget[];
  readonly members: readonly NativeFallbackMemberPlan[];
  readonly targetGroups: ReadonlyMap<CompiledAdapterBinding, CompiledPublicGroup>;
  /** Members passed over because they do not offer the fallback the request uses. */
  readonly passedOver?: ReadonlySet<CompiledAdapterBinding>;
}

export interface ModelGroupSelectionState {
  readonly strategy: CompiledServingSelection['strategy'];
  readonly positions: ReadonlyMap<CompiledPublicGroup, number>;
  readonly keys: ReadonlyMap<CompiledPublicGroup, StrategyTreeSelectionKeys>;
  readonly attempts: Array<CompiledServingSelection['attempts'][number]>;
}

/** The Groups a request may be sent to: an admitted router's candidates with its own limits, or one Group alone. */
export interface CandidateSet {
  readonly candidates: readonly CompiledPublicGroup[];
  readonly modelGroup?: CompiledModelGroup;
}

/**
 * What the router that took a request still decides while a candidate's owner
 * serves it. The owner sees only its own accounts, so anything judged across
 * every candidate is asked here, under the caller's authority before any
 * candidate's own provider limits are added.
 */
export interface ModelGroupOrigin {
  readonly leases: LeaseHome;
  receiptTarget(receipt: CompiledServingReceipt): { readonly candidate: CompiledPublicGroup; readonly serving: CompiledPublicGroup };
  /** Refuses a file reference that no candidate, or more than one account across them, could hold. */
  bindFileReferences(request: CanonicalResponseRequest, pin: { readonly deploymentId?: string }): void;
  reachableCredentials(): ReachableCredentials & { readonly requiresLease: boolean };
}

export interface ModelGroupScope {
  readonly handle: CompiledPublicModelGroup;
  readonly origin: ModelGroupOrigin;
  readonly selection?: { readonly state: ModelGroupSelectionState; readonly candidate: CompiledPublicGroup };
  readonly budget: RequestAttemptBudget;
  /** The candidate's request as ModelGroup admission prepared it. */
  readonly preparedRequest: CanonicalResponseRequest;
  readonly namedFallbackPlan?: NamedFallbackPlan;
  /** The deployment of the latest native attempt, for closed failure classification. */
  lastDeployment?: CompiledDeployment;
  lastDeclaredApi?: string | undefined;
  /** A stream committed public output, so the walk may not move to another model. */
  committed: boolean;
}

export interface ModelGroupPlan {
  readonly selection: ModelGroupSelectionState;
  readonly approved: ApprovedModelGroup;
  readonly budget: RequestAttemptBudget;
  /** A continuation pins one candidate: no ranking or cross-model move. */
  readonly pinned: boolean;
  readonly admitted: readonly {
    readonly context: CompiledExecutionContext;
    readonly candidate: CompiledPublicGroup;
    readonly request: CanonicalResponseRequest;
    readonly prepared: CanonicalResponseRequest;
    readonly namedFallbackPlan?: NamedFallbackPlan;
  }[];
}

/** The provider limits a router adds for one member: its own, its strategy's selections and the member's. */
export function modelGroupProviderLayers(modelGroup: CompiledModelGroup, member: CompiledModelGroup['models'][number] | undefined): readonly ProviderConfinementLayer[] {
  const source = `router ${modelGroup.publicModelId} provider limit`;
  const layers: ProviderConfinementLayer[] = [];
  if (modelGroup.providers !== undefined) layers.push({ source, providers: modelGroup.providers });
  for (const providers of strategyTreeProviderSelections(modelGroup.modelGroupStrategy)) layers.push({ source, providers });
  if (member?.providers !== undefined) layers.push({ source: `${source}, member ${member.modelId}`, providers: member.providers });
  return layers;
}

export function modelGroupProviderContext<Context extends CredentialContext>(modelGroup: CompiledModelGroup, candidate: CompiledPublicGroup, context: Context): Context {
  const layers = modelGroupProviderLayers(modelGroup, modelGroup.models.find((member) => member.modelId === candidate.group.canonicalModelId));
  return layers.length === 0 ? context : { ...context, providerConfinement: Object.freeze([...(context.providerConfinement ?? []), ...layers]) };
}

export function affinityRefusal(
  code: 'router.continuation.affinity_missing' | 'router.continuation.affinity_conflict' | 'router.continuation.affinity_unavailable',
  path: string,
  reason: string,
  relatedPaths: readonly string[] = [],
): FidelityError {
  const issue: FidelityIssue = {
    code, path, feature: 'provider continuation affinity', fidelity: 'unsupported', reason,
    ...(relatedPaths.length === 0 ? {} : { relatedPaths }),
  };
  return new FidelityError([issue], 'request');
}

export function sameLeaseTarget(left: ProviderContinuationLease['target'], right: ProviderContinuationLease['target']): boolean {
  return left.provider === right.provider && left.model === right.model && left.continuationDomain === right.continuationDomain;
}

