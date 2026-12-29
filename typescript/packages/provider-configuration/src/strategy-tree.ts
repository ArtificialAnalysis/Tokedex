import { canonicalJson, type JsonValue } from './canonical-json.js';
import { ModelGroupFailureClassSchema } from './model-group-failure-classes.js';
import { RegistryIdSchema } from './registry-id.js';
import type { ModelGroupStrategy, CompiledModelGroupStrategy } from './schemas.js';

/** The facts read from the measured variant a member ranks at, each bound to one published index version. */
export type StrategyMetricFact = 'intelligence' | 'cost-per-task' | 'time-per-task';
export type StrategyFact = StrategyMetricFact | 'price';
export type StrategyComparison = '>=' | '<=' | '>' | '<';
export type StrategyThreshold = { readonly [Comparison in StrategyComparison]: Readonly<Record<Comparison, number>> }[StrategyComparison];
export type StrategyPredicate =
  | { readonly and: readonly StrategyPredicate[] }
  | { readonly provider: { readonly in: readonly string[] } }
  | { readonly [Fact in StrategyFact]: { readonly [Key in Fact]: StrategyThreshold } }[StrategyFact];
export type StrategySortKey =
  { readonly [Fact in StrategyFact]: { readonly [Key in Fact]: 'asc' | 'desc' } }[StrategyFact];
export type StrategyStep =
  | { readonly filter: StrategyPredicate }
  | { readonly sort: readonly StrategySortKey[] };
export type Strategy = { readonly pipeline: readonly StrategyStep[] };
export interface StrategyTree {
  readonly language: 'strategy-tree.v1';
  readonly strategy: Strategy;
  readonly facts: {
    readonly intelligence?: { readonly metric: string };
    readonly 'cost-per-task'?: { readonly metric: string };
    readonly 'time-per-task'?: { readonly metric: string };
    readonly price?: {
      readonly source: 'token-blend';
      readonly priceBlend: { readonly inputWeight: number; readonly outputWeight: number };
    };
  };
  readonly maximumNativeAttempts: number;
  readonly fallbackEligibleFailureClasses: readonly ModelGroupStrategy['fallbackEligibleFailureClasses'][number][];
}

/** Remove compiled identity fields before bounded tree validation. */
export function compiledStrategyTree({ modelGroupStrategyId: _id, modelGroupStrategyVersion: _version, strategyDigest: _digest, ...tree }: CompiledModelGroupStrategy): StrategyTree {
  return tree;
}

export type StrategyTreeErrorCode =
  | 'unknown-operator' | 'reserved-operator' | 'unknown-field' | 'reserved-field'
  | 'reserved-comparison' | 'reserved-combination' | 'type-mismatch' | 'bad-comparison'
  | 'out-of-range' | 'too-deep' | 'too-large' | 'too-many-children' | 'sort-order'
  | 'unknown-metric' | 'missing-facts' | 'unused-facts' | 'not-one-key';
export interface StrategyTreeError {
  readonly path: string;
  readonly code: StrategyTreeErrorCode;
  readonly message: string;
}
export type StrategyTreeResult =
  | { readonly success: true; readonly value: StrategyTree }
  | { readonly success: false; readonly errors: readonly StrategyTreeError[] };
export interface StrategyTreeValidationOptions {
  /** Omitted only for syntax checks of stored data; writes bind to installed metadata. */
  readonly publishedMetrics?: readonly string[];
}

export const STRATEGY_TREE_LIMITS = Object.freeze({
  bytes: 16 * 1024,
  nodes: 64,
  predicateDepth: 8,
  children: 16,
  pipelineSteps: 8,
  sortKeys: 4,
  errors: 20,
});

const reservedOperators = new Set(['concat', 'first-of', 'use', 'limit', 'or', 'not']);
const reservedFields = new Set(['provider', 'model', 'input-price', 'output-price', 'context-window', 'latency', 'speed']);
const reservedComparisons = new Set(['=', '!=', 'in', 'not-in']);
// Cost per task is USD below the 10000 a sealed per-task decimal can spell;
// time per task is seconds, and no task estimate runs past a day.
export const STRATEGY_TREE_FIELDS = Object.freeze([
  Object.freeze({ name: 'intelligence' as const, type: 'number' as const, minimum: 0, maximum: 100 }),
  Object.freeze({ name: 'price' as const, type: 'number' as const, minimum: 0, maximum: 1_000_000 }),
  Object.freeze({ name: 'cost-per-task' as const, type: 'number' as const, minimum: 0, maximum: 10_000 }),
  Object.freeze({ name: 'time-per-task' as const, type: 'number' as const, minimum: 0, maximum: 86_400 }),
]);
export const STRATEGY_TREE_METRIC_FACTS = Object.freeze(['intelligence', 'cost-per-task', 'time-per-task'] as const satisfies readonly StrategyMetricFact[]);
const strategyFacts = new Set<string>(STRATEGY_TREE_FIELDS.map((field) => field.name));
const isStrategyFact = (key: string): key is StrategyFact => strategyFacts.has(key);
export const STRATEGY_TREE_COMPARISONS = Object.freeze(['>=', '<=', '>', '<'] as const);
export const STRATEGY_TREE_SORT_FIELDS = Object.freeze(['intelligence', 'price', 'cost-per-task', 'time-per-task'] as const);
export const STRATEGY_TREE_SORT_DIRECTIONS = Object.freeze(['asc', 'desc'] as const);
export const STRATEGY_TREE_FACTS = Object.freeze({ price: Object.freeze({ source: 'token-blend' as const, minimumWeight: 1, maximumWeight: 100 }) });
export const STRATEGY_TREE_MAXIMUM_NATIVE_ATTEMPTS = 16;
const comparisons = new Set<string>(STRATEGY_TREE_COMPARISONS);
function shortName(value: string): string { return value.length <= 64 ? value : `${value.slice(0, 64)}…`; }

