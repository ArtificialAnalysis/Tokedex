import type { ModelMetadataVariant } from './model-metadata.js';
import { ReasoningEffortSchema, type ReasoningEffort } from './schemas.js';
import {
  evaluateStrategyTree,
  memberIntelligenceValue,
  memberTaskMetricValue,
  strategyTreeMemberFacts,
  type MemberRankingFact,
  type StrategyTreeEvaluation,
  type StrategyTreeEvaluationFacts,
  type StrategyTreeFactSources,
  type StrategyTreeMember,
  type StrategyTreeMemberFacts,
  type StrategyTaskMetricFact,
  type TrustedModelMetadata,
} from './strategy-evaluation.js';
import type { StrategyTree } from './strategy-tree.js';

/** The AA effort vocabulary: the canonical efforts that set a level of reasoning, so not `none` or `minimal`. */
export const AA_REASONING_EFFORTS: readonly ReasoningEffort[] = Object.freeze(ReasoningEffortSchema.options.filter((effort) => effort !== 'none' && effort !== 'minimal'));

const TASK_FACTS = ['cost-per-task', 'time-per-task'] as const;

/** A member a strategy ranks by its measured facts at the request's effort, rather than at one pinned variant. */
function effortAwareMember(tree: StrategyTree, member: StrategyTreeMember): boolean {
  return (tree.facts.intelligence !== undefined || TASK_FACTS.some((fact) => tree.facts[fact] !== undefined)) && member.rankingVariantId === undefined;
}

const NO_VARIANT: MemberRankingFact = Object.freeze({ gap: 'no-ranking-variant' });

/**
 * One measured slot: its Intelligence Index and, for each task metric the
 * strategy reads, that metric at the same variant, so a slot ranks on facts
 * measured at the effort it serves.
 */
interface MeasuredSlot {
  readonly rankingVariantId?: string;
  readonly fact: MemberRankingFact;
  readonly tasks: Readonly<Partial<Record<StrategyTaskMetricFact, MemberRankingFact>>>;
}
const NO_SLOT: MeasuredSlot = Object.freeze({ fact: NO_VARIANT, tasks: Object.freeze({}) });

type TaskSources = Readonly<Partial<Record<StrategyTaskMetricFact, TrustedModelMetadata>>>;

/**
 * What metadata measured for an effort-aware member, as ranking facts. The
 * catalogue states effort and reasoning twice: the served copy on Endpoint
 * variants and the measured copy on model metadata variants. Ranking reads
 * only the measured copy, through `variants()`, never the served one. Whether
 * a deployment accepts an effort still comes from its parameter domain.
 */
export interface EffortAwareScores {
  /** Scores measured with reasoning on at an AA effort, in vocabulary order, with whether the deployment accepts that effort. */
  readonly labelled: readonly ({ readonly effort: ReasoningEffort; readonly accepted: boolean } & MeasuredSlot)[];
  /** The score measured with reasoning on at no stated effort: the provider's default effort. */
  readonly unlabelled?: MeasuredSlot;
  /** The score measured with reasoning off. */
  readonly disabled?: MeasuredSlot;
  /** Whether the deployment accepts any effort parameter. */
  readonly acceptsEffort: boolean;
  readonly unknown?: true;
}

/** One fact per measured slot; two variants in one slot leave no single variant to rank at. */
function slotFact(modelId: string, metadata: TrustedModelMetadata | undefined, tasks: TaskSources, variantIds: readonly string[]): MeasuredSlot | undefined {
  if (variantIds.length === 0) return undefined;
  if (variantIds.length > 1) return { fact: NO_VARIANT, tasks: Object.fromEntries(Object.keys(tasks).map((fact) => [fact, NO_VARIANT])) };
  const member = { modelId, rankingVariantId: variantIds[0]! };
  return {
    rankingVariantId: member.rankingVariantId,
    fact: memberIntelligenceValue(member, metadata),
    tasks: Object.fromEntries((Object.entries(tasks) as [StrategyTaskMetricFact, TrustedModelMetadata][]).map(([fact, source]) => [fact, memberTaskMetricValue(fact, member, source)])),
  };
}

