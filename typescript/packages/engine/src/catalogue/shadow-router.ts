import type { CompiledDeployment, CompiledDeploymentGroup, CompiledModelGroup, CompiledModelGroupStrategy, ModelGroup } from '@tokedex/provider-configuration';
import { modelGroupAttemptBudgetMaximum, projectionContractJson as contractJson, projectModelGroupDialects, type ModelGroupProjectionCandidate } from '@tokedex/provider-configuration/model-group-projection';
import { AA_REASONING_EFFORTS, evaluateStrategyTree, STRATEGY_TREE_METRIC_FACTS, type StrategyTree } from '@tokedex/provider-configuration/strategy';
import type { ModelMetadataIndex, ModelMetadataVariant } from '@tokedex/provider-configuration/model-metadata';

/** Shadow intent projected from reviewed exposures; not a new serving or operator format. */
export type ShadowRouterDefinition = Pick<ModelGroup, 'modelGroupId' | 'publicModelId' | 'enabled' | 'discovery' | 'maxRequestNativeAttempts' | 'fallbackEligibleFailureClasses'> & {
  readonly strategyRef: Exclude<ModelGroup['strategyRef'], { operator: unknown }>;
  readonly clientDialectIds: readonly string[];
  /** Rank each member at the effort a request is served at, so no member pins a variant. */
  readonly perEffort?: true;
  /** Reviewed models left out of this router; each must still be a pool candidate. */
  readonly excludedModels?: readonly { readonly modelId: string; readonly reason: string }[];
};

/** The portable view of the separately build-sealed review facts. */
export interface RouterSelectionFacts {
  readonly revisionInputs: { readonly catalogueRevision: string; readonly configurationContentDigest: string; readonly modelMetadataContentDigest: string };
  readonly variants: readonly ({ readonly modelId: string; readonly variantId: string } & (
    | { readonly coverage: 'missing' }
    | { readonly coverage: 'reviewed'; readonly shownOnAaSite: boolean; readonly deprecated: boolean | null | 'conflicting' }
  ))[];
  readonly endpoints: readonly { readonly endpointId: string; readonly keptSourceDeleted: boolean }[];
}

export interface ShadowRouterAmbiguity {
  readonly modelId: string;
  readonly clientDialectId: string;
  readonly groupIds: readonly string[];
}

/**
 * A catalogue model left out of the router on every client dialect, because members all
 * serve the same dialects. `causeDialectIds` names the dialects that caused it. Ambiguous
 * bindings are reported separately.
 */
