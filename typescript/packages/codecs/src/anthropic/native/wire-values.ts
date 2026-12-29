import { WireParseError } from '../../shared/errors.js';
import { type JsonObject, canonicalJson } from '@tokedex/core/ir';

/**
 * The gateway's compiled Anthropic path has one native-only ingress/egress path.  It is
 * deliberately separate from the legacy Chat bridge: a Messages assistant
 * turn can interleave signed thinking, redacted thinking, text and tool calls,
 * while Chat has no carrier for that order or for redacted thinking.
 */

export type NativeObject = Record<string, unknown>;

export function bad(message: string): never {
  throw new WireParseError(message);
}

export function object(value: unknown, path: string): NativeObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) bad(`${path}: expected an object`);
  return value as NativeObject;
}

export function string(value: unknown, path: string): string {
  if (typeof value !== 'string') bad(`${path}: expected a string`);
  return value;
}

export function finiteJson(value: unknown, path: string): JsonObject {
  try {
    const json = canonicalJson(value);
    if (typeof json !== 'object' || json === null || Array.isArray(json)) bad(`${path}: expected a JSON object`);
    return json as JsonObject;
  } catch (error) {
    if (error instanceof WireParseError) throw error;
    return bad(`${path}: expected finite JSON`);
  }
}

export function onlyKeys(value: NativeObject, path: string, keys: readonly string[]): void {
  const unexpected = Object.keys(value).find((key) => !keys.includes(key));
  if (unexpected !== undefined) bad(`${path}.${unexpected}: parameter is not installed on this gateway`);
}
