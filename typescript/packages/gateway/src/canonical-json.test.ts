import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { canonicalJson } from './canonical-json.js';

// Offboarding plan digests and workspaces policy digests are this output, so
// it is pinned byte for byte.
describe('canonicalJson', () => {
  it('sorts keys at every depth, drops absent fields and keeps array order', () => {
    const value = { b: 1, a: { d: [3, { z: null, y: 'x' }], c: undefined }, e: 'é\u2028"\\', f: -0, g: 1e21, h: 0.1, i: true, j: [], k: {} };
    assert.equal(canonicalJson(value), '{"a":{"d":[3,{"y":"x","z":null}]},"b":1,"e":"é\u2028\\"\\\\","f":0,"g":1e+21,"h":0.1,"i":true,"j":[],"k":{}}');
    assert.equal(canonicalJson(Object.fromEntries(Object.entries(value).reverse())), canonicalJson(value));
  });


  it('writes null for what JSON cannot hold', () => {
    assert.equal(canonicalJson([1, 'two', null, false, { n: Number.NaN, inf: Number.POSITIVE_INFINITY }]), '[1,"two",null,false,{"inf":null,"n":null}]');
    assert.equal(canonicalJson([undefined]), '[null]');
    assert.equal(canonicalJson(undefined), 'null');
  });
});
