import { CanonicalValidationError, SensitiveValueError } from './errors.js';
import { isSensitiveReference } from './secrets.js';
import type { JsonValue } from './types.js';

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

/** Plain assignment of `__proto__` mutates the prototype and drops the member. */
function defineMember(
  target: Record<string, JsonValue>,
  key: string,
  value: JsonValue,
): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * Produces JSON-safe canonical data while rejecting secrets, functions,
 * undefined values, class instances, non-finite numbers, and cycles.
 */
export function canonicalJson(value: unknown): JsonValue {
  const active = new Set<object>();

  const visit = (current: unknown, path: string): JsonValue => {
    if (current === null || typeof current === 'string' || typeof current === 'boolean') return current;
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) throw new CanonicalValidationError(path, 'number must be finite');
      return current;
    }
    if (isSensitiveReference(current)) {
      throw new SensitiveValueError(path, 'sensitive references cannot be serialized');
    }
    if (typeof current !== 'object') {
      throw new CanonicalValidationError(path, `${typeof current} is not canonical JSON`);
    }
    if (active.has(current)) throw new CanonicalValidationError(path, 'cyclic value is not canonical JSON');
    active.add(current);
    try {
      if (Array.isArray(current)) {
        return current.map((entry, index) => visit(entry, `${path}[${index}]`));
      }
      if (!isPlainObject(current)) {
        throw new CanonicalValidationError(path, 'class instances are not canonical JSON');
      }
      const result: Record<string, JsonValue> = {};
      for (const [key, entry] of Object.entries(current)) {
        defineMember(result, key, visit(entry, `${path}.${key}`));
      }
      return result;
    } finally {
      active.delete(current);
    }
  };

  return visit(value, '$');
}

/** Serializes a value to JSON in canonical form, as `JSON.stringify` of its canonical JSON. */
export function canonicalStringify(value: unknown): string {
  return JSON.stringify(canonicalJson(value));
}

function keySortedJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(keySortedJson);
  if (value === null || typeof value !== 'object') return value;
  const members = value as { readonly [key: string]: JsonValue };
  const sorted: Record<string, JsonValue> = {};
  for (const key of Object.keys(members).sort())
    defineMember(sorted, key, keySortedJson(members[key]!));
  return sorted;
}

/**
 * Tool-call arguments cross Messages as a JSON object and Chat/Responses as a
 * JSON string, and no JSON client preserves member order: a client that
 * re-serializes a recorded call echoes the same value under a different key
 * order. Compare that value rather than its bytes. A carrier that is not JSON
 * has no such representation and keeps byte identity.
 *
 * The tolerance is everything `JSON.parse` cannot distinguish, not key order
 * alone: numeric spelling (`1.0`/`1`, `1e2`/`100`, `-0`/`0`, integers past
 * 2^53), duplicate members collapsing last-wins, and unicode escapes. Array
 * order, nesting, `null` against `{}` and every parsed value stay exact, and
 * the record's own bytes are what a replay forwards upstream.
 */
export function toolArgumentsKey(text: string): string {
  try {
    return JSON.stringify(keySortedJson(canonicalJson(JSON.parse(text) as unknown)));
  } catch {
    return text;
  }
}

/** True when two tool-call argument strings are identical or parse to the same JSON value, ignoring key order and number spelling. */
export function sameToolArguments(left: string, right: string): boolean {
  return left === right || toolArgumentsKey(left) === toolArgumentsKey(right);
}

function plainMembers(value: JsonValue): { readonly [key: string]: JsonValue } | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as { readonly [key: string]: JsonValue })
    : undefined;
}

/** Declared defaults of one tool call, keyed by JSON Pointer into its arguments. */
export type ToolArgumentDefaults = { readonly [pointer: string]: JsonValue };

/**
 * Stands for "every element" in a pointer through an array. Pointer escaping
 * emits only `~0` and `~1`, so no property name can spell this segment: a
 * member literally named `-` no longer aliases an `items` default.
 */
const EVERY_ELEMENT = '~2';

const ARGUMENT_POINTER = new RegExp(`^(?:/(?:${EVERY_ELEMENT}|(?:[^~/]|~[01])*))+$`, 'u');

/**
 * A captured map is stored on every call of one custody record, and the record
 * as a whole must stay under the continuation store's size bound (1.5 MB); a
 * nested schema repeats its whole prefix pointer at each level, so the map can
 * outgrow by orders of magnitude the schema that declared it. Past any of
 * these bounds a pathological schema simply loses the tolerance, rather than
 * minting a record too large to store.
 */
const MAX_ARGUMENT_DEFAULTS = 256;
const MAX_ARGUMENT_DEFAULT_BYTES = 16 * 1024;
const MAX_ARGUMENT_DEFAULT_DEPTH = 32;

