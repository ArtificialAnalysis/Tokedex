import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  changeLogCovers,
  foldAccessChanges,
  isAccessJson,
  isStorableText,
  parseAccessChangeRefs,
} from './access-store-support.js';

// These helpers are the part of the access store every backend shares, so a
// backend cannot order a change feed or accept a timestamp differently.
describe('access store support', () => {

  it('stores only well-formed text without NUL', () => {
    for (const value of ['', 'plain', 'ünïcode', '🔑 pair', '\uffff']) assert.equal(isStorableText(value), true, JSON.stringify(value));
    for (const value of ['a\u0000b', '\ud800', 'x\ud800y', '\udc00', 'x\udc00', '\udc00\ud800', '🔑'.slice(0, 1)]) assert.equal(isStorableText(value), false, JSON.stringify(value));
    assert.equal(isAccessJson({ ok: ['🔑'] }), true);
    assert.equal(isAccessJson({ ['k\u0000']: 1 }), false);
    assert.equal(isAccessJson([['\ud800']]), false);
  });



  it('folds entries by each record\'s last ref and filters by namespace', () => {
    const user = { type: 'entity' as const, namespace: 'identity', kind: 'user', id: 'usr_1' };
    const folded = foldAccessChanges([
      [{ ...user, purged: false }, { type: 'key', keyId: 'k1', purged: false }],
      [{ ...user, purged: true }, { type: 'entity', namespace: 'workspaces', kind: 'owner', id: 'own_1', purged: false }],
      [{ ...user, purged: false }],
    ], ['identity']);
    assert.deepEqual(folded, { keys: [], entities: [{ namespace: 'identity', kind: 'user', id: 'usr_1' }], purgedKeys: [], purgedEntities: [] });
    assert.deepEqual(foldAccessChanges([[{ type: 'key', keyId: 'k1', purged: false }], [{ type: 'key', keyId: 'k1', purged: true }]], ['access']).purgedKeys, ['k1']);
  });

  it('reads a stored entry back and refuses one it did not write', () => {
    const refs = [{ type: 'key', keyId: 'k1', purged: false }];
    assert.deepEqual(parseAccessChangeRefs(JSON.stringify(refs)), refs);
    assert.throws(() => parseAccessChangeRefs('[{"type":"row","id":"x","purged":false}]'), /unknown ref/);
  });

  it('knows when a follower can be answered from the retained log', () => {
    assert.equal(changeLogCovers(5, 5, undefined), true);
    assert.equal(changeLogCovers(3, 5, 4), true);
    assert.equal(changeLogCovers(2, 5, 4), false);
    assert.equal(changeLogCovers(3, 5, undefined), false);
    assert.equal(changeLogCovers(6, 5, 1), false);
  });
});
