import { deploymentOperation, memberSlice } from '@tokedex/provider-configuration/group-operations';
import { type UpstreamCapabilityAuthority } from '@tokedex/provider-configuration';
import { admitCompiledAuthorityV2 } from './compiled-authority-v2.js';
import {
  canonicalJson,
  contentDigest,
  type CompiledDeployment,
  type CompiledDeploymentGroup,
  type CompiledProviderConfiguration,
} from '@tokedex/provider-configuration';
import {
  budgetMatchesAuthorization,
  validateConstructedCallBudget,
  type CallBudget,
} from '../framework/call-budget.js';
import { validateConstructedRunAuthorization, type RunAuthorization } from '../framework/authorization.js';
import { validateConstructedConformancePlan, type ConstructedConformancePlan } from '../framework/plan.js';
import type { ScenarioCaseAuthority } from '../framework/types.js';

export interface PostSdkCaseBindingV2 {
  readonly authority: ScenarioCaseAuthority;
  readonly groupId: string;
  readonly deploymentId: string;
  readonly operationId: string;
  readonly groupAuthorityDigest?: string;
}

export interface PostSdkRunBindingV2 {
  readonly plan: ConstructedConformancePlan;
  readonly authorization: RunAuthorization;
  readonly budget: CallBudget;
  readonly compiled: CompiledProviderConfiguration;
  readonly cases: readonly PostSdkCaseBindingV2[];
  readonly v2AuthorizationDigest?: string;
}
export interface PostSdkV2Authorization {
  readonly contentDigest: string;
  readonly v1AuthorizationDigest: string;
  readonly compiledConfigurationRevision: string;
  readonly compiledConfigurationDigest: string;
  readonly selections: readonly Readonly<{ readonly caseId: string; readonly groupId: string; readonly groupAuthorityDigest: string; readonly deploymentId: string; readonly operationId: string }>[];
}

const constructed = new WeakSet<object>();
const constructedAuthorizations = new WeakSet<object>();

/**
 * The members of a Group a post-SDK run can reach: its enabled deployments
 * that need no tenant slot. A run binds provider keys and never a tenant slot
 * (a cloud region, project or resource), so a host that needs one stays
 * unready, however many such hosts join the Group.
 */
export function postSdkReachableDeploymentsV2(
  compiled: CompiledProviderConfiguration,
  group: CompiledDeploymentGroup,
): readonly CompiledDeployment[] {
  return group.deploymentIds.flatMap((id) => compiled.deployments.filter((item) => (
    item.deploymentId === id && item.enabled && Object.keys(item.slotResolverRefs ?? {}).length === 0
  )));
}

/**
 * The deployment a post-SDK case binds for a Group: the one member the run
 * can reach. A success costs exactly one call per request: the Groups this
 * harness binds are single-member Groups on `routing.single.v1`, a strategy
 * without `followUpRetry`, so the engine calls that member once and never
 * again in place, not even on a follow-up turn. A sealed Group allows no more
 * attempts than it has members.
 */
export function selectPostSdkGroupDeploymentV2(
  compiled: CompiledProviderConfiguration,
  groupId: string,
): Readonly<{ group: CompiledDeploymentGroup; deployment: CompiledDeployment }> {
  const group = compiled.deploymentGroups.find((item) => item.groupId === groupId);
  const reachable = group === undefined ? [] : postSdkReachableDeploymentsV2(compiled, group);
  const deployment = reachable.length === 1 ? reachable[0] : undefined;
  if (
    group === undefined || deployment === undefined ||
    deployment.operations.length !== 1 || memberSlice(group, deployment).operationId !== deploymentOperation(deployment).operationId ||
    deployment.limits.maxNativeAttempts !== 1 ||
    group.totalNativeAttemptCeiling > group.deploymentIds.length
  ) throw new Error(`post-SDK Group ${groupId} is not one sealed operation on one deployment`);
  return Object.freeze({ group, deployment });
}

