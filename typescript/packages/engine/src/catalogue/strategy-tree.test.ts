import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { TestContext } from 'vitest';
import { evaluateStrategyTree, strategyTreeMemberFacts, type StrategyTreeEvaluationFacts, type StrategyTreeExclusion, type StrategyTreeMember, type StrategyTreeMemberExplanation, type StrategyTreeMemberFacts, validateStrategyTree, strategyTreeInputs, type Strategy, type StrategyFact, type StrategyPredicate, type StrategySortKey, type StrategyTree } from '@tokedex/provider-configuration';
import { evaluateEffortRankings, type EffortRanking } from '@tokedex/provider-configuration/strategy';
import type { ModelMetadataVariant } from '@tokedex/provider-configuration';
import fc from 'fast-check';
import type { TrustedModelMetadata } from './compiled-groups.js';
import { strategyDecisionEvidence } from './strategy-tree.js';

type MemberRankingFact = NonNullable<StrategyTreeMemberFacts['price']>;

const metric = 'test-index.v1';
const member = (modelId: string): StrategyTreeMember => ({ modelId, rankingVariantId: 'default' });
const measured = (price: number, intelligence: number): StrategyTreeMemberFacts => ({ price: { value: price }, intelligence: { value: intelligence } });

function tree(strategy: Strategy): StrategyTree {
  const json = JSON.stringify(strategy);
  return {
    language: 'strategy-tree.v1', strategy,
    facts: {
      ...(json.includes('intelligence') ? { intelligence: { metric } } : {}),
      ...(json.includes('price') ? { price: { source: 'token-blend', priceBlend: { inputWeight: 3, outputWeight: 1 } } as const } : {}),
      ...(json.includes('cost-per-task') ? { 'cost-per-task': { metric } } : {}),
      ...(json.includes('time-per-task') ? { 'time-per-task': { metric } } : {}),
    },
    maximumNativeAttempts: 16, fallbackEligibleFailureClasses: ['provider-unavailable', 'rate-limited', 'timeout', 'transport-error'],
  };
}

interface Sample {
  readonly tree: StrategyTree;
  readonly members: readonly StrategyTreeMember[];
  readonly facts: StrategyTreeEvaluationFacts;
}
interface LeafRule {
  readonly field: StrategyFact;
  readonly operator: string;
  readonly threshold: number;
  readonly rule: string;
  readonly test: Exclude<StrategyPredicate, { readonly and: readonly StrategyPredicate[] } | { readonly provider: unknown }>;
}

function leaves(predicate: StrategyPredicate, path: string): LeafRule[] {
  if ('provider' in predicate) return [];
  if ('and' in predicate) return predicate.and.flatMap((child, index) => leaves(child, `${path}/and/${index}`));
  const [field, threshold] = Object.entries(predicate)[0] as [StrategyFact, Record<string, number>];
  const [operator, value] = Object.entries(threshold)[0]!;
  return [{ field, operator, threshold: value, rule: `${path}/${field}`, test: predicate }];
}
function rules(value: StrategyTree): LeafRule[] {
  return value.strategy.pipeline.flatMap((step, index) => 'filter' in step ? leaves(step.filter, `/strategy/pipeline/${index}/filter`) : []);
}
function sortKeys(value: StrategyTree): readonly StrategySortKey[] {
  return value.strategy.pipeline.flatMap((step) => 'sort' in step ? step.sort : []);
}
function required(value: StrategyTree): { field: StrategyFact; rule: string }[] {
  const candidates = [
    ...rules(value).map(({ field, rule }) => ({ field, rule })),
    ...value.strategy.pipeline.flatMap((step, index) => 'sort' in step ? step.sort.map((key, position) =>
      ({ field: Object.keys(key)[0] as StrategyFact, rule: `/strategy/pipeline/${index}/sort/${position}/${Object.keys(key)[0]}` })) : []),
  ];
  return candidates.filter((entry, index) => candidates.findIndex((candidate) => candidate.field === entry.field) === index);
}
function fact(sample: Sample, member: StrategyTreeMember, field: StrategyFact): MemberRankingFact {
  const stored = sample.facts.members.get(member.modelId)?.[field];
  if (stored !== undefined && 'value' in stored && Number.isFinite(stored.value)) return stored;
  if (stored !== undefined && 'gap' in stored) return stored;
  return { gap: field === 'price' ? 'missing-price' : stored !== undefined ? 'no-published-index' : member.rankingVariantId === undefined ? 'no-ranking-variant' : 'unknown-variant' };
}
function score(sample: Sample, member: StrategyTreeMember, field: StrategyFact): number {
  const value = fact(sample, member, field);
  assert.ok('value' in value);
  return value.value;
}
function satisfies(sample: Sample, member: StrategyTreeMember, rule: LeafRule): boolean {
  const value = score(sample, member, rule.field);
  switch (rule.operator) {
    case '>=': return value >= rule.threshold;
    case '<=': return value <= rule.threshold;
    case '>': return value > rule.threshold;
    case '<': return value < rule.threshold;
    default: throw new Error(`Unknown reference comparison ${rule.operator}`);
  }
}
function qualifies(sample: Sample, member: StrategyTreeMember): boolean {
  return required(sample.tree).every(({ field }) => 'value' in fact(sample, member, field)) && rules(sample.tree).every((rule) => satisfies(sample, member, rule));
}

