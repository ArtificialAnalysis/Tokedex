import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { contentDigest } from './artifact-digests.js';
import { compileOperatorModelGroupStrategy, compileReviewedModelGroupStrategy } from './compiler.js';
import { operatorStrategyIdentity, reviewedModelGroupStrategyIdentity } from './strategy.js';
import type { JsonValue } from './canonical-json.js';
import { AA_INTELLIGENCE_INDEX_METRIC } from './model-metadata.js';
import {
  parseStrategyTree,
  parseStrategyTreeValue, serialiseStrategyTree, strategyTreeInputs, validateStrategyTree,
  type Strategy, type StrategyComparison, type StrategyPredicate, type StrategySortKey,
  type StrategyTree, type StrategyTreeErrorCode,
} from './strategy-tree.js';

const options = { publishedMetrics: [AA_INTELLIGENCE_INDEX_METRIC] };
const priceFact = { source: 'token-blend', priceBlend: { inputWeight: 3, outputWeight: 1 } } as const;
const leaf: StrategyPredicate = { intelligence: { '>=': 60 } };

function tree(strategy: Strategy = { pipeline: [] }): StrategyTree {
  const fields = JSON.stringify(strategy);
  return {
    language: 'strategy-tree.v1', strategy,
    facts: {
      ...(fields.includes('intelligence') ? { intelligence: { metric: AA_INTELLIGENCE_INDEX_METRIC } } : {}),
      ...(fields.includes('price') ? { price: priceFact } : {}),
      ...(fields.includes('cost-per-task') ? { 'cost-per-task': { metric: AA_INTELLIGENCE_INDEX_METRIC } } : {}),
      ...(fields.includes('time-per-task') ? { 'time-per-task': { metric: AA_INTELLIGENCE_INDEX_METRIC } } : {}),
    },
    maximumNativeAttempts: 4,
    fallbackEligibleFailureClasses: ['provider-unavailable', 'rate-limited', 'timeout', 'transport-error'],
  };
}

function firstError(input: unknown, path: string, code: StrategyTreeErrorCode): void {
  const result = validateStrategyTree(input, options);
  assert.equal(result.success, false);
  if (result.success) return;
  assert.equal(result.errors[0]?.path, path);
  assert.equal(result.errors[0]?.code, code);
}

function nested(depth: number): StrategyPredicate {
  return depth === 1 ? leaf : { and: [nested(depth - 1)] };
}


const comparison = fc.constantFrom<StrategyComparison>('>=', '<=', '>', '<');
const leafArbitrary: fc.Arbitrary<StrategyPredicate> = fc.oneof(
  fc.tuple(comparison, fc.oneof(fc.integer({ min: 0, max: 1000 }), fc.constant(-0))).map(([op, value]) =>
    ({ intelligence: { [op]: value / 10 } }) as StrategyPredicate),
  fc.tuple(comparison, fc.oneof(fc.integer({ min: 0, max: 1_000_000 }), fc.constant(-0))).map(([op, value]) =>
    ({ price: { [op]: value } }) as StrategyPredicate),
);
function predicates(depth: number): fc.Arbitrary<StrategyPredicate> {
  return depth === 0 ? leafArbitrary : fc.oneof(leafArbitrary,
    fc.array(predicates(depth - 1), { minLength: 1, maxLength: 3 }).map((and) => ({ and })));
}
const staticKeys: fc.Arbitrary<StrategySortKey[]> = fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()).map(([reverse, priceDesc, intelligenceDesc]) => {
  const keys: StrategySortKey[] = [{ price: priceDesc ? 'desc' : 'asc' }, { intelligence: intelligenceDesc ? 'desc' : 'asc' }];
  return reverse ? keys.reverse() : keys;
});
const sortArbitrary = fc.oneof(staticKeys,
  fc.constant<StrategySortKey[]>([{ price: 'asc' }]),
  fc.constant<StrategySortKey[]>([{ intelligence: 'desc' }]),
);
function trees(minimumFilters = 0): fc.Arbitrary<StrategyTree> {
  return fc.tuple(
    fc.array(predicates(2), { minLength: minimumFilters, maxLength: 3 }), fc.option(sortArbitrary, { nil: undefined }),
    fc.integer({ min: 1, max: 16 }), fc.integer({ min: 1, max: 100 }), fc.integer({ min: 1, max: 100 }),
  ).map(([filters, sort, maximumNativeAttempts, inputWeight, outputWeight]) => {
    const value = tree({ pipeline: [...filters.map((filter) => ({ filter })), ...(sort === undefined ? [] : [{ sort }])] });
    return {
      ...value, maximumNativeAttempts,
      facts: { ...value.facts, ...(value.facts.price === undefined ? {} : { price: { source: 'token-blend' as const, priceBlend: { inputWeight, outputWeight } } }) },
    };
  });
}
const treeArbitrary = trees();