function pointer(path: string, segment: string): string {
  return `${path}/${segment.replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

function sameCanonicalValue(left: JsonValue, right: JsonValue): boolean {
  return JSON.stringify(keySortedJson(left)) === JSON.stringify(keySortedJson(right));
}

interface CollectedDefaults {
  readonly into: Record<string, JsonValue>;
  count: number;
  bytes: number;
}

/** False once the map has outgrown a bound; the caller then captures nothing. */
function collectDeclaredDefaults(
  schema: JsonValue,
  path: string,
  depth: number,
  collected: CollectedDefaults,
): boolean {
  if (depth > MAX_ARGUMENT_DEFAULT_DEPTH) return false;
  const members = plainMembers(schema);
  if (members === undefined) return true;
  const items = members['items'];
  if (items !== undefined
    && !collectDeclaredDefaults(items, `${path}/${EVERY_ELEMENT}`, depth + 1, collected)) return false;
  const properties = plainMembers(members['properties'] ?? null);
  if (properties === undefined) return true;
  const declaredRequired = members['required'];
  const required = new Set(Array.isArray(declaredRequired)
    ? declaredRequired.filter((name): name is string => typeof name === 'string')
    : []);
  for (const [name, property] of Object.entries(properties)) {
    const declared = plainMembers(property);
    if (declared === undefined) continue;
    const at = pointer(path, name);
    if (!required.has(name) && Object.hasOwn(declared, 'default')) {
      const value = declared['default']!;
      collected.count += 1;
      collected.bytes += at.length + JSON.stringify(value).length;
      if (collected.count > MAX_ARGUMENT_DEFAULTS || collected.bytes > MAX_ARGUMENT_DEFAULT_BYTES) return false;
      defineMember(collected.into, at, value);
    }
    if (!collectDeclaredDefaults(property, at, depth + 1, collected)) return false;
  }
  return true;
}

/**
 * The defaults a client may materialize from one tool schema: every optional
 * property that declares a `default`, at each nesting depth the schema
 * describes. A required property never gets an entry — its value cannot be a
 * member the caller left to the schema. A schema whose map would outgrow a
 * bound captures nothing and so tolerates nothing.
 */
export function declaredToolArgumentDefaults(
  schema: JsonValue | null | undefined,
): ToolArgumentDefaults | undefined {
  if (schema === null || schema === undefined) return undefined;
  const collected: CollectedDefaults = { into: {}, count: 0, bytes: 0 };
  try {
    if (!collectDeclaredDefaults(canonicalJson(schema), '', 0, collected)) return undefined;
  } catch {
    return undefined;
  }
  return collected.count === 0 ? undefined : collected.into;
}

/** True when the value is an object whose keys are all valid argument pointers. */
export function isToolArgumentDefaults(value: unknown): value is ToolArgumentDefaults {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.keys(value).every((key) => ARGUMENT_POINTER.test(key));
}

function withoutDeclaredDefaults(
  echoed: JsonValue,
  recorded: JsonValue,
  path: string,
  defaults: ToolArgumentDefaults,
): JsonValue {
  if (Array.isArray(echoed)) {
    if (!Array.isArray(recorded) || recorded.length !== echoed.length) return echoed;
    return echoed.map((entry, index) =>
      withoutDeclaredDefaults(entry, recorded[index]!, `${path}/${EVERY_ELEMENT}`, defaults));
  }
  const echoedMembers = plainMembers(echoed);
  const recordedMembers = plainMembers(recorded);
  if (echoedMembers === undefined || recordedMembers === undefined) return echoed;
  const kept: Record<string, JsonValue> = {};
  for (const [name, value] of Object.entries(echoedMembers)) {
    const at = pointer(path, name);
    if (Object.hasOwn(recordedMembers, name)) {
      defineMember(kept, name, withoutDeclaredDefaults(value, recordedMembers[name]!, at, defaults));
      continue;
    }
    if (Object.hasOwn(defaults, at) && sameCanonicalValue(defaults[at]!, value)) continue;
    defineMember(kept, name, value);
  }
  return kept;
}

/**
 * A client re-serializes a recorded tool call from the tool schema it sent, so
 * it may materialize an optional property the provider omitted and fill it with
 * that schema's own `default` — Claude Code echoes Edit's `replace_all: false`.
 * That member carries no caller intent the provider did not already assume, so
 * drop exactly the added members whose value equals a default declared by the
 * request that produced the call. Those defaults are captured once, at that
 * request; a later request cannot widen what an earlier call tolerates. Every
 * other added, removed, or changed member survives here and still compares
 * unequal, and the record's own arguments remain what a replay forwards
 * upstream.
 */
export function withoutEchoedArgumentDefaults(
  echoed: string,
  recorded: string,
  defaults: ToolArgumentDefaults | null | undefined,
): string {
  if (defaults === null || defaults === undefined || echoed === recorded) return echoed;
  try {
    return JSON.stringify(withoutDeclaredDefaults(
      canonicalJson(JSON.parse(echoed) as unknown),
      canonicalJson(JSON.parse(recorded) as unknown),
      '',
      defaults,
    ));
  } catch {
    return echoed;
  }
}
