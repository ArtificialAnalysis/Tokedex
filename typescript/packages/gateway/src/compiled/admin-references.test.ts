import assert from 'node:assert/strict';
import { onTestFinished, test } from 'vitest';
import { isGatewayError } from '@tokedex/engine';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { sealArtifact, ModelGroupStrategyRegistrySnapshotSchema, TenantConfigurationSchema, type StrategyTree } from '@tokedex/provider-configuration';
import { validateModelMetadataArtifact } from '@tokedex/provider-configuration/model-metadata';
import { createCompiledGatewayApp } from './app.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { compactAdminAuthority } from './admin-authoring.fixtures.js';
import { builtInRouterTestAuthority, testAuthorityOver } from './installed-authority.fixtures.js';
import { createAdminConfiguration } from './admin-configuration.js';
import type { AdminIntent, AdminModelGroup } from './admin-intent.js';
import { resolveAdminReferences, disabledKeyScopes } from './admin-references.js';
import { disabledAdminEntries, initializeAdminState, prepareAdminUpdate, prepareAdminAliasEdit } from './admin-lifecycle.js';
import { createAdminAddressManager } from './admin-addresses.js';
import { createFileDocumentPairStore } from '../config/file-document-pair.js';
import { createSplitConfigStore } from '../config/split-store.js';
import { initialStoreState, type StoreState } from '../config/store-state.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testEnv } from '../test-env.fixtures.js';
import { runAdminCommand } from './admin-command.js';
import { catalogueUpgradeReport } from './catalogue-report.js';
import { mintVirtualKey } from '../auth/virtual-key-verifier.js';
import { startStandaloneServer } from '../runtime/standalone.js';
import { workspacesComposition } from '../access/access.fixtures.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { createInMemoryAuditJournal } from '@tokedex/ports';
import type { InstalledCompiledGatewayAuthority } from './installed-authority.js';
import type { AdminInstalledAuthority } from './admin-lifecycle.js';
import type { Backends } from '../runtime/backends.js';

const RESPONSES = 'openai.responses';
const NAMESPACE_RESPONSES = 'openai-fixture-openai-responses-namespace-responses';
const NATIVE_RESPONSES = 'openai-fixture-openai-responses-native-responses';
const installed = compactAdminAuthority([NAMESPACE_RESPONSES, NATIVE_RESPONSES, 'openai-fixture-openai-chat-none-tools-chat'], ['aa-openai-fast']);
const ordered: AdminModelGroup = { strategy: { reviewed: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } },
  members: [{ sourceGroupIds: { [RESPONSES]: NAMESPACE_RESPONSES } }, { sourceGroupIds: { [RESPONSES]: NATIVE_RESPONSES } }], maxRequestNativeAttempts: 2,
  fallbackEligibleFailureClasses: ['rate-limited'], enabled: true, listed: true };
const tenant = TenantConfigurationSchema.parse(installed.authoring.tenantConfiguration);
function nextAuthority() {
  const { revision: _revision, contentDigest: _digest, modelGroups: _modelGroups, ...body } = tenant;
  return testAuthorityOver({ ...installed.authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', {
    ...body, deploymentGroups: body.deploymentGroups.filter((group) => group.groupId !== NAMESPACE_RESPONSES),
  } as never) });
}
const intent: AdminIntent = { sourceEdits: { [NAMESPACE_RESPONSES]: { listed: false } },
  modelGroupEdits: { [tenant.modelGroups![0]!.modelGroupId]: { listed: false } }, modelGroups: { chain: ordered },
  addresses: { [RESPONSES]: {
    'fixture/fixture-openai-responses-native': { replaces: NATIVE_RESPONSES, target: { sourceGroupId: NAMESPACE_RESPONSES } },
    'team-chain': { replaces: null, target: { modelGroupId: 'chain' } },
  } } };