interface PredicatePosition {
  readonly path: readonly (string | number)[];
  readonly predicate: StrategyPredicate;
}

function predicatePositions(value: StrategyTree): PredicatePosition[] {
  const positions: PredicatePosition[] = [];
  const visit = (predicate: StrategyPredicate, path: readonly (string | number)[]): void => {
    positions.push({ predicate, path });
    if ('and' in predicate) predicate.and.forEach((child, index) => visit(child, [...path, 'and', index]));
  };
  value.strategy.pipeline.forEach((step, index) => {
    if ('filter' in step) visit(step.filter, ['strategy', 'pipeline', index, 'filter']);
  });
  return positions;
}

function replacePredicate(value: StrategyTree, path: readonly (string | number)[], replacement: unknown): unknown {
  const input: unknown = structuredClone(value);
  let parent = input;
  for (const key of path.slice(0, -1)) parent = (parent as Record<string | number, unknown>)[key];
  (parent as Record<string | number, unknown>)[path[path.length - 1]!] = replacement;
  return input;
}

function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).reverse().map(([key, child]) => [key, reverseKeys(child)]));
}

describe('strategy-tree grammar and validation', () => {




  it('escapes unknown operator, field and comparison names as JSON Pointers', () => {
    firstError({ ...tree(), strategy: { 'bad~/op': [] } }, '/strategy/bad~0~1op', 'unknown-operator');
    firstError({ ...tree(), strategy: { pipeline: [{ 'bad~/step': 1 }] } }, '/strategy/pipeline/0/bad~0~1step', 'unknown-operator');
    firstError({ ...tree(), strategy: { pipeline: [{ filter: { 'bad~/field': 1 } }] } }, '/strategy/pipeline/0/filter/bad~0~1field', 'unknown-field');
    firstError({ ...tree({ pipeline: [{ filter: leaf }] }), strategy: { pipeline: [{ filter: { intelligence: { 'bad~/op': 1 } } }] } }, '/strategy/pipeline/0/filter/intelligence/bad~0~1op', 'bad-comparison');
  });




  it('rejects duplicate sort keys or steps after sort', () => {
    firstError(tree({ pipeline: [{ sort: [{ price: 'asc' }, { price: 'desc' }] }] }), '/strategy/pipeline/0/sort/1/price', 'sort-order');
    firstError(tree({ pipeline: [{ sort: [{ price: 'asc' }] }, { filter: leaf }] }), '/strategy/pipeline/1/filter', 'sort-order');
    firstError(tree({ pipeline: [{ sort: [{ price: 'asc' }] }, { sort: [{ intelligence: 'asc' }] }] }), '/strategy/pipeline/1/sort', 'sort-order');
    for (const length of [0, 5]) firstError(tree({ pipeline: [{ sort: Array.from({ length }, () => ({ price: 'asc' })) }] }), '/strategy/pipeline/0/sort', 'too-many-children');
  });


  it('binds cost and time per task to a published metric, as intelligence is, and sorts or filters by either', () => {
    for (const fact of ['cost-per-task', 'time-per-task'] as const) {
      const sorted = tree({ pipeline: [{ filter: { [fact]: { '<=': 2.5 } } as StrategyPredicate }, { sort: [{ [fact]: 'asc' } as StrategySortKey] }] });
      assert.deepEqual(validateStrategyTree(sorted, options), { success: true, value: sorted });
      assert.equal(validateStrategyTree(tree({ pipeline: [{ sort: [{ [fact]: 'desc' } as StrategySortKey] }] }), options).success, true);
      assert.equal(strategyTreeInputs(sorted).staticFacts, true);
      firstError({ ...sorted, facts: {} }, `/facts/${fact}`, 'missing-facts');
      firstError({ ...tree(), facts: { [fact]: { metric: AA_INTELLIGENCE_INDEX_METRIC } } }, `/facts/${fact}`, 'unused-facts');
      firstError({ ...sorted, facts: { [fact]: { metric: 'unpublished.v1' } } }, `/facts/${fact}/metric`, 'unknown-metric');
      firstError({ ...sorted, facts: { [fact]: { metric: AA_INTELLIGENCE_INDEX_METRIC, source: 'token-blend' } } }, `/facts/${fact}/source`, 'unknown-field');
      // A task metric declares its own fact; the intelligence fact does not stand in for it.
      firstError({ ...sorted, facts: { intelligence: { metric: AA_INTELLIGENCE_INDEX_METRIC } } }, '/facts/intelligence', 'unused-facts');
    }
  });

  it('requires a tagged token price blend with integer weights', () => {
    const value = tree({ pipeline: [{ sort: [{ price: 'asc' }] }] });
    for (const weight of [0, 101, 1.5, Infinity]) firstError({ ...value, facts: { price: { ...priceFact, priceBlend: { inputWeight: weight, outputWeight: 1 } } } }, '/facts/price/priceBlend/inputWeight', 'out-of-range');
    for (const source of ['cost-per-task', 'unknown']) firstError({ ...value, facts: { price: { ...priceFact, source } } }, '/facts/price/source', 'reserved-field');
    firstError({ ...value, facts: { price: { priceBlend: priceFact.priceBlend } } }, '/facts/price/source', 'type-mismatch');
    firstError({ ...value, facts: { price: { source: 'token-blend', blend: { input: 3, output: 1 } } } }, '/facts/price/blend', 'unknown-field');
    for (const weight of [1, 100]) assert.equal(validateStrategyTree({ ...value, facts: { price: { ...priceFact, priceBlend: { inputWeight: weight, outputWeight: weight } } } }, options).success, true);
  });

  it('rejects extra keys in the price blend at their JSON Pointer', () => {
    const value = tree({ pipeline: [{ sort: [{ price: 'asc' }] }] });
    firstError({ ...value, facts: { price: { ...priceFact, priceBlend: { ...priceFact.priceBlend, extra: 1 } } } }, '/facts/price/priceBlend/extra', 'unknown-field');
  });

  it('validates the envelope, attempt ceiling and the closed failure class list', () => {
    firstError({ ...tree(), extra: true }, '/extra', 'unknown-field');
    firstError({ ...tree(), language: 'strategy-tree.v2' }, '/language', 'type-mismatch');
    for (const maximumNativeAttempts of [0, 17, 1.5, Infinity]) firstError({ ...tree(), maximumNativeAttempts }, '/maximumNativeAttempts', 'out-of-range');
    for (const maximumNativeAttempts of [1, 16]) assert.equal(validateStrategyTree({ ...tree(), maximumNativeAttempts }, options).success, true);
    firstError({ ...tree(), fallbackEligibleFailureClasses: ['timeout', 'timeout'] }, '/fallbackEligibleFailureClasses/1', 'out-of-range');
    firstError({ ...tree(), fallbackEligibleFailureClasses: ['unauthorized'] }, '/fallbackEligibleFailureClasses/0', 'out-of-range');
    assert.equal(validateStrategyTree({ ...tree(), fallbackEligibleFailureClasses: ['context-length-exceeded'] }, options).success, true);
    assert.equal(validateStrategyTree({ ...tree(), fallbackEligibleFailureClasses: [] }, options).success, true);
  });

  it('collects errors in traversal order and caps the list at twenty', () => {
    const value = { ...tree(), strategy: { pipeline: [{ filter: { and: Array.from({ length: 16 }, () => ({ intelligence: { '>=': -1 } })) } }, { filter: { and: Array.from({ length: 16 }, () => ({ price: { '<=': -1 } })) } }] } };
    const result = validateStrategyTree(value, options);
    assert.equal(result.success, false);
    if (result.success) return;
    assert.equal(result.errors.length, 20);
    assert.equal(result.errors[0]?.path, '/strategy/pipeline/0/filter/and/0/intelligence/>=');
    assert.equal(result.errors[19]?.path, '/strategy/pipeline/1/filter/and/3/price/<=');
  });

  it('rejects non-JSON values without invoking accessors or overflowing recursion', () => {
    for (const input of [null, [], false, 1, 'tree', new Date()]) firstError(input, '', 'type-mismatch');
    const accessor = Object.defineProperty({}, 'pipeline', { enumerable: true, get: () => { throw new Error('Accessor must not run'); } });
    firstError({ ...tree(), strategy: accessor }, '/strategy', 'type-mismatch');
    const sparse = new Array<unknown>(1);
    firstError({ ...tree(), strategy: { pipeline: sparse } }, '/strategy/pipeline/0', 'type-mismatch');
    const cycle: { and: unknown[] } = { and: [] };
    cycle.and.push(cycle);
    firstError({ ...tree(), strategy: { pipeline: [{ filter: cycle }] } }, `/strategy/pipeline/0/filter${'/and/0'.repeat(8)}`, 'too-deep');
    const inherited = Object.create({ pipeline: [] }) as unknown;
    firstError({ ...tree(), strategy: inherited }, '/strategy', 'type-mismatch');
  });


  it('serialises with canonical key order and preserves pipeline order', () => {
    const value = tree({ pipeline: [{ filter: leaf }, { sort: [{ price: 'asc' }] }] });
    const json = serialiseStrategyTree(value);
    assert.ok(json.startsWith('{"facts":'));
    assert.equal(json, serialiseStrategyTree(reverseKeys(value) as StrategyTree));
    assert.deepEqual(parseStrategyTree(json, options), { success: true, value });
  });

  it('normalises negative zero before round-tripping a validated tree', () => {
    const raw = tree({ pipeline: [{ filter: { price: { '>=': -0 } } }] });
    const expected = tree({ pipeline: [{ filter: { price: { '>=': 0 } } }] });
    const result = validateStrategyTree(raw, options);
    assert.deepEqual(result, { success: true, value: expected });
    if (result.success) assert.deepEqual(parseStrategyTree(serialiseStrategyTree(result.value), options), result);
    assert.deepEqual(parseStrategyTree(JSON.stringify(raw).replace('">=":0', '">=":-0'), options), result);
  });
});