/** Plain arrays and flattened conjunctions form the independent oracle. */
function reference(sample: Sample) {
  const ranked: StrategyTreeMember[] = [];
  const excluded: StrategyTreeExclusion[] = [];
  for (const member of sample.members) {
    const missing = required(sample.tree).find(({ field }) => 'gap' in fact(sample, member, field));
    if (missing !== undefined) {
      const missingFact = fact(sample, member, missing.field);
      assert.ok('gap' in missingFact);
      excluded.push({ modelId: member.modelId, reason: 'missing-fact', rule: missing.rule, fact: missing.field, detail: missingFact.gap });
      continue;
    }
    const failure = rules(sample.tree).find((rule) => !satisfies(sample, member, rule));
    if (failure !== undefined) {
      excluded.push({ modelId: member.modelId, reason: 'filter', rule: failure.rule, test: failure.test, actual: score(sample, member, failure.field) });
      continue;
    }
    ranked.push(member);
  }
  const keys = sortKeys(sample.tree);
  const remaining = [...ranked];
  remaining.sort((left, right) => {
    for (const key of keys) {
      const field = Object.keys(key)[0] as StrategyFact;
      const difference = score(sample, left, field) - score(sample, right, field);
      if (difference !== 0) return Object.values(key)[0] === 'asc' ? difference : -difference;
    }
    return sample.members.indexOf(left) - sample.members.indexOf(right);
  });
  const explanations: StrategyTreeMemberExplanation[] = sample.members.map((member) => {
    const exclusion = excluded.find((entry) => entry.modelId === member.modelId);
    if (exclusion !== undefined) { const { modelId, ...rest } = exclusion; return { ...rest, model: modelId, outcome: 'excluded' }; }
    const values: Partial<Record<StrategyFact, number>> = {};
    for (const key of keys) values[Object.keys(key)[0] as StrategyFact] = score(sample, member, Object.keys(key)[0] as StrategyFact);
    return { model: member.modelId, outcome: 'ranked', position: remaining.indexOf(member) + 1, metrics: values };
  });
  return { ranked: remaining, excluded, explanation: { members: explanations } };
}

const leafArbitrary: fc.Arbitrary<StrategyPredicate> = fc.tuple(fc.constantFrom('price', 'intelligence'), fc.constantFrom('>=', '<=', '>', '<'), fc.integer({ min: 0, max: 100 }))
  .map(([field, comparison, value]) => ({ [field]: { [comparison]: value } }) as StrategyPredicate);
