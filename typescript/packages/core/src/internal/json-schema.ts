import * as z from 'zod';
import type { ZodTypeAny } from 'zod';
import { ConfigurationError } from '../errors.js';

// Port of AA Python `_is_strict_compatible` + `patch_schema` lore. Used
// by both `tool()` (per-tool parameter schema) and `structured()`
// (response_format.json_schema.schema). Single source of truth — both
// consumers call into this and cache the result.
//
// OpenAI's strict mode (and Anthropic / Google strict equivalents) only
// accept "closed" JSON schemas: every object has `additionalProperties:
// false` AND `required` lists every property. We auto-patch where
// possible and report `strictCompatible: false` when the schema has
// shapes the spec can't represent strictly (free-form records,
// `additionalProperties: true`, `$ref` siblings, etc.).
//
// `default` values are preserved throughout — patching adds `required`
// but does NOT strip the `default` annotations from individual
// properties. OpenAI's strict mode treats default-bearing properties as
// still required (the field MUST appear in the response), but the
// default is metadata the patch doesn't touch.

/** A Zod schema converted to JSON Schema, with whether OpenAI-style strict mode can use it. */
export interface ZodToStrictJsonSchemaResult {
  /** JSON Schema. Objects are closed for strict mode only when `strictCompatible` is true; otherwise it is left unpatched. */
  readonly jsonSchema: Readonly<Record<string, unknown>>;
  /** False when the schema uses features strict mode cannot express. */
  readonly strictCompatible: boolean;
}

/** Converts a Zod 4 schema to strict JSON Schema. Throws a configuration error for Zod 3 or `zod/mini` schemas. */
export function zodToStrictJsonSchema(schema: ZodTypeAny): ZodToStrictJsonSchemaResult {
  // Zod 4 recognises its schemas from any installed copy; a Zod 3 schema has no `_zod`.
  if (!((schema as unknown) instanceof z.ZodType)) {
    const zodMini = typeof schema === 'object' && schema !== null && '_zod' in schema;
    throw configurationError(zodMini
      ? 'schemas must use the zod API that has methods (import * as z from "zod"); "zod/mini" schemas are not supported'
      : 'schemas must be Zod 4 schemas (import * as z from "zod" with zod 4 installed); Zod 3 and "zod/v3" schemas are not supported');
  }
  return strictPatchJsonSchema(zodToRawJsonSchema(schema));
}

function configurationError(message: string): ConfigurationError {
  return new ConfigurationError({ kind: 'Configuration', subkind: 'InvalidConfig', message });
}

// How each JSON Schema path segment reads as a field; a function takes the next segment.
const FIELD_SEGMENTS: Readonly<Record<string, string | ((next: string) => string)>> = {
  properties: (name) => `.${name}`,
  prefixItems: (position) => `[${position}]`,
  items: '[]',
  additionalItems: '[]',
  additionalProperties: '{}',
  anyOf: () => '',
  oneOf: () => '',
  allOf: () => '',
};

/** A JSON Schema path from the generator, as the schema field it describes. */
function fieldPath(path: readonly (string | number)[]): string {
  let field = '$';
  for (let index = 0; index < path.length; index++) {
    const segment = Object.hasOwn(FIELD_SEGMENTS, String(path[index])) ? FIELD_SEGMENTS[String(path[index])] : '';
    field += typeof segment === 'function' ? segment(String(path[++index])) : segment;
  }
  return field;
}

/** The generator output that `strictPatchJsonSchema` receives. */
export function zodToRawJsonSchema(schema: ZodTypeAny): unknown {
  // The OpenAPI 3.0 target writes no top-level `$schema`, which OpenAI's
  // strict mode would reject; the output form closes plain objects.
  return z.toJSONSchema(schema, {
    target: 'openapi-3.0',
    io: 'output',
    unrepresentable: ({ path, message }) => {
      throw configurationError(`schema field ${fieldPath(path)} has no JSON Schema form: ${message}`);
    },
    override: (context) => {
      dropSafeIntegerBounds(context);
      writeDiscriminatedUnionAsAnyOf(context);
      writeTupleItemsByPosition(context);
      writeNullableAsAnyOf(context);
    },
  });
}

interface OverrideContext {
  readonly zodSchema: z.core.$ZodType;
  readonly jsonSchema: z.core.JSONSchema.BaseSchema;
}