test('stale source and reviewed ModelGroup edits can be removed only after their catalogue targets leave', () => {
  const state = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', testEnv()) } } }, installed, intent);
  const reviewedId = tenant.modelGroups![0]!.modelGroupId;
  const before = createAdminAddressManager(installed);
  assert.throws(() => before.removeStaleSourceEdit(state, NAMESPACE_RESPONSES), /still exists; edit its toggles/);
  assert.throws(() => before.removeStaleReviewedModelGroupEdit(state, reviewedId), /still exists; edit its toggles/);
  const next = nextAuthority();
  const active = prepareAdminUpdate(state, next).candidate;
  const manager = createAdminAddressManager(next);
  const withoutSource = manager.removeStaleSourceEdit(active, NAMESPACE_RESPONSES);
  assert.ok(!disabledAdminEntries(withoutSource, next).some((entry) => entry.kind === 'source-edit'));
  assert.ok(disabledAdminEntries(withoutSource, next).some((entry) => entry.kind === 'model-group-edit'));
  assert.deepEqual(withoutSource.adminConfiguration!.aliases.modelGroups, intent.modelGroups);
  assert.deepEqual(withoutSource.adminConfiguration!.aliases.addresses, intent.addresses);
  assert.throws(() => manager.removeStaleSourceEdit(withoutSource, NAMESPACE_RESPONSES), /no saved source edit/);
  const withoutBoth = manager.removeStaleReviewedModelGroupEdit(withoutSource, reviewedId);
  assert.ok(!disabledAdminEntries(withoutBoth, next).some((entry) => entry.kind === 'model-group-edit'));
  assert.deepEqual(withoutBoth.adminConfiguration!.aliases.modelGroups, intent.modelGroups);
  assert.deepEqual(withoutBoth.adminConfiguration!.aliases.addresses, intent.addresses);
  assert.throws(() => manager.removeStaleReviewedModelGroupEdit(withoutBoth, reviewedId), /no saved reviewed ModelGroup edit/);
});

test('catalogue removal disables and reports a member and its dependants, while the same operator toggle is refused', () => {
  const { revision: _revision, contentDigest: _digest, modelGroups: _modelGroups, ...body } = tenant;
  const initial = testAuthorityOver({ ...installed.authoring,
    tenantConfiguration: sealArtifact('tenant-configuration.v1', body as never) });
  const aliases: AdminIntent = { sourceEdits: {}, modelGroups: { chain: ordered }, addresses: {
    [RESPONSES]: { 'team-chain': { replaces: null, target: { modelGroupId: 'chain' } } },
  } };
  const state = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', testEnv()) } } }, initial, aliases);
  assert.throws(() => createAdminAddressManager(initial).editSource(state, NAMESPACE_RESPONSES, { enabled: false }), /cannot be disabled while ModelGroup "chain" uses it/);
  const next = nextAuthority();
  const update = prepareAdminUpdate(state, next);
  assert.equal(update.changed, true);
  assert.deepEqual(update.candidate.adminConfiguration.aliases, aliases);
  assert.deepEqual(new Set(disabledAdminEntries(update.candidate, next).map((entry) => entry.kind)),
    new Set(['model-group-member', 'model-group', 'address']));
  assert.equal(createAdminAddressManager(next).view(update.candidate).modelGroups.find((group) => group.modelGroupId === 'chain')?.enabled, false);
});