function predicates(depth: number): fc.Arbitrary<StrategyPredicate> {
  return depth === 0 ? leafArbitrary : fc.oneof(leafArbitrary, fc.array(predicates(depth - 1), { minLength: 1, maxLength: 3 }).map((and) => ({ and })));
}
const staticSort: fc.Arbitrary<StrategySortKey[]> = fc.constantFrom<StrategySortKey[]>(
  [], [{ price: 'asc' }], [{ intelligence: 'desc' }], [{ price: 'desc' }, { intelligence: 'asc' }], [{ intelligence: 'desc' }, { price: 'asc' }],
);
function strategies(): fc.Arbitrary<StrategyTree> {
  return fc.tuple(fc.array(predicates(2), { maxLength: 3 }), staticSort)
    .map(([filters, sort]) => tree({ pipeline: [...filters.map((filter) => ({ filter })), ...(sort.length === 0 ? [] : [{ sort }])] }));
}
const priceFact: fc.Arbitrary<MemberRankingFact> = fc.oneof(
  { weight: 6, arbitrary: fc.integer({ min: 0, max: 100 }).map((value) => ({ value })) },
  { weight: 1, arbitrary: fc.constantFrom<MemberRankingFact>({ gap: 'missing-price' }, { gap: 'disagreeing-prices' }) },
  { weight: 1, arbitrary: fc.constantFrom(NaN, Infinity, -Infinity).map((value) => ({ value })) },
);
const intelligenceFact: fc.Arbitrary<MemberRankingFact> = fc.oneof(
  { weight: 6, arbitrary: fc.integer({ min: 0, max: 100 }).map((value) => ({ value })) },
  { weight: 1, arbitrary: fc.constantFrom<MemberRankingFact>({ gap: 'no-ranking-variant' }, { gap: 'unknown-variant' }, { gap: 'no-published-index' }, { gap: 'estimated-index' }) },
  { weight: 1, arbitrary: fc.constantFrom(NaN, Infinity, -Infinity).map((value) => ({ value })) },
);
const row = fc.record({ price: priceFact, intelligence: intelligenceFact, omitted: fc.integer({ min: 0, max: 7 }).map((value) => value === 0), hasVariant: fc.boolean() });
const rows = fc.array(row, { maxLength: 16 });
function samples(): fc.Arbitrary<Sample> {
  return fc.tuple(strategies(), rows).map(([tree, rows]) => ({
    tree,
    members: rows.map((entry, index) => ({ modelId: `m-${index}`, ...(entry.hasVariant ? { rankingVariantId: 'default' } : {}) })),
    facts: {
      members: new Map(rows.flatMap((entry, index) => entry.omitted ? [] : [[`m-${index}`, { price: entry.price, intelligence: entry.intelligence }] as const])),
    },
  }));
}
const sampleArbitrary = samples();
const ids = (members: readonly StrategyTreeMember[]) => members.map((member) => member.modelId);
function settings(context: TestContext, seed: number, numRuns = 200) {
  // Vitest awaits an annotation the test leaves pending.
  void context.annotate(`fast-check seed: ${seed}; numRuns: ${numRuns}`);
  return { seed, numRuns };
}
function run(sample: Sample) { return evaluateStrategyTree(sample.tree, sample.members, sample.facts); }
function metadata(prices: Record<string, { input: number; output: number }>, index: ReturnType<TrustedModelMetadata['intelligence']>): TrustedModelMetadata {
  const price = (id: string) => (prices[id] === undefined ? undefined : { input: String(prices[id].input), output: String(prices[id].output) });
  return { modelMetadataContentDigest: 'test-metadata', publishedMetrics: [metric], price, intelligence: () => index, costPerTask: () => undefined, timePerTask: () => undefined, variants: () => undefined };
}

