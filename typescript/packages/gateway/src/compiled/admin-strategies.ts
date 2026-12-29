import { GatewayError } from '@tokedex/engine';
import { type StrategyTreeEvaluation, type StrategyTreeMember, compileOperatorModelGroupStrategy, parseStrategyTree, parseStrategyTreeValue, STRATEGY_TREE_LIMITS, STRATEGY_TREE_FIELDS, STRATEGY_TREE_COMPARISONS, STRATEGY_TREE_SORT_FIELDS, STRATEGY_TREE_SORT_DIRECTIONS, STRATEGY_TREE_FACTS, STRATEGY_TREE_MAXIMUM_NATIVE_ATTEMPTS, type StrategyFact, type StrategyTree, type StrategyTreeError } from '@tokedex/provider-configuration';
import type { StoreState } from '../config/store-state.js';
import { narrowAdminStrategyId, narrowAdminModelGroupId } from './admin-configuration.js';
import type { AdminIntent } from './admin-intent.js';
import { assertAdminStateInitialized, prepareAdminAliasEdit, type AdminInstalledAuthority } from './admin-lifecycle.js';
import { operatorModelGroupContext, previewOperatorModelGroup } from './admin-model-groups.js';
import { AdminStrategyValidationError } from './admin-intent-errors.js';

export type AdminStrategyExplanation = StrategyTreeEvaluation<StrategyTreeMember>['explanation'];
export interface AdminStrategyDefinition {
  readonly id: string;
  readonly digest?: string;
  readonly tree?: StrategyTree;
  readonly errors: readonly StrategyTreeError[];
  readonly modelGroups: readonly {
    readonly id: string;
    readonly available: boolean;
    readonly explanation?: AdminStrategyExplanation;
    readonly problem?: string;
  }[];
}
export interface AdminModelGroupStrategiesView {
  readonly language: 'strategy-tree.v1';
  readonly fields: readonly { readonly name: StrategyFact; readonly type: 'number'; readonly minimum: number; readonly maximum: number }[];
  readonly comparisons: readonly string[];
  readonly sortFields: readonly string[];
  readonly metrics: readonly string[];
  readonly limits: typeof STRATEGY_TREE_LIMITS;
  readonly facts: typeof STRATEGY_TREE_FACTS;
  readonly maximumNativeAttempts: number;
  readonly sortDirections: typeof STRATEGY_TREE_SORT_DIRECTIONS;
  readonly definitions: readonly AdminStrategyDefinition[];
}
export interface CompiledStrategyManager {
  strategyView(state: StoreState): AdminModelGroupStrategiesView;
  hasStrategy(state: StoreState, id: string): boolean;
  putStrategyJson(state: StoreState, id: string, json: string): StoreState;
  deleteStrategy(state: StoreState, id: string): StoreState;
  explainStrategy(state: StoreState, id: string, modelGroupId?: string): readonly AdminStrategyDefinition['modelGroups'][number][];
}

function savedIntent(state: StoreState): AdminIntent {
  assertAdminStateInitialized(state);
  return state.adminConfiguration!.aliases;
}
function requestId(value: unknown, narrow: (value: unknown) => string): string {
  try { return narrow(value); }
  catch (error) { throw new GatewayError('BadRequest', error instanceof Error ? error.message : 'invalid operator strategy id'); }
}