test('a saved router still reserves its picker ID after a catalogue upgrade removes a member', async () => {
  const slug = 'reserved-picker';
  const model = `openai/${slug}`;
  const { revision: _revision, contentDigest: _digest, modelGroups: _groups, ...body } = tenant;
  const groups = body.deploymentGroups.map((group) => group.groupId === NATIVE_RESPONSES ? { ...group, publicModelId: model } : group);
  const over = (deploymentGroups: typeof groups) => testAuthorityOver({ ...installed.authoring,
    tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...body, deploymentGroups }) });
  const initial = over(groups);
  const next = over(groups.filter((group) => group.groupId !== NAMESPACE_RESPONSES));
  const env = testEnv();
  const config = { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('master', env) } };
  const aliases: AdminIntent = { sourceEdits: {}, modelGroups: { chain: ordered },
    addresses: { [RESPONSES]: { [slug]: { replaces: null, target: { modelGroupId: 'chain' } } } } };
  const before = initializeAdminState({ config }, initial, aliases);
  const state = prepareAdminUpdate(before, next).candidate;
  assert.ok(disabledAdminEntries(state, next).some((entry) => entry.kind === 'address'));
  const deps = (saved: StoreState) => createCompiledGatewayDepsFromStore({ state: saved, baseEnv: env, authority: next.resolve(saved) });
  const token = mintVirtualKey(0, env);
  const { app, runtime } = createCompiledGatewayApp({ ...deps(state), auth: { ...config, virtualKeys: [{ ...token.entry, allowedModels: [slug] }] } });
  const post = () => app.request('/v1/responses', { method: 'POST', headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: slug, input: 'hi' }) });
  // The key names the unavailable router. Falling through to the qualified model would instead be forbidden.
  const reserved = await post();
  assert.equal(reserved.status, 404, await reserved.text());
  runtime.replace(deps(initializeAdminState({ config }, next)));
  const unreserved = await post();
  assert.equal(unreserved.status, 403, await unreserved.text());
});

test('a missing strategy disables ModelGroups and addresses without treating ranking variants as dependencies', () => {
  const next = nextAuthority();
  const registry = ModelGroupStrategyRegistrySnapshotSchema.parse(next.authoring.modelGroupStrategyRegistry);
  const { revision: _revision, contentDigest: _digest, ...registryBody } = registry;
  const metadata = validateModelMetadataArtifact(next.authoring.modelMetadata);
  const nativeMember = { sourceGroupIds: { [RESPONSES]: NATIVE_RESPONSES }, rankingVariantId: 'retired-variant' };
  const groups = { strategy: { ...ordered, members: [{ sourceGroupIds: { [RESPONSES]: NATIVE_RESPONSES } }] },
    ranking: { ...ordered, members: [nativeMember] } };
  const source = { ...next.authoring, modelGroupStrategyRegistry: sealArtifact('model-group-strategy-registry-snapshot.v1', {
    ...registryBody, strategies: registryBody.strategies.filter((strategy) => strategy.id !== ('reviewed' in ordered.strategy ? ordered.strategy.reviewed.modelGroupStrategyId : '')),
  } as never), modelMetadata: metadata };
  const checked = resolveAdminReferences(source, { sourceEdits: {}, modelGroups: groups,
    addresses: { [RESPONSES]: { 'strategy-chain': { replaces: null, target: { modelGroupId: 'strategy' } }, 'rank-chain': { replaces: null, target: { modelGroupId: 'ranking' } } } } });
  assert.equal(checked.disabled.filter((entry) => entry.kind === 'model-group-strategy').length, 2);
  assert.equal(checked.disabled.length, 6, 'only lost strategies, their ModelGroups and addresses are disabled');
  assert.equal(checked.disabled.filter((entry) => entry.kind === 'model-group').length, 2);
  assert.equal(checked.disabled.filter((entry) => entry.kind === 'address').length, 2);
  assert.doesNotThrow(() => createAdminConfiguration(source, { sourceEdits: {}, addresses: {}, modelGroups: groups }));
});


