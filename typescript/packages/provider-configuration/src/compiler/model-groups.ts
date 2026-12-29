import type {
  ModelGroup,
  CompiledModelGroupStrategy,
  CompiledDeploymentGroup,
  CompiledDeployment,
  CompiledModelGroup,
  ModelGroupStrategy,
} from '../schemas.js';
import { ModelGroupError, modelGroupUnique } from './model-group-error.js';
import { parseStrategyTreeValue, compiledStrategyTree, strategyTreeProviderSelections } from '../strategy-tree.js';
import { indexModelMetadata, type ModelMetadataArtifact } from '../model-metadata.js';
import { strategyTreeFactSources, evaluateStrategyTree, strategyTreeMemberFacts } from '../strategy-evaluation.js';
import { evaluateEffortRankings, AA_REASONING_EFFORTS } from '../effort-ranking.js';
import { projectModelGroupDialects } from '../model-group-projection.js';
import { indexUnique, exactJson, modelGroupStrategyKey, compareId } from './lookups.js';
import { addressedGroupRoutes } from '../address-routes.js';
import { compileOperatorModelGroupStrategy } from './strategy-identity.js';

/**
 * One ModelGroup's sealed form, derived from its authoring and the compiled
 * DeploymentGroups. Compilation and standalone validation both use this, so a
 * round trip must reproduce every derived dialect exactly. Fact coverage is a
 * generation and gateway-load check: the sealed plan carries no metadata, so
 * standalone validation cannot repeat it.
 */
function compileModelGroup(
  group: ModelGroup,
  strategy: CompiledModelGroupStrategy,
  groupsById: ReadonlyMap<string, CompiledDeploymentGroup>,
  modelGroupIds: ReadonlySet<string>,
  deploymentsById: ReadonlyMap<string, CompiledDeployment>,
  factCoverage: FactCoverage,
  strategySource: CompiledModelGroup['strategySource'],
): CompiledModelGroup {
  const refuse = (detail: string) => new ModelGroupError(group.modelGroupId, detail);
  if (!group.enabled && group.discovery.listed) throw refuse('is disabled, so it cannot be discoverable');
  modelGroupUnique(group.modelGroupId, group.models, (member) => member.modelId, (modelId) => `lists member model ${modelId} twice`);
  for (const member of group.models) {
    modelGroupUnique(group.modelGroupId, member.deploymentGroups, (entry) => entry.clientDialectId, (clientDialectId) => `member ${member.modelId} lists client dialect ${clientDialectId} twice`);
  }
  modelGroupUnique(group.modelGroupId, group.models.flatMap((member) => member.deploymentGroups), (entry) => entry.groupId, (groupId) => `names Deployment Group ${groupId} for more than one member`);
  modelGroupUnique(group.modelGroupId, group.fallbackEligibleFailureClasses, (failureClass) => failureClass, (failureClass) => `lists fallback class ${failureClass} twice`);
  for (const failureClass of group.fallbackEligibleFailureClasses) {
    if (!strategy.fallbackEligibleFailureClasses.includes(failureClass)) throw refuse("widens its strategy's fallback classifications");
  }
  if (factCoverage.kind === 'generation') {
    const parsed = parseStrategyTreeValue(compiledStrategyTree(strategy), {});
    if (!parsed.success) throw refuse('has an invalid strategy tree');
    const tree = parsed.value;
    const metadata = factCoverage.metadata === undefined ? undefined : indexModelMetadata(factCoverage.metadata);
    const sources = strategyTreeFactSources(metadata);
    const endpointIds = (member: ModelGroup['models'][number]) => {
      let deployments = member.deploymentGroups.flatMap((entry) => groupsById.get(entry.groupId)?.deploymentIds ?? [])
        .flatMap((id) => deploymentsById.get(id) ?? []);
      // Project the authored inventory, not request/key authority, before reading facts.
      for (const selection of [group.providers, ...strategyTreeProviderSelections(tree), member.providers]) {
        if (selection !== undefined) deployments = deployments.filter((deployment) => selection.includes(deployment.providerId));
      }
      return deployments.map((deployment) => deployment.endpointId);
    };
    const members = group.models.filter((member) => endpointIds(member).length > 0);
    // Generation has no parameter domains here, so an effort-aware member may
    // qualify at any effort or with thinking disabled; the engine narrows that
    // per client dialect at load.
    // Only reviewed groups reach this check today, since operator groups compile
    // with validation coverage; the gate keeps them on the pinned check if that changes.
    const rankings = strategySource !== 'reviewed' ? undefined : evaluateEffortRankings(tree, members, { sources, endpointIds, acceptedEfforts: () => ['none', ...AA_REASONING_EFFORTS] });
    const selected = rankings?.best.selection ?? evaluateStrategyTree(tree, members, {
      members: new Map(members.map((member) => [member.modelId, strategyTreeMemberFacts(tree, member, endpointIds(member), sources)] as const)),
    });
    // A provider-empty router is valid saved intent; execution names that limit, not a missing price.
    if (members.length > 0 && selected.ranked.length === 0 && (rankings?.scored.length ?? 0) === 0) throw refuse(`has no qualifying member: ${JSON.stringify(selected.excluded)}`);
  }
  const clientDialects = projectModelGroupDialects(group, strategy, groupsById, modelGroupIds, deploymentsById, refuse);
  return {
    modelGroupId: group.modelGroupId,
    ...(group.candidateCoverage === undefined ? {} : { candidateCoverage: group.candidateCoverage }),
    publicModelId: group.publicModelId,
    enabled: group.enabled,
    discovery: group.discovery,
    strategySource,
    modelGroupStrategy: strategy,
    ...(group.providers === undefined ? {} : { providers: group.providers }),
    maxRequestNativeAttempts: group.maxRequestNativeAttempts,
    fallbackEligibleFailureClasses: group.fallbackEligibleFailureClasses,
    ...(group.advertisedContextWindowCeilingTokens === undefined
      ? {}
      : { advertisedContextWindowCeilingTokens: group.advertisedContextWindowCeilingTokens }),
    models: group.models,
    clientDialects,
  };
}

