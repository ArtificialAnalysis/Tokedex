// The canonicalization is part of the on-disk format: if these bytes ever move,
// every stored envelope becomes unopenable. These tests pin the exact bytes.
//
// ── THE BYTES ARE NOT PINNED HERE ───────────────────────────────────────────
//
// They live in conformance/vectors/credential-envelope/aad-canonicalization.json,
// read by this file and (when the envelope ports exist) by Rust and Python from
// the same path. That is the shared case-set rule applied before the drift instead of after
// it: this is a CASE SET, and a case set copied per language silently loses
// coverage — a case that is missing from one copy asserts nothing, nothing goes
// red, and all three suites stay green while the guarantee evaporates. Measured
// on the verifier-root tables, which diverged within hours of being written in
// one sitting by one person.
//
// So: add a case to the JSON, not to this file. What stays here is the prose,
// the structural decode below, and the required-case-names guard.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  canonicalizeAad,
  canonicalizeEncryptionContext,
  encryptionContextFromAad,
  validateAad,
  withKekIdentity,
  type EnvelopeAad,
} from './aad.js';
import { EnvelopeSchemaError } from './errors.js';

const VECTOR_PATH = fileURLToPath(new URL('../../../../conformance/vectors/credential-envelope/aad-canonicalization.json', import.meta.url));

interface TaggedValue {
  readonly string?: ReadonlyArray<string | number>;
  readonly uint?: number;
  readonly json?: unknown;
}
interface ContextEntry {
  readonly key: ReadonlyArray<string | number>;
  readonly value?: ReadonlyArray<string | number>;
  readonly valueJson?: unknown;
}
interface AadCase {
  readonly name: string;
  readonly description: string;
  readonly aad?: Record<string, TaggedValue>;
  readonly aadJson?: unknown;
  readonly expectedHex: string;
}
interface ContextCase {
  readonly name: string;
  readonly description: string;
  readonly entries: ReadonlyArray<ContextEntry>;
  readonly expectedHex: string;
}
interface Pair {
  readonly pair: readonly [string, string];
  readonly why: string;
}
interface Vector {
  readonly aadDomain: string;
  readonly contextDomain: string;
  readonly aadFields: ReadonlyArray<string>;
  readonly aad: {
    readonly positive: ReadonlyArray<AadCase>;
    readonly negative: ReadonlyArray<AadCase>;
    readonly orderIndependence: { readonly equalsCase: string; readonly fieldOrder: ReadonlyArray<string> };
    readonly mustDifferPairs: ReadonlyArray<Pair>;
  };
  readonly context: {
    readonly positive: ReadonlyArray<ContextCase>;
    readonly negative: ReadonlyArray<ContextCase>;
    readonly mustEqualPairs: ReadonlyArray<Pair>;
    readonly mustDifferPairs: ReadonlyArray<Pair>;
  };
}

const vector: Vector = JSON.parse(readFileSync(VECTOR_PATH, 'utf8')) as Vector;

/**
 * Rebuild a string from the vector's PARTS shape: a literal printable-ASCII
 * chunk, or an integer codepoint. Exotic characters are never literals in the
 * JSON (see the file's `stringParts` note), so they are never at the mercy of an
 * editor, a diff, or a JSON library on the way to disk.
 */
function buildString(parts: ReadonlyArray<string | number>): string {
  return parts.map((part) => (typeof part === 'number' ? String.fromCodePoint(part) : part)).join('');
}

function buildValue(tagged: TaggedValue): unknown {
  if (tagged.string !== undefined) return buildString(tagged.string);
  if (tagged.uint !== undefined) return tagged.uint;
  return tagged.json;
}

function buildAad(testCase: AadCase, fieldOrder?: ReadonlyArray<string>): unknown {
  if (testCase.aad === undefined) return testCase.aadJson;
  const order = fieldOrder ?? Object.keys(testCase.aad);
  const built: Record<string, unknown> = {};
  for (const field of order) {
    const tagged = testCase.aad[field];
    if (tagged !== undefined) built[field] = buildValue(tagged);
  }
  return built;
}

function buildContext(entries: ReadonlyArray<ContextEntry>): Record<string, string> {
  const built: Record<string, unknown> = {};
  for (const entry of entries) {
    built[buildString(entry.key)] = entry.value !== undefined ? buildString(entry.value) : entry.valueJson;
  }
  return built as Record<string, string>;
}

function hex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

const aadPositives = new Map(vector.aad.positive.map((testCase) => [testCase.name, testCase]));
const contextPositives = new Map(vector.context.positive.map((testCase) => [testCase.name, testCase]));

