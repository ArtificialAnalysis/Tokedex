import assert from 'node:assert/strict';
import { sealArtifact } from '@tokedex/provider-configuration';
import { test, vi } from 'vitest';
import { deriveAdmittedAdminConfiguration, initializeAdminState, prepareAdminAliasEdit, preparedAdminConfiguration, resolveAdminState, verifyAdminState } from './admin-lifecycle.js';
import { authoringDigest, createAdminConfiguration, publicationBindingDigest, publicationsVerifiedInFull, verifyAdminPublication } from './admin-configuration.js';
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
  return { before, candidate, installed, admitted, groupId, resolutions: () => resolutions };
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
  assert.deepEqual(resolveAdminState(copied, f.installed).input, f.admitted.input);
  assert.equal(f.resolutions(), resolutions + 2, 'an unowned state still reaches the installed resolver');
  const unrelated = { ...published, get catalogueAuthoring(): never { throw new Error('resolver must read only its two authority inputs'); } };
  assert.equal(resolveAdminState(unrelated, f.installed), f.admitted);
});


test('a publication this process derived or verified is verified again only when its content differs', () => {
  const f = fixture();
  const verified = publicationsVerifiedInFull();
  // The store write, activation and the next edit each check the state an edit verified and the one it derived.
  for (const state of [f.before, f.candidate, structuredClone(f.candidate)]) verifyAdminState(state, f.installed);
  assert.equal(publicationsVerifiedInFull(), verified);
  const altered = structuredClone(f.candidate);
  (altered.adminConfiguration!.aliases.sourceEdits as Record<string, unknown>)[f.groupId] = { listed: true };
  assert.throws(() => verifyAdminState(altered, f.installed), /publication binding digest does not match saved intent/);
  assert.equal(publicationsVerifiedInFull(), verified + 1);
  // The objects it verified, changed in place afterwards, are verified in full too; the closure it derived cannot be changed.
  const groupOf = (state: typeof f.candidate) => (state.compiledAuthoring as unknown as { tenantConfiguration: { deploymentGroups: { enabled: boolean }[] } }).tenantConfiguration.deploymentGroups[0]!;
  assert.throws(() => { groupOf(f.candidate).enabled = !groupOf(f.candidate).enabled; }, TypeError);
  const owned = { ...f.candidate, compiledAuthoring: structuredClone(f.candidate.compiledAuthoring!) };
  verifyAdminState(owned, f.installed);
  assert.equal(publicationsVerifiedInFull(), verified + 1);
  groupOf(owned).enabled = !groupOf(owned).enabled;
  assert.throws(() => verifyAdminState(owned, f.installed));
  (f.candidate.adminConfiguration!.aliases.sourceEdits as Record<string, unknown>)[f.groupId] = { listed: true };
  assert.throws(() => verifyAdminState(f.candidate, f.installed), /publication binding digest does not match saved intent/);
  assert.equal(publicationsVerifiedInFull(), verified + 3);
});

test('a kept publication is no answer for a copy whose shape full verification refuses', () => {
  const f = fixture();
  verifyAdminState(f.candidate, f.installed);
  const hidden = structuredClone(f.candidate);
  Object.defineProperty(hidden.compiledAuthoring, 'hidden', { value: 1, enumerable: false });
  const accessor = structuredClone(f.candidate);
  const catalogue = accessor.compiledAuthoring!.catalogue;
  Object.defineProperty(accessor.compiledAuthoring, 'catalogue', { get: () => catalogue, enumerable: true });
  for (const state of [hidden, accessor]) assert.throws(() => verifyAdminState(state, f.installed), /Canonical JSON rejects/);
});