/**
 * A follow-up turn may retry each deployment it visits in place, so a Group's
 * visits times the tries per visit must stay inside its strategy's attempt
 * maximum. Follow-up retries and cross-group fallback are not combined yet.
 */
export function assertFollowUpRetryFits(
  label: string,
  strategy: { readonly maximumNativeAttempts: number; readonly followUpRetry?: { readonly attemptsPerDeployment: number } | undefined },
  routing: { readonly maxTotalNativeAttempts: number; readonly fallbackRules: readonly unknown[] },
): void {
  if (strategy.followUpRetry === undefined) return;
  if (routing.maxTotalNativeAttempts * strategy.followUpRetry.attemptsPerDeployment > strategy.maximumNativeAttempts) {
    throw new Error(`${label} retries follow-up turns beyond its routing strategy attempt maximum`);
  }
  if (routing.fallbackRules.length > 0) {
    throw new Error(`${label} combines follow-up retries with cross-group fallback`);
  }
}

/** A public exposure Group's native-attempt ceiling, as it compiles: its reviewed routing budget. */
export function deploymentGroupNativeAttemptCeiling(group: { readonly routing: { readonly maxTotalNativeAttempts: number } }): number {
  return group.routing.maxTotalNativeAttempts;
}

/**
 * Generation checks facts only against a captured metadata artifact; the
 * sealed plan carries none, so standalone validation cannot.
 */
type FactCoverage =
  | { readonly kind: 'generation'; readonly metadata: ModelMetadataArtifact | undefined }
  | { readonly kind: 'validation' };

export function addressable(group: { readonly addressable?: false | undefined }): boolean {
  return group.addressable !== false;
}

/**
 * A capability route sends a request needing an input this Group's members do
 * not read to a Group whose members do: the same public model on the same
 * interface, reached only through the route, which routes no further.
 * Only an addressed Group follows one; a ModelGroup candidate does not.
 */
export function assertAddressRoutes(groups: readonly CompiledDeploymentGroup[], byId: ReadonlyMap<string, CompiledDeploymentGroup>, label: string): void {
  for (const group of groups) {
    const routes = group.routing.capabilityRoutes ?? [];
    indexUnique(routes, (route) => route.capabilityId, `capability route in ${label} ${group.groupId}`);
    if ((routes.length > 0 || group.routing.whenUnavailableGroupId !== undefined) && !addressable(group)) throw new Error(`${label} ${group.groupId} has no address to route from`);
    // Callers that carry their own history leave no stored turn that would
    // tie a later request, with or without the input, to either Group.
    if (routes.length > 0 && group.projectionContract.continuationPolicyId !== 'canonical-history') {
      throw new Error(`${label} ${group.groupId} routes requests whose history the router keeps`);
    }
    for (const { groupId, reason } of addressedGroupRoutes(group.routing)) {
      const target = byId.get(groupId);
      if (target === undefined) throw new Error(`${label} ${group.groupId} routes ${reason} to unknown Group ${groupId}`);
      if (!target.enabled) throw new Error(`${label} ${group.groupId} routes ${reason} to disabled Group ${groupId}`);
      if (addressable(target) || addressedGroupRoutes(target.routing).length > 0) {
        throw new Error(`${label} ${group.groupId} routes ${reason} to Group ${groupId}, which must be reached only through the route`);
      }
      if (reason === 'unavailable provider' && target.continuationPolicyId !== group.continuationPolicyId) {
        throw new Error(`${label} ${group.groupId} routes to Group ${groupId} with a different continuation policy`);
      }
      if (reason !== 'unavailable provider' && (group.capabilities.includes(reason) || !target.capabilities.includes(reason))) {
        throw new Error(`${label} ${group.groupId} routes ${reason}, which its own members must lack and Group ${groupId}'s must have`);
      }
      if (
        target.clientDialectId !== group.clientDialectId
        || target.publicModelId !== group.publicModelId
        || target.canonicalModelId !== group.canonicalModelId
        || !exactJson(target.projectionContract, group.projectionContract)
      ) throw new Error(`${label} ${group.groupId} routes ${reason} to Group ${groupId}, which is not the same model on the same interface`);
    }
  }
}

