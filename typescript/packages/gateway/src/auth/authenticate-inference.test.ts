// `authenticate` with user management on: `/v1` takes inference keys only,
// from the access snapshot, with one HMAC for a known key, one against the
// master key for a bearer spelled like no access token, and none for anything
// else. The gateway's wiring is tested in `access/inference-data-plane`; this is
// the decision itself, over hand-built snapshots.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { GatewayError } from '@tokedex/engine';
import type { GatewayConfig } from '../config/types.js';
import { EMPTY_LIMITS } from '../limits/snapshot.js';
import { POISON_VERIFIER_ROOT_DIR } from '../test-env.fixtures.js';
import { mintAccessToken, mintAccessTokenFor } from './access-token.js';
import {
  INFERENCE_KEY_DENIAL_MESSAGES,
  InferenceKeyDeniedError,
  type AccessAuthResult,
  type AccessSnapshot,
  type InferenceAuthContext,
  type SnapshotKey,
  type SnapshotSecret,
} from './access-types.js';
import { MASTER_KEY_ON_V1_REFUSAL, authenticate } from './authenticate.js';
import { computeMasterKeyVerifier } from './master-key.js';
import { VERIFIER_ROOT_DIR_ENV, VERIFIER_ROOT_ENV } from './verifier-root.js';
import { computeVerifier } from './credential-verifier.js';
import { mintVirtualKey } from './virtual-key-verifier.js';

const ENV = { [VERIFIER_ROOT_ENV]: 'd'.repeat(64) };
// No root and an uncreatable root directory: any HMAC under this env throws a
// custody error, so a plain 401 under it proves no HMAC was attempted.
const NO_ROOT_ENV = { [VERIFIER_ROOT_DIR_ENV]: POISON_VERIFIER_ROOT_DIR };
const NOW = 1_900_000_000_000;
const MASTER = 'inference-master';

const CONFIG: GatewayConfig = {
  server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) },
};

function secret(token: string, generation = 0, notAfterMs: number | null = null): SnapshotSecret {
  return { generation, verifier: computeVerifier(token, ENV), notAfterMs };
}

function snapshotKey(keyId: string, secrets: readonly SnapshotSecret[], overrides: Partial<SnapshotKey> = {}): SnapshotKey {
  return {
    keyId,
    type: 'inference',
    status: 'active',
    expiresAtMs: null,
    notAfterMs: null,
    suspended: null,
    secrets,
    modelLayers: [['fast']],
    deniedModels: [],
    deniedProviders: [],
    rateLimits: [{ scope: { kind: 'key', id: keyId }, perMinute: 60 }],
    limitSubject: { keyId, userId: 'usr_01J9ZX0000000000000000EEE2' },
    attribution: { userId: 'usr_01J9ZX0000000000000000EEE2', workspaceId: null, principalKind: 'personal' },
    owner: { kind: 'personal', userId: 'usr_01J9ZX0000000000000000EEE2', workspaceId: null },
    grants: null,
    ...overrides,
  };
}

function contextOf(keys: readonly SnapshotKey[], nowMs = NOW): { readonly access: InferenceAuthContext; readonly uses: [string, number, number][] } {
  const uses: [string, number, number][] = [];
  const snapshot: AccessSnapshot = { storeId: 'store', revision: 1, keys: new Map(keys.map((key) => [key.keyId, key])), workspaces: null, limits: EMPTY_LIMITS };
  return { access: { authority: { current: () => snapshot, usage: { record: (keyId, generation, at) => uses.push([keyId, generation, at]) } }, now: () => nowMs }, uses };
}

function generationOf(result: AccessAuthResult): number | undefined {
  return result.kind === 'inference' ? result.generation : undefined;
}

/** The one 401 every pre-HMAC failure answers, whatever the credential. */
function assertInvalidKey(run: () => unknown): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof GatewayError, `expected the invalid-key 401, got ${String(error)}`);
    assert.deepEqual([error.kind, error.status, error.code, error.message], ['Unauthorized', 401, 'Unauthorized', 'invalid API key']);
    return true;
  });
}

