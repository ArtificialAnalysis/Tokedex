import { type JsonValue, canonicalJson } from '@tokedex/core/ir';

export function json(value: unknown, path: string): JsonValue {
  try {
    return canonicalJson(value);
  } catch (error) {
    throw new TypeError(
      `${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