function effortAwareScores(modelId: string, metadata: TrustedModelMetadata | undefined, tasks: TaskSources, acceptedEfforts: readonly string[]): EffortAwareScores {
  // A strategy that reads no Intelligence Index still ranks the variants its task metrics measured.
  const variants = (metadata ?? Object.values(tasks).find((source) => source !== undefined))?.variants(modelId);
  if (variants === undefined) return { labelled: [], acceptsEffort: acceptedEfforts.length > 0, unknown: true };
  const ids = (matches: (variant: ModelMetadataVariant) => boolean) => variants.filter(matches).map((variant) => variant.variantId);
  const labelled = AA_REASONING_EFFORTS.flatMap((effort) => {
    const slot = slotFact(modelId, metadata, tasks, ids((variant) => variant.reasoning && variant.effort === effort));
    return slot === undefined ? [] : [{ effort, accepted: acceptedEfforts.includes(effort), ...slot }];
  });
  const unlabelled = slotFact(modelId, metadata, tasks, ids((variant) => variant.reasoning && variant.effort === null));
  const disabled = slotFact(modelId, metadata, tasks, ids((variant) => !variant.reasoning));
  return {
    labelled, acceptsEffort: acceptedEfforts.length > 0,
    ...(unlabelled === undefined ? {} : { unlabelled }), ...(disabled === undefined ? {} : { disabled }),
  };
}

/**
 * A member's scores depend only on its model id, which facts the strategy
 * declares, their sources and the accepted efforts, so every router and
 * dialect that reads one metadata index shares them. Keyed weakly on that
 * index, like the admitted plan that owns it; mixed or missing sources are
 * never cached.
 */
const SCORES = new WeakMap<TrustedModelMetadata, Map<string, EffortAwareScores>>();

function sharedEffortAwareScores(modelId: string, metadata: TrustedModelMetadata | undefined, tasks: TaskSources, declared: readonly (TrustedModelMetadata | undefined)[], acceptedEfforts: readonly string[]): EffortAwareScores {
  const source = declared[0];
  if (source === undefined || declared.some((entry) => entry !== source)) return effortAwareScores(modelId, metadata, tasks, acceptedEfforts);
  let scores = SCORES.get(source);
  if (scores === undefined) SCORES.set(source, scores = new Map());
  const key = [modelId, metadata === undefined ? '' : 'intelligence', ...Object.keys(tasks), '', ...acceptedEfforts].join('\0');
  let entry = scores.get(key);
  if (entry === undefined) scores.set(key, entry = effortAwareScores(modelId, metadata, tasks, acceptedEfforts));
  return entry;
}

/**
 * What a request's reasoning asks of one effort-aware member: no effort
 * (`best`), a stated effort other than `none` (`effort`, undefined outside the
 * AA vocabulary), thinking disabled, or the provider's default effort, which
 * is unknown when the candidate's codec states none.
 */
export type EffortBasis =
  | { readonly kind: 'best' }
  | { readonly kind: 'effort'; readonly effort?: ReasoningEffort }
  | { readonly kind: 'disabled' }
  | { readonly kind: 'default'; readonly effort?: ReasoningEffort | undefined };

interface Placement {
  /** Its facts in this slot, or the gap that leaves it out of the slot. */
  readonly slot: MeasuredSlot;
  /** Ranked at a score the router did not set the effort for. */
  readonly note?: true;
  /** The effort its ranking chose, which the request must carry. */
  readonly send?: ReasoningEffort;
}

/**
 * `first`, given only for a strategy that ranks by a task metric, names the
 * slot that strategy ranks first among one member's own slots.
 */
function placement(scores: EffortAwareScores, basis: EffortBasis, first?: (slots: readonly MeasuredSlot[]) => number | undefined): Placement {
  if (scores.unknown) return { slot: { fact: { gap: 'unknown-variant' }, tasks: {} } };
  const reasoning = scores.labelled.length > 0;
  // Labelled scores win over a reasoning score with no stated effort.
  const single = reasoning ? undefined : scores.unlabelled;
  // A model measured only with reasoning off keeps that score at any effort.
  if (!reasoning && single === undefined) return { slot: scores.disabled ?? NO_SLOT };
  // Without a measured score in the slot the member is left out of it, never ranked behind the others.
  switch (basis.kind) {
    case 'disabled':
      return { slot: scores.disabled ?? NO_SLOT };
    case 'default':
      return { slot: single ?? scores.labelled.find((entry) => entry.effort === basis.effort) ?? NO_SLOT, note: true };
    case 'effort':
      if (single !== undefined) return scores.acceptsEffort ? { slot: NO_SLOT } : { slot: single, note: true };
      return { slot: scores.labelled.find((entry) => entry.accepted && entry.effort === basis.effort) ?? NO_SLOT };
    case 'best': {
      if (single !== undefined) return { slot: single, note: true };
      const accepted = scores.labelled.filter((entry) => entry.accepted);
      // Scores decide, never the effort's level; a tie keeps the lower effort, earlier in vocabulary order.
      let top: (typeof accepted)[number] | undefined;
      for (const entry of accepted) if ('value' in entry.fact && (top === undefined || !('value' in top.fact) || entry.fact.value > top.fact.value)) top = entry;
      // A task-metric strategy chooses the effort as it ranks members, so a threshold then a cost
      // sort takes the cheapest effort that meets the threshold. One that ranks none of them leaves
      // the highest-scoring effort to name the exclusion.
      const chosen = first === undefined ? top : accepted[first(accepted) ?? -1];
      if (chosen !== undefined) return { slot: chosen, send: chosen.effort };
      // With no usable score the first accepted effort still ranks, so its exclusion names the gap.
      return { slot: top ?? accepted[0] ?? NO_SLOT };
    }
  }
}

