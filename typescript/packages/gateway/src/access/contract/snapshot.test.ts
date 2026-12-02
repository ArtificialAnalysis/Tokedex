import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { limitScopeChain, modelLayersAdmit } from '../../auth/access-types.js';
import type { AccessKeyRecord } from './keys.js';
import { NO_HOLDER_FACTS, SnapshotBuildError, composeSnapshotKey, type RequestPolicy } from './snapshot.js';

const NOW = 1_800_000_000_000;
const KEY_ID = '01J9ZX0000000000000000ABCD';

function record(overrides: Partial<AccessKeyRecord> = {}): AccessKeyRecord {
  return {
    keyId: KEY_ID,
    type: 'inference',
    name: 'ci',
    description: null,
    status: 'active',
    owner: { kind: 'personal', userId: 'usr_01J9ZX0000000000000000EEE1', workspaceId: 'ws_default' },
    createdAt: NOW - 1000,
    createdBy: { kind: 'master_key', id: null },
    updatedAt: NOW - 1000,
    expiresAt: NOW + 86_400_000,
    disabledAt: null,
    revokedAt: null,
    revokedReason: null,
    allowedModels: ['b'],
    allowedProviders: null,
    grants: null,
    preset: null,
    limits: { rpm: 60 },
    tags: [],
    extensions: {},
    secrets: [
      { generation: 0, format: 'v2', verifier: null, createdAt: NOW - 3000, notAfter: null, retiredAt: NOW - 2000 },
      { generation: 1, format: 'v2', verifier: 'hmac1:v1:1', createdAt: NOW - 2000, notAfter: NOW + 1000, retiredAt: null },
      { generation: 2, format: 'v2', verifier: 'hmac1:v1:2', createdAt: NOW - 1000, notAfter: null, retiredAt: null },
    ],
    heldBy: { userId: 'usr_01J9ZX0000000000000000EEE1', viaKeyId: null, label: null },
    recordRevision: 1,
    ...overrides,
  };
}

const POLICY: RequestPolicy = {
  suspended: null,
  modelLayers: [['a', 'b'], ['b', 'c']],
  deniedModels: [],
  deniedProviders: [],
  rateLimits: [{ scope: { kind: 'workspace', id: 'ws_default' }, perMinute: 600 }],
  limitSubject: { userId: 'usr_01J9ZX0000000000000000EEE1', workspaceId: 'ws_default' },
  attribution: { userId: 'usr_01J9ZX0000000000000000EEE1', workspaceId: 'ws_default' },
  notAfterMs: null,
};

describe('composeSnapshotKey', () => {
  it('keeps live secrets only, newest first', () => {
    const key = composeSnapshotKey(record(), POLICY, NO_HOLDER_FACTS);
    assert.deepEqual(key.secrets, [
      { generation: 2, verifier: 'hmac1:v1:2', notAfterMs: null },
      { generation: 1, verifier: 'hmac1:v1:1', notAfterMs: NOW + 1000 },
    ]);
  });

  it('appends the key\'s own models as the innermost layer, conjunctively', () => {
    const key = composeSnapshotKey(record(), POLICY, NO_HOLDER_FACTS);
    assert.deepEqual(key.modelLayers, [['a', 'b'], ['b', 'c'], ['b']]);
    assert.equal(modelLayersAdmit(key.modelLayers, 'b'), true);
    assert.equal(modelLayersAdmit(key.modelLayers, 'a'), false);
    assert.deepEqual(composeSnapshotKey(record({ allowedModels: null }), { ...POLICY, modelLayers: [] }, NO_HOLDER_FACTS).modelLayers, []);
  });

  it('refuses more than four layers', () => {
    const tooMany = { ...POLICY, modelLayers: [['a'], ['a'], ['a'], ['a']] };
    assert.throws(() => composeSnapshotKey(record(), tooMany, NO_HOLDER_FACTS), SnapshotBuildError);
  });

  it('takes the earliest of key expiry, the workspace\'s per-key access end and the holder\'s no-role boundary', () => {
    assert.equal(composeSnapshotKey(record(), POLICY, NO_HOLDER_FACTS).notAfterMs, NOW + 86_400_000);
    assert.equal(composeSnapshotKey(record(), { ...POLICY, notAfterMs: NOW + 50 }, NO_HOLDER_FACTS).notAfterMs, NOW + 50);
    assert.equal(composeSnapshotKey(record({ expiresAt: null }), POLICY, { suspended: null, accessEndsAtMs: NOW + 7 }).notAfterMs, NOW + 7);
    assert.equal(composeSnapshotKey(record({ expiresAt: null }), POLICY, NO_HOLDER_FACTS).notAfterMs, null);
  });

  it('puts foundation suspension before the workspace\'s, and marks keys awaiting pickup', () => {
    assert.equal(composeSnapshotKey(record(), { ...POLICY, suspended: 'no_role' }, { suspended: 'holder_inactive', accessEndsAtMs: null }).suspended, 'holder_inactive');
    assert.equal(composeSnapshotKey(record(), { ...POLICY, suspended: 'container_paused' }, NO_HOLDER_FACTS).suspended, 'container_paused');
    assert.equal(composeSnapshotKey(record({ secrets: [] }), POLICY, NO_HOLDER_FACTS).suspended, 'awaiting_pickup');
  });

  it('charges the key first and stacks its own rate limit before the workspace\'s', () => {
    const key = composeSnapshotKey(record(), POLICY, NO_HOLDER_FACTS);
    assert.deepEqual(key.rateLimits, [{ scope: { kind: 'key', id: KEY_ID }, perMinute: 60 }, POLICY.rateLimits[0]]);
    assert.deepEqual(limitScopeChain(key.limitSubject).map((scope) => scope.kind), ['key', 'member', 'user', 'workspace', 'org']);
    assert.deepEqual(limitScopeChain(key.limitSubject)[1], { kind: 'member', id: 'ws_default:usr_01J9ZX0000000000000000EEE1' }, 'the holder\'s spend in the key\'s workspace');
    assert.deepEqual(key.attribution, { userId: 'usr_01J9ZX0000000000000000EEE1', workspaceId: 'ws_default', principalKind: 'personal' });
  });

});
