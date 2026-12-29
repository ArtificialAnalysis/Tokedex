import type { CompiledDeploymentGroup, CompiledModelGroup, BehaviorContractDefinition, ParameterDomainDefinition, StrategyTree, StrategyTreeError, CompiledDeployment } from '@tokedex/provider-configuration';
import type { EffortRankings, StrategyTreeEvaluation, StrategyTreeMember } from '@tokedex/provider-configuration/strategy';
import type { FidelityPolicy } from '@tokedex/core/ir';
import type { admitProviderManagedFallback } from '../contracts/provider-managed-fallback-authority.js';
import { CompiledGroupError } from './compiled-group-errors.js';
import type { TrustedProjectionImplementation } from '../host/engine-ports.js';
import type { CompiledPublicAddress } from '../host/execution-context.js';
import type { CompiledModelGroupInventory } from '../host/inventory-types.js';
import type { CompiledDegradationDecision } from '../admission/fidelity-decisions.js';
import type { CompiledGroupConfiguration, CompiledGroupEngine } from '../compiled-group-engine.js';
import type { CompiledAdapterBinding } from '../bindings/compiled-bindings.js';

/** Immutable root authority admitted with every compiled Group set, including an empty set. */
export interface CompiledConfigurationIdentity {
  readonly tenantId: string;
  readonly configurationRevision: string;
  readonly configurationContentDigest: string;
}

export interface ApprovedCompiledGroup {
  readonly configurationRevision: string;
  readonly tenantId: string;
  readonly group: CompiledDeploymentGroup;
  readonly projection: TrustedProjectionImplementation;
  readonly members: readonly CompiledGroupMember[];
  /**
   * The compiler embeds just the behavior definitions and domains selected by
   * this sealed configuration.  Keep them private with the admitted Group so
   * request admission cannot be changed by mutating a discovery handle.
   */
  readonly providerManagedFallback: ReturnType<typeof admitProviderManagedFallback>;
  readonly behaviorContracts: ReadonlyMap<string, BehaviorContractDefinition>;
  readonly parameterDomains: ReadonlyMap<string, ParameterDomainDefinition>;
}

export const APPROVED_GROUPS = new WeakMap<CompiledPublicGroup, ApprovedCompiledGroup>();

export function memberDeployment(group: CompiledPublicGroup, deploymentId: string): CompiledDeployment {
  const member = approvalOf(group).members.find((candidate) => candidate.deploymentId === deploymentId);
  if (member === undefined) throw new CompiledGroupError(`Deployment ${deploymentId} is not a member of Group ${group.group.groupId}`);
  return member.binding.deployment;
}

export function approvalOf(group: CompiledPublicGroup): ApprovedCompiledGroup {
  const approved = APPROVED_GROUPS.get(group);
  if (approved === undefined) throw new CompiledGroupError('execution requires a sealed compiled Group');
  return approved;
}

export interface ApprovedModelGroup {
  readonly modelGroup: CompiledModelGroup;
  /** No authored provider intersection has an endpoint, independently of numeric facts. */
  readonly providerConfined: boolean;
  readonly dialect: CompiledModelGroup['clientDialects'][number];
  /** Admitted candidate Groups in authored member order. */
  readonly candidates: readonly CompiledPublicGroup[];
  readonly tree: StrategyTree;
  /** The ranking a request without a reasoning effort uses. */
  readonly selection: StrategyTreeEvaluation<StrategyTreeMember>;
  /** Present when a member ranks at the request's effort; `selection` is then its best-effort ranking. */
  readonly efforts?: EffortRankings<StrategyTreeMember>;
  readonly strategyErrors?: readonly StrategyTreeError[];
}

/** A router's candidate Groups, best ranked first. */
export function rankedCandidates(approved: ApprovedModelGroup): readonly CompiledPublicGroup[] {
  return approved.selection.ranked.flatMap((member) => approved.candidates.filter((candidate) => candidate.group.canonicalModelId === member.modelId));
}

export const APPROVED_MODEL_GROUPS = new WeakMap<CompiledPublicModelGroup, ApprovedModelGroup>();

export const FOREIGN_MEMBERS = new WeakMap<CompiledPublicModelGroup, Pick<CompiledModelGroupInventory, 'foreignMembers' | 'foreignCandidates'>>();

/** The current configuration of each engine and engine facade this module built. */
export const ENGINE_CONFIGURATIONS = new WeakMap<object, () => CompiledGroupConfiguration>();

