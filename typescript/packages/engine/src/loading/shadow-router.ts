import type { CompiledDeployment, CompiledDeploymentGroup, CompiledModelGroup, CompiledModelGroupStrategy, ModelGroup } from '@tokedex/provider-configuration';
import { modelGroupAttemptBudgetMaximum, projectionContractJson as contractJson, projectModelGroupDialects, type ModelGroupProjectionCandidate } from '@tokedex/provider-configuration/model-group-projection';
import { evaluateStrategyTree, STRATEGY_TREE_METRIC_FACTS, type StrategyTree } from '@tokedex/provider-configuration/strategy';
import type { ModelMetadataIndex } from '@tokedex/provider-configuration/model-metadata';

/** Shadow intent projected from reviewed exposures; not a new serving or operator format. */
export type ShadowRouterDefinition = Pick<ModelGroup, 'modelGroupId' | 'publicModelId' | 'enabled' | 'discovery' | 'maxRequestNativeAttempts' | 'fallbackEligibleFailureClasses'> & {
  readonly strategyRef: Exclude<ModelGroup['strategyRef'], { operator: unknown }>;
  readonly clientDialectIds: readonly string[];
  /**
   * The capabilities a member's own Group must have on each client dialect. They are the
   * router's promise on that dialect, so a model that lacks one is left out there.
   */
  readonly capabilities: Readonly<Record<string, readonly string[]>>;
  /**
   * Reviewed models held out of the router on every dialect, each with its reason, for
   * example until the recordings its membership requires exist. Membership stays derived:
   * a held model is reported as an exclusion, never ranked.
   */
  readonly heldModels?: readonly { readonly modelId: string; readonly reason: string }[];
  /** Provider restrictions for individual models apply only to router dispatch. */
  readonly memberProviders?: Readonly<Record<string, readonly string[]>>;
  /** The reviewed address to use when multiple public Groups serve a release on the same dialect. */
  readonly preferredAddresses?: Readonly<Record<string, string>>;
};

/** The portable view of the separately build-sealed lifecycle facts. */
export interface RouterSelectionFacts {
  readonly revisionInputs: { readonly catalogueRevision: string; readonly configurationContentDigest: string; readonly modelMetadataContentDigest: string };
  readonly endpoints: readonly { readonly endpointId: string; readonly keptSourceDeleted: boolean }[];
}

export interface ShadowRouterAmbiguity {
  readonly modelId: string;
  readonly clientDialectId: string;
  readonly groupIds: readonly string[];
}

/**
 * A served model left out of the router on the client dialects `causeDialectIds` names.
 * A model is a member on each other dialect it is served on. Ambiguous bindings are
 * reported separately.
 */
export interface ShadowRouterExclusion {
  readonly modelId: string;
  readonly causeDialectIds: readonly string[];
  readonly reason: 'held' | 'no-ranking-variant' | 'missing-metric' | 'retired-endpoint' | 'projection-contract' | 'capability' | 'filter';
  /** For `capability`: the router capabilities the model lacks, by dialect. */
  readonly lackingCapabilities?: Readonly<Record<string, readonly string[]>>;
}

export interface ShadowRouterUnavailable {
  readonly state: 'unavailable';
  readonly code: 'selection-facts' | 'strategy' | 'no-candidates' | 'incompatible-groups' | 'policy' | 'ranking';
  readonly diagnostics: readonly string[];
  readonly ambiguities?: readonly ShadowRouterAmbiguity[];
  readonly exclusions?: readonly ShadowRouterExclusion[];
}

type MetricMetadata = Pick<ModelMetadataIndex, 'variants' | 'intelligence' | 'costPerTask' | 'timePerTask'>;
type OwnGroup = ModelGroupProjectionCandidate & Pick<CompiledDeploymentGroup, 'publicModelId' | 'addressable'>;
type Deployment = Pick<CompiledDeployment, 'endpointId' | 'modelId'> & { readonly limits: Pick<CompiledDeployment['limits'], 'contextWindowTokens'> };