test('CLI activation and status report disabled entries without writing operator records, and repairs restore routing', async () => {
  const dir = await mkdtemp('/tmp/catalogue-disabled-');
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const env = testEnv();
  const pair = createFileDocumentPairStore(`${dir}/config.json`);
  const store = createSplitConfigStore(pair, env, installed);
  const state = initialStoreState(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } },
    credentialVersions: { RETAINED_CREDENTIAL: 9 } }, installed, intent));
  await store.createIfAbsent(state);
  const bytes = await readFile(pair.location, 'utf8');
  const next = nextAuthority();
  const upgraded = createSplitConfigStore(pair, env, next);
  const backends = { configStore: upgraded, journalDir: `${dir}/events` } as unknown as Backends;
  const preview = JSON.parse(await runAdminCommand(['preview'], backends, env, next));
  assert.ok(!preview.disabled.some((entry: { kind: string }) => entry.kind === 'key-scope'), 'a store holds no virtual key to scope');
  assert.equal(preview.requiresAcknowledgment, undefined);
  const result = JSON.parse(await runAdminCommand(['apply', '--acknowledge', preview.reviewDigest], backends, env, next));
  assert.deepEqual(result.disabled, preview.disabled);
  assert.equal(await readFile(pair.location, 'utf8'), bytes);
  const after = (await upgraded.read())!;
  const status = JSON.parse(await runAdminCommand(['status'], backends, env, next));
  assert.deepEqual(status.disabled, result.disabled);
  const manager = createAdminAddressManager(next);
  assert.equal(manager.view(after).modelGroups.find((group) => group.modelGroupId === 'chain')?.enabled, false);
  assert.equal(manager.view(after).problems.length, result.disabled.length);
  const fixed = manager.putModelGroup(after, 'chain', { ...ordered, maxRequestNativeAttempts: 1, members: [{ sourceGroupIds: { [RESPONSES]: NATIVE_RESPONSES } }] });
  assert.equal(manager.view(fixed).modelGroups.find((group) => group.modelGroupId === 'chain')?.enabled, true);
  assert.ok(!disabledAdminEntries(fixed, next).some((entry) => entry.kind === 'model-group'));
  const keys = [{ keyId: '0'.repeat(26), allowedModels: ['team-chain', 'fixture/fixture-openai-chat-none-tools', 'retired-model'] }];
  assert.deepEqual(disabledKeyScopes(keys, ['fixture/fixture-openai-chat-none-tools']).map((entry) => entry.reference), ['team-chain', 'retired-model']);
});

function disabledMemberAuthority() {
  const disabled = createAdminConfiguration(installed.authoring, { sourceEdits: { [NAMESPACE_RESPONSES]: { enabled: false } }, addresses: {} });
  return testAuthorityOver(disabled.compiledAuthoring);
}

