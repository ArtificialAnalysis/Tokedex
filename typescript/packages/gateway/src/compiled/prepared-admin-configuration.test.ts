import assert from 'node:assert/strict';
import { test } from 'vitest';
import { initializeAdminState, prepareAdminAliasEdit, preparedAdminConfiguration, resolveAdminState } from './admin-lifecycle.js';
import { createAdminCustomModelManager } from './admin-custom-models.js';
import { defaultTestAuthority } from './installed-authority.fixtures.js';
import { nextStoreState } from '../config/store-state.js';

function fixture() {
  const source = defaultTestAuthority();
  let resolutions = 0;
  const installed = { ...source,
    resolve: (...args: Parameters<typeof source.resolve>) => { resolutions++; return source.resolve(...args); },
  };
  const before = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: '' } } }, installed);
  const groupId = source.initialAdminConfiguration.compiled.deploymentGroups.find((group) => group.discovery.listed)!.groupId;
  const candidate = prepareAdminAliasEdit(before, installed, { sourceEdits: { [groupId]: { listed: false } }, addresses: {} });
  const admitted = preparedAdminConfiguration(candidate, installed)!.authority;
  return { before, candidate, installed, admitted, resolutions: () => resolutions };
}

test('publication spreads reuse the exact installed admission, with no persisted proof field', () => {
  const f = fixture();
  const published = nextStoreState(f.before, f.candidate);
  const resolutions = f.resolutions();
  assert.equal(resolveAdminState(published, f.installed), f.admitted);
  assert.equal(f.resolutions(), resolutions + 1, 'the custom forwarding resolver still runs');
  assert.deepEqual(Object.keys(published).sort(), [...Object.keys(f.candidate), 'storeGeneration', 'storePublicationId'].sort());
  const copied = JSON.parse(JSON.stringify(published));
  assert.equal(preparedAdminConfiguration(copied, f.installed), undefined, 'deserialization carries no preparation capability');
  assert.deepEqual(resolveAdminState(copied, f.installed).input, f.admitted!.input);
  assert.equal(f.resolutions(), resolutions + 2, 'an unowned state still reaches the installed resolver');
  const unrelated = { ...published, get catalogueAuthoring(): never { throw new Error('resolver must read only its two authority inputs'); } };
  assert.equal(resolveAdminState(unrelated, f.installed), f.admitted);
});


test('a custom resolver rejects owned and copied candidates equally', () => {
  const f = fixture();
  const failure = new Error('custom resolver refuses unlisted sources');
  const custom = { ...f.installed, resolve: (state: typeof f.candidate) => {
    if (Object.values(state.adminConfiguration!.aliases.sourceEdits).some((edit) => edit.listed === false)) throw failure;
    return f.installed.resolve(state);
  } };
  for (const state of [structuredClone(f.candidate), f.candidate]) {
    assert.throws(() => resolveAdminState(state, custom), (error) => error === failure);
  }
});


test('custom model additions and removals carry their newly admitted reviewed publication', () => {
  const f = fixture();
  const manager = createAdminCustomModelManager(f.installed, {
    policy: { allowPrivateNetworkOrigins: false }, reservedCredentialNames: new Set(),
  });
  const before = f.resolutions();
  const added = manager.add(f.candidate, {
    publicModelId: 'synthetic-custom', baseUrl: 'https://synthetic.invalid', upstreamModelId: 'synthetic-upstream', protocol: 'openai.chat-completions', price: { free: true },
  });
  const addedPreparation = preparedAdminConfiguration(added, f.installed)!;
  assert.ok(addedPreparation);
  assert.equal(resolveAdminState(added, f.installed), addedPreparation.authority);
  assert.equal(f.resolutions(), before + 2, 'both current and candidate resolutions run');
  const removed = manager.remove(added, 'synthetic-custom');
  const removedPreparation = preparedAdminConfiguration(removed, f.installed)!;
  assert.ok(removedPreparation);
  assert.equal(resolveAdminState(removed, f.installed), removedPreparation.authority);
  assert.equal(f.resolutions(), before + 4, 'removal also resolves current and candidate state');
});

test('altered prepared inputs fail closed and readers cannot poison the private snapshot', () => {
  const f = fixture();
  const read = preparedAdminConfiguration(f.candidate, f.installed)!;
  Object.assign(read.adminConfiguration.publication, { bindingDigest: 'altered-copy' });
  Object.assign(read.compiledAuthoring, { schemaVersion: 'altered-copy' });
  assert.equal(resolveAdminState(f.candidate, f.installed), f.admitted);

  const authoring = structuredClone(f.candidate.compiledAuthoring!);
  Object.assign(authoring, { schemaVersion: 'altered-closure' });
  const changed = { ...f.candidate, compiledAuthoring: authoring };
  assert.equal(preparedAdminConfiguration(changed, f.installed), undefined);
  assert.throws(() => resolveAdminState(changed, f.installed), /schemaVersion/);

  Object.assign(f.candidate.adminConfiguration!.publication, { bindingDigest: 'altered-in-place' });
  assert.equal(preparedAdminConfiguration(f.candidate, f.installed), undefined);
  assert.throws(() => resolveAdminState(f.candidate, f.installed), /binding digest/);
});