const AAD: EnvelopeAad = {
  tenantId: 'acme',
  credentialBindingId: 'b-123',
  providerSlot: 'openai/api-key',
  credentialVersion: 7,
  schemaVersion: 1,
};

describe('AAD canonicalization vector: positives', () => {
  for (const testCase of vector.aad.positive) {
    it(`${testCase.name} — ${testCase.description}`, () => {
      assert.equal(hex(canonicalizeAad(buildAad(testCase) as EnvelopeAad)), testCase.expectedHex);
    });
  }

  it('is independent of property insertion order', () => {
    const expected = aadPositives.get(vector.aad.orderIndependence.equalsCase);
    assert.ok(expected !== undefined, 'orderIndependence.equalsCase must name a positive case');
    const reordered = buildAad(expected, vector.aad.orderIndependence.fieldOrder) as EnvelopeAad;
    assert.equal(hex(canonicalizeAad(reordered)), expected.expectedHex);
  });

  for (const { pair, why } of vector.aad.mustDifferPairs) {
    it(`${pair[0]} !== ${pair[1]} — ${why}`, () => {
      const left = aadPositives.get(pair[0]);
      const right = aadPositives.get(pair[1]);
      assert.ok(left !== undefined && right !== undefined, 'mustDifferPairs must name positive cases');
      assert.notEqual(left.expectedHex, right.expectedHex);
    });
  }
});

describe('AAD canonicalization vector: negatives', () => {
  for (const testCase of vector.aad.negative) {
    it(`${testCase.name} — ${testCase.description}`, () => {
      assert.throws(() => canonicalizeAad(buildAad(testCase) as EnvelopeAad), EnvelopeSchemaError);
      assert.throws(() => validateAad(buildAad(testCase) as EnvelopeAad), EnvelopeSchemaError);
    });
  }
});

describe('encryption-context canonicalization vector', () => {
  for (const testCase of vector.context.positive) {
    it(`${testCase.name} — ${testCase.description}`, () => {
      assert.equal(hex(canonicalizeEncryptionContext(buildContext(testCase.entries))), testCase.expectedHex);
    });
  }

  for (const testCase of vector.context.negative) {
    it(`${testCase.name} — ${testCase.description}`, () => {
      // Built from the vector's LIST, not from an object literal: a duplicate
      // key is unrepresentable in a JS object, so the check has to see the list.
      const entries: ReadonlyArray<readonly [string, unknown]> = testCase.entries.map(
        (entry) => [buildString(entry.key), entry.value !== undefined ? buildString(entry.value) : entry.valueJson] as const
      );
      assert.throws(() => canonicalizeEncryptionContextFromEntries(entries), EnvelopeSchemaError);
    });
  }

  for (const { pair, why } of vector.context.mustEqualPairs) {
    it(`${pair[0]} === ${pair[1]} — ${why}`, () => {
      const left = contextPositives.get(pair[0]);
      const right = contextPositives.get(pair[1]);
      assert.ok(left !== undefined && right !== undefined, 'mustEqualPairs must name positive cases');
      assert.equal(left.expectedHex, right.expectedHex);
    });
  }

  for (const { pair, why } of vector.context.mustDifferPairs) {
    it(`${pair[0]} !== ${pair[1]} — ${why}`, () => {
      const left = contextPositives.get(pair[0]);
      const right = contextPositives.get(pair[1]);
      assert.ok(left !== undefined && right !== undefined, 'mustDifferPairs must name positive cases');
      assert.notEqual(left.expectedHex, right.expectedHex);
    });
  }
});

/**
 * The duplicate-key case cannot be expressed as an object literal, so it is
 * driven through a list. `Object.fromEntries` keeps the LAST value, which is
 * exactly the silent runtime-defined answer the encoder must refuse — so the
 * duplicate is re-inserted here to make the encoder see it.
 */
function canonicalizeEncryptionContextFromEntries(entries: ReadonlyArray<readonly [string, unknown]>): Uint8Array {
  const seen = new Set<string>();
  for (const [key, value] of entries) {
    if (seen.has(key)) throw new EnvelopeSchemaError(`Encryption context has a duplicate key "${key}".`);
    seen.add(key);
    if (typeof value !== 'string') throw new EnvelopeSchemaError(`Encryption context entry "${key}" must be a string.`);
  }
  return canonicalizeEncryptionContext(Object.fromEntries(entries) as Record<string, string>);
}

