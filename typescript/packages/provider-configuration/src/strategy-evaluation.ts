import { assertNever } from '@tokedex/core';

import type { ModelMetadataVariant } from './model-metadata.js';
import type { StrategyFact, StrategyPredicate, StrategySortKey, StrategyThreshold, StrategyTree } from './strategy-tree.js';
export type StrategyTreeMemberExclusionReason = 'missing-price' | 'disagreeing-prices' | 'no-ranking-variant' | 'unknown-variant' | 'no-published-index' | 'estimated-index' | 'no-published-task-metric';
export interface TrustedModelMetadata {
  readonly modelMetadataContentDigest: string;
  readonly publishedMetrics: readonly string[];
  price(endpointId: string): { readonly input: string; readonly output: string } | undefined;
  intelligence(modelId: string, variantId: string): { readonly value: number; readonly estimated: boolean } | null | undefined;
  /** Null for a known variant with no published cost per task; undefined for an unknown variant. */
  costPerTask(modelId: string, variantId: string): { readonly usd: string } | null | undefined;
  /** Null for a known variant with no published time per task; undefined for an unknown variant. */
  timePerTask(modelId: string, variantId: string): { readonly seconds: number } | null | undefined;
  /** A known model's sealed variants, sorted by id; undefined for an unknown model. */
  variants(modelId: string): readonly ModelMetadataVariant[] | undefined;
}
export type StrategyTaskMetricFact = 'cost-per-task' | 'time-per-task';
export interface ModelGroupRankingIdentity { readonly publicModelId: string; readonly modelGroupId: string }
export type MemberRankingFact = { readonly value: number } | { readonly gap: StrategyTreeMemberExclusionReason };

export const consumedPriceFields = ['input', 'output'] as const;

export function memberPriceValue(
  priceBlend: { readonly inputWeight: number; readonly outputWeight: number },
  endpointIds: readonly string[],
  metadata: TrustedModelMetadata | undefined,
): MemberRankingFact {
  const prices = endpointIds.map((endpointId) => metadata?.price(endpointId));
  const first = prices[0];
  if (first === undefined || prices.some((price) => price === undefined)) return { gap: 'missing-price' };
  const input = Number(first.input), output = Number(first.output);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return { gap: 'missing-price' };
  if (prices.some((price) => consumedPriceFields.some((field) => price![field] !== first[field]))) return { gap: 'disagreeing-prices' };
  const { inputWeight, outputWeight } = priceBlend;
  return { value: (input * inputWeight + output * outputWeight) / (inputWeight + outputWeight) };
}

/** Selected published inputs, including absence, shared with offline validity planning. */
export function memberIntelligenceInputs(
  member: { readonly modelId: string; readonly rankingVariantId?: string | undefined },
  metadata: TrustedModelMetadata | undefined,
): { readonly gap: 'no-ranking-variant' | 'unknown-variant' } | { readonly index: { readonly value: number; readonly estimated: boolean } | null } {
  const variantId = member.rankingVariantId;
  if (variantId === undefined) return { gap: 'no-ranking-variant' };
  const index = metadata?.intelligence(member.modelId, variantId);
  if (index === undefined) return { gap: 'unknown-variant' };
  return { index: index === null ? null : { value: index.value, estimated: index.estimated } };
}

export function memberIntelligenceValue(
  member: { readonly modelId: string; readonly rankingVariantId?: string | undefined },
  metadata: TrustedModelMetadata | undefined,
): MemberRankingFact {
  const inputs = memberIntelligenceInputs(member, metadata);
  if ('gap' in inputs) return inputs;
  const { index } = inputs;
  if (index === null || !Number.isFinite(index.value)) return { gap: 'no-published-index' };
  return index.estimated ? { gap: 'estimated-index' } : { value: index.value };
}

/** A task metric's published input at the member's ranking variant, including absence. */
export function memberTaskMetricInputs(
  fact: StrategyTaskMetricFact,
  member: { readonly modelId: string; readonly rankingVariantId?: string | undefined },
  metadata: TrustedModelMetadata | undefined,
): { readonly gap: 'no-ranking-variant' | 'unknown-variant' } | { readonly value: { readonly usd: string } | { readonly seconds: number } | null } {
  const variantId = member.rankingVariantId;
  if (variantId === undefined) return { gap: 'no-ranking-variant' };
  const value = fact === 'cost-per-task' ? metadata?.costPerTask(member.modelId, variantId) : metadata?.timePerTask(member.modelId, variantId);
  return value === undefined ? { gap: 'unknown-variant' } : { value };
}

