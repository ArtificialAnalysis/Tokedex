import type { CanonicalResponseRequest, InputItem } from '@tokedex/core/ir';

export interface PathedItem { readonly item: InputItem; readonly path: string }

/** Every conversation item with its path: `instructions` holds them as well as `input`. */
export function pathedItems({ instructions, input }: CanonicalResponseRequest): readonly PathedItem[] {
  return Object.entries({ instructions, input }).flatMap(([field, values]) =>
    Array.isArray(values) ? (values as readonly InputItem[]).map((item, index) => ({ item, path: `$.${field}[${index}]` })) : []);
}