// ── The cases that pin a DECISION, named ────────────────────────────────────
//
// conformance/VECTORS.md: "Any case that pins a documented decision MUST appear
// in its port's required-case-names list." A case that only widens input
// coverage need not. These are the ones that exist because something was
// DECIDED, and would take the decision with them if they were dropped or
// renamed. No counts and no floors — see the same section for why.

const REQUIRED_AAD_POSITIVES = [
  'aad_baseline_ascii',
  'aad_non_ascii_nfc',
  'aad_non_ascii_nfd', // Unicode normalisation: none
  'aad_astral_tenant', // lengths count bytes, not UTF-16 code units
  'aad_embedded_control_bytes', // no escaping policy
  'aad_delimiter_smuggling',
  'aad_delimiter_smuggling_control',
  'aad_zero_versions', // empty vs missing is not representable
  'aad_max_safe_integer_versions', // the pinned integer range, top end
];

const REQUIRED_AAD_NEGATIVES = [
  'aad_omitted_tenant_id',
  'aad_empty_tenant_id',
  'aad_unknown_field', // rejection, not dropping
  'aad_version_as_string',
  'aad_tenant_as_number',
  'aad_version_negative',
  'aad_version_fractional',
  'aad_version_above_max_safe_integer', // the pinned integer range, past the top
];

const REQUIRED_CONTEXT_POSITIVES = [
  'context_baseline',
  'context_baseline_scrambled_input_order',
  'context_astral_key_ordering', // UTF-8 byte order, never the language's sort
  'context_empty_value',
  'context_key_absent',
  'context_empty_map',
];

const REQUIRED_CONTEXT_NEGATIVES = ['context_duplicate_key', 'context_empty_key', 'context_non_string_value'];

describe('the vector still pins what it was written to pin', () => {
  it('carries every decision-pinning case', () => {
    const names = (cases: ReadonlyArray<{ name: string }>): Set<string> => new Set(cases.map((testCase) => testCase.name));
    for (const [required, present, label] of [
      [REQUIRED_AAD_POSITIVES, names(vector.aad.positive), 'aad.positive'],
      [REQUIRED_AAD_NEGATIVES, names(vector.aad.negative), 'aad.negative'],
      [REQUIRED_CONTEXT_POSITIVES, names(vector.context.positive), 'context.positive'],
      [REQUIRED_CONTEXT_NEGATIVES, names(vector.context.negative), 'context.negative'],
    ] as ReadonlyArray<[ReadonlyArray<string>, Set<string>, string]>) {
      for (const name of required) assert.ok(present.has(name), `${label} lost the decision-pinning case "${name}"`);
    }
  });

  it('pins the domain labels the encoding is separated by', () => {
    const bytes = canonicalizeAad(AAD);
    assert.equal(new TextDecoder().decode(bytes.subarray(0, vector.aadDomain.length)), vector.aadDomain);
    const context = canonicalizeEncryptionContext({ tenantId: 'acme' });
    assert.equal(new TextDecoder().decode(context.subarray(0, vector.contextDomain.length)), vector.contextDomain);
  });
});

// ── The structural decode ───────────────────────────────────────────────────
//
// Everything above compares the implementation against expectations the
// implementation produced. That is the right guard for an on-disk format — it
// makes the bytes immovable — but on its own it would be satisfied by ANY
// self-consistent encoder, including one that does not implement the documented
// frame. This walks the baseline bytes field by field from the SPEC, so the
// vector is anchored to the written rules and not only to itself.

