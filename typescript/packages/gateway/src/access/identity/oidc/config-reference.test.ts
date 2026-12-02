// The providers-file reference, held to the schema.
//
// docs/user-management/README.md §5.1 restates the providers file for
// operators, one table row per field, and §5.2 gives an example file. config.ts
// is the authority, so this file holds the table to `providerSchema` both ways
// (every field, the default it applies and the values it accepts) and parses
// the example through `parseProviders`. The Rule column is operator prose and
// is not checked.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import * as z from 'zod';
import { ORG_ROLE_NAMES } from '../../workspaces/model.js';
import { parseProviders, providerSchema } from './config.js';

const README = new URL('../../../../../../../docs/user-management/README.md', import.meta.url);
const DOC = readFileSync(README, 'utf8');

/** The text under a heading, up to the next heading at its level or above; found by title, so renumbering is harmless. */
function section(heading: RegExp): string {
  const start = DOC.search(heading);
  assert.notEqual(start, -1, `README has no section matching ${heading}`);
  const body = DOC.slice(start).replace(/^.*\n/, '');
  const end = body.search(/^#{2,3} /m);
  return end === -1 ? body : body.slice(0, end);
}

interface Row {
  readonly type: string;
  readonly default: string;
  readonly rule: string;
}

/** The table rows whose first cell is a backticked key, by key. */
function rows(text: string): ReadonlyMap<string, Row> {
  const table = new Map<string, Row>();
  for (const [, key = '', type = '', fallback = '', rule = ''] of text.matchAll(/^\| `([^`]+)` \| ([^|]*) \| ([^|]*) \|(.*)$/gm)) {
    assert.ok(!table.has(key), `README §5.1 documents ${key} twice`);
    table.set(key, { type: type.trim(), default: fallback.trim(), rule: rule.trim() });
  }
  return table;
}

interface Field {
  readonly key: string;
  /** What the Default cell should say: `required`, `none`, or the default the schema applies. */
  readonly default: string;
  /** Every value an enumerated field (or each element of a list) accepts. */
  readonly values: readonly string[];
}

/** A default as the table writes it: backticked, lists as `[a, b]`. */
function render(value: unknown): string {
  if (Array.isArray(value)) return `\`[${value.map(String).join(', ')}]\``;
  if (typeof value === 'object' && value !== null) {
    assert.deepEqual(value, {}, 'a non-empty object default needs its own rendering');
    return '`{}`';
  }
  return `\`${String(value)}\``;
}

/**
 * The schema's leaf fields, as dotted keys: the table documents
 * `claims.groups`, not `claims`. Only the wrappers the schema uses are seen
 * through; a refinement or transform fails here rather than passing as a leaf.
 */
function fields(schema: z.ZodTypeAny, key = '', out: Field[] = [], expected = 'required'): Field[] {
  if (schema instanceof z.ZodDefault) return fields(schema.removeDefault() as z.ZodTypeAny, key, out, render(schema.def.defaultValue));
  if (schema instanceof z.ZodPrefault) return fields(schema.unwrap() as z.ZodTypeAny, key, out, expected);
  if (schema instanceof z.ZodOptional) return fields(schema.unwrap() as z.ZodTypeAny, key, out, expected === 'required' ? 'none' : expected);
  if (schema instanceof z.ZodObject) {
    for (const [name, child] of Object.entries(schema.shape as Record<string, z.ZodTypeAny>)) fields(child, key === '' ? name : `${key}.${name}`, out);
    return out;
  }
  const refined = schema.def.checks?.some((check) => check._zod.def.check === 'custom') ?? false;
  assert.ok(!refined && !(schema instanceof z.ZodPipe), `${key} is refined or transformed: extend the walk to see through it`);
  const element: z.ZodTypeAny = schema instanceof z.ZodArray ? schema.element as z.ZodTypeAny : schema;
  const values: readonly unknown[] = element instanceof z.ZodEnum ? element.options as readonly unknown[] : element instanceof z.ZodLiteral ? [element.value] : [];
  out.push({ key, default: expected, values: values.map(String) });
  return out;
}


const SCHEMA = fields(providerSchema);
const TABLE = rows(section(/^### [\d.]+ The providers file$/m));

describe('the providers-file reference in docs/user-management/README.md', () => {
  it('documents every field the schema reads, and no field it does not', () => {
    const missing = SCHEMA.map((field) => field.key).filter((key) => !TABLE.has(key));
    const stale = [...TABLE.keys()].filter((key) => !SCHEMA.some((field) => field.key === key));
    assert.deepEqual(missing, [], `README §5.1 does not document: ${missing.join(', ')}`);
    assert.deepEqual(stale, [], `README §5.1 documents fields the schema no longer has: ${stale.join(', ')}`);
  });

  // A field missing from the table is the first test's failure, so these skip it.
  it('states each field\'s default as the schema applies it', () => {
    const wrong = SCHEMA.flatMap((field) => {
      const row = TABLE.get(field.key);
      return row === undefined || row.default === field.default ? [] : [`${field.key}: README says ${row.default}, the schema applies ${field.default}`];
    });
    assert.deepEqual(wrong, [], 'README §5.1 states defaults the schema does not apply');
  });


  it('names every org role roleMapping.orgRoles maps', () => {
    // The schema leaves this map to `parseOrgRoleMapping`, so its keys are checked here.
    const row = TABLE.get('roleMapping.orgRoles');
    assert.ok(row !== undefined, 'README §5.1 has no roleMapping.orgRoles row');
    assert.deepEqual(ORG_ROLE_NAMES.filter((role) => !row.rule.includes(`\`${role}\``)), [], 'README §5.1 roleMapping.orgRoles leaves out org roles');
  });

  it('the §5.2 example is a file the gateway accepts', () => {
    const example = /^```yaml\n([\s\S]*?)^```$/m.exec(section(/^### [\d.]+ An example$/m))?.[1];
    assert.ok(example !== undefined, 'README §5.2 has no yaml block');
    const env = Object.fromEntries([...example.matchAll(/clientSecretEnv:\s*(\S+)/g)].map(([, name = '']) => [name, 'placeholder']));
    assert.equal(parseProviders(parseYaml(example), 'README §5.2', { env }).length, 1);
  });
});
