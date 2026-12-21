import * as client from '../../src/client.js';
import { ROUTER_PREFIX } from '../../src/model-choice.js';
import { apiFormatLabel } from './models-inventory.js';

/** How a router picks a model: the reviewed strategy families, or a custom one an operator saved. */
export type RouterStrategyKind = 'ordered' | 'cost' | 'quality' | 'cost-per-task' | 'time-per-task' | 'custom';

/** A measured fact a ranking reads at the model variant chosen for each model. */
export type RankingMetric = 'intelligence' | 'cost-per-task' | 'time-per-task';

interface StrategyText {
  readonly title: string;
  /** One line for the drawer's choice card. */
  readonly pick: string;
  /** A sentence for the Routing tab's strategy card. */
  readonly long: string;
  /** What the table says under the strategy's name. */
  readonly how: string;
  readonly needs: string;
}

const STRATEGY_TEXT: Readonly<Record<RouterStrategyKind, StrategyText>> = {
  ordered: {
    title: 'In order', pick: 'Tries them top to bottom. The next answers if one fails.',
    long: 'Tries the first model. If it fails, the next one answers, and so on down the list.', how: 'Tries each in turn', needs: 'Nothing extra',
  },
  cost: {
    title: 'Cheapest', pick: 'The one with the lowest reviewed price.',
    long: 'Sends each request to the model with the lowest reviewed price.', how: 'Lowest reviewed price', needs: 'Reviewed prices',
  },
  quality: {
    title: 'Highest quality', pick: 'The one with the highest Intelligence Index.',
    long: 'Sends each request to the model with the highest Artificial Analysis Intelligence Index.', how: 'Intelligence Index', needs: 'Intelligence Index',
  },
  'cost-per-task': {
    title: 'Lowest cost per task', pick: 'The one that costs least per Intelligence Index task.',
    long: 'Sends each request to the model with the lowest cost per task on the Artificial Analysis Intelligence Index.', how: 'Cost per Intelligence Index task', needs: 'Cost per task',
  },
  'time-per-task': {
    title: 'Fastest per task', pick: 'The one estimated to finish an Intelligence Index task soonest.',
    long: 'Sends each request to the model estimated to finish an Intelligence Index task soonest: its output tokens per task over its median output speed. This is an estimate, not measured wall time.',
    how: 'Estimated time per task', needs: 'Time per task',
  },
  custom: {
    title: 'Custom strategy', pick: 'One your operator saved with the CLI or the gateway API.',
    long: 'An operator saves it with the CLI or the gateway API.', how: 'Saved by an operator', needs: '',
  },
};

/** The built-in families, in the order the dashboard lists them. */
export const BUILT_IN_KINDS = ['ordered', 'cost', 'quality', 'cost-per-task', 'time-per-task'] as const;

const RANKING_METRICS: readonly RankingMetric[] = ['intelligence', 'cost-per-task', 'time-per-task'];
const KIND_METRIC: Partial<Readonly<Record<RouterStrategyKind, RankingMetric>>> = { quality: 'intelligence', 'cost-per-task': 'cost-per-task', 'time-per-task': 'time-per-task' };

/** The measured fact a strategy ranks each model at a variant by: its family's, or a custom strategy's first declared one. */
export function rankingMetric(kind: RouterStrategyKind | null, tree?: unknown): RankingMetric {
  const declared = record(record(tree)?.facts) ?? {};
  return (kind === null ? undefined : KIND_METRIC[kind]) ?? RANKING_METRICS.find((metric) => declared[metric] !== undefined) ?? 'intelligence';
}

const METRIC_NAME: Readonly<Record<RankingMetric, string>> = { intelligence: 'Intelligence Index', 'cost-per-task': 'cost per task', 'time-per-task': 'time per task' };

/** What a metric is called mid-sentence. */
export function rankingMetricName(metric: RankingMetric): string {
  return METRIC_NAME[metric];
}

/** The family a reviewed strategy id belongs to, such as `model-group.cost.v1`; null for one this dashboard has no words for. */
export function routerStrategyKind(strategyId: string): Exclude<RouterStrategyKind, 'custom'> | null {
  const kind = /^model-group\.([a-z-]+)\./u.exec(strategyId)?.[1];
  return BUILT_IN_KINDS.find((known) => known === kind) ?? null;
}

/** The words a built-in strategy family goes by. */
export function routerStrategyText(kind: RouterStrategyKind): StrategyText {
  return STRATEGY_TEXT[kind];
}