function pointer(path: string, key: string | number): string {
  return `${path}/${shortName(String(key)).replace(/~/gu, '~0').replace(/\//gu, '~1')}`;
}

/** Returns canonical JSON data, including -0 as 0. Nodes count operators, steps, predicates and sort keys. */
export function validateStrategyTree(input: unknown, options: StrategyTreeValidationOptions): StrategyTreeResult {
const failureClasses = new Set<ModelGroupStrategy['fallbackEligibleFailureClasses'][number]>(ModelGroupFailureClassSchema.options);
  const errors: StrategyTreeError[] = [];
  const referenced = new Set<StrategyFact>();
  let nodes = 0;
  const add = (path: string, code: StrategyTreeErrorCode, message: string) => {
    if (errors.length < STRATEGY_TREE_LIMITS.errors) errors.push({ path, code, message });
  };
  const object = (value: unknown, path: string): Record<string, unknown> | undefined => {
    if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
      add(path, 'type-mismatch', 'Expected a plain object');
      return;
    }
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (typeof key !== 'string' || !('value' in descriptor) || !descriptor.enumerable) {
        add(path, 'type-mismatch', 'Expected enumerable JSON data properties');
        return;
      }
    }
    return value as Record<string, unknown>;
  };
  const fields = (value: Record<string, unknown>, allowed: readonly string[], path: string) => {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) add(pointer(path, key), 'unknown-field', `Unknown field ${shortName(key)}`);
      if (errors.length === STRATEGY_TREE_LIMITS.errors) break;
    }
  };
  const array = (value: unknown, path: string, minimum: number, maximum: number): readonly unknown[] | undefined => {
    if (!Array.isArray(value)) {
      add(path, 'type-mismatch', 'Expected an array');
      return;
    }
    if (value.length < minimum || value.length > maximum) {
      add(path, 'too-many-children', `Expected ${minimum}..${maximum} entries`);
      return;
    }
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) {
        add(pointer(path, index), 'type-mismatch', 'Expected a JSON data entry');
        return;
      }
    }
    if (Reflect.ownKeys(value).length !== value.length + 1) {
      add(path, 'type-mismatch', 'Expected a JSON array without extra properties');
      return;
    }
    return value;
  };
  const tag = (value: unknown, path: string): [string, unknown] | undefined => {
    if (errors.length === STRATEGY_TREE_LIMITS.errors || nodes > STRATEGY_TREE_LIMITS.nodes) return;
    nodes += 1;
    if (nodes > STRATEGY_TREE_LIMITS.nodes) {
      add(path, 'too-large', `Strategy exceeds ${STRATEGY_TREE_LIMITS.nodes} nodes`);
      return;
    }
    const entry = object(value, path);
    if (entry === undefined) return;
    const keys = Object.keys(entry);
    if (keys.length !== 1) {
      add(path, 'not-one-key', 'A tagged node must have exactly one key');
      return;
    }
    return [keys[0]!, entry[keys[0]!]];
  };
  const number = (value: unknown, path: string, maximum: number, minimum = 0, integer = false) => {
    if (typeof value !== 'number') add(path, 'type-mismatch', 'Expected a number');
    else if (!Number.isFinite(value) || value < minimum || value > maximum || (integer && !Number.isInteger(value))) {
      add(path, 'out-of-range', `Expected ${integer ? 'an integer' : 'a finite number'} in ${minimum}..${maximum}`);
    }
  };
  const unsupportedOperator = (key: string, path: string) => {
    add(path, reservedOperators.has(key) ? 'reserved-operator' : 'unknown-operator', `Unsupported operator ${shortName(key)}`);
  };
  const unsupportedField = (key: string, path: string) => {
    add(path, reservedFields.has(key) ? 'reserved-field' : 'unknown-field', `Unsupported field ${shortName(key)}`);
  };
  const predicate = (value: unknown, path: string, depth: number): void => {
    if (depth > STRATEGY_TREE_LIMITS.predicateDepth) {
      add(path, 'too-deep', `Predicate exceeds depth ${STRATEGY_TREE_LIMITS.predicateDepth}`);
      return;
    }
    const entry = tag(value, path);
    if (entry === undefined) return;
    const [key, body] = entry;
    const rule = pointer(path, key);
    if (key === 'and') {
      array(body, rule, 1, STRATEGY_TREE_LIMITS.children)?.forEach((child, index) => predicate(child, pointer(rule, index), depth + 1));
    } else if (key === 'provider') {
      const selection = object(body, rule);
      if (selection === undefined) return;
      fields(selection, ['in'], rule);
      array(selection.in, pointer(rule, 'in'), 0, 256)?.forEach((id, index) => {
        if (typeof id !== 'string' || id.length === 0 || id.length > 256) add(pointer(pointer(rule, 'in'), index), 'type-mismatch', 'Expected a provider id');
      });
    } else if (reservedOperators.has(key)) unsupportedOperator(key, rule);
    else if (isStrategyFact(key)) {
      referenced.add(key);
      const comparison = object(body, rule);
      if (comparison === undefined) return;
      const keys = Object.keys(comparison);
      if (keys.length !== 1) {
        add(rule, 'not-one-key', 'A leaf must have exactly one comparison');
        return;
      }
      const operator = keys[0]!;
      const comparisonPath = pointer(rule, operator);
      if (!comparisons.has(operator)) {
        add(comparisonPath, reservedComparisons.has(operator) ? 'reserved-comparison' : 'bad-comparison', `Unsupported comparison ${shortName(operator)}`);
      } else number(comparison[operator], comparisonPath, STRATEGY_TREE_FIELDS.find((field) => field.name === key)!.maximum);
    } else unsupportedField(key, rule);
  };
  const sort = (value: unknown, path: string) => {
    const keys = array(value, path, 1, STRATEGY_TREE_LIMITS.sortKeys);
    if (keys === undefined) return;
    const seen = new Set<string>();
    keys.forEach((key, index) => {
      const keyPath = pointer(path, index);
      const entry = tag(key, keyPath);
      if (entry === undefined) return;
      const [field, direction] = entry;
      const fieldPath = pointer(keyPath, field);
      if (seen.has(field)) add(fieldPath, 'sort-order', `Duplicate sort field ${shortName(field)}`);
      seen.add(field);
      if (isStrategyFact(field)) {
        referenced.add(field);
        if (!STRATEGY_TREE_SORT_DIRECTIONS.includes(direction as 'asc' | 'desc')) add(fieldPath, 'sort-order', 'Expected asc or desc');
      } else unsupportedField(field, fieldPath);
    });
  };

  const root = object(input, '');
  if (root === undefined) return { success: false, errors };
  fields(root, ['language', 'strategy', 'facts', 'maximumNativeAttempts', 'fallbackEligibleFailureClasses'], '');
  if (root.language !== 'strategy-tree.v1') add('/language', 'type-mismatch', 'Expected language strategy-tree.v1');
  const strategy = tag(root.strategy, '/strategy');
  if (strategy !== undefined) {
    const [operator, body] = strategy;
    const path = pointer('/strategy', operator);
    if (operator !== 'pipeline') unsupportedOperator(operator, path);
    else {
      let sorted = false;
      array(body, path, 0, STRATEGY_TREE_LIMITS.pipelineSteps)?.forEach((step, index) => {
        const stepPath = pointer(path, index);
        const entry = tag(step, stepPath);
        if (entry === undefined) return;
        const [key, value] = entry;
        const rule = pointer(stepPath, key);
        if (sorted) add(rule, 'sort-order', 'Sort must be the final pipeline step');
        if (key === 'filter') predicate(value, rule, 1);
        else if (key === 'sort') { sorted = true; sort(value, rule); }
        else unsupportedOperator(key, rule);
      });
    }
  }
  const facts = object(root.facts, '/facts');
  if (facts !== undefined) {
    for (const key of Object.keys(facts)) {
      if (!isStrategyFact(key)) unsupportedField(key, pointer('/facts', key));
    }
    for (const { name: field } of STRATEGY_TREE_FIELDS) {
      const path = pointer('/facts', field);
      if (!Object.hasOwn(facts, field)) {
        if (referenced.has(field)) add(path, 'missing-facts', `Declare facts for ${shortName(field)}`);
        continue;
      }
      if (!referenced.has(field)) add(path, 'unused-facts', `Strategy does not reference ${shortName(field)}`);
      const fact = object(facts[field], path);
      if (fact === undefined) continue;
      if (field !== 'price') {
        fields(fact, ['metric'], path);
        if (typeof fact.metric !== 'string' || !RegistryIdSchema.safeParse(fact.metric).success) add(`${path}/metric`, 'type-mismatch', 'Expected a registry metric id');
        else if (options.publishedMetrics !== undefined && !options.publishedMetrics.includes(fact.metric)) add(`${path}/metric`, 'unknown-metric', 'Metric is not published by installed metadata');
      } else {
        fields(fact, ['source', 'priceBlend'], path);
        if (typeof fact.source !== 'string') add(`${path}/source`, 'type-mismatch', 'Expected a price source');
        else if (fact.source !== STRATEGY_TREE_FACTS.price.source) add(`${path}/source`, 'reserved-field', `Reserved price source ${shortName(fact.source)}`);
        const blend = object(fact.priceBlend, `${path}/priceBlend`);
        if (blend !== undefined) {
          fields(blend, ['inputWeight', 'outputWeight'], `${path}/priceBlend`);
          for (const weight of ['inputWeight', 'outputWeight'] as const) number(blend[weight], `${path}/priceBlend/${weight}`, STRATEGY_TREE_FACTS.price.maximumWeight, STRATEGY_TREE_FACTS.price.minimumWeight, true);
        }
      }
    }
  }
  number(root.maximumNativeAttempts, '/maximumNativeAttempts', STRATEGY_TREE_MAXIMUM_NATIVE_ATTEMPTS, 1, true);
  const seenFailures = new Set<string>();
  array(root.fallbackEligibleFailureClasses, '/fallbackEligibleFailureClasses', 0, failureClasses.size)?.forEach((failure, index) => {
    const path = pointer('/fallbackEligibleFailureClasses', index);
    if (typeof failure !== 'string') add(path, 'type-mismatch', 'Expected a ModelGroup failure class');
    else if (!failureClasses.has(failure as ModelGroupStrategy['fallbackEligibleFailureClasses'][number]) || seenFailures.has(failure)) {
      add(path, 'out-of-range', 'Expected a unique ModelGroup failure class');
    } else seenFailures.add(failure);
  });
  if (errors.length === 0) {
    try {
      return { success: true, value: JSON.parse(canonicalJson(input as JsonValue)) as StrategyTree };
    } catch {
      add('', 'type-mismatch', 'Expected a JSON value with Unicode scalar strings');
    }
  }
  return { success: false, errors };
}

