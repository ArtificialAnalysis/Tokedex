import type { InputItem, JsonObject, OutputItem } from '@tokedex/core/ir';

/**
 * Item extension naming the provider, continuation domain and upstream model
 * that produced a reasoning item's signed or encrypted state. The router sets
 * it on output it carries to a Chat or Messages client and on input decoded
 * from that carrier; the Engine replays the state only to the same identity
 * and removes the extension once the Group's public projection has prepared
 * the request, before any provider codec sees the item.
 */
export const REASONING_ORIGIN_EXTENSION = 'tokedex.reasoning-origin';

export interface ReasoningOrigin {
  readonly provider: string;
  readonly continuationDomain: string;
  readonly model: string;
}

const KEYS = ['provider', 'continuationDomain', 'model'] as const;

/** A complete origin from untrusted wire fields, or undefined. */
export function parseReasoningOrigin(value: unknown): ReasoningOrigin | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== KEYS.length || KEYS.some((key) => typeof record[key] !== 'string' || record[key] === '')) return undefined;
  return { provider: record['provider'] as string, continuationDomain: record['continuationDomain'] as string, model: record['model'] as string };
}

export function reasoningOrigin(item: InputItem | OutputItem): ReasoningOrigin | undefined {
  return item.type === 'reasoning' ? parseReasoningOrigin(item.extensions?.[REASONING_ORIGIN_EXTENSION]) : undefined;
}

export function sameReasoningOrigin(left: ReasoningOrigin, right: ReasoningOrigin): boolean {
  return KEYS.every((key) => left[key] === right[key]);
}

export function withReasoningOrigin<Item extends InputItem | OutputItem>(item: Item, origin: ReasoningOrigin): Item {
  const value: JsonObject = { provider: origin.provider, continuationDomain: origin.continuationDomain, model: origin.model };
  return { ...item, extensions: { ...item.extensions, [REASONING_ORIGIN_EXTENSION]: value } };
}

export function withoutReasoningOrigin<Item extends InputItem | OutputItem>(item: Item): Item {
  if (item.extensions?.[REASONING_ORIGIN_EXTENSION] === undefined) return item;
  const { [REASONING_ORIGIN_EXTENSION]: _origin, ...extensions } = item.extensions;
  const { extensions: _extensions, ...rest } = item;
  return (Object.keys(extensions).length > 0 ? { ...rest, extensions } : rest) as Item;
}
