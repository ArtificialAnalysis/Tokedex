import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { mergeExtension, textToWire, toolChoiceToWire } from '../wire-common.js';

function reasoningToWire(value: NonNullable<CanonicalResponseRequest['reasoning']>): unknown {
  return mergeExtension({
    ...(value.mode !== undefined ? { mode: value.mode } : {}),
    ...(value.effort !== undefined ? { effort: value.effort } : {}),
    ...(value.summary !== undefined ? { summary: value.summary } : {}),
    ...(value.context !== undefined ? { context: value.context } : {}),
  }, value, '$.reasoning');
}

function promptToWire(value: NonNullable<CanonicalResponseRequest['prompt']>): unknown {
  return mergeExtension({
    id: value.id,
    ...(value.version !== undefined ? { version: value.version } : {}),
    ...(value.variables !== undefined ? { variables: value.variables } : {}),
  }, value, '$.prompt');
}

export function controlToWire(key: keyof CanonicalResponseRequest, value: Exclude<CanonicalResponseRequest[keyof CanonicalResponseRequest], undefined | null>): unknown {
  if (key === 'text') return textToWire(value as NonNullable<CanonicalResponseRequest['text']>, '$.text');
  if (key === 'reasoning') return reasoningToWire(value as NonNullable<CanonicalResponseRequest['reasoning']>);
  if (key === 'toolChoice') return toolChoiceToWire(value as NonNullable<CanonicalResponseRequest['toolChoice']>);
  if (key === 'prompt') return promptToWire(value as NonNullable<CanonicalResponseRequest['prompt']>);
  return value;
}