// Zod writes the safe-integer range as bounds on every `.int()`. That range is
// not what the user asked for, and a provider's strict mode may refuse it, so
// only bounds that the user wrote stay.
function dropSafeIntegerBounds({ zodSchema, jsonSchema }: OverrideContext): void {
  if (jsonSchema.type !== 'integer') return;
  // `z.core` stays type-only here: as a value it would bundle every Zod locale.
  const written = new Set((zodSchema._zod.def.checks ?? []).flatMap(({ _zod: { def } }) =>
    def.check === 'greater_than' || def.check === 'less_than' ? [Number((def as z.core.$ZodCheckGreaterThanDef).value)] : []));
  if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER && !written.has(Number.MIN_SAFE_INTEGER)) delete jsonSchema.minimum;
  if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER && !written.has(Number.MAX_SAFE_INTEGER)) delete jsonSchema.maximum;
}

// Zod writes a discriminated union as `oneOf`. Its branches never overlap, so
// `anyOf` means the same, and strict modes accept `anyOf` only.
function writeDiscriminatedUnionAsAnyOf({ zodSchema, jsonSchema }: OverrideContext): void {
  const def = zodSchema._zod.def;
  if (def.type !== 'union' || !('discriminator' in def) || jsonSchema.oneOf === undefined) return;
  jsonSchema.anyOf = jsonSchema.oneOf;
  delete jsonSchema.oneOf;
}

// For OpenAPI 3.0, Zod writes a tuple's items as one `anyOf` of every
// position, then the rest, so a position's type is lost. They are written by
// position instead, as main's generator did: `items` in order, then
// `additionalItems` for the rest.
function writeTupleItemsByPosition({ zodSchema, jsonSchema }: OverrideContext): void {
  const def = zodSchema._zod.def;
  if (def.type !== 'tuple') return;
  const { items, ...rest } = jsonSchema;
  const variants = typeof items === 'object' && !Array.isArray(items) ? items.anyOf : undefined;
  if (variants === undefined) return;
  const positions = (def as z.core.$ZodTupleDef).items.length;
  const { type, minItems, maxItems, ...others } = rest;
  for (const key of Object.keys(jsonSchema)) delete (jsonSchema as Record<string, unknown>)[key];
  Object.assign(jsonSchema, {
    ...(type !== undefined ? { type } : {}),
    ...(minItems !== undefined ? { minItems } : {}),
    ...(maxItems !== undefined ? { maxItems } : {}),
    items: variants.slice(0, positions),
    ...(variants.length > positions ? { additionalItems: variants[positions] } : {}),
    ...others,
  });
}

// OpenAPI encodes a nullable value with an annotation that JSON Schema
// validators ignore. Keep the full non-null branch, including enum values
// and object constraints, and give null a branch of its own.
function writeNullableAsAnyOf({ jsonSchema }: OverrideContext): void {
  if (jsonSchema.nullable !== true) return;
  const { nullable: _nullable, ...nonNull } = jsonSchema;
  for (const key of Object.keys(jsonSchema)) delete (jsonSchema as Record<string, unknown>)[key];
  jsonSchema.anyOf = [nonNull, { type: 'null' }];
}

/**
 * The generator-agnostic transform: takes a raw JSON Schema (from
 * `z.toJSONSchema` in TS, or `schemars` in the Rust port) and applies
 * the strip-$schema, strict-compat check, patch-closed-objects pipeline.
 * This is the exact analog of the Rust `strict_patch(Value)` function, and
 * the function the conformance `strict-patch.json` patcher vectors target.
 */
export function strictPatchJsonSchema(raw: unknown): ZodToStrictJsonSchemaResult {
  const cloned: unknown = deepClone(raw);
  if (!isObject(cloned)) {
    // A non-object schema is degenerate (e.g. a literal primitive at top
    // level). Treat as strict-incompatible — the caller skips the strict
    // bit and passes the raw shape through.
    return { jsonSchema: {}, strictCompatible: false };
  }
  stripTopLevelDollarSchema(cloned);
  const strictCompatible = isStrictCompatible(cloned);
  if (strictCompatible) {
    patchClosedObjects(cloned);
  }
  return { jsonSchema: cloned, strictCompatible };
}