/** How the Routing tab names a router's strategy: a plain title, and a detail under it. */
export function routerStrategyLabel(
  strategy: client.CompiledModelGroupBody['strategy'] | { readonly id: string } | undefined,
  attempts: number | undefined,
): { readonly title: string; readonly detail: string } {
  if (strategy === undefined) return { title: '—', detail: '' };
  if ('operator' in strategy) return { title: STRATEGY_TEXT.custom.title, detail: strategy.operator };
  const id = 'reviewed' in strategy ? strategy.reviewed.modelGroupStrategyId : strategy.id;
  const kind = routerStrategyKind(id);
  if (kind === null) return { title: id, detail: '' };
  return {
    title: STRATEGY_TEXT[kind].title,
    detail: kind === 'ordered' && attempts !== undefined ? `Up to ${plural(attempts, 'attempt', 'attempts')}` : STRATEGY_TEXT[kind].how,
  };
}

/** One choice card in the router drawer. */
export interface RouterStrategyCard {
  /** A built-in family, `custom`, or the id of a reviewed strategy this dashboard has no words for. */
  readonly key: string;
  /** Its family; null for a reviewed strategy this dashboard has no words for. */
  readonly kind: RouterStrategyKind | null;
  readonly title: string;
  readonly description: string;
  /** The reviewed strategy it saves; absent for `custom`. */
  readonly reviewed?: client.CompiledModelGroupStrategy;
}

type StrategyDefinition = client.OperatorStrategiesView['definitions'][number];

/** Whether a custom strategy reads a measured fact, which it reads at a model variant chosen for each model. */
export function strategyTreeNeedsVariant(tree: unknown): boolean {
  const facts = record(record(tree)?.facts);
  return RANKING_METRICS.some((metric) => facts?.[metric] !== undefined);
}

/** The custom strategies a router can pick: those without errors. */
export function pickableCustomStrategies(definitions: readonly StrategyDefinition[]): readonly StrategyDefinition[] {
  return definitions.filter((definition) => definition.errors.length === 0);
}

/** The failure classes a strategy may fall back on: the gateway's list, narrowed to a custom strategy's own ceiling. */
export function strategyFailureClasses(offered: readonly string[], tree?: unknown): readonly string[] {
  const ceiling = record(tree)?.fallbackEligibleFailureClasses;
  return Array.isArray(ceiling) ? offered.filter((failureClass) => ceiling.includes(failureClass)) : offered;
}

/** The strategies the drawer offers, built-in families first, then any reviewed one it has no words for, then the custom ones. */
export function routerStrategyCards(
  strategies: ReadonlyArray<client.CompiledModelGroupStrategy>,
  definitions: readonly StrategyDefinition[],
  saved: client.CompiledModelGroupBody | undefined,
): readonly RouterStrategyCard[] {
  const savedReviewed = saved !== undefined && 'reviewed' in saved.strategy ? saved.strategy.reviewed : undefined;
  const isSaved = (strategy: client.CompiledModelGroupStrategy) =>
    savedReviewed?.modelGroupStrategyId === strategy.id && savedReviewed.modelGroupStrategyVersion === strategy.version;
  // A family's saved version wins; otherwise the first the gateway lists.
  const pick = (matches: readonly client.CompiledModelGroupStrategy[]) => matches.find(isSaved) ?? matches[0];
  const cards: RouterStrategyCard[] = BUILT_IN_KINDS.flatMap((kind) => {
    const reviewed = pick(strategies.filter((strategy) => routerStrategyKind(strategy.id) === kind));
    return reviewed === undefined ? [] : [{ key: kind, kind, title: STRATEGY_TEXT[kind].title, description: STRATEGY_TEXT[kind].pick, reviewed }];
  });
  for (const reviewed of strategies.filter((strategy) => routerStrategyKind(strategy.id) === null)) {
    cards.push({ key: reviewed.id, kind: null, title: reviewed.id, description: `Version ${reviewed.version}`, reviewed });
  }
  if (pickableCustomStrategies(definitions).length > 0 || (saved !== undefined && 'operator' in saved.strategy)) {
    cards.push({ key: 'custom', kind: 'custom', title: STRATEGY_TEXT.custom.title, description: STRATEGY_TEXT.custom.pick });
  }
  return cards;
}

/** The card a saved strategy shows as chosen, or the family the gateway reports a built-in router uses. */
export function routerStrategyKey(strategy: client.CompiledModelGroupBody['strategy'] | { readonly id: string }): string {
  if ('operator' in strategy) return 'custom';
  const id = 'reviewed' in strategy ? strategy.reviewed.modelGroupStrategyId : strategy.id;
  return routerStrategyKind(id) ?? id;
}

