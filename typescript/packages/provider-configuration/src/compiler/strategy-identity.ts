import { type StrategyTree, parseStrategyTreeValue } from '../strategy-tree.js';
import { contentDigest } from '../artifact-digests.js';
import type { JsonValue } from '../canonical-json.js';
import type { ModelGroupStrategy, CompiledModelGroupStrategy } from '../schemas.js';
import { reviewedModelGroupStrategyIdentity, reviewedStrategyTree, operatorStrategyIdentity } from '../strategy.js';

export function strategyTreeDigest(tree: StrategyTree): string {
  return contentDigest('strategy-tree.v1', tree as unknown as JsonValue);
}

export function compileReviewedModelGroupStrategy(strategy: ModelGroupStrategy): CompiledModelGroupStrategy {
  return reviewedModelGroupStrategyIdentity({ ...strategy, strategyDigest: strategyTreeDigest(reviewedStrategyTree(strategy)) });
}

export function compileOperatorModelGroupStrategy(id: string, input: unknown): CompiledModelGroupStrategy {
  const parsed = parseStrategyTreeValue(input, {});
  if (!parsed.success) throw new Error(`Invalid operator strategy: ${JSON.stringify(parsed.errors)}`);
  return operatorStrategyIdentity(id, parsed.value, strategyTreeDigest(parsed.value));
}

export function strategyProjection(id: string, version: string, tree: StrategyTree): CompiledModelGroupStrategy {
  return {
    modelGroupStrategyId: id, modelGroupStrategyVersion: version, strategyDigest: strategyTreeDigest(tree), ...tree,
    fallbackEligibleFailureClasses: [...tree.fallbackEligibleFailureClasses],
  };
}