test('a cold check proves the text it keeps, not a later read of the caller\'s values', () => {
  const f = fixture();
  const admin = f.candidate.adminConfiguration!;
  const tampered = structuredClone(admin.aliases);
  (tampered.sourceEdits as Record<string, unknown>)[f.groupId] = { listed: true };
  // Canonical JSON reads the tampered intent; every later read sees the honest one.
  let reads = 0;
  const shifting = new Proxy(admin, {
    getOwnPropertyDescriptor: (target, key) => key === 'aliases' ? { value: tampered, writable: true, enumerable: true, configurable: true } : Reflect.getOwnPropertyDescriptor(target, key),
    get: (target, key, receiver) => key === 'aliases' && reads++ === 0 ? tampered : Reflect.get(target, key, receiver),
  });
  const verify = (candidate: typeof admin) => verifyAdminPublication(candidate, f.candidate.compiledAuthoring, f.installed.authoring, f.installed.memberRoots);
  assert.throws(() => verify(shifting), /publication binding digest does not match saved intent/);
  assert.throws(() => verify({ ...admin, aliases: tampered }), /publication binding digest does not match saved intent/);
});

test('a cold check proves the closure text it keeps, not a later read of the caller\'s closure', () => {
  const f = fixture();
  const admin = f.candidate.adminConfiguration!;
  const saved = f.candidate.compiledAuthoring!;
  // A closure whose tenant section no longer matches its seal, under a publication resealed over it.
  const tampered = structuredClone(saved);
  const group = (tampered as unknown as { tenantConfiguration: { deploymentGroups: { enabled: boolean }[] } }).tenantConfiguration.deploymentGroups[0]!;
  group.enabled = !group.enabled;
  const { bindingDigest: _binding, ...digests } = admin.publication;
  const outputDigest = authoringDigest(tampered);
  const forged = { ...admin, publication: { ...digests, outputDigest, bindingDigest: publicationBindingDigest({ ...digests, outputDigest, aliases: admin.aliases }) } };
  // Canonical JSON reads the tampered section; every later read sees the honest one.
  let reads = 0;
  const shifting = new Proxy(structuredClone(saved), {
    getOwnPropertyDescriptor: (target, key) => key === 'tenantConfiguration' ? { value: tampered.tenantConfiguration, writable: true, enumerable: true, configurable: true } : Reflect.getOwnPropertyDescriptor(target, key),
    get: (target, key, receiver) => key === 'tenantConfiguration' && reads++ === 0 ? tampered.tenantConfiguration : Reflect.get(target, key, receiver),
  });
  assert.throws(() => verifyAdminPublication(forged, shifting));
  assert.throws(() => verifyAdminPublication(forged, tampered));
});

/** createAdminConfiguration from a fresh module, which keeps no baseline yet. */
async function freshCreate() {
  vi.resetModules();
  return (await import('./admin-configuration.js')).createAdminConfiguration;
}

test('the first publication a process creates refuses a baseline or custom models that verification refuses', async () => {
  const baseline = structuredClone(defaultTestAuthority().authoring);
  const hidden = structuredClone(baseline);
  Object.defineProperty(hidden, 'hidden', { value: 1, enumerable: false });
  const accessor = structuredClone(baseline);
  Object.defineProperty(accessor, 'catalogue', { get: () => baseline.catalogue, enumerable: true });
  for (const odd of [hidden, accessor]) assert.throws((await freshCreate()).bind(undefined, odd), /Canonical JSON rejects/);
  const create = await freshCreate();
  assert.throws(() => create(baseline, undefined, [Object.defineProperty({}, 'hidden', { value: 1, enumerable: false })]), /Canonical JSON rejects/);
});

test('a created publication is derived from private copies of its inputs, its baseline deep-frozen and shared across edits', async () => {
  const create = await freshCreate();
  const baseline = structuredClone(defaultTestAuthority().authoring);
  const customModels = [{ note: 'kept as written' }];
  const first = create(baseline, undefined, customModels);
  const second = create(structuredClone(baseline));
  assert.notEqual(first.compiledAuthoring.catalogue, baseline.catalogue, 'nothing is shared with the caller\'s baseline');
  assert.equal(first.compiledAuthoring.catalogue, second.compiledAuthoring.catalogue, 'closures over one baseline share its unchanged sections');
  const nested = Object.values(first.compiledAuthoring.catalogue as object).find((value) => typeof value === 'object' && value !== null) as Record<string, unknown>;
  assert.throws(() => { nested['changed'] = true; }, TypeError, 'a shared section cannot be changed');
  customModels[0]!.note = 'changed afterwards';
  assert.deepEqual(first.adminConfiguration.customModels, [{ note: 'kept as written' }]);
});