/** Cost and time per task rank only at a pinned variant: no effort-aware fallback reads them. */
export function memberTaskMetricValue(
  fact: StrategyTaskMetricFact,
  member: { readonly modelId: string; readonly rankingVariantId?: string | undefined },
  metadata: TrustedModelMetadata | undefined,
): MemberRankingFact {
  const inputs = memberTaskMetricInputs(fact, member, metadata);
  if ('gap' in inputs) return inputs;
  if (inputs.value === null) return { gap: 'no-published-task-metric' };
  const value = 'usd' in inputs.value ? Number(inputs.value.usd) : inputs.value.seconds;
  return Number.isFinite(value) ? { value } : { gap: 'no-published-task-metric' };
}

export interface StrategyTreeMember {
  readonly modelId: string;
  readonly rankingVariantId?: string | undefined;
}
/** A fact a member lacks reads as that fact's gap, as for a member with no facts. */
export type StrategyTreeMemberFacts = Readonly<Partial<Record<StrategyFact, MemberRankingFact>>> & {
  /** The measured variant selected dynamically for this ranking, if any. */
  readonly rankingVariantId?: string;
};
export interface StrategyTreeFactSources {
  readonly price?: TrustedModelMetadata;
  /** Each metric-bound fact reads the metadata that publishes the declared metric. */
  readonly intelligence?: ReadonlyMap<string, TrustedModelMetadata>;
  readonly 'cost-per-task'?: ReadonlyMap<string, TrustedModelMetadata>;
  readonly 'time-per-task'?: ReadonlyMap<string, TrustedModelMetadata>;
}

/** Every fact read from one installed metadata artifact, each metric-bound fact keyed by the metrics it publishes. */
export function strategyTreeFactSources(metadata: TrustedModelMetadata | undefined): StrategyTreeFactSources {
  if (metadata === undefined) return {};
  const byMetric = new Map(metadata.publishedMetrics.map((metric) => [metric, metadata] as const));
  return { price: metadata, intelligence: byMetric, 'cost-per-task': byMetric, 'time-per-task': byMetric };
}

/** Resolve the declared sources at load; the evaluator reads only these captured values. */
export function strategyTreeMemberFacts(
  tree: StrategyTree,
  member: StrategyTreeMember,
  endpointIds: readonly string[],
  sources: StrategyTreeFactSources,
): StrategyTreeMemberFacts {
  let price: MemberRankingFact;
  switch (tree.facts.price?.source) {
    case 'token-blend': price = memberPriceValue(tree.facts.price.priceBlend, endpointIds, sources.price); break;
    default: price = { gap: 'missing-price' };
  }
  const declared = (fact: 'intelligence' | StrategyTaskMetricFact) => {
    const metric = tree.facts[fact]?.metric;
    return metric === undefined ? undefined : sources[fact]?.get(metric);
  };
  return {
    price,
    intelligence: memberIntelligenceValue(member, declared('intelligence')),
    'cost-per-task': memberTaskMetricValue('cost-per-task', member, declared('cost-per-task')),
    'time-per-task': memberTaskMetricValue('time-per-task', member, declared('time-per-task')),
  };
}

export interface StrategyTreeEvaluationFacts {
  readonly members: ReadonlyMap<string, StrategyTreeMemberFacts>;
  readonly strategy?: { readonly source: 'reviewed' | 'operator'; readonly id: string; readonly digest: string };
}
export interface StrategyTreeSelectionKeys {
  readonly price?: number;
  readonly intelligence?: number;
  readonly 'cost-per-task'?: number;
  readonly 'time-per-task'?: number;
}
type StrategyLeaf = Exclude<StrategyPredicate, { readonly and: readonly StrategyPredicate[] } | { readonly provider: unknown }>;
export type StrategyTreeExclusion =
  | { readonly modelId: string; readonly rule: string; readonly reason: 'missing-fact'; readonly fact: StrategyFact; readonly detail: StrategyTreeMemberExclusionReason }
  | { readonly modelId: string; readonly rule: string; readonly reason: 'filter'; readonly test: StrategyLeaf; readonly actual: number };