describe('strategy-tree properties', () => {
  it('round trips valid trees and canonicalises every object key order (property 10)', async (context) => {
    const seed = 1101;
    await context.annotate(`fast-check seed: ${seed}; numRuns: 200`);
    fc.assert(fc.property(treeArbitrary, (raw) => {
      const result = validateStrategyTree(raw, options);
      assert.equal(result.success, true);
      if (!result.success) return;
      const value = result.value;
      const json = serialiseStrategyTree(value);
      assert.deepEqual(parseStrategyTree(json, options), { success: true, value });
      assert.equal(serialiseStrategyTree(reverseKeys(value) as StrategyTree), json);
    }), { seed, numRuns: 200 });
  });

  it('accepts generated valid trees (property 11)', async (context) => {
    const seed = 1102;
    await context.annotate(`fast-check seed: ${seed}; numRuns: 200`);
    fc.assert(fc.property(treeArbitrary, (value) => {
      assert.equal(validateStrategyTree(value, options).success, true);
    }), { seed, numRuns: 200 });
  });

  it('rejects invalid mutations at the mutated node (property 11)', async (context) => {
    const mutations = trees(1).chain((value) => {
      const positions = predicatePositions(value);
      return fc.constantFrom('reserved-field', 'unknown-field', 'reserved-comparison', 'out-of-range', 'or').chain((kind) => {
        const eligible = kind === 'or' ? positions : positions.filter(({ predicate }) => !('and' in predicate));
        return fc.constantFrom(...eligible).map((position) => ({ value, position, kind }));
      });
    });
    const seed = 1103;
    await context.annotate(`fast-check seed: ${seed}; numRuns: 200`);
    fc.assert(fc.property(mutations, ({ value, position, kind }) => {
      const path = `/${position.path.join('/')}`;
      if (kind === 'or') {
        firstError(replacePredicate(value, position.path, { or: [position.predicate] }), `${path}/or`, 'reserved-operator');
      } else if (kind === 'reserved-field' || kind === 'unknown-field') {
        const field = kind === 'reserved-field' ? 'model' : 'unknown';
        const comparison = Object.values(position.predicate)[0];
        firstError(replacePredicate(value, position.path, { [field]: comparison }), `${path}/${field}`, kind);
      } else {
        assert.ok(!('and' in position.predicate));
        const [field, threshold] = Object.entries(position.predicate)[0] as [string, Record<string, number>];
        const operator = kind === 'reserved-comparison' ? '=' : Object.keys(threshold)[0]!;
        const actual = kind === 'reserved-comparison' ? Object.values(threshold)[0] : field === 'intelligence' ? 101 : 1_000_001;
        firstError(replacePredicate(value, position.path, { [field]: { [operator]: actual } }), `${path}/${field}/${operator}`, kind);
      }
    }), { seed, numRuns: 200 });
  });
});