/** Every member's ranking facts at load, with what metadata measured for each effort-aware one. */
export interface EffortRankingTable {
  readonly members: readonly { readonly modelId: string; readonly facts: StrategyTreeMemberFacts; readonly scores?: EffortAwareScores }[];
}

/** One ranking, and what each member ranked in it needs from the request. */
export interface EffortRanking<Member extends StrategyTreeMember> {
  readonly selection: StrategyTreeEvaluation<Member>;
  /** The effort to send each member its ranking chose one for. */
  readonly sends: readonly { readonly modelId: string; readonly effort: ReasoningEffort }[];
  /** Members ranked at a score whose effort the router did not set. */
  readonly notes: readonly string[];
}

/** Rank the members, each effort-aware one on the basis its request asks of it. */
export function rankEffortTable<Member extends StrategyTreeMember>(
  tree: StrategyTree,
  members: readonly Member[],
  table: EffortRankingTable,
  basisOf: (modelId: string) => EffortBasis,
  strategy?: StrategyTreeEvaluationFacts['strategy'],
): EffortRanking<Member> {
  const at = (facts: StrategyTreeMemberFacts, slot: MeasuredSlot): StrategyTreeMemberFacts => ({
    ...facts, ...(slot.rankingVariantId === undefined ? {} : { rankingVariantId: slot.rankingVariantId }),
    ...(tree.facts.intelligence === undefined ? {} : { intelligence: slot.fact }), ...slot.tasks,
  });
  const first = (facts: StrategyTreeMemberFacts) => (slots: readonly MeasuredSlot[]) => {
    const ranked = evaluateStrategyTree(tree, slots.map((_, index) => ({ modelId: String(index) })), { members: new Map(slots.map((slot, index) => [String(index), at(facts, slot)])) }).ranked[0];
    return ranked === undefined ? undefined : Number(ranked.modelId);
  };
  const taskRanked = TASK_FACTS.some((fact) => tree.facts[fact] !== undefined);
  const placements = new Map(table.members.flatMap((entry) => entry.scores === undefined ? [] : [[entry.modelId, placement(entry.scores, basisOf(entry.modelId), taskRanked ? first(entry.facts) : undefined)] as const]));
  const facts = new Map(table.members.map((entry) => {
    const placed = placements.get(entry.modelId);
    return [entry.modelId, placed === undefined ? entry.facts : at(entry.facts, placed.slot)] as const;
  }));
  const selection = evaluateStrategyTree(tree, members, { members: facts, ...(strategy === undefined ? {} : { strategy }) });
  const ranked = selection.ranked.map((member) => [member.modelId, placements.get(member.modelId)] as const);
  return {
    selection,
    sends: ranked.flatMap(([modelId, placed]) => placed?.send === undefined ? [] : [{ modelId, effort: placed.send }]),
    notes: ranked.flatMap(([modelId, placed]) => placed?.note === true ? [modelId] : []),
  };
}

export interface EffortRankings<Member extends StrategyTreeMember> {
  readonly table: EffortRankingTable;
  /** No effort: each reasoning member once, at its highest-scoring accepted effort. */
  readonly best: EffortRanking<Member>;
  /** Each AA effort: reasoning members only where they are scored at it and accepted. */
  readonly byEffort: readonly { readonly effort: ReasoningEffort; readonly ranking: EffortRanking<Member> }[];
  /** Any other stated effort except `none`. */
  readonly other: EffortRanking<Member>;
  /** Thinking disabled: each member at its score with reasoning off. */
  readonly disabled: EffortRanking<Member>;
  /** The efforts the group serves: `none` when thinking disabled ranks a member that accepts it, then each AA effort some member scored at that effort ranks at. */
  readonly offered: readonly ReasoningEffort[];
  /** The members some ranking can serve: the disabled ranking counts only members that accept `none`. */
  readonly scored: readonly string[];
  /** Members whose only qualifying score requires a deployment that accepts disabled reasoning. */
  readonly disabledOnly: readonly string[];
}