describe('authenticate with user management on', () => {
  const active = mintAccessToken('ik', 0);
  const management = mintAccessToken('mk', 0);



  it('accepts either live generation during a rotation\'s grace, and the old one not after it', () => {
    const rotated = mintRotated(active.keyId);
    const key = snapshotKey(active.keyId, [secret(rotated, 1), secret(active.token, 0, NOW + 1)]);
    const during = contextOf([key]);
    assert.equal(generationOf(authenticate(`Bearer ${rotated}`, CONFIG, ENV, during.access)), 1);
    assert.equal(generationOf(authenticate(`Bearer ${active.token}`, CONFIG, ENV, during.access)), 0);
    assert.deepEqual(during.uses.map(([, generation]) => generation), [1, 0], 'each generation\'s use is noted apart');
    const after = contextOf([key], NOW + 1);
    assertInvalidKey(() => authenticate(`Bearer ${active.token}`, CONFIG, ENV, after.access));
    assert.equal(generationOf(authenticate(`Bearer ${rotated}`, CONFIG, ENV, after.access)), 1);
    assert.deepEqual(after.uses.map(([, generation]) => generation), [1], 'a refused secret notes nothing');
  });

  for (const [code, overrides] of [
    ['key_expired', { expiresAtMs: NOW, notAfterMs: NOW }],
    ['key_disabled', { status: 'disabled' }],
    ['key_suspended', { suspended: 'no_role' }],
  ] as const) {
    it(`answers a verified ${code.slice(4)} key with the 403 ${code}, naming nobody`, () => {
      const { access, uses } = contextOf([snapshotKey(active.keyId, [secret(active.token)], overrides)]);
      assert.throws(
        () => authenticate(`Bearer ${active.token}`, CONFIG, ENV, access),
        (error: unknown) => error instanceof InferenceKeyDeniedError && error.code === code && error.message === INFERENCE_KEY_DENIAL_MESSAGES[code] && !/usr_/.test(error.message),
      );
      assert.deepEqual(uses, [], 'a refused key\'s use is not noted');
    });
  }

  it('answers a wrong secret for a refused key with the 401, not its state', () => {
    const { access } = contextOf([snapshotKey(active.keyId, [secret(active.token)], { status: 'disabled', suspended: 'no_role' })]);
    assertInvalidKey(() => authenticate(`Bearer ${mintRotated(active.keyId)}`, CONFIG, ENV, access));
  });

  it('answers every credential that is not a known inference key\'s with the one 401', () => {
    const managementKey = snapshotKey(management.keyId, [secret(management.token)], { type: 'management', grants: [] });
    const { access } = contextOf([snapshotKey(active.keyId, [secret(active.token)]), managementKey]);
    const badChecksum = `${active.token.slice(0, -1)}${active.token.endsWith('0') ? '1' : '0'}`;
    for (const credential of [
      `${MASTER}-not`,
      management.token,
      mintAccessToken('ik', 0).token, // unknown id
      badChecksum,
      mintRotated(active.keyId), // known id, wrong secret
      mintAccessTokenFor('ik', management.keyId).token, // a management key's id under the inference prefix
      mintAccessToken('ss', 0).token,
      mintVirtualKey(0, ENV).token, // a legacy key the snapshot does not hold
      'not-a-key',
    ]) {
      assertInvalidKey(() => authenticate(`Bearer ${credential}`, CONFIG, ENV, access));
    }
  });

  it('tells the master key\'s holder what to send instead, and nobody else anything', () => {
    const { access } = contextOf([snapshotKey(active.keyId, [secret(active.token)])]);
    assert.throws(() => authenticate(`Bearer ${MASTER}`, CONFIG, ENV, access), (error: unknown) => {
      assert.ok(error instanceof GatewayError);
      assert.deepEqual([error.kind, error.status, error.message], ['Unauthorized', 401, MASTER_KEY_ON_V1_REFUSAL]);
      return true;
    });
    // Only the master key itself: a near miss is the one 401.
    for (const credential of [`${MASTER}-not`, MASTER.slice(0, -1), 'not-a-key']) assertInvalidKey(() => authenticate(`Bearer ${credential}`, CONFIG, ENV, access));
    // A bearer with no access-token prefix is the one kind checked against the master key, at one HMAC.
    assert.throws(() => authenticate(`Bearer ${MASTER}`, CONFIG, NO_ROOT_ENV, access), (error: unknown) => !(error instanceof GatewayError && error.kind === 'Unauthorized'));
    // Without user management the master key is served, as ever.
    assert.deepEqual(authenticate(`Bearer ${MASTER}`, CONFIG, ENV), { kind: 'master' });
  });

  it('spends no HMAC on a management key, a session secret or an unknown id', () => {
    const managementKey = snapshotKey(management.keyId, [secret(management.token)], { type: 'management', grants: [] });
    const { access } = contextOf([snapshotKey(active.keyId, [secret(active.token)]), managementKey]);
    for (const credential of [
      mintAccessToken('ss', 0).token,
      management.token,
      mintAccessTokenFor('ik', management.keyId).token,
      mintAccessToken('ik', 0).token,
      `${active.token.slice(0, -1)}_`,
      mintVirtualKey(0, ENV).token,
    ]) {
      assertInvalidKey(() => authenticate(`Bearer ${credential}`, CONFIG, NO_ROOT_ENV, access));
    }
    // A known key does reach the verifier: the same env now fails on custody.
    assert.throws(() => authenticate(`Bearer ${active.token}`, CONFIG, NO_ROOT_ENV, access), (error: unknown) => !(error instanceof GatewayError && error.kind === 'Unauthorized'));
  });

  it('refuses a legacy tokedex_vk_ key as an invalid key, from config or a snapshot entry under its id', () => {
    const legacy = mintVirtualKey(0, ENV);
    const { access, uses } = contextOf([snapshotKey(legacy.entry.keyId, [secret(legacy.token)])]);
    assertInvalidKey(() => authenticate(`Bearer ${legacy.token}`, { ...CONFIG, virtualKeys: [legacy.entry] }, ENV, access));
    assert.deepEqual(uses, []);
  });


  it('keeps the header errors and, with no context, the whole path without user management', () => {
    const { access } = contextOf([]);
    assert.throws(() => authenticate(undefined, CONFIG, ENV, access), /missing Authorization header/);
    assert.throws(() => authenticate('Basic abc', CONFIG, ENV, access), /Authorization header must be of the form "Bearer <key>"/);
    assert.deepEqual(authenticate(`Bearer ${MASTER}`, CONFIG, ENV), { kind: 'master' });
    assert.deepEqual(authenticate(`Bearer ${MASTER}`, CONFIG, ENV, undefined), { kind: 'master' });
    assertInvalidKey(() => authenticate(`Bearer ${active.token}`, CONFIG, ENV, undefined));
  });
});

/** Another secret for an existing inference key id, as a rotation mints one. */
function mintRotated(keyId: string): string {
  return mintAccessTokenFor('ik', keyId).token;
}
