import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  containerPrefixes,
  entityPrefixOf,
  isContainerId,
  isEntityId,
  isKeyId,
  isSeededEntityId,
  newEntityId,
  seededEntityId,
  singletonEntityId,
} from './ids.js';

const ULID = '01J9ZX0000000000000000ABCD';

describe('entity id registry', () => {


  it('accepts `_default` only for registered singletons', () => {
    assert.equal(singletonEntityId('set'), 'set_default');
    assert.equal(isEntityId('ws', 'ws_default'), true);
    assert.equal(isEntityId('org', 'org_default'), true);
    assert.equal(isEntityId('usr', 'usr_default'), false);
    assert.throws(() => singletonEntityId('usr'), /no singleton/);
  });

  it('refuses malformed, mistyped and unregistered ids', () => {
    for (const bad of [
      `usr_${ULID.toLowerCase()}`,
      `usr_${ULID}X`,
      `usr-${ULID}`,
      `USR_${ULID}`,
      `abcde_${ULID}`,
      `xyz_${ULID}`,
      `usr_${ULID.replace('A', 'I')}`,
      ULID,
    ]) {
      assert.equal(entityPrefixOf(bad), undefined, bad);
    }
    assert.equal(isEntityId('usr', `svc_${ULID}`), false);
  });

  it('keeps keys bare ULIDs', () => {
    assert.equal(isKeyId(ULID), true);
    assert.equal(isKeyId(`usr_${ULID}`), false);
    assert.equal(isKeyId('master'), false);
  });

  it('seeds ids that are stable, well-formed and can never collide with a minted one', () => {
    for (const id of [singletonEntityId('ws'), seededEntityId('tpl', 1), seededEntityId('tpl', 9999)]) assert.notEqual(entityPrefixOf(id), undefined, id);
    assert.equal(seededEntityId('tpl', 1), 'tpl_00000000000000000000000001');
    assert.equal(isSeededEntityId(seededEntityId('tpl', 2)), true);
    for (let index = 0; index < 200; index += 1) assert.equal(isSeededEntityId(newEntityId('tpl')), false);
    assert.throws(() => seededEntityId('tpl', 0), RangeError);
  });

  it('pins the workspace as the only container: a key owner\'s, a grant scope\'s and a role scope\'s', () => {
    assert.deepEqual([...containerPrefixes()], ['ws']);
    assert.equal(isContainerId('ws_default'), true);
    assert.equal(isContainerId(`ws_${ULID}`), true);
    assert.equal(isContainerId(`usr_${ULID}`), false);
  });
});
