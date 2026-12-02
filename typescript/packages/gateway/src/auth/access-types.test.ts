import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  INFERENCE_KEY_DENIAL_MESSAGES,
  INFERENCE_KEY_DENIALS,
  keyDecision,
  limitScopeChain,
  modelLayersAdmit,
  modelScopes,
  type SnapshotKey,
} from './access-types.js';

const KEY_ID = '01J00000000000000000000000';
const NOW = 1_800_000_000_000;

function key(overrides: Partial<SnapshotKey> = {}): SnapshotKey {
  return {
    keyId: KEY_ID,
    type: 'inference',
    status: 'active',
    expiresAtMs: null,
    notAfterMs: null,
    suspended: null,
    secrets: [{ generation: 0, verifier: 'hmac1:v1:00', notAfterMs: null }],
    modelLayers: [],
    deniedModels: [],
    deniedProviders: [],
    rateLimits: [],
    limitSubject: { keyId: KEY_ID },
    attribution: { userId: null, workspaceId: null, principalKind: 'none' },
    owner: { kind: 'none', userId: null, workspaceId: null },
    grants: null,
    ...overrides,
  };
}

describe('modelLayersAdmit', () => {
  it('admits every model when there are no layers, and nothing through an empty layer', () => {
    assert.equal(modelLayersAdmit([], 'gpt-4o'), true);
    assert.equal(modelLayersAdmit([[]], 'gpt-4o'), false);
    assert.equal(modelLayersAdmit([['gpt-4o'], []], 'gpt-4o'), false);
  });

  it('requires every layer to admit the model', () => {
    const layers = [['a', 'b', 'c'], ['b', 'c'], ['c']];
    assert.equal(modelLayersAdmit(layers, 'c'), true);
    assert.equal(modelLayersAdmit(layers, 'b'), false);
    assert.equal(modelLayersAdmit(layers, 'z'), false);
  });

  it('compares public ids literally', () => {
    const layers = [['mini', 'big'], ['gpt-4o-mini']];
    assert.equal(modelLayersAdmit(layers, 'gpt-4o-mini'), false, 'gpt-4o-mini is not in the first layer');
    assert.equal(modelLayersAdmit(layers, 'mini'), false, 'mini is not in the second layer');
  });


});

describe('limitScopeChain', () => {
  it('charges key, then its holder in the container, its holder, the container, then the org', () => {
    assert.deepEqual(limitScopeChain({ keyId: KEY_ID, userId: 'usr_A', workspaceId: 'ws_T' }), [
      { kind: 'key', id: KEY_ID },
      { kind: 'member', id: 'ws_T:usr_A' },
      { kind: 'user', id: 'usr_A' },
      { kind: 'workspace', id: 'ws_T' },
      { kind: 'org', id: 'org_default' },
    ]);
  });

  it('always ends at the org', () => {
    assert.deepEqual(limitScopeChain({ keyId: KEY_ID }), [
      { kind: 'key', id: KEY_ID },
      { kind: 'org', id: 'org_default' },
    ]);
  });

  it('charges the model a request names after the org: in the key\'s container, then across the organisation', () => {
    assert.deepEqual(limitScopeChain({ keyId: KEY_ID, workspaceId: 'ws_T' }, 'acme/lark-2:preview').slice(-3), [
      { kind: 'org', id: 'org_default' },
      { kind: 'model', id: 'ws_T:acme/lark-2:preview' },
      { kind: 'model', id: 'org_default:acme/lark-2:preview' },
    ]);
    // A key in no workspace is charged the model across the organisation alone.
    assert.deepEqual(modelScopes({ keyId: KEY_ID }, 'acme/lark-2'), [{ kind: 'model', id: 'org_default:acme/lark-2' }]);
  });
});

describe('keyDecision (key state only)', () => {

  // An ended grace window and a key of the other type never reach it: they
  // are `matchKeySecret`'s misses (`access-token.test.ts`).
  it('answers with the uniform 401 for anything a non-holder could also cause', () => {
    assert.deepEqual(keyDecision(key({ status: 'revoked' }), NOW), { outcome: 'unauthenticated' });
  });

  it('judges a management key by the same state', () => {
    assert.deepEqual(keyDecision(key({ type: 'management' }), NOW), { outcome: 'accept' });
    assert.deepEqual(keyDecision(key({ type: 'management', status: 'disabled' }), NOW), { outcome: 'denied', code: 'key_disabled' });
  });

  it('denies with a key-state code the holder can act on', () => {
    assert.deepEqual(keyDecision(key({ notAfterMs: NOW }), NOW), { outcome: 'denied', code: 'key_expired' });
    assert.deepEqual(keyDecision(key({ status: 'disabled' }), NOW), { outcome: 'denied', code: 'key_disabled' });
    assert.deepEqual(keyDecision(key({ suspended: 'container_paused' }), NOW), { outcome: 'denied', code: 'key_suspended' });
    assert.deepEqual(keyDecision(key({ suspended: 'awaiting_pickup' }), NOW), { outcome: 'denied', code: 'key_suspended' });
  });

  it('reports the most permanent reason first', () => {
    const all = key({ notAfterMs: NOW - 1, status: 'disabled', suspended: 'container_paused' });
    assert.deepEqual(keyDecision(all, NOW), { outcome: 'denied', code: 'key_expired' });
    const disabledAndSuspended = key({ status: 'disabled', suspended: 'holder_inactive' });
    assert.deepEqual(keyDecision(disabledAndSuspended, NOW), { outcome: 'denied', code: 'key_disabled' });
  });

  it('uses notAfterMs, so a holder access end earlier than the key expiry is enforced', () => {
    const accessEnded = key({ expiresAtMs: NOW + 86_400_000, notAfterMs: NOW - 1 });
    assert.deepEqual(keyDecision(accessEnded, NOW), { outcome: 'denied', code: 'key_expired' });
    assert.deepEqual(keyDecision(key({ notAfterMs: NOW + 1 }), NOW), { outcome: 'accept' });
  });

  it('never names an owner, client or workspace in a denial code or message', () => {
    for (const code of INFERENCE_KEY_DENIALS) {
      assert.match(code, /^key_[a-z]+$/);
      assert.match(INFERENCE_KEY_DENIAL_MESSAGES[code], /^this API key /);
    }
  });
});
