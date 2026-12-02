import { ModelGroupFailureClassSchema, type StrategyTreeSelectionKeys } from '@tokedex/provider-configuration/strategy';
import type { ModelGroupFailureClass } from './compiled-groups.js';

interface SelectionEvidence {
  readonly strategy: { readonly source: 'reviewed' | 'operator'; readonly id: string; readonly digest: string };
  readonly attempts: readonly { readonly model: string; readonly result: 'served' | `failed:${ModelGroupFailureClass}` }[];
}

export type CompiledServingSelection = SelectionEvidence & (
  | { readonly position: number; readonly keys: StrategyTreeSelectionKeys; readonly fallbackTarget?: never }
  | { readonly fallbackTarget: { readonly model: string }; readonly position?: never; readonly keys?: never }
);

/** Selection evidence is descriptive; it cannot authorize a continuation target. */
export function parseServingSelection(value: unknown): CompiledServingSelection {
  const invalid = (): never => { throw new TypeError('Private serving selection is malformed.'); };
  const object = (value: unknown, fields: readonly string[]): Record<string, unknown> => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return invalid();
    const record = value as Record<string, unknown>;
    if (Object.keys(record).some((key) => !fields.includes(key))) return invalid();
    return record;
  };
  const text = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 512 ? value : invalid();
  const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : invalid();
  const input = object(value, ['strategy', 'position', 'keys', 'fallbackTarget', 'attempts']);
  const strategy = object(input.strategy, ['source', 'id', 'digest']);
  if (strategy.source !== 'reviewed' && strategy.source !== 'operator') return invalid();
  const digest = text(strategy.digest);
  if (!/^sha256:[0-9a-f]{64}$/u.test(digest)) return invalid();
  if (!Array.isArray(input.attempts) || input.attempts.length === 0 || input.attempts.length > 16) return invalid();
  const models = new Set<string>();
  const attempts = input.attempts.map((value): CompiledServingSelection['attempts'][number] => {
    const attempt = object(value, ['model', 'result']);
    const result = text(attempt.result);
    if (result !== 'served' && !(result.startsWith('failed:') && ModelGroupFailureClassSchema.safeParse(result.slice(7)).success)) return invalid();
    const model = text(attempt.model);
    if (models.has(model)) return invalid();
    models.add(model);
    return Object.freeze({ model, result: result as CompiledServingSelection['attempts'][number]['result'] });
  });
  const shared = {
    strategy: Object.freeze({ source: strategy.source, id: text(strategy.id), digest }),
    attempts: Object.freeze(attempts),
  };
  if (Object.hasOwn(input, 'fallbackTarget')) {
    if (Object.hasOwn(input, 'position') || Object.hasOwn(input, 'keys')) return invalid();
    const fallback = object(input.fallbackTarget, ['model']);
    const model = text(fallback.model);
    if (attempts.at(-1)?.model !== model || attempts.at(-1)?.result !== 'served') return invalid();
    return Object.freeze({ ...shared, fallbackTarget: Object.freeze({ model }) });
  }
  const position = finite(input.position);
  if (!Number.isSafeInteger(position) || position < 1) return invalid();
  const keys = object(input.keys, ['price', 'intelligence', 'cost-per-task', 'time-per-task']);
  return Object.freeze({
    ...shared, position,
    keys: Object.freeze({ ...(keys.price === undefined ? {} : { price: finite(keys.price) }),
      ...(keys.intelligence === undefined ? {} : { intelligence: finite(keys.intelligence) }),
      ...(keys['cost-per-task'] === undefined ? {} : { 'cost-per-task': finite(keys['cost-per-task']) }),
      ...(keys['time-per-task'] === undefined ? {} : { 'time-per-task': finite(keys['time-per-task']) }),
    }),
  });
}