/** A model the picker offers: a reviewed model by the ID it was reviewed under, and its Group on each API format. */
export interface RouterChoice {
  readonly modelId: string;
  /** Each client dialect it serves, mapped to the reviewed Group that serves it there; a custom model's protocol maps to ''. */
  readonly groups: Readonly<Record<string, string>>;
  /** Set for a custom model, which is unreviewed: whether it serves now, and why not. */
  readonly custom?: { readonly available: boolean; readonly reason?: string };
}

/** A model in a router's list. */
export interface RouterMember extends RouterChoice {
  readonly providers?: readonly string[];
  /** The variant a ranking reads its measured fact at; sent only when the strategy reads one. */
  readonly rankingVariantId?: string;
  /** False when the catalogue no longer has a Group the saved member names. */
  readonly known: boolean;
}

/**
 * The models a router may list: every enabled reviewed Group, joined by
 * the model ID it was reviewed under, so picking one model fills in its API
 * formats, then each serving custom model on its own protocol only. A Group
 * the gateway reports without a usable endpoint or key is left out; routers
 * are never members.
 */
export function routerChoices(
  view: client.CompiledAddressesView,
  groups: readonly client.CompiledGroupView[],
  customModels: readonly client.CustomModelRow[] = [],
): readonly RouterChoice[] {
  const usable = new Map(groups.map((group) => [group.groupId, group.available !== false]));
  const byModel = new Map<string, Record<string, string>>();
  for (const source of client.effectiveCompiledSources(view)) {
    if (!source.enabled || usable.get(source.groupId) === false) continue;
    const formats = byModel.get(source.publicModelId) ?? {};
    if (!Object.hasOwn(formats, source.clientDialectId)) formats[source.clientDialectId] = source.groupId;
    byModel.set(source.publicModelId, formats);
  }
  const reviewed = [...byModel].sort(([left], [right]) => left.localeCompare(right)).map(([modelId, formats]) => ({ modelId, groups: formats }));
  const custom = customModels.filter((model) => model.status === 'served' && model.protocol !== undefined && !byModel.has(model.publicModelId))
    .sort((left, right) => left.publicModelId.localeCompare(right.publicModelId))
    .map((model) => ({ modelId: model.publicModelId, groups: { [model.protocol!]: '' }, custom: { available: true } }));
  return [...reviewed, ...custom];
}

/**
 * A saved member as the drawer lists it, named by the model its Groups were
 * reviewed under, or a custom member by its custom model with the status the
 * gateway reports for it in this router.
 */
export function routerMember(
  view: client.CompiledAddressesView,
  member: client.CompiledModelGroupMember | client.CompiledCustomModelGroupMember,
  customModels: readonly client.CustomModelRow[] = [],
  status?: client.CustomMemberStatus,
): RouterMember {
  if (client.isCustomModelGroupMember(member)) {
    const declared = customModels.find((model) => model.publicModelId === member.customModel);
    const reason = status?.reason ?? declared?.reason;
    return {
      modelId: member.customModel,
      groups: declared?.protocol === undefined ? {} : { [declared.protocol]: '' },
      known: declared !== undefined,
      custom: { available: status?.available ?? declared?.status === 'served', ...(reason === undefined ? {} : { reason }) },
    };
  }
  const sources = new Map(view.sources.map((source) => [source.groupId, source]));
  const groupIds = Object.values(member.sourceGroupIds);
  const source = groupIds.map((groupId) => sources.get(groupId)).find((found) => found !== undefined);
  return {
    modelId: source?.publicModelId ?? groupIds[0] ?? '',
    groups: member.sourceGroupIds,
    ...(member.providers === undefined ? {} : { providers: [...member.providers] }),
    known: groupIds.length > 0 && groupIds.every((groupId) => sources.has(groupId)),
    ...(member.rankingVariantId === undefined ? {} : { rankingVariantId: member.rankingVariantId }),
  };
}

/** The API formats of a router's models: the ones every model supports, and which models lack each of the others. */
export function routerFormats(members: readonly RouterChoice[]): {
  readonly shared: readonly string[];
  readonly lacking: Readonly<Record<string, readonly string[]>>;
} {
  const union = [...new Set(members.flatMap((member) => Object.keys(member.groups)))].sort();
  const has = (member: RouterChoice, format: string) => Object.hasOwn(member.groups, format);
  return {
    shared: union.filter((format) => members.every((member) => has(member, format))),
    lacking: Object.fromEntries(union.flatMap((format) => {
      const missing = members.filter((member) => !has(member, format)).map((member) => member.modelId);
      return missing.length === 0 ? [] : [[format, missing]];
    })),
  };
}

