import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import * as z from 'zod';

import { acceptsClosedSchema, strictPatchJsonSchema, zodToStrictJsonSchema } from './json-schema.js';

// Type predicate: narrows `unknown` to `Record<string, unknown>` so
// index reads (`obj["type"]`) type-check. Blessed TS narrowing —
// not an `as` cast.
function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asObject(v: unknown): Record<string, unknown> {
  assert.ok(isObject(v), `expected an object, got ${typeof v}`);
  return v;
}

it('checks optional fields throughout a closed schema without changing the caller input', () => {
  const nested = { type: 'object', properties: { detail: { type: 'string' } }, additionalProperties: false };
  const schema = {
    type: 'object', properties: { notes: { type: 'array', items: nested } }, required: ['notes'], additionalProperties: false,
  };
  const original = structuredClone(schema);
  assert.equal(acceptsClosedSchema(schema, 'required'), false);
  assert.equal(acceptsClosedSchema(schema, 'optional'), true);
  assert.deepEqual(schema, original);
  assert.equal(acceptsClosedSchema({ ...schema, $defs: { x: { ...nested, additionalProperties: true } } }, 'optional'), false);
  assert.equal(acceptsClosedSchema({ ...schema, required: ['unknown'] }, 'optional'), false);
  assert.equal(acceptsClosedSchema({ ...schema, required: ['notes', 'notes'] }, 'optional'), false);
  const dated = { type: 'object', properties: { at: { type: 'string', format: 'date' } }, required: ['at'], additionalProperties: false };
  assert.equal(acceptsClosedSchema(dated, 'required'), true);
  assert.equal(acceptsClosedSchema(dated, 'required', { refuses: ['date'] }), false);
});