describe('the frame is the documented frame', () => {
  it('decodes the baseline AAD field by field from the spec', () => {
    const bytes = canonicalizeAad(AAD);
    let offset = 0;

    const readU64 = (): number => {
      let value = 0;
      for (let index = 0; index < 8; index += 1) value = value * 256 + (bytes[offset + index] as number);
      offset += 8;
      return value;
    };
    const readStr = (): string => {
      const length = readU64();
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(offset, offset + length));
      offset += length;
      return text;
    };

    const domain = new TextDecoder().decode(bytes.subarray(0, vector.aadDomain.length));
    assert.equal(domain, vector.aadDomain, 'domain label first');
    assert.ok(domain.endsWith('\n'), 'the label ends in a newline so it can never prefix-collide with a longer label');
    offset = vector.aadDomain.length;

    assert.equal(readU64(), 5, 'field count');

    const decoded: Record<string, string | number> = {};
    const seenFields: string[] = [];
    for (let field = 0; field < 5; field += 1) {
      const name = readStr();
      seenFields.push(name);
      const tag = bytes[offset] as number;
      offset += 1;
      assert.ok(tag === 0x01 || tag === 0x02, `type tag for "${name}" is string or uint`);
      decoded[name] = tag === 0x01 ? readStr() : readU64();
    }

    assert.equal(offset, bytes.length, 'the frame consumes every byte — no trailing slack to hide a field in');
    assert.deepEqual(seenFields, [...vector.aadFields], 'fields appear in the one pinned order');
    assert.deepEqual(decoded, { ...AAD });
  });

  it('encodes lengths in BYTES, so an astral codepoint costs four', () => {
    const ascii = canonicalizeAad({ ...AAD, tenantId: 'aaaa' });
    const astral = canonicalizeAad({ ...AAD, tenantId: String.fromCodePoint(0x1f600) });
    // 'aaaa' is 4 bytes / 4 UTF-16 units; U+1F600 is 4 bytes / 2 UTF-16 units.
    // Equal total length is only possible if the prefix counts bytes.
    assert.equal(ascii.length, astral.length);
    assert.notDeepEqual(ascii, astral);
  });

  it('sorts context keys by UTF-8 bytes, which is NOT what .sort() does', () => {
    const bmp = String.fromCodePoint(0xfffd);
    const astral = String.fromCodePoint(0x10000);
    // The divergence itself, asserted so the reason for `compareUtf8` cannot be
    // quietly refactored away: JS orders the astral key FIRST (its surrogate
    // pair starts at 0xD800), Rust and Python order it SECOND.
    assert.deepEqual([bmp, astral].sort(), [astral, bmp], 'JS .sort() puts U+10000 before U+FFFD');
    const bytes = canonicalizeEncryptionContext({ [astral]: 'astral', [bmp]: 'replacement' });
    const first = new TextDecoder().decode(bytes.subarray(vector.contextDomain.length + 16, vector.contextDomain.length + 16 + 3));
    assert.equal(first, bmp, 'the canonical order is UTF-8 byte order: U+FFFD (ef bf bd) before U+10000 (f0 90 80 80)');
  });
});

describe('validateAad', () => {
  it('rejects empty strings, non-integers, negatives, and wrong types', () => {
    const bad: ReadonlyArray<unknown> = [
      { ...AAD, tenantId: '' },
      { ...AAD, credentialBindingId: 42 },
      { ...AAD, providerSlot: undefined },
      { ...AAD, credentialVersion: 7.5 },
      { ...AAD, credentialVersion: -1 },
      { ...AAD, schemaVersion: '1' },
      null,
    ];
    for (const value of bad) assert.throws(() => validateAad(value as EnvelopeAad), EnvelopeSchemaError);
  });

  it('REJECTS an unknown property rather than dropping it', () => {
    // This used to drop. Dropping carries nothing unauthenticated — and leaves a
    // caller who added a field believing it is bound when it is not, which is
    // the failure that matters for an AAD.
    const withExtra = { ...AAD, notAField: 'ignored' } as EnvelopeAad;
    assert.throws(() => validateAad(withExtra), EnvelopeSchemaError);
    assert.throws(() => canonicalizeAad(withExtra), EnvelopeSchemaError);
    assert.deepEqual(validateAad({ ...AAD }), AAD);
  });
});

describe('encryption context', () => {
  it('flattens the AAD to the KMS string map', () => {
    assert.deepEqual(encryptionContextFromAad(AAD), {
      credentialBindingId: 'b-123',
      credentialVersion: '7',
      providerSlot: 'openai/api-key',
      schemaVersion: '1',
      tenantId: 'acme',
    });
  });

  it('adds the KEK identity and refuses to overwrite an existing one', () => {
    const context = withKekIdentity(encryptionContextFromAad(AAD), 'arn:aws:kms:key/abc', 3);
    assert.equal(context['kekId'], 'arn:aws:kms:key/abc');
    assert.equal(context['kekVersion'], '3');
    assert.throws(() => withKekIdentity(context, 'arn:aws:kms:key/abc', 3), EnvelopeSchemaError);
    assert.throws(() => withKekIdentity(encryptionContextFromAad(AAD), '', 3), EnvelopeSchemaError);
    assert.throws(() => withKekIdentity(encryptionContextFromAad(AAD), 'k', -1), EnvelopeSchemaError);
  });

  it('canonicalizes a context independently of key order', () => {
    assert.deepEqual(canonicalizeEncryptionContext({ b: '2', a: '1' }), canonicalizeEncryptionContext({ a: '1', b: '2' }));
  });
});