/**
 * The internal id the gateway stores a new router under, made from the
 * model ID clients call: lowercase letters and digits joined by single hyphens,
 * starting with a letter. A taken id gets the first free numeric suffix; an ID
 * with no letter makes none.
 */
export function routerInternalId(modelId: string, taken: Iterable<string>): string {
  const base = modelId.trim().toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^[^a-z]+/u, '').slice(0, 200).replace(/-+$/u, '');
  if (base === '') return '';
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const id = `${base}-${suffix}`;
    if (!used.has(id)) return id;
  }
}

/** The ids a new router's internal id must avoid: every router's, and every reviewed Group's, which the gateway reserves. */
export function reservedInternalIds(view: client.CompiledAddressesView): readonly string[] {
  return [...view.modelGroups.map((group) => group.modelGroupId), ...view.sources.map((source) => source.groupId)];
}

/** What is wrong with a model ID for a router, or '' when it can be used. `own` is the router being edited, whose ID it may keep. */
export function routerIdProblem(view: client.CompiledAddressesView, modelId: string, own?: string): string {
  const id = modelId.trim();
  if (id === '') return 'Enter a model ID.';
  if (/\s/u.test(id)) return 'Use a model ID without spaces.';
  if (id.toLowerCase().startsWith(ROUTER_PREFIX)) return `${ROUTER_PREFIX} is kept for the built-in routers. Use a prefix of your own, like team/.`;
  if (view.addresses.some((row) => row.address === id && (own === undefined || row.modelGroupId !== own))) return 'Another model already uses this ID.';
  if (own === undefined && routerInternalId(id, []) === '') return 'Include at least one letter.';
  return '';
}

/** A problem with the models a router lists. Errors stop it being saved. */
export interface RouterWarning {
  readonly level: 'error' | 'warning';
  readonly text: string;
}

/**
 * What the drawer warns about the models picked. `called` are the API formats
 * clients already call the router's ID on: losing one would leave that
 * ID answering nothing there, so the gateway refuses it.
 */
export function routerWarnings(members: readonly RouterMember[], modelId: string, called: readonly string[] = []): readonly RouterWarning[] {
  const warnings: RouterWarning[] = members.filter((member) => !member.known).map((member) => ({
    level: 'error' as const, text: member.custom === undefined ? `${member.modelId} is no longer in the catalogue. Remove it.` : `Custom model ${member.modelId} is no longer declared. Remove it.`,
  }));
  if (members.length > 0 && members.every((member) => member.custom !== undefined)) {
    warnings.push({ level: 'error', text: 'Add a catalogue model. A router needs at least one beside its custom models.' });
  }
  for (const member of members) {
    if (member.known && member.custom !== undefined && !member.custom.available) {
      warnings.push({ level: 'warning', text: `Custom model ${member.modelId} is skipped while it doesn’t serve${member.custom.reason === undefined ? '' : ` (${member.custom.reason})`}.` });
    }
  }
  const { shared, lacking } = routerFormats(members);
  const nobody = (models: readonly string[]) => `${listJoin(models)} ${models.length === 1 ? 'doesn’t' : 'don’t'} support it`;
  if (members.length > 0 && shared.length === 0) {
    warnings.push({ level: 'error', text: 'No API format works with every model, so it couldn’t serve any request. Remove or swap a model.' });
  } else {
    for (const [format, models] of Object.entries(lacking)) {
      warnings.push(called.includes(format)
        ? { level: 'error', text: `Clients call ${modelId} on ${apiFormatLabel(format)}, but ${nobody(models)}. Swap that model, or change routing for ${modelId} on the Models tab first.` }
        : { level: 'warning', text: `${apiFormatLabel(format)} is left out: ${nobody(models)}.` });
    }
  }
  if (members.length === 1) warnings.push({ level: 'warning', text: 'Add one more model. With one, there is nothing to fall back to.' });
  return warnings;
}

const FAILURE_TEXT: Readonly<Record<string, { readonly title: string; readonly description: string; readonly phrase: string }>> = {
  'rate-limited': { title: 'Rate limited', description: 'The provider says there are too many requests.', phrase: 'rate limits' },
  timeout: { title: 'Timed out', description: 'No answer in time.', phrase: 'timeouts' },
  'provider-unavailable': { title: 'Provider unavailable', description: 'The provider is down or overloaded.', phrase: 'provider outages' },
  'transport-error': { title: 'Connection error', description: 'The gateway couldn’t reach the provider.', phrase: 'connection errors' },
  'context-length-exceeded': { title: 'Prompt too long', description: 'The prompt doesn’t fit the model’s context window.', phrase: 'prompts too long for the model' },
};