export function createPostSdkV2Authorization(input: { readonly plan: ConstructedConformancePlan; readonly authorization: RunAuthorization; readonly compiled: CompiledProviderConfiguration; readonly selections: readonly Readonly<{ readonly caseId: string; readonly groupId: string }>[] }, authority?: UpstreamCapabilityAuthority): PostSdkV2Authorization {
  const plan = validateConstructedConformancePlan(input.plan); const authorization = validateConstructedRunAuthorization(input.authorization); const compiled = admitCompiledAuthorityV2(input.compiled, authority);
  if (authorization.planDigest !== plan.planDigest || compiled.revision !== plan.source.compiledConfigurationRevision || compiled.contentDigest !== plan.source.compiledConfigurationDigest || input.selections.length !== plan.orderedCases.length) throw new Error('v2 authorization source mismatch');
  const selections = input.selections.map((selection, index) => { const authority = plan.orderedCases[index]; const group = compiled.deploymentGroups.find((candidate) => candidate.groupId === selection.groupId); const deployment = compiled.deployments.find((candidate) => candidate.deploymentId === authority?.scenario.route.deploymentId); if (authority === undefined || authority.scenario.caseId !== selection.caseId || group === undefined || deployment === undefined || !group.deploymentIds.includes(authority.scenario.route.deploymentId) || memberSlice(group, deployment).operationId !== authority.scenario.route.operationId) throw new Error('v2 authorization Group selection mismatch'); return Object.freeze({ caseId: selection.caseId, groupId: selection.groupId, groupAuthorityDigest: contentDigest('live-conformance-v2-selected-group.v1', group as never), deploymentId: authority.scenario.route.deploymentId, operationId: authority.scenario.route.operationId }); });
  const value = Object.freeze({ contentDigest: contentDigest('live-conformance-v2-authorization.v1', { v1AuthorizationDigest: authorization.contentDigest, compiledConfigurationRevision: compiled.revision, compiledConfigurationDigest: compiled.contentDigest, selections }), v1AuthorizationDigest: authorization.contentDigest, compiledConfigurationRevision: compiled.revision, compiledConfigurationDigest: compiled.contentDigest, selections: Object.freeze(selections) }); constructedAuthorizations.add(value); return value;
}
export function validatePostSdkV2Authorization(input: unknown): PostSdkV2Authorization { if (input === null || typeof input !== 'object' || !constructedAuthorizations.has(input)) throw new Error('constructed v2 authorization required'); return input as PostSdkV2Authorization; }

export function createPostSdkRunBindingV2(input: PostSdkRunBindingV2 & { readonly v2Authorization: PostSdkV2Authorization }, authority?: UpstreamCapabilityAuthority): PostSdkRunBindingV2 {
  const plan = validateConstructedConformancePlan(input.plan);
  const authorization = validateConstructedRunAuthorization(input.authorization);
  const budget = validateConstructedCallBudget(input.budget);
  const compiled = admitCompiledAuthorityV2(input.compiled, authority);
  const v2Authorization = validatePostSdkV2Authorization(input.v2Authorization);
  if (
    compiled.revision !== plan.source.compiledConfigurationRevision ||
    compiled.contentDigest !== plan.source.compiledConfigurationDigest
  ) throw new Error('compiled authority does not match the v1 plan source');
  if (!budgetMatchesAuthorization(budget, authorization) || authorization.planDigest !== plan.planDigest || authorization.manifestDigest !== plan.manifestDigest || authorization.scenarioContractRegistryDigest !== plan.scenarioContractRegistryDigest || canonicalJson(authorization.source) !== canonicalJson(plan.source)) throw new Error('post-SDK binding does not match its v1 plan, authorization, and budget');
  if (v2Authorization.v1AuthorizationDigest !== authorization.contentDigest || v2Authorization.compiledConfigurationRevision !== compiled.revision || v2Authorization.compiledConfigurationDigest !== compiled.contentDigest) throw new Error('v2 authorization does not match binding source');
  if (input.cases.length !== plan.orderedCases.length) throw new Error('post-SDK binding must cover every ordered case');
  const cases = input.cases.map((binding, index) => {
    const expected = plan.orderedCases[index];
    if (expected === undefined || canonicalJson(expected) !== canonicalJson(binding.authority)) throw new Error('post-SDK case order or authority mismatch');
    const route = binding.authority.scenario.route;
    if (route.deploymentId !== binding.deploymentId || route.operationId !== binding.operationId || route.maxNativeAttempts !== 1) throw new Error('post-SDK case must bind its exact one-attempt route');
    const { group, deployment } = selectPostSdkGroupDeploymentV2(compiled, binding.groupId);
    if (deployment.deploymentId !== binding.deploymentId || !group.deploymentIds.includes(deployment.deploymentId) || memberSlice(group, deployment).operationId !== binding.operationId) throw new Error('post-SDK Group/deployment/operation binding mismatch');
    const selection = v2Authorization.selections[index];
    if (selection === undefined || selection.caseId !== binding.authority.scenario.caseId || selection.groupId !== binding.groupId || selection.deploymentId !== binding.deploymentId || selection.operationId !== binding.operationId) throw new Error('v2 authorization selection mismatch');
    return Object.freeze({ ...binding, groupAuthorityDigest: selection.groupAuthorityDigest });
  });
  const v2AuthorizationDigest = v2Authorization.contentDigest;
  const value = Object.freeze({ plan, authorization, budget, compiled, cases: Object.freeze(cases), v2AuthorizationDigest });
  constructed.add(value); return value;
}

export function validatePostSdkRunBindingV2(input: unknown): PostSdkRunBindingV2 {
  if (input === null || typeof input !== 'object' || !constructed.has(input)) throw new Error('constructed post-SDK run binding required');
  return input as PostSdkRunBindingV2;
}
