import { createFileDocumentPairStore } from '../config/file-document-pair.js';
import { createSplitConfigStore } from '../config/split-store.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { unchangedStoreStateGuard } from '../config/store.js';
import { nextStoreState, type StoreState } from '../config/store-state.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { testEnv } from '../test-env.fixtures.js';
import { initializeAdminState, prepareAdminUpdate, resolveAdminState } from './admin-lifecycle.js';
import { createAdminConfiguration } from './admin-configuration.js';
import { createAdminGroupManager } from './admin-groups.js';
import { defaultTestAuthority } from './installed-authority.fixtures.js';
import { compactAdminAuthority } from './admin-authoring.fixtures.js';

const env = testEnv();
const installed = compactAdminAuthority(['openai-fixture-openai-responses-namespace-chat', 'openai-fixture-openai-responses-namespace-responses']);

function uninitialized(authority = installed): StoreState {
  return {
    config: {

      server: { port: 4567, masterKeyVerifier: computeMasterKeyVerifier('synthetic-admin-master', env), observability: { enabled: false } },
      virtualKeys: [{ keyId: 'dormant-key', verifier: 'hmac1:v1:dormant', allowedModels: ['team-model'] }],
    },
     compiledAuthoring: authority.authoring,
  };
}

test('fresh initialization admits supplied authority and preserves gateway settings and credential custody', async () => {
  const authority = defaultTestAuthority();
  const before = uninitialized(authority);
  const custody = testCredentialCustody();
  const sealed = await custody.seal(before, 'OPENAI_API_KEY', 'synthetic-provider-value');
  const source: StoreState = { ...before, sealedKeys: { OPENAI_API_KEY: sealed.stored }, credentialVersions: { OPENAI_API_KEY: sealed.credentialVersion } };
  const fresh = initializeAdminState(source, authority);
  assert.equal(fresh.adminConfiguration?.schemaVersion, 'admin-configuration.v2');
  assert.doesNotThrow(() => resolveAdminState(fresh, authority));
  assert.deepEqual(fresh.config, source.config);
  assert.deepEqual(fresh.sealedKeys, source.sealedKeys);
  assert.deepEqual(fresh.credentialVersions, source.credentialVersions);
  assert.equal(source.adminConfiguration, undefined, 'preparation must not mutate old state');
  sealed.discard();
});

test('catalogue additions and withdrawals activate directly without rewriting scopes', () => {
  const disabled = createAdminConfiguration(installed.authoring, {
    sourceEdits: { 'openai-fixture-openai-responses-namespace-responses': { enabled: false } }, addresses: {},
  });
  const withdrawn = { authoring: disabled.compiledAuthoring, admit: installed.admit };
  const original = initializeAdminState(uninitialized(), withdrawn);
  const addition = prepareAdminUpdate(original, installed);
  assert.equal(addition.review.compatible, true);
  assert.deepEqual(addition.candidate.config.virtualKeys, original.config.virtualKeys);
  const removal = prepareAdminUpdate(addition.candidate, withdrawn);
  assert.equal(removal.review.compatible, false);
  assert.deepEqual(removal.candidate.config.virtualKeys, original.config.virtualKeys);
  assert.doesNotThrow(() => resolveAdminState(removal.candidate, withdrawn));
  assert.equal('acknowledgedTransition' in removal.candidate.adminConfiguration.publication, false);
});

test('file publications admit withdrawals and preserve generation guards through operator toggles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'admin-publication-'));
  try {
    const store = createSplitConfigStore(createFileDocumentPairStore(join(dir, 'config.json')), env, installed);
    await store.write(initializeAdminState(uninitialized(), installed));
    const a = (await store.read())!;
    const { adminConfiguration: _admin, ...downgraded } = a;
    await assert.rejects(store.write(nextStoreState(a, downgraded), { guard: unchangedStoreStateGuard(a) }), /refusing to remove admin configuration/);
    const disabled = createAdminConfiguration(installed.authoring, { sourceEdits: { 'openai-fixture-openai-responses-namespace-responses': { enabled: false } }, addresses: {} });
    const bInstalled = { authoring: disabled.compiledAuthoring, admit: installed.admit };
    const b = nextStoreState(a, prepareAdminUpdate(a, bInstalled).candidate);
    await store.write(b, { guard: unchangedStoreStateGuard(a) });
    const toggled = createAdminGroupManager(bInstalled).mutate(b, { kind: 'disable', groupId: 'openai-fixture-openai-responses-namespace-chat' });
    const latest = nextStoreState(b, toggled);
    await store.write(latest, { guard: unchangedStoreStateGuard(b) });
    assert.doesNotThrow(() => resolveAdminState(latest, bInstalled), 'replica can admit the latest publication without intermediate updates');
    await assert.rejects(store.write(nextStoreState(a, a), { guard: unchangedStoreStateGuard(a) }), /durable state changed/);
    assert.equal((await store.read())?.storePublicationId, latest.storePublicationId);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