// ── Strict-compatibility detection ─────────────────────────────────────
// "Strict" requires:
//   • Every object schema is closed (no `additionalProperties: true`,
//     no `additionalProperties: { ... }`, no missing `additionalProperties`
//     becomes `false` after patching).
//   • No `$ref` siblings (a node with `$ref` plus other keys — OpenAI
//     rejects these).
//   • No `oneOf` / `anyOf` / `allOf` where one branch is open and
//     another is closed (avoidable but messy — flag as incompatible).
//   • No free-form `Record<string, T>` / Zod `z.record()` — these
//     emit `additionalProperties: <schema>` which strict mode rejects.

const TYPED_KEYS = ['type', 'anyOf', 'oneOf', 'allOf', '$ref', 'enum', 'const', 'not'] as const;

function isStrictCompatible(node: unknown): boolean {
  if (!isObject(node)) return true;

  // $ref siblings — strict mode rejects.
  if ('$ref' in node && Object.keys(node).length > 1) return false;

  // Self-references (recursive schemas via z.lazy) — `$ref: "#"` or
  // `$ref: "#/..."`. OpenAI strict rejects recursive refs.
  const refValue = node['$ref'];
  if (typeof refValue === 'string' && (refValue === '#' || refValue.startsWith('#/'))) {
    return false;
  }

  // `allOf` (Zod intersections) — OpenAI strict has no AND combinator.
  if ('allOf' in node) return false;

  // `oneOf` (exactly one branch): strict modes accept `anyOf` only.
  if ('oneOf' in node) return false;

  // A schema with no type and no combinator (`z.any()`, `z.unknown()`)
  // accepts anything, and strict modes want a type on every schema.
  if (!TYPED_KEYS.some((key) => key in node)) return false;

  // Free-form additionalProperties (anything other than absent or
  // literal `false`) — strict mode rejects.
  if ('additionalProperties' in node) {
    const ap = node['additionalProperties'];
    if (ap !== false) return false;
  }

  // Optional properties (Zod `.optional()`) — strict mode demands every
  // property appear in `required`. Auto-converting silently would
  // change the user's contract (optional → required). Flag as
  // strict-incompatible instead; the user can opt in to nullable
  // explicitly if they want strict mode.
  const properties = node['properties'];
  if (isObject(properties)) {
    const required = node['required'];
    const requiredCount = Array.isArray(required) ? required.length : 0;
    if (requiredCount < Object.keys(properties).length) return false;
  }

  // Recurse into known schema-bearing positions.
  if (node['type'] === 'array') {
    const items = node['items'];
    if (Array.isArray(items)) {
      for (const item of items) {
        if (!isStrictCompatible(item)) return false;
      }
    } else if (isObject(items)) {
      if (!isStrictCompatible(items)) return false;
    }
  }
  if (isObject(node['properties'])) {
    for (const value of Object.values(node['properties'])) {
      if (!isStrictCompatible(value)) return false;
    }
  }
  for (const combinator of ['anyOf', 'oneOf', 'allOf'] as const) {
    const arr = node[combinator];
    if (Array.isArray(arr)) {
      for (const variant of arr) {
        if (!isStrictCompatible(variant)) return false;
      }
    }
  }
  if (isObject(node['definitions'])) {
    for (const def of Object.values(node['definitions'])) {
      if (!isStrictCompatible(def)) return false;
    }
  }
  return true;
}

// ── Patch: add `additionalProperties: false` + ensure `required` lists
// every property on every object schema. Recurses through arrays,
// combinators, and definitions. Preserves `default` annotations.

function patchClosedObjects(node: unknown): void {
  if (!isObject(node)) return;

  if (node['type'] === 'object' || isObject(node['properties'])) {
    if (!('additionalProperties' in node)) {
      node['additionalProperties'] = false;
    }
    const properties = node['properties'];
    if (isObject(properties)) {
      const allKeys = Object.keys(properties);
      const existingRequired = Array.isArray(node['required'])
        ? node['required'].filter((k): k is string => typeof k === 'string')
        : [];
      const merged = Array.from(new Set([...existingRequired, ...allKeys]));
      node['required'] = merged;
      for (const value of Object.values(properties)) {
        patchClosedObjects(value);
      }
    }
  }

  if (node['type'] === 'array') {
    const items = node['items'];
    if (Array.isArray(items)) {
      for (const item of items) patchClosedObjects(item);
    } else if (isObject(items)) {
      patchClosedObjects(items);
    }
  }

  for (const combinator of ['anyOf', 'oneOf', 'allOf'] as const) {
    const arr = node[combinator];
    if (Array.isArray(arr)) {
      for (const variant of arr) patchClosedObjects(variant);
    }
  }

  if (isObject(node['definitions'])) {
    for (const def of Object.values(node['definitions'])) {
      patchClosedObjects(def);
    }
  }
}