export function createAdminStrategyManager(installed: AdminInstalledAuthority): CompiledStrategyManager {
  const manager: CompiledStrategyManager = {
    strategyView(state) {
      const intent = savedIntent(state);
      const context = operatorModelGroupContext(installed.authoring, undefined, intent.modelGroupStrategies);
      return {
        language: 'strategy-tree.v1',
        fields: STRATEGY_TREE_FIELDS,
        comparisons: STRATEGY_TREE_COMPARISONS, sortFields: STRATEGY_TREE_SORT_FIELDS,
        facts: STRATEGY_TREE_FACTS, maximumNativeAttempts: STRATEGY_TREE_MAXIMUM_NATIVE_ATTEMPTS, sortDirections: STRATEGY_TREE_SORT_DIRECTIONS,
        metrics: context.metadata?.publishedMetrics ?? [], limits: STRATEGY_TREE_LIMITS,
        definitions: Object.entries(intent.modelGroupStrategies ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([id, stored]) => {
          const syntax = parseStrategyTreeValue(stored, {});
          if (!syntax.success) return { id, errors: syntax.errors, modelGroups: [] };
          const tree = syntax.value;
          let digest: string;
          try { digest = compileOperatorModelGroupStrategy(id, tree).modelGroupStrategyVersion; }
          catch { return { id, tree, errors: [{ path: '', code: 'type-mismatch' as const, message: 'Invalid stored operator strategy' }], modelGroups: [] }; }
          const checked = parseStrategyTreeValue(tree, { publishedMetrics: context.metadata?.publishedMetrics ?? [] });
          const modelGroups = Object.entries(intent.modelGroups ?? {}).filter(([, group]) => 'operator' in group.strategy && group.strategy.operator === id)
            .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([modelGroupId, group]) => {
              try {
                const { explanation } = previewOperatorModelGroup(context, group);
                return { id: modelGroupId, available: explanation.members.some((member) => member.outcome === 'ranked'),
                  explanation: { ...explanation, strategy: { source: 'operator' as const, id, digest } } };
              } catch (error) {
                return { id: modelGroupId, available: false, problem: (error instanceof Error ? error.message : String(error)).slice(0, 1024) };
              }
            });
          return { id, digest, tree, errors: checked.success ? [] : checked.errors, modelGroups };
        }),
      };
    },
    hasStrategy(state, id) { return Object.hasOwn(savedIntent(state).modelGroupStrategies ?? {}, id); },
    putStrategyJson(state, rawId, json) {
      const id = requestId(rawId, narrowAdminStrategyId);
      const intent = savedIntent(state);
      const context = operatorModelGroupContext(installed.authoring, undefined, intent.modelGroupStrategies);
      const parsed = parseStrategyTree(json, { publishedMetrics: context.metadata?.publishedMetrics ?? [] });
      if (!parsed.success) throw new AdminStrategyValidationError(parsed.errors);
      return prepareAdminAliasEdit(state, installed, { ...intent, modelGroupStrategies: { ...intent.modelGroupStrategies, [id]: parsed.value } });
    },
    deleteStrategy(state, rawId) {
      const id = requestId(rawId, narrowAdminStrategyId);
      const intent = savedIntent(state);
      if (!manager.hasStrategy(state, id)) throw new GatewayError('NotFound', `no operator strategy ${JSON.stringify(id)}`);
      const inUse = Object.entries(intent.modelGroups ?? {}).filter(([, group]) => 'operator' in group.strategy && group.strategy.operator === id).map(([groupId]) => groupId).sort();
      if (inUse.length > 0) throw new GatewayError('BadRequest', `operator strategy ${JSON.stringify(id)} is still used by ModelGroups ${inUse.map((groupId) => JSON.stringify(groupId.slice(0, 128))).join(', ')}`);
      return prepareAdminAliasEdit(state, installed, { ...intent, modelGroupStrategies: Object.fromEntries(Object.entries(intent.modelGroupStrategies ?? {}).filter(([key]) => key !== id)) });
    },
    explainStrategy(state, rawId, rawGroupId) {
      const id = requestId(rawId, narrowAdminStrategyId);
      const groupId = rawGroupId === undefined ? undefined : requestId(rawGroupId, narrowAdminModelGroupId);
      const definition = manager.strategyView(state).definitions.find((entry) => entry.id === id);
      if (definition === undefined) throw new GatewayError('NotFound', `no operator strategy ${JSON.stringify(id)}`);
      if (groupId === undefined) return definition.modelGroups;
      const group = definition.modelGroups.find((entry) => entry.id === groupId);
      if (group === undefined) throw new GatewayError('NotFound', `ModelGroup ${JSON.stringify(groupId)} does not use operator strategy ${JSON.stringify(id)}`);
      return [group];
    },
  };
  return manager;
}

/** Bound the authored bytes before parsing; whitespace also counts toward storage. */
export async function readStrategyJson(request: Request): Promise<string> {
  if (request.body === null) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > STRATEGY_TREE_LIMITS.bytes) {
        await reader.cancel().catch(() => undefined);
        throw new AdminStrategyValidationError([{ path: '', code: 'too-large', message: `Stored strategy exceeds ${STRATEGY_TREE_LIMITS.bytes} bytes` }]);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const combined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { combined.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(combined);
}