describe('strategy-tree evaluator examples', () => {

  it('excludes missing facts before even an earlier failing leaf, naming the first required fact', () => {
    const strategy = tree({ pipeline: [{ filter: { and: [{ intelligence: { '>=': 60 } }, { price: { '<': 3 } }] } }] });
    const result = evaluateStrategyTree(strategy, [member('missing')], { members: new Map([['missing', { intelligence: { value: 10 }, price: { gap: 'missing-price' } }]]) });
    assert.deepEqual(result.excluded, [{ modelId: 'missing', reason: 'missing-fact', rule: '/strategy/pipeline/0/filter/and/1/price', fact: 'price', detail: 'missing-price' }]);
    assert.deepEqual(result.ranked, []);
  });




  it('requires facts referenced by sorting before any filter, and returns empty when nobody qualifies', () => {
    const strategy = tree({ pipeline: [{ filter: { intelligence: { '>': 100 } } }, { sort: [{ price: 'asc' }] }] });
    const result = evaluateStrategyTree(strategy, [member('a')], { members: new Map([['a', { intelligence: { value: 10 }, price: { gap: 'disagreeing-prices' } }]]) });
    assert.equal(result.excluded[0]?.reason, 'missing-fact');
    assert.equal(result.excluded[0]?.rule, '/strategy/pipeline/1/sort/0/price');
    const filtered = tree({ pipeline: [{ filter: { intelligence: { '>': 100 } } }] });
    assert.deepEqual(evaluateStrategyTree(filtered, [member('a')], { members: new Map([['a', measured(1, 10)]]) }).ranked, []);
  });


  it('throws explicitly for unknown sort keys, leaf fields and comparisons', () => {
    for (const strategy of [
      { pipeline: [{ sort: [{ speed: 'desc' }] }] },
      { pipeline: [{ sort: [{ price: 'asc', speed: 'desc' }] }] },
      { pipeline: [{ filter: { provider: { '>=': 0 } } }] },
      { pipeline: [{ filter: { speed: { '>=': 0 } } }] },
      { pipeline: [{ filter: { price: { '>=': 0 }, speed: { '>=': 0 } } }] },
      { pipeline: [{ filter: { price: { '=': 0 } } }] },
    ]) {
      assert.throws(() => evaluateStrategyTree(tree(strategy as unknown as Strategy), [member('a')], { members: new Map([['a', measured(1, 1)]]) }), /Unsupported strategy-tree node/u);
    }
  });

  it('freezes evaluator-owned output without freezing caller-owned members or facts', () => {
    const strategy = tree({ pipeline: [{ filter: { price: { '<=': 2 } } }, { sort: [{ price: 'asc' }] }] });
    const members = ['ranked', 'filtered', 'missing'].map(member);
    const facts = { members: new Map([['ranked', measured(1, 70)], ['filtered', measured(3, 70)]]) };
    const result = evaluateStrategyTree(strategy, members, facts);
    for (const value of [result, result.ranked, result.excluded, result.explanation, result.explanation.members, ...result.excluded, ...result.explanation.members]) assert.ok(Object.isFrozen(value));
    const ranked = result.explanation.members[0]!;
    assert.ok(ranked.outcome === 'ranked');
    assert.ok(Object.isFrozen(ranked.metrics));
    assert.equal(ranked.metrics.price, 1);
    const filtered = result.excluded[0]!;
    assert.ok(filtered.reason === 'filter');
    assert.ok(Object.isFrozen(filtered.test));
    assert.ok(Object.isFrozen(Object.values(filtered.test)[0]));
    assert.throws(() => (result.ranked as StrategyTreeMember[]).push(member('added')), TypeError);
    assert.throws(() => { (ranked.metrics as { price: number }).price = 9; }, TypeError);
    assert.equal(result.ranked[0], members[0]);
    for (const value of [members, ...members, strategy, strategy.strategy, facts, ...facts.members.values()]) assert.equal(Object.isFrozen(value), false);
  });


  it('resolves the declared metric and price weights through the existing metadata rules', () => {
    const strategy = tree({ pipeline: [{ filter: { intelligence: { '>=': 60 } } }, { sort: [{ price: 'asc' }] }] });
    const source = metadata({ a: { input: 0.23, output: 19.87 }, b: { input: 0.23, output: 19.87 } }, { value: 70, estimated: false });
    const other = metadata({}, { value: 20, estimated: false });
    const facts = strategyTreeMemberFacts(strategy, member('m'), ['a', 'b'], { price: source, intelligence: new Map([[metric, source], ['other.v1', other]]) });
    const undeclared = { 'cost-per-task': { gap: 'unknown-variant' }, 'time-per-task': { gap: 'unknown-variant' } };
    assert.deepEqual(facts, { price: { value: (0.23 * 3 + 19.87 * 1) / (3 + 1) }, intelligence: { value: 70 }, ...undeclared });
    const changed = { ...strategy, facts: { ...strategy.facts, intelligence: { metric: 'other.v1' }, price: { source: 'token-blend' as const, priceBlend: { inputWeight: 1, outputWeight: 3 } } } };
    const second = strategyTreeMemberFacts(changed, member('m'), ['a', 'b'], { price: source, intelligence: new Map([[metric, source], ['other.v1', other]]) });
    assert.deepEqual(second, { price: { value: (0.23 * 1 + 19.87 * 3) / (1 + 3) }, intelligence: { value: 20 }, ...undeclared });
  });


  it('ranks by cost per task, excludes a member without it, and explains each ranked key', () => {
    const strategy = tree({ pipeline: [{ filter: { 'time-per-task': { '<=': 100 } } }, { sort: [{ 'cost-per-task': 'asc' }, { 'time-per-task': 'desc' }] }] });
    const facts = (cost: MemberRankingFact, time: MemberRankingFact): StrategyTreeMemberFacts => ({ 'cost-per-task': cost, 'time-per-task': time });
    const members = ['slow', 'dear', 'cheap', 'tie', 'unmeasured', 'filtered'].map(member);
    const result = evaluateStrategyTree(strategy, members, { members: new Map([
      ['slow', facts({ value: 0.2 }, { value: 90 })],
      ['dear', facts({ value: 0.9 }, { value: 10 })],
      ['cheap', facts({ value: 0.05 }, { value: 50 })],
      ['tie', facts({ value: 0.2 }, { value: 95 })],
      ['unmeasured', facts({ gap: 'no-published-task-metric' }, { value: 5 })],
      ['filtered', facts({ value: 0.01 }, { value: 101 })],
    ]) });
    assert.deepEqual(ids(result.ranked), ['cheap', 'tie', 'slow', 'dear']);
    assert.deepEqual(result.excluded, [
      { modelId: 'unmeasured', reason: 'missing-fact', rule: '/strategy/pipeline/1/sort/0/cost-per-task', fact: 'cost-per-task', detail: 'no-published-task-metric' },
      { modelId: 'filtered', reason: 'filter', rule: '/strategy/pipeline/0/filter/time-per-task', test: { 'time-per-task': { '<=': 100 } }, actual: 101 },
    ]);
    assert.deepEqual(result.explanation.members[2], { model: 'cheap', outcome: 'ranked', position: 1, metrics: { 'cost-per-task': 0.05, 'time-per-task': 50 } });
    // A member with no captured facts reads every task metric as absent at its variant.
    const absent = evaluateStrategyTree(strategy, [{ modelId: 'bare' }], { members: new Map() });
    assert.deepEqual(absent.excluded.map((entry) => 'detail' in entry ? entry.detail : undefined), ['no-ranking-variant']);
    assert.equal(strategyTreeInputs(strategy).staticFacts, true);
  });


  it('returns a gap for an unsupported price source without reading token prices', () => {
    const strategy = tree({ pipeline: [{ sort: [{ price: 'asc' }] }] });
    const source: TrustedModelMetadata = { modelMetadataContentDigest: 'test', publishedMetrics: [metric], price: () => { throw new Error('Token prices must not be read'); }, intelligence: () => undefined, costPerTask: () => undefined, timePerTask: () => undefined, variants: () => undefined };
    for (const name of ['cost-per-task', 'unknown']) {
      const unsupported = { ...strategy, facts: { price: { ...strategy.facts.price, source: name } } } as unknown as StrategyTree;
      assert.deepEqual(strategyTreeMemberFacts(unsupported, member('m'), ['a'], { price: source }).price, { gap: 'missing-price' });
    }
  });

  it('preserves every closed missing-data detail from the shared metadata resolver', () => {
    const strategy = tree({ pipeline: [{ filter: { intelligence: { '>=': 60 } } }, { sort: [{ price: 'asc' }] }] });
    const prices = { a: { input: 1, output: 2 }, b: { input: 2, output: 3 } };
    const missingVariant = strategyTreeMemberFacts(strategy, { modelId: 'm' }, ['a'], { price: metadata(prices, null) });
    assert.deepEqual(missingVariant.intelligence, { gap: 'no-ranking-variant' });
    for (const [index, gap] of [[undefined, 'unknown-variant'], [null, 'no-published-index'], [{ value: NaN, estimated: false }, 'no-published-index'], [{ value: 70, estimated: true }, 'estimated-index']] as const) {
      const source = metadata(prices, index);
      assert.deepEqual(strategyTreeMemberFacts(strategy, member('m'), ['a'], { price: source, intelligence: new Map([[metric, source]]) }).intelligence, { gap });
    }
    for (const [endpointIds, source, gap] of [[[], metadata(prices, null), 'missing-price'], [['unknown'], metadata(prices, null), 'missing-price'], [['a', 'unknown'], metadata(prices, null), 'missing-price'], [['a', 'b'], metadata(prices, null), 'disagreeing-prices'], [['a'], metadata({ a: { input: Infinity, output: 1 } }, null), 'missing-price']] as const) {
      assert.deepEqual(strategyTreeMemberFacts(strategy, member('m'), endpointIds, { price: source }).price, { gap });
    }
  });
});