test('an explicitly enabled default-disabled Group can become an operator ModelGroup member', () => {
  const current = disabledMemberAuthority();
  const state = initializeAdminState({ config: { server: { port: 0,
    masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', testEnv()) } } }, current);
  const manager = createAdminAddressManager(current);
  const enabled = manager.editSource(state, NAMESPACE_RESPONSES, { enabled: true });
  const grouped = manager.putModelGroup(enabled, 'chain', ordered);
  const addressed = manager.editAddresses(grouped, [{ clientDialectId: RESPONSES, address: 'team-chain',
    entry: { replaces: null, target: { modelGroupId: 'chain' } },
  }]);
  assert.deepEqual(disabledAdminEntries(addressed, current), []);
  const compiled = createAdminConfiguration(current.authoring, addressed.adminConfiguration!.aliases).compiled;
  assert.ok(compiled.modelGroups!.some((group) => group.publicModelId === 'team-chain' && group.enabled));
  assert.equal(addressed.adminConfiguration!.aliases.sourceEdits[NAMESPACE_RESPONSES]!.enabled, true);
  assert.throws(() => manager.editSource(addressed, NAMESPACE_RESPONSES, { enabled: false }), (error: unknown) =>
    isGatewayError(error) && error.kind === 'BadRequest' && error.message.includes(NAMESPACE_RESPONSES) && error.message.includes('chain'));
});

test('catalogue default disable retains an operator ModelGroup with a saved enable override on reopen', async () => {
  const dir = await mkdtemp('/tmp/catalogue-enabled-member-');
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const env = testEnv();
  const aliases: AdminIntent = { sourceEdits: { [NAMESPACE_RESPONSES]: { enabled: true } }, modelGroups: { chain: ordered }, addresses: {
    [RESPONSES]: { 'team-chain': { replaces: null, target: { modelGroupId: 'chain' } } },
  } };
  const state = initialStoreState(initializeAdminState({ config: { server: { port: 0,
    masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } } }, installed, aliases));
  const pair = createFileDocumentPairStore(dir + '/config.json');
  const store = createSplitConfigStore(pair, env, installed);
  await store.createIfAbsent(state);
  const operator = await readFile(pair.location, 'utf8');
  const current = disabledMemberAuthority();
  const update = prepareAdminUpdate((await store.read())!, current);
  assert.deepEqual(update.review.disabled, []);
  const replacement = await store.prepareCatalogueReplacement([], current.authoring);
  await store.write(replacement.candidate);
  const reopened = (await createSplitConfigStore(pair, env, current).read())!;
  assert.deepEqual(reopened.adminConfiguration!.aliases, aliases);
  assert.deepEqual(disabledAdminEntries(reopened, current), []);
  assert.equal(createAdminAddressManager(current).view(reopened).modelGroups.find((group) => group.modelGroupId === 'chain')!.enabled, true);
  const compiled = createAdminConfiguration(current.authoring, reopened.adminConfiguration!.aliases).compiled;
  assert.ok(compiled.modelGroups!.some((group) => group.publicModelId === 'team-chain' && group.enabled));
  assert.equal(await readFile(pair.location, 'utf8'), operator, 'catalogue activation keeps the saved enable and ModelGroup intent untouched');
});

test('an operator ModelGroup named constructor uses only own entries when a dependency disappears', () => {
  const aliases: AdminIntent = { sourceEdits: {}, modelGroups: { constructor: ordered }, addresses: {
    [RESPONSES]: { 'team-constructor': { replaces: null, target: { modelGroupId: 'constructor' } } },
  } };
  const original = JSON.stringify(aliases);
  const current = resolveAdminReferences(installed.authoring, aliases);
  assert.deepEqual(current.disabled, []);
  assert.ok(Object.hasOwn(current.intent.modelGroups!, 'constructor'));
  assert.deepEqual(current.intent.modelGroups!.constructor, ordered);
  const stale = resolveAdminReferences(nextAuthority().authoring, aliases);
  assert.ok(stale.disabled.some((entry) => entry.kind === 'model-group' && entry.id === 'constructor'));
  assert.ok(stale.disabled.some((entry) => entry.kind === 'address' && entry.reference === 'constructor'));
  assert.equal(Object.hasOwn(stale.intent.modelGroups!, 'constructor'), false);
  assert.deepEqual(stale.intent.addresses[RESPONSES]!['team-constructor'], { replaces: null, target: null });
  assert.equal(JSON.stringify(aliases), original, 'deriving availability never mutates the saved constructor declaration');
});


test('catalogue activation disables an operator strategy after its metric disappears, preserves intent and refuses new broken edits', () => {
  const { revision: _revision, contentDigest: _digest, modelGroups: _groups, ...body } = tenant;
  const initial = { ...installed, authoring: { ...installed.authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', body) } };
  const tree: StrategyTree = { language: 'strategy-tree.v1', strategy: { pipeline: [{ sort: [{ intelligence: 'desc' }] }] },
    facts: { intelligence: { metric: 'aa-intelligence-index.v5' } }, maximumNativeAttempts: 1, fallbackEligibleFailureClasses: [] };
  const aliases: AdminIntent = { sourceEdits: {}, modelGroupStrategies: { selected: tree, spare: tree },
    modelGroups: { chain: { ...ordered, strategy: { operator: 'selected' }, maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: [], members: [{ sourceGroupIds: { [RESPONSES]: NATIVE_RESPONSES }, rankingVariantId: 'medium' }] } },
    addresses: { [RESPONSES]: { 'team-chain': { replaces: null, target: { modelGroupId: 'chain' } } } } };
  const state = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', testEnv()) } } }, initial, aliases);
  const { modelMetadata: _metadata, ...withoutMetadata } = initial.authoring;
  const next = { ...initial, authoring: withoutMetadata };
  const original = JSON.stringify(aliases);
  const resolved = resolveAdminReferences(next.authoring, aliases);
  assert.deepEqual(resolved.intent.modelGroupStrategies, {});
  assert.deepEqual(resolved.intent.modelGroups, {});
  assert.equal(resolved.intent.addresses[RESPONSES]!['team-chain']!.target, null);
  for (const id of ['selected', 'spare']) {
    assert.ok(resolved.disabled.some((entry) => entry.kind === 'operator-strategy' && entry.id === id && entry.reference === 'aa-intelligence-index.v5'));
  }
  for (const kind of ['model-group-strategy', 'model-group', 'address']) assert.ok(resolved.disabled.some((entry) => entry.kind === kind), kind);
  const update = prepareAdminUpdate(state, next);
  assert.deepEqual(update.candidate.adminConfiguration.aliases, aliases);
  assert.equal(JSON.stringify(aliases), original);
  assert.ok(!createAdminConfiguration(next.authoring, aliases).compiled.modelGroups?.some((entry) => entry.publicModelId === 'team-chain'));
  assert.ok(createAdminConfiguration(next.authoring, aliases).compiled.deploymentGroups.some((entry) => entry.publicModelId === 'fixture/fixture-openai-chat-none-tools'));
  assert.throws(() => prepareAdminAliasEdit(update.candidate, next, { ...aliases, modelGroupStrategies: { ...aliases.modelGroupStrategies, 'new-definition': tree } }), /unknown-metric/);
});

test('operator read paths count a key scoped to a resolved installed router as served', async () => {
  const real = builtInRouterTestAuthority();
  const plan = real.authority.composition.admittedPlan!;
  const router = plan.installedRouters.find((entry) => entry.unavailableReason === undefined
    && plan.modelGroups.some((row) => row.modelGroupId === entry.modelGroupId && row.enabled));
  assert.ok(router, 'the installed plan resolves an enabled router');
  assert.ok(!(TenantConfigurationSchema.parse(real.authoring.tenantConfiguration).modelGroups ?? []).some((row) => row.publicModelId === router.publicModelId), 'the router is not an inline row');
  const routerRow = plan.modelGroups.find((row) => row.modelGroupId === router.modelGroupId)!;
  const env = testEnv();
  const key = { ...mintVirtualKey(undefined, env).entry, allowedModels: [router.publicModelId, 'synthetic/unserved-model'] };
  const stateWith = (aliases?: AdminIntent) => initialStoreState(initializeAdminState({ config: { server: { port: 0,
    masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) }, virtualKeys: [key] } }, real, aliases));
  const state = stateWith();
  const scopes = (entries: readonly { readonly kind: string; readonly reference?: string }[]) =>
    entries.filter((entry) => entry.kind === 'key-scope').map((entry) => entry.reference);
  // The CLI's read seam: a store that returns the key-bearing state.
  const cliStatus = async (saved: StoreState) => JSON.parse(await runAdminCommand(['status'],
    { configStore: { location: '/synthetic/config.json', catalogueLocation: '/synthetic/catalogue.json', read: async () => saved } } as unknown as Backends, env, real));
  // /control/status through the real standalone wiring over a split store.
  const controlStatus = async (saved: StoreState, authority: AdminInstalledAuthority = real) => {
    const dir = await mkdtemp('/tmp/catalogue-router-status-');
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const store = createSplitConfigStore(createFileDocumentPairStore(dir + '/config.json'), env, authority);
    await store.createIfAbsent(saved);
    const server = await startStandaloneServer({ store, compiled: authority as InstalledCompiledGatewayAuthority, baseEnv: { ...env, TOKEDEX_OBSERVABILITY: '0' },
      custody: testCredentialCustody(), userManagement: workspacesComposition(), dataPlane: { warn: () => {} }, manualPolls: true,
      backends: { contract: { configShared: true, configPollIntervalMs: 2_000, continuationTtlMs: 60_000 }, auditJournal: createInMemoryAuditJournal(), journalDir: dir + '/events' } as unknown as Backends });
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/control/status`, { headers: { Authorization: 'Bearer synthetic-master' } });
      assert.equal(response.status, 200);
      return (await response.json() as { modelGroups: { modelGroupId: string; publicModelId: string }[] }).modelGroups;
    } finally { await server.close(); }
  };

  assert.deepEqual(scopes(disabledAdminEntries(state, real)), ['synthetic/unserved-model']);
  const view = createAdminAddressManager(real).view(state);
  assert.ok(!view.problems.some((problem) => problem.includes(router.publicModelId)));
  assert.ok(view.problems.some((problem) => problem.includes('synthetic/unserved-model')));
  const report = catalogueUpgradeReport(real.authoring, real.authoring, state, { id: 'synthetic-report', backup: '/synthetic/backup', timestamp: '2026-01-01T00:00:00.000Z', modelsAdded: [], modelsRemoved: [] }, real);
  assert.deepEqual(report.disabled.filter((entry) => entry.kind === 'key-scope').map((entry) => entry.id), [key.keyId]);
  assert.ok(report.disabled.every((entry) => !entry.reason.includes(router.publicModelId)));
  assert.deepEqual(scopes((await cliStatus(state)).disabled), ['synthetic/unserved-model']);
  const served = await controlStatus(state);
  assert.ok(served.some((row) => row.modelGroupId === router.modelGroupId && row.publicModelId === router.publicModelId));
  assert.equal(new Set(served.map((row) => row.modelGroupId)).size, served.length, 'one row per ModelGroup ID');

  // Releasing a member's ordinary address keeps it as the router's member-only Group, not unaddressed.
  const member = routerRow.models[0]!.deploymentGroups[0]!;
  const source = view.sources.find((entry) => entry.groupId === member.groupId)!;
  const released = stateWith({ sourceEdits: {}, addresses: { [member.clientDialectId]: { [source.publicModelId]: { target: null, replaces: member.groupId } } } });
  const reach = createAdminAddressManager(real).view(released).serving;
  assert.ok(!reach.unaddressed.includes(member.groupId));
  const kept = reach.memberOnly.find((entry) => entry.groupId === member.groupId);
  assert.ok(kept?.usedBy.some((referrer) => referrer.includes(router.modelGroupId)), JSON.stringify(kept));

  // Control: with every member Group disabled the router is unavailable, so its scope is disabled
  // while /control/status still lists the installed definition.
  const memberIds = [...new Set(routerRow.models.flatMap((entry) => entry.deploymentGroups.map(({ groupId }) => groupId)))];
  const unavailable = stateWith({ sourceEdits: Object.fromEntries(memberIds.map((id) => [id, { enabled: false }])), addresses: {} });
  assert.ok(real.resolve(unavailable).composition.admittedPlan!.installedRouters.find((entry) => entry.modelGroupId === router.modelGroupId)!.unavailableReason);
  assert.deepEqual(scopes((await cliStatus(unavailable)).disabled), [router.publicModelId, 'synthetic/unserved-model']);
  assert.ok((await controlStatus(unavailable)).some((row) => row.modelGroupId === router.modelGroupId && row.publicModelId === router.publicModelId));

  // Without installed routers, /control/status lists the inline rows.
  const inline = await controlStatus(initialStoreState(initializeAdminState({ config: { server: { port: 0,
    masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } } }, installed)), installed);
  assert.ok(inline.length > 0);
  assert.deepEqual(inline, (tenant.modelGroups ?? []).map(({ modelGroupId, publicModelId }) => ({ modelGroupId, publicModelId })));
});