// Ids are unique and disjoint from DeploymentGroup ids, and a public address
// never also names an addressable DeploymentGroup on any dialect. Operator
// aliases join this rule when they can be authored.
function assertModelGroupAddresses(
  modelGroups: readonly { readonly modelGroupId: string; readonly publicModelId: string }[],
  deploymentGroups: readonly CompiledDeploymentGroup[],
): void {
  const ids = new Set<string>();
  const addresses = new Set<string>();
  const groupIds = new Set(deploymentGroups.map((group) => group.groupId));
  const groupAddresses = new Set(deploymentGroups.filter(addressable).map((group) => group.publicModelId));
  for (const group of modelGroups) {
    if (ids.has(group.modelGroupId)) throw new ModelGroupError(group.modelGroupId, 'is defined twice');
    if (addresses.has(group.publicModelId)) throw new ModelGroupError(group.modelGroupId, `public model ${group.publicModelId} is another ModelGroup's`);
    ids.add(group.modelGroupId);
    addresses.add(group.publicModelId);
    if (groupIds.has(group.modelGroupId)) throw new ModelGroupError(group.modelGroupId, 'reuses a Deployment Group id');
    if (groupAddresses.has(group.publicModelId)) throw new ModelGroupError(group.modelGroupId, `public model ${group.publicModelId} collides with a Deployment Group address`);
  }
}

export function compileModelGroups(
  modelGroups: readonly ModelGroup[],
  deploymentGroups: readonly CompiledDeploymentGroup[],
  deployments: readonly CompiledDeployment[],
  strategies: readonly CompiledModelGroupStrategy[],
  factCoverage: FactCoverage,
  operatorStrategies: Readonly<Record<string, unknown>> = {},
  reviewedStrategies: readonly ModelGroupStrategy[] = [],
  sealedOperatorPrograms?: ReadonlyMap<string, CompiledModelGroupStrategy>,
): CompiledModelGroup[] {
  assertModelGroupAddresses(modelGroups, deploymentGroups);
  const strategiesByVersion = indexUnique(strategies, modelGroupStrategyKey, 'ModelGroup strategy');
  for (const strategy of strategies) {
    indexUnique(strategy.fallbackEligibleFailureClasses, (failureClass) => failureClass, `ModelGroup strategy fallback class ${strategy.modelGroupStrategyId}`);
  }
  const groupsById = new Map(deploymentGroups.map((group) => [group.groupId, group]));
  const deploymentsById = new Map(deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const modelGroupIds = new Set(modelGroups.map((group) => group.modelGroupId));
  return modelGroups.map((group) => {
    const reference = group.strategyRef;
    const strategy = 'operator' in reference
      ? (sealedOperatorPrograms?.get(reference.operator) ?? (Object.hasOwn(operatorStrategies, reference.operator) ? compileOperatorModelGroupStrategy(reference.operator, operatorStrategies[reference.operator]) : undefined))
      : strategiesByVersion.get(modelGroupStrategyKey(reference));
    if (strategy === undefined) throw new ModelGroupError(group.modelGroupId, 'operator' in reference ? `references unknown operator strategy ${reference.operator}` : 'references unknown ModelGroup strategy');
    if ('operator' in reference && reviewedStrategies.some((entry) => entry.id === reference.operator)) {
      throw new ModelGroupError(group.modelGroupId, 'operator strategy id uses the reviewed namespace');
    }
    return compileModelGroup(group, strategy, groupsById, modelGroupIds, deploymentsById, 'operator' in reference ? { kind: 'validation' } : factCoverage, 'operator' in reference ? 'operator' : 'reviewed');
  }).sort((left, right) => compareId(left.modelGroupId, right.modelGroupId));
}