export type StrategyTreeMemberExplanation = { readonly rankingVariantId?: string } & (
  | ExplanationExclusion
  | { readonly model: string; readonly outcome: 'ranked'; readonly position: number; readonly metrics: StrategyTreeSelectionKeys }
);
type ExplanationExclusion<Exclusion extends StrategyTreeExclusion = StrategyTreeExclusion> = Exclusion extends StrategyTreeExclusion
  ? Omit<Exclusion, 'modelId'> & { readonly model: string; readonly outcome: 'excluded' } : never;
export interface StrategyTreeEvaluation<Member extends StrategyTreeMember> {
  readonly ranked: readonly Member[];
  readonly excluded: readonly StrategyTreeExclusion[];
  readonly explanation: { readonly strategy?: StrategyTreeEvaluationFacts['strategy']; readonly members: readonly StrategyTreeMemberExplanation[] };
}


function leafRule(predicate: StrategyLeaf): { readonly field: StrategyFact; readonly threshold: StrategyThreshold } {
  if (Object.keys(predicate).length !== 1) throw new Error('Unsupported strategy-tree node');
  if ('intelligence' in predicate) return { field: 'intelligence', threshold: predicate.intelligence };
  if ('price' in predicate) return { field: 'price', threshold: predicate.price };
  if ('cost-per-task' in predicate) return { field: 'cost-per-task', threshold: predicate['cost-per-task'] };
  if ('time-per-task' in predicate) return { field: 'time-per-task', threshold: predicate['time-per-task'] };
  return assertNever(predicate, 'Unsupported strategy-tree node');
}

function sortRule(key: StrategySortKey): { readonly field: StrategyFact; readonly direction: 'asc' | 'desc' } {
  if (Object.keys(key).length !== 1) throw new Error('Unsupported strategy-tree node');
  if ('intelligence' in key) return { field: 'intelligence', direction: key.intelligence };
  if ('price' in key) return { field: 'price', direction: key.price };
  if ('cost-per-task' in key) return { field: 'cost-per-task', direction: key['cost-per-task'] };
  if ('time-per-task' in key) return { field: 'time-per-task', direction: key['time-per-task'] };
  return assertNever(key, 'Unsupported strategy-tree node');
}

/** The fact a member without captured facts has, and the gap a non-finite captured value becomes. */
function absentFact(member: StrategyTreeMember, field: StrategyFact): MemberRankingFact {
  switch (field) {
    case 'price': return { gap: 'missing-price' };
    case 'intelligence': return memberIntelligenceValue(member, undefined);
    case 'cost-per-task': case 'time-per-task': return memberTaskMetricValue(field, member, undefined);
    default: return assertNever(field, 'Unsupported strategy-tree node');
  }
}
const NON_FINITE_GAP = {
  price: 'missing-price', intelligence: 'no-published-index', 'cost-per-task': 'no-published-task-metric', 'time-per-task': 'no-published-task-metric',
} as const satisfies Record<StrategyFact, StrategyTreeMemberExclusionReason>;

function freezeOwned<Value>(value: Value): Value {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeOwned(child);
    Object.freeze(value);
  }
  return value;
}

