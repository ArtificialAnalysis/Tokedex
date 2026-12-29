import assert from 'node:assert/strict';
import { test } from 'vitest';

import { assertArtifactDigest, canonicalJson, contentDigest, derivedOnce, freezeJson, isFrozenJson, privateCopy, sealArtifact, type JsonValue } from './index.js';

const document = () => ({ z: [1, { b: 'text', a: null }], a: { nested: { deep: true } } });

test('a frozen document has the canonical JSON and digests of any equal value', () => {
  const frozen = freezeJson(document());
  for (let read = 0; read < 2; read += 1) {
    assert.equal(canonicalJson(frozen), canonicalJson(document()));
    assert.equal(contentDigest('first.v1', frozen), contentDigest('first.v1', document()));
    assert.equal(contentDigest('second.v1', frozen), contentDigest('second.v1', document()), 'each domain keeps its own digest');
  }
});

test('nothing in a frozen document can change, including below a member that was frozen before', () => {
  const inner = { list: ['kept'] };
  const frozen = freezeJson({ shallow: Object.freeze({ inner }) });
  assert.equal(canonicalJson(frozen), '{"shallow":{"inner":{"list":["kept"]}}}');
  assert.throws(() => inner.list.push('added'), TypeError);
  assert.throws(() => { inner.list = []; }, TypeError);
  assert.equal(canonicalJson(frozen), canonicalJson(structuredClone(frozen)));
});

test('only the object freezeJson froze keeps what was derived from it', () => {
  const frozen = freezeJson(document());
  assert.ok(isFrozenJson(frozen));
  // A caller's own freeze can be shallow, so it vouches for nothing.
  for (const other of [document(), structuredClone(frozen), { ...frozen }, Object.freeze(document()), frozen.a, null, 'text']) {
    assert.equal(isFrozenJson(other), false);
    let runs = 0;
    for (let read = 0; read < 2; read += 1) derivedOnce(other, 'probe', () => { runs += 1; });
    assert.equal(runs, 2);
  }
  const shallow = Object.freeze({ list: [1] });
  assert.equal(canonicalJson(shallow), '{"list":[1]}');
  shallow.list.push(2);
  assert.equal(canonicalJson(shallow), '{"list":[1,2]}');
});

test('a result is derived once for each key of a frozen document, and a failure is never kept', () => {
  const frozen = freezeJson(document());
  let runs = 0;
  const derive = () => { runs += 1; return undefined; };
  for (let read = 0; read < 3; read += 1) derivedOnce(frozen, 'first', derive);
  assert.equal(runs, 1, 'an undefined result is kept too');
  derivedOnce(frozen, 'second', derive);
  assert.equal(runs, 2);
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let failed = false;
    assert.throws(() => derivedOnce(frozen, 'failing', () => { failed = true; throw new Error('refused'); }), /refused/);
    assert.ok(failed, 'each attempt runs the check again');
  }
});

test('a frozen value canonical JSON refuses is refused on every read', () => {
  const accessor = freezeJson(Object.defineProperty({}, 'value', { get: () => 'text', enumerable: true })) as JsonValue;
  const hidden = freezeJson(Object.defineProperty({}, 'value', { value: 'text', enumerable: false })) as JsonValue;
  const unfinished = freezeJson({ value: Number.NaN });
  for (const value of [accessor, hidden, unfinished]) {
    for (let read = 0; read < 2; read += 1) assert.throws(() => canonicalJson(value), /^TypeError: Canonical JSON /);
  }
});

test('a seal is checked for each frozen document and domain, never taken from an equal or altered copy', () => {
  const sealed = freezeJson(sealArtifact('probe.v1', { revisionInputs: { source: 'one' }, note: 'as sealed' }));
  for (let read = 0; read < 2; read += 1) {
    assertArtifactDigest('probe.v1', sealed);
    assert.throws(() => assertArtifactDigest('other.v1', sealed), /other\.v1 revision does not match/);
    assert.throws(() => assertArtifactDigest('probe.v1', freezeJson({ ...sealed, note: 'altered' })), /content digest does not match/);
  }
});

test('a private copy shares only the members freezeJson froze', () => {
  const frozen = freezeJson(document());
  const own = { list: ['kept'] };
  const copy = privateCopy({ frozen, own, absent: undefined });
  assert.deepEqual(copy, { frozen, own, absent: undefined });
  assert.equal(copy.frozen, frozen);
  copy.own.list.push('added');
  assert.deepEqual(own, { list: ['kept'] });
});