/**
 * Build an unaddressed candidate row from every model served on the router's client dialects.
 * Membership is derived, never listed: a model is a member on each dialect where its one own
 * Group binds the capabilities the router declares there and its metadata measures what the
 * strategy reads. It ranks per effort, so no member pins a variant. Only the Engine's ordinary
 * approval code can rank it.
 */
export function resolveShadowRouterPool(input: {
  readonly definition: ShadowRouterDefinition;
  readonly strategy: CompiledModelGroupStrategy;
  readonly tree: StrategyTree;
  readonly metadata: MetricMetadata;
  readonly facts: RouterSelectionFacts;
  readonly groups: ReadonlyMap<string, OwnGroup>;
  readonly deployments: ReadonlyMap<string, Deployment>;
  readonly modelGroupIds: ReadonlySet<string>;
}): ShadowRouterUnavailable | { readonly state: 'resolved'; readonly row: CompiledModelGroup; readonly ambiguities: readonly ShadowRouterAmbiguity[]; readonly exclusions: readonly ShadowRouterExclusion[] } {
  const { definition, strategy, tree, metadata, facts, groups, deployments, modelGroupIds } = input;
  const metrics = STRATEGY_TREE_METRIC_FACTS.filter((metric) => tree.facts[metric] !== undefined);
  if (metrics.length === 0) return { state: 'unavailable', code: 'strategy', diagnostics: ['Strategy reads no reviewed metric'] };
  const dialects = [...definition.clientDialectIds].sort();
  const failures = definition.fallbackEligibleFailureClasses;
  const held = new Map((definition.heldModels ?? []).map(({ modelId, reason }) => [modelId, reason]));
  if (dialects.length === 0 || new Set(dialects).size !== dialects.length || new Set(failures).size !== failures.length
    || failures.some((failure) => !strategy.fallbackEligibleFailureClasses.includes(failure))
    || !Number.isInteger(definition.maxRequestNativeAttempts) || definition.maxRequestNativeAttempts < 1 || definition.maxRequestNativeAttempts > 16
    || !definition.enabled && definition.discovery.listed
    || JSON.stringify(Object.keys(definition.capabilities).sort()) !== JSON.stringify(dialects)
    || new Set(held.keys()).size !== (definition.heldModels ?? []).length
    || [...held].some(([modelId, reason]) => modelId.length === 0 || reason.trim().length === 0 || reason !== reason.trim())) {
    return { state: 'unavailable', code: 'policy', diagnostics: ['Invalid shadow router policy'] };
  }
  const diagnostics: string[] = [];
  const lifecycle = new Map<string, boolean>();
  for (const endpoint of facts.endpoints) {
    if (lifecycle.has(endpoint.endpointId)) diagnostics.push(`Duplicate lifecycle fact: ${endpoint.endpointId}`);
    lifecycle.set(endpoint.endpointId, endpoint.keptSourceDeleted);
  }
  const own = new Map<string, OwnGroup[]>();
  const retired = new Set<string>();
  const models = new Set<string>();
  for (const group of groups.values()) {
    // A capability-only Group is never a binding, so it cannot make a binding ambiguous either.
    if (!group.enabled || group.addressable === false || group.publicModelId.startsWith('aa/') || !dialects.includes(group.clientDialectId)) continue;
    const members = group.deploymentIds.map((id) => deployments.get(id));
    if (members.some((member) => member === undefined || member.modelId !== group.canonicalModelId)) continue;
    const endpointIds = members.map((member) => member!.endpointId);
    for (const id of endpointIds) if (!lifecycle.has(id)) diagnostics.push(`Missing lifecycle evidence: ${id}`);
    models.add(group.canonicalModelId);
    const key = `${group.canonicalModelId}\0${group.clientDialectId}`;
    if (endpointIds.some((id) => lifecycle.get(id) === true)) {
      retired.add(key);
      continue;
    }
    const candidates = own.get(key) ?? [];
    candidates.push(group);
    own.set(key, candidates);
  }
  if (diagnostics.length > 0) return { state: 'unavailable', code: 'selection-facts', diagnostics: [...new Set(diagnostics)].sort() };
  const ambiguities: ShadowRouterAmbiguity[] = [];
  const exclusions: ShadowRouterExclusion[] = [];
  const exclude = (modelId: string, reason: ShadowRouterExclusion['reason'], causeDialectIds: readonly string[],
    detail: Pick<ShadowRouterExclusion, 'lackingCapabilities'> = {}) => {
    if (causeDialectIds.length > 0) exclusions.push({ modelId, causeDialectIds, reason, ...detail });
  };
  const measured = (modelId: string, variantId: string) => metrics.every((metric) => {
    if (metric === 'intelligence') return metadata.intelligence(modelId, variantId)?.estimated === false;
    if (metric === 'cost-per-task') return metadata.costPerTask(modelId, variantId) != null;
    return metadata.timePerTask(modelId, variantId) != null;
  });
  const filters: StrategyTree | undefined = tree.strategy.pipeline.some((step) => 'filter' in step)
    ? { ...tree, strategy: { pipeline: tree.strategy.pipeline.filter((step) => 'filter' in step) } } : undefined;
  const passes = (modelId: string, variantId: string) => {
    const value = (metric: (typeof metrics)[number]) => metric === 'intelligence' ? metadata.intelligence(modelId, variantId)!.value
      : metric === 'cost-per-task' ? Number(metadata.costPerTask(modelId, variantId)!.usd) : metadata.timePerTask(modelId, variantId)!.seconds;
    const facts = Object.fromEntries(metrics.map((metric) => [metric, { value: value(metric) }]));
    return evaluateStrategyTree(filters!, [{ modelId }], { members: new Map([[modelId, facts]]) }).ranked.length === 1;
  };
  // Each model's own Group on each dialect, or undefined where it is not a member there.
  const eligible = [...models].sort().flatMap((modelId) => {
    const served = dialects.filter((dialect) => own.has(`${modelId}\0${dialect}`) || retired.has(`${modelId}\0${dialect}`));
    if (held.has(modelId)) {
      exclude(modelId, 'held', served);
      return [];
    }
    // Each request ranks a member at one of its measured variants, so a member must be
    // measured at some variant and, under a filter, pass it there to belong at all.
    const known = metadata.variants(modelId);
    if (known === undefined || known.length === 0) {
      exclude(modelId, 'no-ranking-variant', served);
      return [];
    }
    const scored = known.filter((variant) => measured(modelId, variant.variantId));
    if (scored.length === 0) {
      exclude(modelId, 'missing-metric', served);
      return [];
    }
    // The (model, effort) candidates this model offers the router's ranking.
    const ranked = filters === undefined ? scored.length : scored.filter((variant) => passes(modelId, variant.variantId)).length;
    if (ranked === 0) {
      exclude(modelId, 'filter', served);
      return [];
    }
    exclude(modelId, 'retired-endpoint', dialects.filter((dialect) => retired.has(`${modelId}\0${dialect}`) && !own.has(`${modelId}\0${dialect}`)));
    const groupsByDialect = dialects.map((dialect) => {
      const entries = own.get(`${modelId}\0${dialect}`) ?? [];
      const preferred = definition.preferredAddresses?.[modelId];
      if (entries.length > 1 && preferred !== undefined) {
        const matching = entries.filter((group) => group.publicModelId === preferred);
        if (matching.length === 1) return matching[0];
      }
      if (entries.length > 1) ambiguities.push({ modelId, clientDialectId: dialect, groupIds: entries.map((group) => group.groupId).sort() });
      return entries.length === 1 ? entries[0] : undefined;
    });
    return groupsByDialect.some((group) => group !== undefined) ? [{ modelId, ranked, groups: groupsByDialect }] : [];
  });
  // On each dialect every member shares one projection contract: keep the contract most members
  // use and leave out, on that dialect only, the models on another. A tie keeps the contract whose
  // members offer more ranked (model, effort) candidates, then the lexically first contract.
  const contracts: (string | undefined)[] = [];
  for (const index of dialects.keys()) {
    const counts = new Map<string, { members: number; ranked: number }>();
    for (const member of eligible) {
      const bound = member.groups[index];
      if (bound === undefined) continue;
      const contract = contractJson(bound);
      const count = counts.get(contract) ?? { members: 0, ranked: 0 };
      counts.set(contract, { members: count.members + 1, ranked: count.ranked + member.ranked });
    }
    const [kept] = [...counts].sort(([leftContract, left], [rightContract, right]) =>
      right.members - left.members || right.ranked - left.ranked || (leftContract < rightContract ? -1 : leftContract > rightContract ? 1 : 0));
    contracts.push(kept?.[0]);
  }
  const members = eligible.flatMap(({ modelId, groups: bound }) => {
    const conflicting = dialects.filter((_, index) => bound[index] !== undefined && contractJson(bound[index]) !== contracts[index]);
    exclude(modelId, 'projection-contract', conflicting);
    // A member must have every capability the router promises on a dialect to serve it there.
    const lacking = Object.fromEntries(dialects.flatMap((dialect, index) => {
      if (bound[index] === undefined || conflicting.includes(dialect)) return [];
      const missing = definition.capabilities[dialect]!.filter((capability) => !bound[index]!.capabilities.includes(capability));
      return missing.length === 0 ? [] : [[dialect, missing]];
    }));
    if (Object.keys(lacking).length > 0) exclude(modelId, 'capability', Object.keys(lacking), { lackingCapabilities: lacking });
    const deploymentGroups = dialects.flatMap((dialect, index) => bound[index] === undefined || conflicting.includes(dialect) || dialect in lacking ? []
      : [{ clientDialectId: dialect, groupId: bound[index].groupId }]);
    const providers = definition.memberProviders?.[modelId];
    return deploymentGroups.length === 0 ? [] : [{ modelId, deploymentGroups, ...(providers && { providers: [...providers] }) }];
  });
  if (members.length === 0) return { state: 'unavailable', code: 'no-candidates', diagnostics: ['No qualifying own Groups on any required dialect'], ambiguities, exclusions };
  const { clientDialectIds: _dialects, capabilities: _capabilities, heldModels: _held, preferredAddresses: _addresses, memberProviders: _providers, strategyRef, ...policy } = definition;
  const capacity = modelGroupAttemptBudgetMaximum(strategy.maximumNativeAttempts, dialects.map((dialect) => members.flatMap((member) =>
    member.deploymentGroups.filter((entry) => entry.clientDialectId === dialect).map((entry) => groups.get(entry.groupId)!.totalNativeAttemptCeiling)))
    .filter((ceilings) => ceilings.length > 0));
  const maxRequestNativeAttempts = Math.min(definition.maxRequestNativeAttempts, capacity);
  const authored: ModelGroup = { ...policy, strategyRef, candidateCoverage: 'per-dialect', models: members, maxRequestNativeAttempts };
  try {
    const clientDialects = projectModelGroupDialects(authored, strategy, groups, modelGroupIds, deployments, (detail) => new Error(detail));
    return { state: 'resolved', ambiguities, exclusions, row: { ...policy, candidateCoverage: 'per-dialect', models: members, maxRequestNativeAttempts, clientDialects, strategySource: 'reviewed', modelGroupStrategy: strategy } };
  } catch (error) {
    return { state: 'unavailable', code: 'incompatible-groups', diagnostics: [String(error)], ambiguities, exclusions };
  }
}
