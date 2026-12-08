import assert from 'node:assert/strict';
import { test } from 'vitest';

import { assertArtifactDigest, canonicalJson, canonicalJsonOfMembers, contentDigest, contentDigestOfCanonicalJson, sealArtifact, type JsonValue } from './index.js';

test('nested optional revision selectors preserve legacy digests and validate when present', () => {
  const additions: {
    snapshotId: string;
    upstreamModelIdsByHost: Record<string, string[]>;
    sourceRecordIdsByHost?: Record<string, string[]>;
  } = { snapshotId: 'legacy', upstreamModelIdsByHost: {} };
  const legacy = sealArtifact('optional-revision.v1', { revisionInputs: { additions } });
  assert.equal(legacy.revision, 'sha256:d07b40bb30a6b4d20288987ebeb848aaf34d44a47246179c3849d94b9c0d17a3');
  assert.equal(legacy.contentDigest, 'sha256:58a6a64f26f9f7612acfc411d36b990139500b4ef523cd507985b6af439090c1');
  assertArtifactDigest('optional-revision.v1', legacy);

  const selected = sealArtifact('optional-revision.v1', {
    revisionInputs: { additions: { ...additions, sourceRecordIdsByHost: { example: ['record'] } } },
  });
  assertArtifactDigest('optional-revision.v1', selected);
  assert.notEqual(selected.revision, legacy.revision);
  assert.throws(() => assertArtifactDigest('optional-revision.v1', {
    ...legacy, revisionInputs: selected.revisionInputs,
  }), /revision does not match/);
});

test('nested explicit undefined is rejected rather than silently omitted from sealed bytes', () => {
  const revisionInputs = { additions: { sourceRecordIdsByHost: undefined } };
  assert.throws(() => sealArtifact('optional-revision.v1', { revisionInputs }), /cannot encode undefined/);
  const valid = sealArtifact('optional-revision.v1', { revisionInputs: { additions: {} } });
  assert.throws(() => assertArtifactDigest('optional-revision.v1', {
    ...valid, revisionInputs,
  }), /cannot encode undefined/);
});

const memberJson = (value: Readonly<Record<string, JsonValue>>): Record<string, string> =>
  Object.fromEntries(Object.entries(value).map(([key, member]) => [key, canonicalJson(member)]));

test('canonical JSON composed from its members has the content digest of the whole value', () => {
  // U+1F600 is a surrogate pair, so it sorts before U+FF5E by UTF-16 code unit and after it by code point.
  const astral = '\u{1F600}';
  const fullwidth = '～';
  const values: Record<string, JsonValue>[] = [
    {},
    { [fullwidth]: 1, [astral]: 2, z: 3, a: 4 },
    { 10: 'ten', 9: 'nine', 1: 'one', '01': 'padded' },
    { b: { [fullwidth]: [astral], [astral]: { z: null, a: [] } }, a: [{ y: 1, x: [2, { d: true, c: false }] }, [], {}] },
    { numbers: [0, -0, 1e21, 1e-7, 0.1, -1.5, 5e-324] },
    { 'quote"key': 'quote"value', 'back\\slash': 'line\nfeed\ttab', '\u0000': '  \u007f', ['__proto__']: `${astral}${fullwidth}` },
  ];
  for (const value of values) {
    const composed = canonicalJsonOfMembers(memberJson(value));
    assert.equal(composed, canonicalJson(value));
    assert.equal(contentDigestOfCanonicalJson('composed.v1', composed), contentDigest('composed.v1', value));
    const nested = { selector: canonicalJson(value), closure: value };
    assert.equal(
      contentDigestOfCanonicalJson('composed.v1', canonicalJsonOfMembers({ selector: canonicalJson(nested.selector), closure: composed })),
      contentDigest('composed.v1', nested),
    );
  }
  assert.equal(canonicalJsonOfMembers({ [fullwidth]: '1', [astral]: '[2]', a: '{"b":null}' }), `{"a":{"b":null},"${astral}":[2],"${fullwidth}":1}`);
  assert.notEqual(contentDigestOfCanonicalJson('composed.v1', '{}'), contentDigestOfCanonicalJson('composed.v2', '{}'));
});

test('canonical JSON composed from its members rejects a key canonical JSON rejects', () => {
  assert.throws(() => canonicalJsonOfMembers({ '\ud800': 'null' }), { name: 'TypeError', message: 'Canonical JSON rejects an unpaired surrogate at $ key' });
});