describe('strategy-tree evaluator properties', () => {
  it('keeps only members satisfying every filter (property 1)', (context) => {
    fc.assert(fc.property(sampleArbitrary, (sample) => {
      for (const member of run(sample).ranked) assert.ok(qualifies(sample, member));
    }), settings(context, 2101));
  });
  it('keeps every member with all referenced facts that satisfies the filters (property 2)', (context) => {
    fc.assert(fc.property(sampleArbitrary, (sample) => {
      assert.deepEqual(new Set(ids(run(sample).ranked)), new Set(ids(sample.members.filter((member) => qualifies(sample, member)))));
    }), settings(context, 2102));
  });
  it('excludes every member lacking any referenced fact before logic (property 3)', (context) => {
    fc.assert(fc.property(sampleArbitrary, (sample) => {
      const result = run(sample);
      for (const member of sample.members) {
        if (required(sample.tree).some(({ field }) => 'gap' in fact(sample, member, field))) assert.equal(result.excluded.find((entry) => entry.modelId === member.modelId)?.reason, 'missing-fact');
      }
    }), settings(context, 2103));
  });
  it('sorts a permutation of the filtered set, with authored ties (property 5)', (context) => {
    fc.assert(fc.property(sampleArbitrary, (sample) => {
      assert.deepEqual(run(sample).ranked, reference(sample).ranked);
    }), settings(context, 2105));
  });
  it('returns identical order and explanations without changing inputs (property 6)', (context) => {
    fc.assert(fc.property(sampleArbitrary, (sample) => {
      const before = structuredClone(sample);
      assert.deepEqual(run(sample), run(sample));
      assert.deepEqual(sample, before);
    }), settings(context, 2106));
  });
  it('cannot add members when a threshold becomes stricter (property 7)', (context) => {
    fc.assert(fc.property(sampleArbitrary, fc.constantFrom('intelligence', 'price'), fc.constantFrom('>=', '<='), fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 100 }), (sample, field, operator, threshold, change) => {
      const stricter = operator === '>=' ? Math.min(100, threshold + change) : Math.max(0, threshold - change);
      const build = (value: number) => ({ ...sample, tree: tree({ pipeline: [{ filter: { [field]: { [operator]: value } } as StrategyPredicate }] }) });
      const original = new Set(ids(run(build(threshold)).ranked));
      assert.ok(ids(run(build(stricter)).ranked).every((id) => original.has(id)));
    }), settings(context, 2107));
  });
  it('obeys conjunction commutativity, associativity and singleton laws in its result set (property 8)', (context) => {
    fc.assert(fc.property(sampleArbitrary, predicates(2), predicates(2), predicates(2), (sample, p, q, r) => {
      const evaluate = (filter: StrategyPredicate) => ids(run({ ...sample, tree: tree({ pipeline: [{ filter }] }) }).ranked);
      assert.deepEqual(evaluate({ and: [p, q] }), evaluate({ and: [q, p] }));
      assert.deepEqual(evaluate({ and: [p, { and: [q, r] }] }), evaluate({ and: [{ and: [p, q] }, r] }));
      assert.deepEqual(evaluate({ and: [p] }), evaluate(p));
    }), settings(context, 2108));
  });
  it('composes filter steps like a conjunction (property 9)', (context) => {
    fc.assert(fc.property(sampleArbitrary, predicates(2), predicates(2), (sample, p, q) => {
      const sequential = run({ ...sample, tree: tree({ pipeline: [{ filter: p }, { filter: q }] }) });
      const combined = run({ ...sample, tree: tree({ pipeline: [{ filter: { and: [p, q] } }] }) });
      assert.deepEqual(sequential.ranked, combined.ranked);
    }), settings(context, 2109));
  });
  it('matches the reference positions, keys and exclusion rules for selection evidence (property 12)', (context) => {
    fc.assert(fc.property(sampleArbitrary, (sample) => {
      assert.equal(validateStrategyTree(sample.tree, { publishedMetrics: [metric] }).success, true);
      assert.deepEqual(run(sample), reference(sample));
    }), settings(context, 2112));
  });
});