/** Evaluate a validated tree independently of its author or trust source. */
export function evaluateStrategyTree<Member extends StrategyTreeMember>(
  tree: StrategyTree,
  members: readonly Member[],
  facts: StrategyTreeEvaluationFacts,
): StrategyTreeEvaluation<Member> {
  if (new Set(members.map((member) => member.modelId)).size !== members.length) throw new Error('Strategy-tree members must have unique model ids');
  const references = new Map<StrategyFact, string>();
  const reference = (predicate: StrategyPredicate, path: string): void => {
    if ('and' in predicate) predicate.and.forEach((child, index) => reference(child, `${path}/and/${index}`));
    else if ('provider' in predicate) {
      const selection = predicate.provider;
      if (Object.keys(predicate).length !== 1 || selection === null || typeof selection !== 'object'
        || Object.keys(selection).length !== 1 || !Array.isArray(selection.in) || !selection.in.every((id) => typeof id === 'string' && id.length > 0)) {
        throw new Error('Unsupported strategy-tree node');
      }
    }
    else {
      const { field } = leafRule(predicate);
      if (!references.has(field)) references.set(field, `${path}/${field}`);
    }
  };
  let sort: readonly ReturnType<typeof sortRule>[] = [];
  let sortPath = '';
  tree.strategy.pipeline.forEach((step, index) => {
    const path = `/strategy/pipeline/${index}`;
    if ('filter' in step) reference(step.filter, `${path}/filter`);
    else {
      sort = step.sort.map(sortRule);
      sortPath = `${path}/sort`;
      sort.forEach(({ field }, keyIndex) => {
        if (!references.has(field)) references.set(field, `${sortPath}/${keyIndex}/${field}`);
      });
    }
  });
  const memberFact = (member: Member, field: StrategyFact): MemberRankingFact => {
    const fact = facts.members.get(member.modelId)?.[field] ?? absentFact(member, field);
    return 'value' in fact && !Number.isFinite(fact.value) ? { gap: NON_FINITE_GAP[field] } : fact;
  };
  const value = (member: Member, field: StrategyFact): number => (memberFact(member, field) as { readonly value: number }).value;
  const failed = (member: Member, predicate: StrategyPredicate, path: string): StrategyTreeExclusion | undefined => {
    // Provider authority is applied to deployments at execution, never to model facts.
    if ('provider' in predicate) return;
    if ('and' in predicate) {
      for (const [index, child] of predicate.and.entries()) {
        const exclusion = failed(member, child, `${path}/and/${index}`);
        if (exclusion !== undefined) return exclusion;
      }
      return;
    }
    const { field, threshold } = leafRule(predicate);
    const actual = value(member, field);
    const matches = '>=' in threshold ? actual >= threshold['>='] : '<=' in threshold ? actual <= threshold['<=']
      : '>' in threshold ? actual > threshold['>'] : '<' in threshold ? actual < threshold['<'] : assertNever(threshold, 'Unsupported strategy-tree node');
    if (!matches) return { modelId: member.modelId, rule: `${path}/${field}`, reason: 'filter', test: { [field]: { ...threshold } } as StrategyLeaf, actual };
    return undefined;
  };
  const excluded: StrategyTreeExclusion[] = [];
  let ranked = members.filter((member) => {
    for (const [field, rule] of references) {
      const fact = memberFact(member, field);
      if ('gap' in fact) {
        excluded.push({ modelId: member.modelId, rule, reason: 'missing-fact', fact: field, detail: fact.gap });
        return false;
      }
    }
    for (const [index, step] of tree.strategy.pipeline.entries()) {
      if (!('filter' in step)) continue;
      const exclusion = failed(member, step.filter, `/strategy/pipeline/${index}/filter`);
      if (exclusion !== undefined) { excluded.push(exclusion); return false; }
    }
    return true;
  });
  if (sort.length > 0) {
    ranked = ranked.map((member, index) => ({ member, index })).sort((left, right) => {
      for (const { field, direction } of sort) {
        const difference = value(left.member, field) - value(right.member, field);
        if (difference !== 0) return direction === 'asc' ? difference : -difference;
      }
      return left.index - right.index;
    }).map(({ member }) => member);
  }
  const explanations = new Map<string, StrategyTreeMemberExplanation>(excluded.map(({ modelId, ...exclusion }) => [modelId, { ...exclusion, model: modelId, outcome: 'excluded' }]));
  ranked.forEach((member, index) => {
    const metrics: { -readonly [Key in keyof StrategyTreeSelectionKeys]: StrategyTreeSelectionKeys[Key] } = {};
    for (const { field } of sort) metrics[field] = value(member, field);
    explanations.set(member.modelId, { model: member.modelId, outcome: 'ranked', position: index + 1, metrics });
  });
  return Object.freeze({
    ranked: Object.freeze(ranked),
    excluded: freezeOwned(excluded),
    explanation: freezeOwned({ ...(facts.strategy === undefined ? {} : { strategy: { ...facts.strategy } }), members: members.map(({ modelId }) => {
      const entry = explanations.get(modelId)!;
      const variant = facts.members.get(modelId)?.rankingVariantId;
      return variant === undefined ? entry : { ...entry, rankingVariantId: variant };
    }) }),
  });
}