test('a cold check against a baseline proves the baseline text it keeps', async () => {
  const { authoring } = defaultTestAuthority();
  // Another honestly sealed baseline: one Group's listing flipped.
  const tenant = authoring.tenantConfiguration as { revision: unknown; contentDigest: string; deploymentGroups: { discovery: { listed: boolean } }[] };
  const { revision: _revision, contentDigest: _digest, ...body } = tenant;
  const deploymentGroups = body.deploymentGroups.map((group, index) => index === 0 ? { ...group, discovery: { ...group.discovery, listed: !group.discovery.listed } } : group);
  const other = { ...authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...body, deploymentGroups } as never) };
  const { adminConfiguration, compiledAuthoring } = createAdminConfiguration(other);
  // Canonical JSON reads the other baseline's tenant section; every later read sees the original one.
  let reads = 0;
  const shifting = new Proxy(structuredClone(authoring), {
    getOwnPropertyDescriptor: (target, key) => key === 'tenantConfiguration' ? { value: other.tenantConfiguration, writable: true, enumerable: true, configurable: true } : Reflect.getOwnPropertyDescriptor(target, key),
    get: (target, key, receiver) => key === 'tenantConfiguration' && reads++ === 0 ? other.tenantConfiguration : Reflect.get(target, key, receiver),
  });
  // A fresh module keeps no publication, so the check runs cold.
  vi.resetModules();
  const cold = (await import('./admin-configuration.js')).verifyAdminPublication;
  cold(structuredClone(adminConfiguration), structuredClone(compiledAuthoring), shifting);
  assert.throws(() => cold(structuredClone(adminConfiguration), structuredClone(compiledAuthoring), authoring), /installed catalogue does not match publication baseline/);
});

test('a publication checked against member roots is verified again once they change in place', () => {
  const { authoring } = defaultTestAuthority();
  const digestOf = (artifact: unknown) => (artifact as { contentDigest: string }).contentDigest;
  const roots = { catalogueDigest: digestOf(authoring.catalogue), tenantDigest: digestOf(authoring.tenantConfiguration), members: [] as string[], copies: new Set<string>() };
  const { adminConfiguration, compiledAuthoring } = createAdminConfiguration(authoring, undefined, [], roots);
  const verified = publicationsVerifiedInFull();
  verifyAdminPublication(adminConfiguration, compiledAuthoring, authoring, roots);
  assert.equal(publicationsVerifiedInFull(), verified);
  roots.members.push('another-member');
  verifyAdminPublication(adminConfiguration, compiledAuthoring, authoring, roots);
  assert.equal(publicationsVerifiedInFull(), verified + 1);
});

test('a copy of a replica\'s derivation carries what was admitted, whatever happens to the derivation afterwards', () => {
  const f = fixture();
  const derived = deriveAdmittedAdminConfiguration(f.installed, f.installed.authoring, f.candidate.adminConfiguration!.aliases, []);
  const admitted = structuredClone(derived.generated);
  const group = (derived.generated.compiledAuthoring as unknown as { tenantConfiguration: { deploymentGroups: { enabled: boolean }[] } }).tenantConfiguration.deploymentGroups[0]!;
  assert.throws(() => { group.enabled = !group.enabled; }, TypeError);
  Object.assign(derived.generated.adminConfiguration.publication, { bindingDigest: 'altered-derivation' });
  const copied = derived.copy();
  assert.deepEqual(copied, { adminConfiguration: admitted.adminConfiguration, compiledAuthoring: admitted.compiledAuthoring });
  assert.equal(copied.compiledAuthoring, derived.generated.compiledAuthoring, 'an immutable closure is shared, not cloned');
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
  assert.throws(() => Object.assign(read.compiledAuthoring, { schemaVersion: 'altered-copy' }), TypeError);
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