it('evidence names metadata exactly when a static fact is referenced (property)', (context) => {
  fc.assert(fc.property(strategies(), (tree) => {
    assert.ok(validateStrategyTree(tree, { publishedMetrics: [metric] }).success);
    const evidence = strategyDecisionEvidence(strategyTreeInputs(tree), 'sha256:installed');
    const source = JSON.stringify(tree.strategy);
    const staticFacts = source.includes('"price"') || source.includes('"intelligence"');
    assert.equal(evidence, staticFacts ? 'metadata@sha256:installed' : undefined);
  }), settings(context, 2113));
});

describe('effort-aware Intelligence Index rankings', () => {
  const quality = tree({ pipeline: [{ sort: [{ intelligence: 'desc' }] }] });
  type Slot = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'default' | 'off';
  // Invented scores. Variant ids are meaningless and sort against effort order; only the structured fields classify them.
  const SCORES: Readonly<Record<string, Readonly<Partial<Record<Slot, number | null>>>>> = {
    alpha: { low: 20, medium: 30, high: 40, xhigh: 66, max: 61 }, // xhigh beats max
    delta: { low: 35, medium: 45, high: 64, xhigh: 90, max: 60 },
    plain: { off: 47 },
    switchable: { high: 33, off: 99 },
    pinned: { low: 70, max: 10 },
    tied: { low: 30, high: 58, xhigh: 58, max: 41 },
    hybrid: { default: 55, off: 12 },
  };
  const SLOTS: readonly Slot[] = ['low', 'medium', 'high', 'xhigh', 'max', 'default', 'off'];
  const variantsOf = (row: Readonly<Partial<Record<Slot, number | null>>>, extra: readonly ModelMetadataVariant[] = []): readonly ModelMetadataVariant[] => Object.freeze([...SLOTS.flatMap((slot, index) => {
    const value = row[slot];
    return value === undefined ? [] : [Object.freeze({
      variantId: `v-${'zyxwvut'[index]}`, effort: slot === 'default' || slot === 'off' ? null : slot, reasoning: slot !== 'off',
      intelligenceIndex: value === null ? null : { value, estimated: false }, costPerTask: null, timePerTask: null,
    })];
  }), ...extra].sort((left, right) => left.variantId < right.variantId ? -1 : 1));
  // Frozen, so a ranking that sorted or edited them in place would throw.
  const VARIANTS = new Map(Object.entries(SCORES).map(([modelId, row]) => [modelId, variantsOf(row)]));
  VARIANTS.set('ambiguous', variantsOf({ off: 41 }, [{ variantId: 'v-a', effort: null, reasoning: false, intelligenceIndex: { value: 39, estimated: false }, costPerTask: null, timePerTask: null }]));
  const source: TrustedModelMetadata = {
    modelMetadataContentDigest: 'test', publishedMetrics: [metric], price: () => undefined,
    intelligence: (modelId, variantId) => VARIANTS.get(modelId)?.find((variant) => variant.variantId === variantId)?.intelligenceIndex,
    costPerTask: () => undefined, timePerTask: () => undefined,
    variants: (modelId) => VARIANTS.get(modelId),
  };
  // A candidate that accepts thinking disabled as well as every AA effort.
  const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  const rank = (members: readonly StrategyTreeMember[], accepted: Readonly<Record<string, readonly string[]>> = {}) => evaluateEffortRankings(quality, members, {
    sources: { intelligence: new Map([[metric, source]]) }, endpointIds: () => [], acceptedEfforts: (entry) => accepted[entry.modelId] ?? EFFORTS,
  })!;
  const order = (ranking: EffortRanking<StrategyTreeMember>) => ranking.selection.explanation.members.filter((entry) => entry.outcome === 'ranked')
    .sort((left, right) => (left.outcome === 'ranked' ? left.position : 0) - (right.outcome === 'ranked' ? right.position : 0))
    .map((entry) => entry.outcome === 'ranked' ? `${entry.model}@${entry.metrics.intelligence ?? 'last'}` : entry.model);
  const at = (rankings: ReturnType<typeof rank>, effort: string) => rankings.byEffort.find((entry) => entry.effort === effort)!.ranking;

  it('ranks each model once at its highest-scoring accepted effort, by score rather than by effort level', () => {
    const rankings = rank([{ modelId: 'plain' }, { modelId: 'delta' }, { modelId: 'alpha' }], { delta: ['low', 'medium', 'high', 'max'] });
    assert.deepEqual(order(rankings.best), ['alpha@66', 'delta@64', 'plain@47']);
    assert.deepEqual(rankings.best.sends, [{ modelId: 'alpha', effort: 'xhigh' }, { modelId: 'delta', effort: 'high' }]);
    assert.deepEqual(rankings.best.notes, []);
  });



  it('offers none exactly when thinking disabled ranks some member', () => {
    const without = rank([{ modelId: 'alpha' }, { modelId: 'delta' }]);
    assert.deepEqual(order(without.disabled), []);
    assert.deepEqual(without.offered, ['low', 'medium', 'high', 'xhigh', 'max']);
    const withOff = rank([{ modelId: 'alpha' }, { modelId: 'switchable' }]);
    assert.deepEqual(order(withOff.disabled), ['switchable@99']);
    assert.deepEqual(withOff.offered, ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
    // Ranked with reasoning off, but its candidate cannot be sent none: it stays ranked and does not offer it.
    const unsendable = rank([{ modelId: 'alpha' }, { modelId: 'switchable' }], { switchable: ['low', 'medium', 'high', 'xhigh', 'max'] });
    assert.deepEqual(order(unsendable.disabled), ['switchable@99']);
    assert.deepEqual(unsendable.offered, ['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('ranks disabled thinking at reasoning-off scores, leaving out a reasoning model without one, and keeps a slot with two variants out', () => {
    const rankings = rank([{ modelId: 'alpha' }, { modelId: 'switchable' }, { modelId: 'ambiguous' }, { modelId: 'plain' }]);
    assert.deepEqual(order(rankings.best), ['alpha@66', 'plain@47', 'switchable@33'], 'switchable ranks at its high 33, never its reasoning-off 99');
    assert.deepEqual(order(rankings.disabled), ['switchable@99', 'plain@47']);
    assert.deepEqual(rankings.disabled.notes, []);
    const gap = (modelId: string) => ({ modelId, rule: '/strategy/pipeline/0/sort/0/intelligence', reason: 'missing-fact', fact: 'intelligence', detail: 'no-ranking-variant' });
    assert.deepEqual(rankings.best.selection.excluded, [gap('ambiguous')]);
    assert.deepEqual(rankings.disabled.selection.excluded, [gap('alpha'), gap('ambiguous')], 'alpha has no reasoning-off score, so the explanation names that gap');
    assert.deepEqual(rankings.scored, ['alpha', 'switchable', 'plain'], 'alpha still qualifies through the slots it is scored in');
  });


});