describe('zodToStrictJsonSchema', () => {



  it('preserves `default` values and requires a defaulted field, since a parse always outputs it', () => {
    const schema = z.object({
      city: z.string(),
      unit: z.enum(['c', 'f']).default('c'),
    });
    const { jsonSchema, strictCompatible } = zodToStrictJsonSchema(schema);
    const obj = asObject(jsonSchema);
    const properties = asObject(obj['properties']);
    const unit = asObject(properties['unit']);
    assert.equal(unit['default'], 'c', 'default value should survive untouched');
    assert.deepEqual(obj['required'], ['city', 'unit']);
    assert.equal(strictCompatible, true);
  });

  it('flags schemas with `.optional()` properties as strict-incompatible (no silent promotion)', () => {
    const schema = z.object({ a: z.string(), b: z.string().optional() });
    const { jsonSchema, strictCompatible } = zodToStrictJsonSchema(schema);
    assert.equal(strictCompatible, false);
    const obj = asObject(jsonSchema);
    const required = obj['required'];
    if (Array.isArray(required)) {
      assert.ok(required.includes('a'));
      assert.ok(!required.includes('b'), '.optional() must NOT be auto-promoted to required');
    }
  });


  it('flags an intersection that stays allOf as strict-incompatible', () => {
    const schema = z.object({ code: z.intersection(z.string().min(1), z.string().max(5)) });
    const { jsonSchema, strictCompatible } = zodToStrictJsonSchema(schema);
    assert.ok(Array.isArray(asObject(asObject(asObject(jsonSchema)['properties'])['code'])['allOf']));
    assert.equal(strictCompatible, false);
  });

  it('drops the safe-integer bounds Zod writes on .int(), and keeps bounds the user wrote', () => {
    const schema = z.object({
      count: z.number().int(),
      page: z.number().int().min(0),
      big: z.number().int().max(Number.MAX_SAFE_INTEGER),
      small: z.number().int().min(Number.MIN_SAFE_INTEGER),
      word: z.int32(),
    });
    const properties = asObject(asObject(zodToStrictJsonSchema(schema).jsonSchema)['properties']);
    assert.deepEqual(properties, {
      count: { type: 'integer' },
      page: { type: 'integer', minimum: 0 },
      big: { type: 'integer', maximum: Number.MAX_SAFE_INTEGER },
      small: { type: 'integer', minimum: Number.MIN_SAFE_INTEGER },
      word: { type: 'integer', minimum: -2147483648, maximum: 2147483647 },
    });
  });


  it('flags any other oneOf as strict-incompatible', () => {
    assert.equal(zodToStrictJsonSchema(z.object({ value: z.xor([z.string(), z.number()]) })).strictCompatible, false);
    const raw = { type: 'object', properties: { value: { oneOf: [{ type: 'string' }, { type: 'number' }] } }, required: ['value'] };
    assert.equal(strictPatchJsonSchema(raw).strictCompatible, false);
  });

  it('writes tuple items by position, then the rest', () => {
    const schema = z.object({ pair: z.tuple([z.number(), z.string()]), more: z.tuple([z.number()]).rest(z.boolean()) });
    const { jsonSchema, strictCompatible } = zodToStrictJsonSchema(schema);
    assert.deepEqual(asObject(jsonSchema)['properties'], {
      pair: { type: 'array', minItems: 2, maxItems: 2, items: [{ type: 'number' }, { type: 'string' }] },
      more: { type: 'array', minItems: 1, items: [{ type: 'number' }], additionalItems: { type: 'boolean' } },
    });
    assert.equal(strictCompatible, true);
  });

  it('refuses a schema with no JSON Schema form, naming the field and the reason', () => {
    for (const [schema, message] of [
      [z.object({ a: z.object({ when: z.date() }) }), 'schema field $.a.when has no JSON Schema form: Date cannot be represented in JSON Schema'],
      [z.object({ list: z.array(z.string().transform((value) => value.length)) }), 'schema field $.list[] has no JSON Schema form: Transforms cannot be represented in JSON Schema'],
      [z.object({ n: z.string().transform((value) => value.length).default(1) }), 'schema field $.n has no JSON Schema form: Transforms cannot be represented in JSON Schema'],
      [z.object({ b: z.bigint() }), 'schema field $.b has no JSON Schema form: BigInt cannot be represented in JSON Schema'],
      [z.object({ s: z.set(z.string()) }), 'schema field $.s has no JSON Schema form: Set cannot be represented in JSON Schema'],
      [z.object({ m: z.map(z.string(), z.string()) }), 'schema field $.m has no JSON Schema form: Map cannot be represented in JSON Schema'],
      [z.object({ u: z.undefined() }), 'schema field $.u has no JSON Schema form: Undefined cannot be represented in JSON Schema'],
    ] as const) {
      assert.throws(() => zodToStrictJsonSchema(schema), { name: 'ConfigurationError', message });
    }
  });

  it('flags a property that accepts anything (no type) as strict-incompatible', () => {
    for (const value of [z.any(), z.unknown(), z.array(z.any())]) {
      assert.equal(zodToStrictJsonSchema(z.object({ value })).strictCompatible, false);
    }
    assert.equal(strictPatchJsonSchema({ type: 'object', properties: { value: {} }, required: ['value'] }).strictCompatible, false);
    // A value list, a constant or a negation is a type.
    for (const value of [{ enum: ['a'] }, { const: 'a' }, { not: { type: 'string' } }]) {
      assert.equal(strictPatchJsonSchema({ type: 'object', properties: { value }, required: ['value'] }).strictCompatible, true, JSON.stringify(value));
    }
    // `.catch()` keeps its type, so it stays strict.
    assert.equal(zodToStrictJsonSchema(z.object({ value: z.string().catch('x') })).strictCompatible, true);
  });




  it('recurses into nested object schemas (deep closed objects all get additionalProperties: false)', () => {
    const schema = z.object({
      user: z.object({
        name: z.string(),
        address: z.object({ street: z.string() }),
      }),
    });
    const { jsonSchema, strictCompatible } = zodToStrictJsonSchema(schema);
    assert.ok(strictCompatible);
    const obj = asObject(jsonSchema);
    const properties = asObject(obj['properties']);
    const user = asObject(properties['user']);
    assert.equal(user['additionalProperties'], false);
    const userProps = asObject(user['properties']);
    const address = asObject(userProps['address']);
    assert.equal(address['additionalProperties'], false);
  });

  it('recurses into array item schemas', () => {
    const schema = z.object({
      items: z.array(z.object({ id: z.string() })),
    });
    const { jsonSchema, strictCompatible } = zodToStrictJsonSchema(schema);
    assert.ok(strictCompatible);
    const obj = asObject(jsonSchema);
    const properties = asObject(obj['properties']);
    const itemsField = asObject(properties['items']);
    const itemsSchema = asObject(itemsField['items']);
    assert.equal(itemsSchema['additionalProperties'], false);
  });

  it('strips top-level $schema field (OpenAI strict rejects unknown root keys)', () => {
    const schema = z.object({ x: z.string() });
    const { jsonSchema } = zodToStrictJsonSchema(schema);
    const obj = asObject(jsonSchema);
    assert.ok(!('$schema' in obj));
  });
});