/** Let `createEngine`'s facade name its engine as the owner of foreign members. */
export function bindEngineFacade(facade: object, engine: CompiledGroupEngine): void {
  const configuration = ENGINE_CONFIGURATIONS.get(engine);
  if (configuration === undefined) throw new CompiledGroupError('engine facade names an unknown engine');
  ENGINE_CONFIGURATIONS.set(facade, configuration);
}

export function deepFreeze<Value>(value: Value, seen = new WeakSet<object>()): Value {
  if (value !== null && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const child of Object.values(value)) deepFreeze(child, seen);
    Object.freeze(value);
  }
  return value;
}

export function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// A Group keeps one copy of a decision its members differ on only in default eligibility.
export function sameDecision(left: CompiledDegradationDecision, right: CompiledDegradationDecision): boolean {
  const { defaultEligible: _left, ...leftRule } = left;
  const { defaultEligible: _right, ...rightRule } = right;
  return sameJson(leftRule, rightRule);
}

export function addressKey(address: CompiledPublicAddress): string {
  return [
    address.tenantId,
    address.clientDialectId,
    address.publicModelId,
  ].join('\0');
}

export function groupAddress(tenantId: string, group: CompiledDeploymentGroup): CompiledPublicAddress {
  return {
    tenantId,
    clientDialectId: group.clientDialectId,
    publicModelId: group.publicModelId,
  };
}

export interface CompiledInputTokenCount {
  readonly inputTokens: number;
  /** True when the serving provider has no count of its own and this is a local estimate. */
  readonly estimated: boolean;
  /** The fidelity policy the counting Group admitted the request under. */
  readonly policy: FidelityPolicy;
}

/** A sealed Engine handle; a structurally forged instance cannot be executed. */
export class CompiledPublicGroup {
  readonly configurationRevision: string;
  readonly configurationContentDigest: string;
  readonly tenantId: string;
  readonly group: CompiledDeploymentGroup;
  /** Discovery-safe member identity only; bindings and routes remain private. */
  readonly deploymentIds: readonly string[];

  constructor(
    configurationRevision: string,
    configurationContentDigest: string,
    tenantId: string,
    group: CompiledDeploymentGroup,
    deploymentIds: readonly string[],
  ) {
    this.configurationRevision = configurationRevision;
    this.configurationContentDigest = configurationContentDigest;
    this.tenantId = tenantId;
    this.group = group;
    this.deploymentIds = Object.freeze([...deploymentIds]);
    Object.freeze(this);
  }
}

/** A sealed ModelGroup dialect handle; a structurally forged instance cannot be executed. */
export class CompiledPublicModelGroup {
  readonly configurationRevision: string;
  readonly configurationContentDigest: string;
  readonly tenantId: string;
  readonly modelGroupId: string;
  readonly publicModelId: string;
  readonly clientDialectId: string;
  readonly enabled: boolean;
  readonly listed: boolean;
  readonly modelGroupStrategyId: string;
  /** Candidate DeploymentGroups in authored member order. */
  readonly candidateGroupIds: readonly string[];

  constructor(fields: {
    readonly configurationRevision: string;
    readonly configurationContentDigest: string;
    readonly tenantId: string;
    readonly modelGroupId: string;
    readonly publicModelId: string;
    readonly clientDialectId: string;
    readonly enabled: boolean;
    readonly listed: boolean;
    readonly modelGroupStrategyId: string;
    readonly candidateGroupIds: readonly string[];
  }) {
    this.configurationRevision = fields.configurationRevision;
    this.configurationContentDigest = fields.configurationContentDigest;
    this.tenantId = fields.tenantId;
    this.modelGroupId = fields.modelGroupId;
    this.publicModelId = fields.publicModelId;
    this.clientDialectId = fields.clientDialectId;
    this.enabled = fields.enabled;
    this.listed = fields.listed;
    this.modelGroupStrategyId = fields.modelGroupStrategyId;
    this.candidateGroupIds = Object.freeze([...fields.candidateGroupIds]);
    Object.freeze(this);
  }
}

/** Every public address resolves to one of these. */
export type CompiledPublicTarget = CompiledPublicGroup | CompiledPublicModelGroup;

/** The admitted candidate Groups of a sealed ModelGroup dialect, in authored order. */
export function compiledModelGroupCandidates(handle: CompiledPublicModelGroup): readonly CompiledPublicGroup[] {
  return APPROVED_MODEL_GROUPS.get(handle)?.candidates ?? [];
}

export interface CompiledGroupMember {
  readonly deploymentId: string;
  readonly binding: CompiledAdapterBinding;
}