/** The plain words for a failure class the gateway offers; one it adds later is shown by its id. */
export function failureClassText(failureClass: string): { readonly title: string; readonly description: string; readonly phrase: string } {
  return FAILURE_TEXT[failureClass] ?? { title: failureClass, description: '', phrase: failureClass };
}

/** A new router falls back on every offered failure but a prompt too long for the model. */
export function defaultFailureClasses(offered: readonly string[]): readonly string[] {
  return offered.filter((failureClass) => failureClass !== 'context-length-exceeded');
}

/** One line for the folded fallback settings. `attempts` is null while the field is invalid. */
export function fallbackSummary(failureClasses: readonly string[], attempts: number | null): string {
  if (failureClasses.length === 0) return 'Never falls back: the first error goes straight back to the client.';
  const on = `Falls back on ${listJoin(failureClasses.map((failureClass) => failureClassText(failureClass).phrase))}`;
  return attempts === null ? on : `${on} · up to ${plural(attempts, 'attempt', 'attempts')}`;
}

/** The attempt budget a new router starts with: one per model, at least two and at most 16. */
export function autoAttempts(memberCount: number): number {
  return Math.max(2, Math.min(16, memberCount));
}

/** The attempt budget as a number, or null when it is not a whole number from 1 to `maximum`. */
export function parseAttempts(value: string, maximum: number): number | null {
  const text = value.trim();
  if (!/^\d+$/u.test(text)) return null;
  const attempts = Number(text);
  return attempts >= 1 && attempts <= maximum ? attempts : null;
}

/** The first thing stopping a router from being saved, or '' when nothing does. */
export function routerSaveProblem(input: {
  readonly idProblem: string;
  readonly members: readonly RouterMember[];
  readonly warnings: readonly RouterWarning[];
  readonly strategyChosen: boolean;
  /** A model the strategy ranks at a variant, which has variants to choose from but no choice yet. */
  readonly missingVariant?: string;
  /** False once the gateway's preview finds no model the strategy keeps. */
  readonly qualifies?: boolean;
  readonly attempts: number | null;
  readonly maximumAttempts: number;
}): string {
  if (input.idProblem !== '') return input.idProblem === 'Enter a model ID.' ? input.idProblem : 'Fix the model ID.';
  if (!input.strategyChosen) return 'Choose how it should pick a model.';
  if (input.members.length < 2) return 'Add at least two models.';
  if (routerFormats(input.members).shared.length === 0) return 'Pick models that share an API format.';
  const error = input.warnings.find((warning) => warning.level === 'error');
  if (error !== undefined) return error.text;
  if (input.missingVariant !== undefined) return `Choose the variant to rank ${input.missingVariant} at.`;
  if (input.qualifies === false) return 'No model qualifies for this strategy. Swap or add models.';
  if (input.attempts === null) return `Set attempts from 1 to ${input.maximumAttempts}.`;
  return '';
}

/** Whether a ranking by `metric` can read a value at this variant. */
function rankable(variant: client.RankingVariant, metric: RankingMetric): boolean {
  if (metric === 'cost-per-task') return variant.costPerTask !== null;
  if (metric === 'time-per-task') return variant.timePerTask !== null;
  return variant.intelligenceIndex !== null && !variant.intelligenceIndex.estimated;
}

/**
 * The variant a model starts at once added to a router that ranks by a
 * measured fact: the only one with a published value, or none when there is a
 * choice to make, such as between reasoning efforts.
 */
export function initialRankingVariant(variants: readonly client.RankingVariant[], metric: RankingMetric = 'intelligence'): string | undefined {
  const published = variants.filter((variant) => rankable(variant, metric));
  return published.length === 1 ? published[0]!.variantId : undefined;
}