/** Efforts advertised by ranked members in the caller's available provider scope. */
export function offeredRankingEfforts<Member extends StrategyTreeMember>(
  rankings: Pick<EffortRankings<Member>, 'table' | 'disabled' | 'byEffort'>,
  canOffer: (modelId: string, effort: ReasoningEffort) => boolean,
): readonly ReasoningEffort[] {
  // A score measured without an explicit effort never offers one.
  const labelled = new Set(rankings.table.members.filter((member) => member.scores?.labelled.length).map((member) => member.modelId));
  return Object.freeze([
    ...(rankings.disabled.selection.ranked.some(({ modelId }) => canOffer(modelId, 'none')) ? ['none' as const] : []),
    ...rankings.byEffort.filter(({ effort, ranking }) => ranking.selection.ranked.some(({ modelId }) => labelled.has(modelId) && canOffer(modelId, effort))).map(({ effort }) => effort),
  ]);
}

/**
 * Rank a group whose strategy reads a measured fact once per effort,
 * so a model appears at most once in each ranking. Members that pin a variant
 * rank there in every ranking. Undefined when no member is effort-aware.
 */
export function evaluateEffortRankings<Member extends StrategyTreeMember>(
  tree: StrategyTree,
  members: readonly Member[],
  options: {
    readonly sources: StrategyTreeFactSources;
    readonly endpointIds: (member: Member) => readonly string[];
    readonly acceptedEfforts: (member: Member) => readonly string[];
    readonly strategy?: StrategyTreeEvaluationFacts['strategy'];
  },
): EffortRankings<Member> | undefined {
  if (!members.some((member) => effortAwareMember(tree, member))) return undefined;
  const metadata = tree.facts.intelligence === undefined ? undefined : options.sources.intelligence?.get(tree.facts.intelligence.metric);
  const tasks: TaskSources = Object.fromEntries(TASK_FACTS.flatMap((fact) => {
    const declared = tree.facts[fact];
    return declared === undefined ? [] : [[fact, options.sources[fact]?.get(declared.metric)]];
  }));
  const declared = [...(tree.facts.intelligence === undefined ? [] : [metadata]), ...Object.values(tasks)];
  const table: EffortRankingTable = { members: members.map((member) => ({
    modelId: member.modelId,
    facts: strategyTreeMemberFacts(tree, member, options.endpointIds(member), options.sources),
    ...(effortAwareMember(tree, member) ? { scores: sharedEffortAwareScores(member.modelId, metadata, tasks, declared, options.acceptedEfforts(member)) } : {}),
  })) };
  return rankingsFromTable(tree, members, table, options.acceptedEfforts, options.strategy);
}

/** Reuse measured facts when the available deployments change which efforts a member can send. */
export function rankingsFromTable<Member extends StrategyTreeMember>(
  tree: StrategyTree,
  members: readonly Member[],
  table: EffortRankingTable,
  acceptedEfforts: (member: Member) => readonly string[],
  strategy?: StrategyTreeEvaluationFacts['strategy'],
): EffortRankings<Member> {
  const rank = (basis: EffortBasis) => rankEffortTable(tree, members, table, () => basis, strategy);
  const byEffort = AA_REASONING_EFFORTS.map((effort) => ({ effort, ranking: rank({ kind: 'effort', effort }) }));
  const best = rank({ kind: 'best' }), other = rank({ kind: 'effort' }), disabled = rank({ kind: 'disabled' });
  // A member ranked with reasoning off that cannot be sent `none` stays ranked
  // but neither offers it nor, through that ranking alone, qualifies.
  const acceptsNone = new Set(members.filter((member) => acceptedEfforts(member).includes('none')).map((member) => member.modelId));
  const servable = [best, other, ...byEffort.map((entry) => entry.ranking)].flatMap((ranking) => ranking.selection.ranked.map((member) => member.modelId));
  const scored = new Set(servable);
  const disabledOnly = disabled.selection.ranked.map((member) => member.modelId).filter((modelId) => acceptsNone.has(modelId) && !scored.has(modelId));
  for (const modelId of disabledOnly) scored.add(modelId);
  return {
    table, best, byEffort, other, disabled,
    offered: offeredRankingEfforts({ table, disabled, byEffort }, (id, effort) => effort !== 'none' || acceptsNone.has(id)),
    scored: members.map((member) => member.modelId).filter((modelId) => scored.has(modelId)),
    disabledOnly,
  };
}