export function parseStrategyTree(json: string, options: StrategyTreeValidationOptions): StrategyTreeResult {
  if (new TextEncoder().encode(json).byteLength > STRATEGY_TREE_LIMITS.bytes) {
    return { success: false, errors: [{ path: '', code: 'too-large', message: `Stored strategy exceeds ${STRATEGY_TREE_LIMITS.bytes} bytes` }] };
  }
  let input: unknown;
  try { input = JSON.parse(json); }
  catch { return { success: false, errors: [{ path: '', code: 'type-mismatch', message: 'Expected valid JSON' }] }; }
  return validateStrategyTree(input, options);
}

export function serialiseStrategyTree(tree: StrategyTree): string {
  return canonicalJson(tree as unknown as JsonValue);
}

/** Stored and compiled objects take the same bounded entry as authored JSON. */
export function parseStrategyTreeValue(value: unknown, options: StrategyTreeValidationOptions): StrategyTreeResult {
  let json: string | undefined;
  try { json = canonicalJson(value as JsonValue); } catch { /* invalid JSON data */ }
  if (json === undefined) return { success: false, errors: [{ path: '', code: 'type-mismatch', message: 'Expected JSON strategy data' }] };
  return parseStrategyTree(json, options);
}


/** Authored allowlists, kept separate so consumers can project endpoint facts without losing provenance. */
export function strategyTreeProviderSelections(tree: Pick<StrategyTree, 'strategy'>): readonly (readonly string[])[] {
  const selections: (readonly string[])[] = [];
  const visit = (predicate: StrategyPredicate): void => {
    if ('and' in predicate) predicate.and.forEach(visit);
    else if ('provider' in predicate) selections.push(predicate.provider.in);
  };
  for (const step of tree.strategy.pipeline) if ('filter' in step) visit(step.filter);
  return selections;
}

/** Inputs referenced by a validated selection program, independent of its author. */
export function strategyTreeInputs(tree: StrategyTree): { readonly staticFacts: boolean } {
  const readsFact = (node: object): boolean => Object.keys(node).some(isStrategyFact);
  const predicateReadsFacts = (predicate: StrategyPredicate): boolean => 'and' in predicate
    ? predicate.and.some(predicateReadsFacts)
    : readsFact(predicate);
  return {
    staticFacts: tree.strategy.pipeline.some((step) => 'filter' in step ? predicateReadsFacts(step.filter) : step.sort.some(readsFact)),
  };
}