/** How the variant picker names a variant: its id and the value a ranking by `metric` reads there. */
export function rankingVariantLabel(variant: client.RankingVariant, metric: RankingMetric = 'intelligence'): string {
  if (metric === 'cost-per-task') {
    const cost = variant.costPerTask;
    return cost === null ? `${variant.variantId} · no cost per task` : `${variant.variantId} · ${perTaskUsd(Number(cost.usd))}`;
  }
  if (metric === 'time-per-task') {
    const time = variant.timePerTask;
    return time === null ? `${variant.variantId} · no time per task` : `${variant.variantId} · ${perTaskSeconds(time.seconds)}`;
  }
  const index = variant.intelligenceIndex;
  if (index === null) return `${variant.variantId} · no Intelligence Index`;
  return index.estimated ? `${variant.variantId} · estimated index ${index.value}, not ranked` : `${variant.variantId} · Intelligence Index ${index.value}`;
}

/** Why a ranking leaves a model out, as a warning naming the model by the ID the drawer lists it under; an undefined name is not warned about. */
export function excludedMemberWarnings(members: readonly (string | undefined)[], ranking: readonly client.ExplainedStrategyMember[]): readonly RouterWarning[] {
  return ranking.flatMap((entry, index) => entry.outcome === 'excluded' && members[index] !== undefined
    ? [{ level: 'warning' as const, text: `${members[index]} is never picked. ${rankedMemberRow(entry).why}.` }] : []);
}

/** The request-flow preview: the models an In order request can reach, then what happens in words. */
export interface RequestFlow {
  readonly steps: readonly string[];
  readonly line: string;
  readonly note: string;
}

const NEXT_WORDS: Readonly<Record<RouterStrategyKind, string>> = {
  ordered: 'next model', cost: 'next cheapest', quality: 'next best',
  'cost-per-task': 'next cheapest per task', 'time-per-task': 'next fastest per task', custom: 'next-ranked model',
};

export function requestFlow(input: {
  readonly kind: RouterStrategyKind | null;
  readonly members: readonly string[];
  readonly fallback: boolean;
  /** Null while the attempt budget is invalid. */
  readonly attempts: number | null;
  readonly customId?: string;
}): RequestFlow {
  const { kind, members, fallback, attempts } = input;
  const count = members.length;
  if (count === 0) return { steps: [], line: 'Add models to see how a request moves through them.', note: '' };
  if (kind === 'ordered') {
    const reach = fallback ? Math.min(count, attempts ?? count) : 1;
    return {
      steps: members.slice(0, reach),
      line: `Each request stops at the first model that answers.${fallback ? ' Errors you didn’t tick in step 4 go straight back to the client.' : ''}`,
      note: count > 1 && !fallback ? `Fallback is off, so only ${members[0]} is ever tried.`
        : reach < count && attempts !== null ? `${plural(count - reach, 'model is', 'models are')} never reached: each request gets at most ${plural(attempts, 'attempt', 'attempts')}.` : '',
    };
  }
  const models = plural(count, 'model', 'models');
  const first = kind === 'cost' ? `Each request goes to the cheapest of the ${models}, by reviewed price.`
      : kind === 'quality' ? `Each request goes to whichever of the ${models} has the highest Intelligence Index.`
        : kind === 'cost-per-task' ? `Each request goes to whichever of the ${models} has the lowest cost per Intelligence Index task.`
          : kind === 'time-per-task' ? `Each request goes to whichever of the ${models} has the shortest estimated time per Intelligence Index task.`
        : kind === 'custom' ? `Each request goes to the model ${input.customId ?? 'the strategy'} ranks first.`
          : `Each request goes to one of the ${models}, as its strategy picks.`;
  const then = !fallback ? ' If it fails, the error goes straight back to the client.'
    : ` If it fails, the ${NEXT_WORDS[kind ?? 'custom']} answers${attempts === null ? '' : `, up to ${plural(attempts, 'attempt', 'attempts')} in all`}.`;
  return { steps: [], line: `${first}${then}`, note: '' };
}

type Comparison = '>=' | '<=' | '>' | '<';
const COMPARISON_WORDS: Readonly<Record<Comparison, string>> = { '>=': 'of at least', '<=': 'of at most', '>': 'above', '<': 'below' };
const FAILED_WORDS: Readonly<Record<Comparison, string>> = { '>=': 'under', '<=': 'over', '>': 'not above', '<': 'not below' };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function comparison(value: unknown): [Comparison, number] | undefined {
  const entries = Object.entries(record(value) ?? {});
  if (entries.length !== 1) return undefined;
  const [operator, threshold] = entries[0]!;
  return operator in COMPARISON_WORDS && typeof threshold === 'number' ? [operator as Comparison, threshold] : undefined;
}

function factValue(fact: string, value: number): string {
  return fact === 'price' ? perMillion(value) : fact === 'cost-per-task' ? perTaskUsd(value) : fact === 'time-per-task' ? perTaskSeconds(value) : `${value}`;
}