export interface ShadowRouterExclusion {
  readonly modelId: string;
  readonly causeDialectIds: readonly string[];
  readonly reason: 'no-current-variant' | 'no-ranking-variant' | 'missing-metric' | 'missing-dialect' | 'retired-endpoint' | 'projection-contract' | 'capability' | 'filter' | 'excluded';
  /** For `capability`: the router capabilities the model lacks, by dialect. */
  readonly lackingCapabilities?: Readonly<Record<string, readonly string[]>>;
  /** For `excluded`: the reviewed reason from the router definition. */
  readonly note?: string;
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
 * The variant a model ranks at when the site displays none: its only current variant,
 * else its one reasoning variant at the highest AA effort.
 */
function rankingVariant(known: readonly ModelMetadataVariant[] | undefined, current: readonly string[]): string | undefined {
  if (current.length === 1) return current[0];
  const level = (variantId: string) => {
    const variant = known?.find((entry) => entry.variantId === variantId);
    return variant?.reasoning === true && variant.effort !== null ? AA_REASONING_EFFORTS.indexOf(variant.effort) : -1;
  };
  const top = Math.max(...current.map(level));
  const best = current.filter((variantId) => level(variantId) === top);
  return top >= 0 && best.length === 1 ? best[0] : undefined;
}

/** Build an unaddressed candidate row from every current catalogue model. Only the Engine's ordinary approval code can rank it. */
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
  if (dialects.length === 0 || new Set(dialects).size !== dialects.length || new Set(failures).size !== failures.length
    || failures.some((failure) => !strategy.fallbackEligibleFailureClasses.includes(failure))
    || !Number.isInteger(definition.maxRequestNativeAttempts) || definition.maxRequestNativeAttempts < 1 || definition.maxRequestNativeAttempts > 16
    || !definition.enabled && definition.discovery.listed) {
    return { state: 'unavailable', code: 'policy', diagnostics: ['Invalid shadow router policy'] };
  }
  const diagnostics: string[] = [];
  const displayed = new Map<string, string>();
  const current = new Map<string, string[]>();
  const variants = new Set<string>();
  for (const fact of facts.variants) {
    const key = `${fact.modelId}\0${fact.variantId}`;
    if (variants.has(key)) diagnostics.push(`Duplicate selection fact: ${fact.modelId}/${fact.variantId}`);
    variants.add(key);
    if (!current.has(fact.modelId)) current.set(fact.modelId, []);
    if (fact.coverage === 'missing') diagnostics.push(`Missing display evidence: ${fact.modelId}/${fact.variantId}`);
    else if (fact.deprecated === 'conflicting') diagnostics.push(`Conflicting deprecation evidence: ${fact.modelId}/${fact.variantId}`);
    else {
      if (fact.deprecated === false) current.get(fact.modelId)!.push(fact.variantId);
      if (fact.shownOnAaSite) {
        if (fact.deprecated !== false || !metadata.variants(fact.modelId)?.some((variant) => variant.variantId === fact.variantId)) {
          diagnostics.push(`Invalid displayed variant: ${fact.modelId}/${fact.variantId}`);
        }
        if (displayed.has(fact.modelId)) diagnostics.push(`Multiple displayed variants: ${fact.modelId}`);
        displayed.set(fact.modelId, fact.variantId);
      }
    }
  }
  const lifecycle = new Map<string, boolean>();
  for (const endpoint of facts.endpoints) {
    if (lifecycle.has(endpoint.endpointId)) diagnostics.push(`Duplicate lifecycle fact: ${endpoint.endpointId}`);
    lifecycle.set(endpoint.endpointId, endpoint.keptSourceDeleted);
  }
  const own = new Map<string, OwnGroup[]>();
  const retired = new Set<string>();
  for (const group of groups.values()) {
    // A capability-only Group is never a binding, so it cannot make a binding ambiguous either.
    if (!group.enabled || group.addressable === false || group.publicModelId.startsWith('aa/') || !dialects.includes(group.clientDialectId)) continue;
    const members = group.deploymentIds.map((id) => deployments.get(id));
    if (members.some((member) => member === undefined || member.modelId !== group.canonicalModelId)) continue;
    const endpointIds = members.map((member) => member!.endpointId);
    for (const id of endpointIds) if (!lifecycle.has(id)) diagnostics.push(`Missing lifecycle evidence: ${id}`);
    const key = `${group.canonicalModelId}\0${group.clientDialectId}`;
    if (endpointIds.some((id) => lifecycle.get(id) === true)) {
      retired.add(key);
      continue;
    }
    const candidates = own.get(key) ?? [];
    candidates.push(group);
    own.set(key, candidates);
  }
  // A model with own Groups but no selection facts has no current variant; report it rather than skip it.
  for (const key of [...own.keys(), ...retired]) {
    const modelId = key.slice(0, key.indexOf('\0'));
    if (!current.has(modelId)) current.set(modelId, []);
  }
  if (diagnostics.length > 0) return { state: 'unavailable', code: 'selection-facts', diagnostics: [...new Set(diagnostics)].sort() };
  const ambiguities: ShadowRouterAmbiguity[] = [];
  const exclusions: ShadowRouterExclusion[] = [];
  const exclude = (modelId: string, reason: ShadowRouterExclusion['reason'], causeDialectIds: readonly string[] = dialects,
    detail: Pick<ShadowRouterExclusion, 'lackingCapabilities' | 'note'> = {}): [] => {
    if (causeDialectIds.length > 0) exclusions.push({ modelId, causeDialectIds, reason, ...detail });
    return [];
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
  const excluded = new Map((definition.excludedModels ?? []).map(({ modelId, reason }) => [modelId, reason]));
  const stale = [...excluded.keys()].filter((modelId) => !current.has(modelId));
  if (excluded.size !== (definition.excludedModels ?? []).length || stale.length > 0) {
    return { state: 'unavailable', code: 'policy', diagnostics: [`Excluded models must be distinct pool candidates: ${stale.join(', ')}`] };
  }
  const eligible = [...current.keys()].sort().flatMap((modelId) => {
    if (excluded.has(modelId)) return exclude(modelId, 'excluded', dialects, { note: excluded.get(modelId)! });
    const live = current.get(modelId)!;
    if (live.length === 0) return exclude(modelId, 'no-current-variant');
    let variantId: string | undefined;
    if (definition.perEffort) {
      // Requests rank across every variant the metadata lists, so a model with a non-current one
      // has no variant set to rank on and is excluded as no-ranking-variant.
      const known = metadata.variants(modelId);
      if (known === undefined || known.some((variant) => !live.includes(variant.variantId))) return exclude(modelId, 'no-ranking-variant');
      const scored = live.filter((id) => measured(modelId, id));
      if (scored.length === 0) return exclude(modelId, 'missing-metric');
      // Each request ranks a member at one variant, so a member must pass the
      // router's filter at some current measured variant to belong at all.
      if (filters !== undefined && !scored.some((id) => passes(modelId, id))) return exclude(modelId, 'filter');
    } else {
      variantId = displayed.get(modelId) ?? rankingVariant(metadata.variants(modelId), live);
      if (variantId === undefined) return exclude(modelId, 'no-ranking-variant');
      if (!measured(modelId, variantId)) return exclude(modelId, 'missing-metric');
    }
    const bindings = dialects.map((dialect) => own.get(`${modelId}\0${dialect}`) ?? []);
    // A missing dialect takes precedence over ambiguity on any other dialect.
    const missing = dialects.filter((_, index) => bindings[index]!.length === 0);
    if (missing.length > 0) {
      exclude(modelId, 'retired-endpoint', missing.filter((dialect) => retired.has(`${modelId}\0${dialect}`)));
      exclude(modelId, 'missing-dialect', missing.filter((dialect) => !retired.has(`${modelId}\0${dialect}`)));
      return [];
    }
    if (bindings.some((entries) => entries.length > 1)) {
      for (const [index, entries] of bindings.entries()) {
        if (entries.length > 1) ambiguities.push({ modelId, clientDialectId: dialects[index]!, groupIds: entries.map((group) => group.groupId).sort() });
      }
      return [];
    }
    return [{ modelId, ...(variantId === undefined ? {} : { rankingVariantId: variantId }), groups: bindings.map((entries) => entries[0]!) }];
  });
  // Every member of one API shares one projection contract: keep the contract most members
  // use and leave out the models on another. A tie has no such contract.
  const contracts: string[] = [];
  for (const index of dialects.keys()) {
    const counts = new Map<string, number>();
    for (const member of eligible) {
      const contract = contractJson(member.groups[index]!);
      counts.set(contract, (counts.get(contract) ?? 0) + 1);
    }
    const ranked = [...counts].sort(([, a], [, b]) => b - a);
    if (ranked.length > 1 && ranked[0]![1] === ranked[1]![1]) {
      return { state: 'unavailable', code: 'incompatible-groups', diagnostics: [`No majority projection contract on client dialect ${dialects[index]}`], ambiguities, exclusions };
    }
    contracts.push(ranked[0]?.[0] ?? '');
  }
  const compatible = eligible.filter(({ modelId, groups: bound }) => {
    const conflicting = dialects.filter((_, index) => contractJson(bound[index]!) !== contracts[index]);
    if (conflicting.length === 0) return true;
    exclude(modelId, 'projection-contract', conflicting);
    return false;
  });
  // Admitting a model must not remove a capability the router already has. The router's
  // existing capabilities are those its site-displayed members share; a model lacking one is left out.
  // Without a displayed member there is no such baseline, so the router fails closed.
  const shown = compatible.filter((member) => displayed.has(member.modelId));
  if (compatible.length > 0 && shown.length === 0) {
    return { state: 'unavailable', code: 'policy', diagnostics: ['No site-displayed member to take existing router capabilities from'], ambiguities, exclusions };
  }
  const existing = dialects.map((_, index) => (shown[0]?.groups[index]?.capabilities ?? [])
    .filter((capability) => shown.every((member) => member.groups[index]!.capabilities.includes(capability))));
  const models = compatible.flatMap(({ modelId, rankingVariantId, groups: bound }) => {
    const lacking = Object.fromEntries(dialects.flatMap((dialect, index) => {
      const missing = existing[index]!.filter((capability) => !bound[index]!.capabilities.includes(capability));
      return missing.length === 0 ? [] : [[dialect, missing]];
    }));
    if (Object.keys(lacking).length > 0) return exclude(modelId, 'capability', Object.keys(lacking), { lackingCapabilities: lacking });
    return [{ modelId, ...(rankingVariantId === undefined ? {} : { rankingVariantId }), deploymentGroups: bound.map((group) => ({ clientDialectId: group.clientDialectId, groupId: group.groupId })) }];
  });
  if (models.length === 0) return { state: 'unavailable', code: 'no-candidates', diagnostics: ['No qualifying own Groups on all required dialects'], ambiguities, exclusions };
  const { clientDialectIds: _dialects, perEffort: _perEffort, excludedModels: _excluded, strategyRef, ...policy } = definition;
  const capacity = modelGroupAttemptBudgetMaximum(strategy.maximumNativeAttempts,
    dialects.map((_, index) => models.map((member) => groups.get(member.deploymentGroups[index]!.groupId)!.totalNativeAttemptCeiling)));
  const maxRequestNativeAttempts = Math.min(definition.maxRequestNativeAttempts, capacity);
  const authored: ModelGroup = { ...policy, strategyRef, models, maxRequestNativeAttempts };
  try {
    const clientDialects = projectModelGroupDialects(authored, strategy, groups, modelGroupIds, deployments, (detail) => new Error(detail));
    return { state: 'resolved', ambiguities, exclusions, row: { ...policy, models, maxRequestNativeAttempts, clientDialects, strategySource: 'reviewed', modelGroupStrategy: strategy } };
  } catch (error) {
    return { state: 'unavailable', code: 'incompatible-groups', diagnostics: [String(error)], ambiguities, exclusions };
  }
}