describe('stored strategy validation', () => {
  it('can validate persisted syntax independently of the currently published metrics', () => {
    const stored = tree({ pipeline: [{ filter: leaf }] });
    assert.equal(parseStrategyTreeValue(stored, {}).success, true);
    const write = parseStrategyTreeValue(stored, { publishedMetrics: [] });
    assert.equal(write.success, false);
    if (!write.success) assert.deepEqual(write.errors.map(({ path, code }) => ({ path, code })), [{ path: '/facts/intelligence/metric', code: 'unknown-metric' }]);
  });
  it('bounds stored data before echoing keys and rejects non-JSON objects without invoking accessors', () => {
    const huge = parseStrategyTreeValue({ ...tree(), ['x'.repeat(100_000)]: 1 }, options);
    assert.equal(huge.success, false);
    if (!huge.success) assert.deepEqual(huge.errors.map(({ path, code }) => ({ path, code })), [{ path: '', code: 'too-large' }]);
    let invoked = false;
    const accessor = Object.defineProperty({ ...tree() }, 'extra', { enumerable: true, get: () => { invoked = true; return 1; } });
    assert.equal(parseStrategyTreeValue(accessor, options).success, false);
    assert.equal(invoked, false);
    assert.equal(parseStrategyTreeValue({ ...tree(), extra: undefined }, options).success, false);
    assert.equal(parseStrategyTreeValue(new Date(), options).success, false);
  });
});


describe('carried strategy identity', () => {
  it('preserves the pre-existing Node digest bytes and portable identities over validated trees', () => {
    fc.assert(fc.property(treeArbitrary, (input) => {
      const parsed = validateStrategyTree(input, options);
      assert.equal(parsed.success, true);
      if (!parsed.success) return;
      const expected = contentDigest('strategy-tree.v1', parsed.value as unknown as JsonValue);
      const source = { id: 'model-group.reviewed.v1', version: '2.0.0', ...parsed.value, fallbackEligibleFailureClasses: [...parsed.value.fallbackEligibleFailureClasses] };
      const reviewed = compileReviewedModelGroupStrategy(source);
      const operator = compileOperatorModelGroupStrategy('portable-selection', parsed.value);
      assert.equal(reviewed.strategyDigest, expected);
      assert.equal(operator.strategyDigest, expected);
      assert.equal(operator.modelGroupStrategyVersion, expected);
      assert.deepEqual(reviewedModelGroupStrategyIdentity({ ...source, strategyDigest: expected }), reviewed);
      assert.deepEqual(operatorStrategyIdentity('portable-selection', parsed.value, expected), operator);
    }), { seed: 2581, numRuns: 200 });
  });
});