/** A ranked or tested value as a reader sees it, such as "Intelligence Index 70"; undefined for a fact this dashboard has no words for. */
function factReading(fact: string, value: number): string | undefined {
  if (fact === 'intelligence') return `Intelligence Index ${value}`;
  if (fact === 'price') return perMillion(value);
  if (fact === 'cost-per-task') return perTaskUsd(value);
  // Time per task is estimated from output tokens and speed, so it is read as approximate.
  if (fact === 'time-per-task') return `about ${perTaskSeconds(value)}`;
  return undefined;
}

export type RankingField = RankingMetric | 'price';

function isRankingField(field: string): field is RankingField {
  return field === 'price' || RANKING_METRICS.some((metric) => metric === field);
}

function predicateWords(value: unknown, fields: Set<RankingField>): string | undefined {
  const node = record(value);
  if (node === undefined || Object.keys(node).length !== 1) return undefined;
  const [field, body] = Object.entries(node)[0]!;
  if (field === 'and') {
    const parts = Array.isArray(body) ? body.map((part) => predicateWords(part, fields)) : [];
    return parts.length > 0 && parts.every((part) => part !== undefined) ? parts.join(' and ') : undefined;
  }
  if (field === 'provider') {
    const providers = record(body)?.in;
    if (!Array.isArray(providers) || !providers.every((id) => typeof id === 'string')) return undefined;
    return providers.length === 0 ? 'no permitted providers' : `a provider in [${providers.join(', ')}]`;
  }
  if (!isRankingField(field)) return undefined;
  fields.add(field);
  const test = comparison(body);
  if (test === undefined) return undefined;
  const [operator, threshold] = test;
  if (field === 'intelligence') return `an Intelligence Index ${COMPARISON_WORDS[operator]} ${threshold}`;
  if (field === 'price') return `a price ${COMPARISON_WORDS[operator]} ${perMillion(threshold)}`;
  if (field === 'cost-per-task') return `a cost ${COMPARISON_WORDS[operator]} ${perTaskUsd(threshold)}`;
  if (field === 'time-per-task') return `an estimated time per task ${COMPARISON_WORDS[operator]} ${perTaskSeconds(threshold)}`;
  return undefined;
}

const SORT_LABEL: Record<RankingField, string> = {
  intelligence: 'Intelligence Index', price: 'price', 'cost-per-task': 'cost per task', 'time-per-task': 'estimated time per task',
};

/** Keep the panel and the strategy description in sync, including every filter and tie-break. */
export function strategyRanking(tree: unknown) {
  const pipeline = record(record(tree)?.strategy)?.pipeline;
  if (!Array.isArray(pipeline)) return null;
  const fields = new Set<RankingField>();
  const filters: string[] = [];
  const sorts: string[] = [];
  let title = 'Listed order';
  for (const step of pipeline) {
    const node = record(step);
    if (!node || Object.keys(node).length !== 1 || sorts.length > 0) return null;
    if (node.filter !== undefined) {
      const words = predicateWords(node.filter, fields);
      if (words === undefined) return null;
      filters.push(words);
    } else if (Array.isArray(node.sort) && node.sort.length > 0) {
      for (const key of node.sort) {
        const entries = Object.entries(record(key) ?? {});
        if (entries.length !== 1) return null;
        const [field, direction] = entries[0]!;
        if (!isRankingField(field) || (direction !== 'asc' && direction !== 'desc')) return null;
        fields.add(field);
        const ascending = direction === 'asc';
        const order = field === 'time-per-task' ? (ascending ? 'Shortest' : 'Longest') : (ascending ? 'Lowest' : 'Highest');
        if (sorts.length === 0) title = `${order} ${SORT_LABEL[field]}`;
        sorts.push(`${SORT_LABEL[field]}, ${ascending ? 'lowest' : 'highest'} first`);
      }
    } else return null;
  }
  const weights = record(record(record(record(tree)?.facts)?.price)?.priceBlend);
  const priceNote = typeof weights?.inputWeight === 'number' && typeof weights.outputWeight === 'number'
    ? ` Price blends input and output prices ${weights.inputWeight}:${weights.outputWeight}.` : '';
  const keep = filters.length === 0 ? '' : `Keeps models with ${filters.join(', then those with ')}`;
  const rank = sorts.length === 0 ? '' : `${keep === '' ? 'Ranks models' : 'then ranks them'} by ${sorts.join(', then by ')}`;
  const sentence = [keep, rank].filter(Boolean).join(', ') || 'Ranks models in the order listed';
  const requirement = filters.length === 0 ? '' : `Require ${filters.join(' and ')}.`;
  const ties = sorts.length < 2 ? '' : ` Break ties by ${sorts.slice(1).join(', then by ')}.`;
  const singleFilter = filters.length === 1 && record(record(pipeline[0])?.filter)?.and === undefined;
  return { title, singleFilter, fields: [...fields], description: `${sentence}.${priceNote}`, subtitle: (requirement + ties + priceNote).trim() };
}

