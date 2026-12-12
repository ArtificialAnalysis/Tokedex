// Runtime strategy operations are portable; digests arrive in sealed compiled data.
import { RegistryIdSchema, type ModelGroupStrategy, type CompiledModelGroupStrategy } from './schemas.js';
import { parseStrategyTreeValue, type StrategyTree } from './strategy-tree.js';

export * from './strategy-tree.js';
export * from './strategy-evaluation.js';
export { AA_REASONING_EFFORTS, evaluateEffortRankings, offeredRankingEfforts, rankingsFromTable, rankEffortTable, type EffortBasis, type EffortRanking, type EffortRankings } from './effort-ranking.js';
export { canonicalJson, type JsonValue } from './canonical-json.js';
export { ModelGroupFailureClassSchema } from './schemas.js';

export function reviewedStrategyTree(strategy: ModelGroupStrategy): StrategyTree {
  const { id: _id, version: _version, ...input } = strategy;
  const parsed = parseStrategyTreeValue(input, {});
  if (!parsed.success) throw new Error(`Invalid reviewed strategy: ${JSON.stringify(parsed.errors)}`);
  return parsed.value;
}

function projection(id: string, version: string, tree: StrategyTree, strategyDigest: string): CompiledModelGroupStrategy {
  if (!/^sha256:[0-9a-f]{64}$/u.test(strategyDigest)) throw new Error('Invalid carried strategy digest');
  return { modelGroupStrategyId: id, modelGroupStrategyVersion: version, strategyDigest, ...tree,
    fallbackEligibleFailureClasses: [...tree.fallbackEligibleFailureClasses] };
}

/** The trusted registry factory supplies the digest computed in its Node composition root. */
export function reviewedModelGroupStrategyIdentity(input: ModelGroupStrategy & { readonly strategyDigest: string }): CompiledModelGroupStrategy {
  const { strategyDigest, ...strategy } = input;
  const tree = reviewedStrategyTree(strategy);
  return projection(strategy.id, strategy.version, tree, strategyDigest);
}

/** The operator version is its carried digest, bound to the tree by the compiled artifact seal. */
export function operatorStrategyIdentity(id: string, input: unknown, strategyDigest: string): CompiledModelGroupStrategy {
  if (id.startsWith('model-group.') || !RegistryIdSchema.safeParse(id).success) throw new Error('Invalid operator strategy id or reviewed namespace');
  const parsed = parseStrategyTreeValue(input, {});
  if (!parsed.success) throw new Error(`Invalid operator strategy: ${JSON.stringify(parsed.errors)}`);
  return projection(id, strategyDigest, parsed.value, strategyDigest);
}