function stripTopLevelDollarSchema(node: unknown): void {
  if (isObject(node) && '$schema' in node) {
    delete node['$schema'];
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// The generator's output may be shared or frozen; we deep-clone so
// patching can mutate the copy without surprising the caller. Pure JSON
// shapes, so JSON round-trip is safe and avoids the `as` casts a manual
// recursive clone would require.
function deepClone(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

// ── A caller's own schema ──────────────────────────────────────────────
// The keywords and string formats that hosts take in a strict schema. A host
// may refuse any other one once `strict` is set, though it takes the same
// schema without the flag. The catalogue names the hosts that take fewer.
const STRICT_KEYWORDS: ReadonlySet<string> = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items', 'anyOf', 'enum', 'const', '$ref',
  'title', 'description', 'default', 'examples', 'pattern', 'format', 'minLength', 'maxLength', 'minItems', 'maxItems',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
]);
const STRICT_FORMATS: ReadonlySet<unknown> = new Set(['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'ipv4', 'ipv6', 'uuid']);

/** What a host's strict mode takes. */
export interface StrictSchemaHost {
  /** A Responses host. It also takes `multipleOf` and definitions that refer to themselves, which many Chat hosts refuse. */
  readonly responses?: boolean;
  /** The keywords and string formats this host refuses. */
  readonly refuses?: readonly string[] | undefined;
}

/**
 * Whether a caller's schema already fits this host's strict mode, exactly as
 * written: every object is closed and, unless `fields` is `optional`,
 * requires every property.
 */
export function acceptsClosedSchema(raw: unknown, fields: 'required' | 'optional', { responses = false, refuses = [] }: StrictSchemaHost = {}): boolean {
  if (!isObject(raw) || raw['type'] !== 'object' || 'anyOf' in raw) return false;
  const { $defs = {}, definitions = {}, ...root } = raw;
  if (!isObject($defs) || !isObject(definitions)) return false;
  const targets = new Map<string, unknown>([
    ...Object.entries($defs).map(([name, node]) => [`#/$defs/${name}`, node] as const),
    ...Object.entries(definitions).map(([name, node]) => [`#/definitions/${name}`, node] as const),
  ]);
  // False while a definition is being read, so meeting it again is a recursion. `#` is the schema itself.
  const read = new Map<unknown, boolean>([['#', false]]);
  const follow = (reference: string): boolean => {
    const done = read.get(reference);
    if (done !== undefined) return done || responses;
    read.set(reference, false);
    if (!fits(targets.get(reference))) return false;
    read.set(reference, true);
    return true;
  };
  const fits = (node: unknown): boolean => {
    if (!isObject(node)) return false;
    if (!Object.keys(node).every((key) => !refuses.includes(key) && (STRICT_KEYWORDS.has(key) || (responses && key === 'multipleOf')))) return false;
    if ('$ref' in node) return Object.keys(node).length === 1 && follow(node['$ref'] as string);
    if (!['type', 'anyOf', 'enum', 'const'].some((key) => key in node)) return false;
    if ('format' in node && (!STRICT_FORMATS.has(node['format']) || refuses.includes(node['format'] as string))) return false;
    const types: unknown[] = [node['type']].flat();
    if (types.includes('object') || 'properties' in node) {
      const { properties = {}, required = [] } = node;
      if (node['additionalProperties'] !== false || !isObject(properties) || !Array.isArray(required)) return false;
      const names = new Set<unknown>(required);
      if (names.size !== required.length || !required.every((name) => typeof name === 'string' && Object.hasOwn(properties, name))) return false;
      if (fields === 'required' && names.size !== Object.keys(properties).length) return false;
      if (!Object.values(properties).every(fits)) return false;
    }
    if ((types.includes('array') || 'items' in node) && !fits(node['items'])) return false;
    return !('anyOf' in node) || (Array.isArray(node['anyOf']) && node['anyOf'].every(fits));
  };
  return fits(root) && [...targets.keys()].every(follow);
}