export function describeStrategyTree(tree: unknown): string | null {
  return strategyRanking(tree)?.description ?? null;
}

/** Prefer the values the gateway actually ranked or tested over the variant catalogue. */
export function explainedValue(member: client.ExplainedStrategyMember, field: RankingField): number | undefined {
  const value = member.outcome === 'ranked' ? record(member.metrics)?.[field]
    : record(member.test)?.[field] !== undefined ? member.actual : undefined;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** What a custom strategy reads about each model. */
export function strategyTreeNeeds(tree: unknown): string {
  const facts = record(record(tree)?.facts) ?? {};
  const needs = [
    facts.price === undefined ? '' : 'Reviewed prices', facts.intelligence === undefined ? '' : 'Intelligence Index',
    facts['cost-per-task'] === undefined ? '' : 'Cost per task', facts['time-per-task'] === undefined ? '' : 'Time per task',
  ].filter(Boolean);
  return needs.length === 0 ? 'Nothing extra' : listJoin(needs);
}

type ExplainedMember = NonNullable<client.OperatorStrategiesView['definitions'][number]['modelGroups'][number]['explanation']>['members'][number];

const GAP_WORDS: Readonly<Record<string, string>> = {
  'missing-price': 'No reviewed price',
  'disagreeing-prices': 'Its providers’ reviewed prices disagree',
  'no-published-index': 'No published Intelligence Index',
  'estimated-index': 'Only an estimated Intelligence Index',
};

/** Why a model lacks the fact a ranking reads, named after that fact. */
function gapWords(detail: string, fact: string | undefined): string | undefined {
  const metric = fact === 'cost-per-task' || fact === 'time-per-task' ? fact : 'intelligence';
  const name = metric === 'intelligence' ? 'Intelligence Index' : METRIC_NAME[metric];
  if (detail === 'no-ranking-variant') return `No model variant to read its ${name} at`;
  if (detail === 'unknown-variant') return `No ${name} for its model variant`;
  if (detail === 'no-published-task-metric') return `No published ${name}`;
  return GAP_WORDS[detail];
}

/** One row of "See how it ranked": the model, its result and why, in plain words. */
export function rankedMemberRow(member: ExplainedMember): { readonly model: string; readonly result: string; readonly why: string; readonly ranked: boolean } {
  if (member.outcome === 'ranked') {
    const metrics = record(member.metrics) ?? {};
    const why = Object.entries(metrics).flatMap(([fact, value]) => typeof value !== 'number' ? [] : [factReading(fact, value) ?? []].flat());
    return { model: member.model, result: member.position === undefined ? 'Ranked' : `Ranked ${member.position}`, why: why.join(' · '), ranked: true };
  }
  const excluded = { model: member.model, result: 'Excluded', ranked: false };
  if (member.reason === 'filter') {
    const field = Object.keys(record(member.test) ?? {})[0];
    const test = field === undefined ? undefined : comparison(record(member.test)![field]);
    const actual = field === undefined || member.actual === undefined ? undefined : factReading(field, member.actual);
    if (test !== undefined && actual !== undefined) {
      const [operator, threshold] = test;
      return { ...excluded, why: `${actual}, ${FAILED_WORDS[operator]} ${factValue(field!, threshold)}` };
    }
  }
  const gap = member.reason === 'missing-fact' && member.detail !== undefined ? gapWords(member.detail, member.fact) : undefined;
  if (gap !== undefined) return { ...excluded, why: gap };
  return { ...excluded, why: [member.reason, member.fact, member.detail].filter(Boolean).join(' · ') };
}

function perMillion(value: number): string {
  return `$${value.toFixed(2)} per 1M tokens`;
}

function perTaskUsd(value: number): string {
  return `$${value.toLocaleString('en-US', { maximumSignificantDigits: 3 })} per task`;
}

function perTaskSeconds(value: number): string {
  return `${value.toLocaleString('en-US', { maximumFractionDigits: 1 })} s per task`;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "a", "a and b", "a, b and c". */
export function listJoin(items: readonly string[]): string {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}
