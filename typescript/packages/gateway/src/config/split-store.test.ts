import { changedEndpointAuthoring } from '../compiled/endpoint-authority.fixtures.js';
import assert from 'node:assert/strict';
import { onTestFinished, test, vi } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { RoutingStrategyRegistrySnapshotSchema, sealArtifact, TenantConfigurationSchema } from '@tokedex/provider-configuration';
import type { ConfigDocumentPairStore } from '@tokedex/ports';
import { createFileDocumentPairStore } from './file-document-pair.js';
import { createSplitConfigStore, detachedRouterPlanDigest } from './split-store.js';
import { initialStoreState, nextStoreState, storeRevisionIdentity, type StoreState } from './store-state.js';
import { unchangedStoreStateGuard, StoreGenerationConflictError } from './store.js';
import { initializeAdminState, prepareAdminAliasEdit } from '../compiled/admin-lifecycle.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testEnv } from '../test-env.fixtures.js';
import { compileStoredAuthoring } from '../compiled/authoring.js';
import { authoringDigest, createAdminConfiguration } from '../compiled/admin-configuration.js';
import { builtInRouterTestAuthority, reviewedSourceGroup, reviewedSourceGroupPair, defaultTestAuthority, testAuthorityOver } from '../compiled/installed-authority.fixtures.js';
import { runAdminCommand } from '../compiled/admin-command.js';
import type { Backends } from '../runtime/backends.js';
import { createCatalogueRecoveryApp, readCatalogueAtBoot } from '../runtime/catalogue-recovery.js';
import { fixture } from './split-store.fixtures.js';



test('a replica resolves each copy of a publication it reads to the one admission its read derived', async (t) => {
  const f = await fixture(t);
  const before = (await f.store.read())!;
  const groupId = f.installed.initialAdminConfiguration.compiled.deploymentGroups[0]!.groupId;
  await f.store.write(nextStoreState(before, prepareAdminAliasEdit(before, f.installed, { sourceEdits: { [groupId]: { listed: false } }, addresses: {} })));
  // Another replica over the same documents adopts the change.
  const replica = createSplitConfigStore(f.raw, f.env, f.installed);
  const [first, second] = [(await replica.read())!, (await replica.read())!];
  assert.notEqual(first.adminConfiguration, second.adminConfiguration);
  assert.equal(f.installed.resolve(first), f.installed.resolve(second), 'neither copy is compiled and admitted again');
});

test('a start decodes the stored catalogue once, and every state shares its immutable documents', async (t) => {
  const f = await fixture(t);
  const stored = (await f.raw.read()).catalogue!;
  onTestFinished(() => { vi.restoreAllMocks(); });
  const parse = vi.spyOn(JSON, 'parse');
  const restarted = createSplitConfigStore(f.raw, f.env, f.installed);
  const started = (await restarted.readAtStartup())!;
  const read = (await restarted.read())!;
  assert.equal(parse.mock.calls.filter(([text]) => text === stored).length, 1);
  for (const key of ['catalogueAuthoring', 'compiledAuthoring'] as const) {
    assert.equal(read[key], started[key], `${key} is shared, not cloned`);
    assert.throws(() => Object.assign(started[key]!, { schemaVersion: 'altered' }), TypeError);
  }
  assert.deepEqual(read, started);
  assert.notEqual(read.adminConfiguration, started.adminConfiguration, 'each reader owns the rest of its state');
});

test('operator key rotation preserves catalogue bytes and compiled revision', async (t) => {
  const f = await fixture(t);
  const before = (await f.store.read())!;
  const catalogue = await readFile(f.cataloguePath, 'utf8');
  const revision = compileStoredAuthoring(before.compiledAuthoring).revision;
  const candidate = nextStoreState(before, { ...before, config: { ...before.config, server: { ...before.config.server, masterKeyVerifier: computeMasterKeyVerifier('synthetic-rotated', f.env) } } });
  await f.store.write(candidate, { guard: unchangedStoreStateGuard(before) });
  assert.equal(await readFile(f.cataloguePath, 'utf8'), catalogue);
  const after = (await f.store.read())!;
  assert.equal(compileStoredAuthoring(after.compiledAuthoring).revision, revision);
  assert.equal(after.storePublicationId, candidate.storePublicationId);
});

test('catalogue replacement cannot revert a concurrent operator edit', async (t) => {
  const f = await fixture(t);
  const first = await f.store.prepareCatalogueReplacement([]);
  const other = createSplitConfigStore(f.raw, f.env, f.installed);
  const before = (await other.read())!;
  await other.write(nextStoreState(before, { ...before, config: { ...before.config, upstreamErrorMessages: false } }));
  const operator = await readFile(f.path, 'utf8');
  const catalogue = await readFile(f.cataloguePath, 'utf8');
  await assert.rejects(f.store.write(first.candidate, { guard: unchangedStoreStateGuard(first.beforeState) }), StoreGenerationConflictError);
  assert.equal(await readFile(f.path, 'utf8'), operator);
  assert.equal(await readFile(f.cataloguePath, 'utf8'), catalogue);
});

test('a crash at the replacement that publishes an approving operator save leaves a readable pair, and the retry publishes once', async (t) => {
  const installed = builtInRouterTestAuthority();
  const f = await fixture(t, installed);
  const before = (await f.store.read())!;
  const plan = (state: StoreState) => installed.resolve(state).composition.admittedPlan!;
  const member = installed.memberRoots!.members.find((id) => id.endsWith('-messages'))!;
  const edit = prepareAdminAliasEdit(before, installed, { sourceEdits: { [member]: { enabled: false } }, addresses: {} });
  const approvedDetachedPlan = detachedRouterPlanDigest(plan(edit).detachedRouterReview!);
  assert.notEqual(approvedDetachedPlan, detachedRouterPlanDigest(plan(before).detachedRouterReview!));
  const pair = await f.raw.read();

  // Count each durable replacement and crash at the one onto the operator document.
  const rename = fs.renameSync;
  const replaced: string[] = [];
  let crash = true;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    const target = String(to);
    if (target === f.path || target === f.cataloguePath) {
      replaced.push(target);
      if (crash && target === f.path) throw new Error('synthetic crash at the operator replacement');
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { fs.renameSync = rename; syncBuiltinESMExports(); });

  await assert.rejects(f.store.write(nextStoreState(before, edit), { approvedDetachedPlan }), /synthetic crash/);
  // A restarted gateway reads the pair it finds: the earlier settings and their plan.
  for (const read of [() => createSplitConfigStore(f.raw, f.env, installed).readAtStartup(), () => createSplitConfigStore(f.raw, f.env, installed).read()]) {
    const state = (await read())!;
    assert.deepEqual(state.adminConfiguration!.aliases.sourceEdits, {});
    assert.equal(storeRevisionIdentity(state), storeRevisionIdentity(before));
  }
  assert.deepEqual(await f.raw.read(), pair);

  crash = false;
  replaced.length = 0;
  const restarted = createSplitConfigStore(f.raw, f.env, installed);
  const current = (await restarted.read())!;
  await restarted.write(nextStoreState(current, edit), { approvedDetachedPlan });
  assert.deepEqual(replaced, [f.path], 'the approving save is one durable replacement');
  const saved = (await createSplitConfigStore(f.raw, f.env, installed).readAtStartup())!;
  assert.deepEqual(saved.adminConfiguration!.aliases.sourceEdits, { [member]: { enabled: false } });
  assert.equal(detachedRouterPlanDigest(plan(saved).detachedRouterReview!), approvedDetachedPlan);
});


for (const kind of ['unparseable', 'digest', 'seal'] as const) {
  test(`${kind} catalogue rebuilds at boot, preserves its exact backup and operator bytes, and warns once`, async (t) => {
    const f = await fixture(t);
    const current = (await f.store.read())!;
    await f.store.write(nextStoreState(current, { ...current, sealedKeys: {} }));
    const operator = await readFile(f.path, 'utf8');
    const bad = JSON.parse(await readFile(f.cataloguePath, 'utf8'));
    if (kind === 'digest') bad.digest = `sha256:${'0'.repeat(64)}`;
    if (kind === 'seal') {
      bad.authoring.adapterRegistry.manifests[0].operations[0].degradationRules[0].when.semanticFeatureId = 'operational.retired-feature';
      bad.digest = authoringDigest(bad.authoring);
    }
    const raw = kind === 'unparseable' ? '{ truncated catalogue\n' : `${JSON.stringify(bad, null, 3)}\n`;
    await writeFile(f.cataloguePath, raw);
    const hash = createHash('sha256').update(raw).digest('hex');
    const backup = `${f.cataloguePath}.unreadable-${hash.slice(0, 16)}`;
    const warnings: string[] = [];
    const { startStandaloneServer } = await import('../runtime/standalone.js');
    const { workspacesComposition } = await import('../access/access.fixtures.js');
    const { testCredentialCustody } = await import('../control-plane/credential-custody.fixtures.js');
    const { createInMemoryAuditJournal } = await import('@tokedex/ports');
    const boot = () => startStandaloneServer({ store: createSplitConfigStore(f.raw, f.env, f.installed, (message) => warnings.push(message)), compiled: f.installed,
      baseEnv: { ...f.env, TOKEDEX_OBSERVABILITY: '0' }, custody: testCredentialCustody(), userManagement: workspacesComposition(),
      dataPlane: { warn: (message) => warnings.push(message) }, manualPolls: true,
      backends: { contract: { configShared: true, configPollIntervalMs: 2_000, continuationTtlMs: 60_000 },
        auditJournal: createInMemoryAuditJournal(), journalDir: '/synthetic/events' } as unknown as Backends,
    });
    const first = await boot();
    await first.close();
    assert.equal(await readFile(f.path, 'utf8'), operator);
    assert.equal(await readFile(backup, 'utf8'), raw);
    assert.equal((await stat(backup)).mode & 0o777, 0o600);
    const recovery = (await f.store.read())!.catalogueRecovery!;
    assert.deepEqual(Object.keys(recovery).sort(), ['backup', 'hash', 'reason', 'timestamp']);
    assert.equal(recovery.hash, hash);
    assert.equal(recovery.backup, backup);
    const { runAdminCommand } = await import('../compiled/admin-command.js');
    const status = JSON.parse(await runAdminCommand(['status'], { configStore: f.store } as unknown as Backends, f.env, f.installed));
    assert.deepEqual(status.recovery, recovery);
    assert.equal(recovery.reason, kind === 'digest' || kind === 'seal' ? 'seal mismatch' : 'unparseable');
    assert.deepEqual(warnings.filter((warning) => warning.startsWith('{') && JSON.parse(warning).event === 'catalogue_rebuilt').map((warning) => JSON.parse(warning)),
      [{ event: 'catalogue_rebuilt', ...recovery }]);
    assert.equal(JSON.parse(operator).catalogueRecovery, undefined);
    const second = await boot();
    await second.close();
    assert.equal(warnings.filter((warning) => warning.startsWith('{') && JSON.parse(warning).event === 'catalogue_rebuilt').length, 1);
    const before = await stat(backup);
    await writeFile(f.cataloguePath, raw);
    await f.store.readAtStartup();
    assert.equal((await stat(backup)).mtimeMs, before.mtimeMs, 'identical backup is not rewritten');
    await writeFile(backup, 'different bytes');
    await writeFile(f.cataloguePath, raw);
    await assert.rejects(f.store.readAtStartup(), /backup collision/);
    assert.equal(await readFile(f.cataloguePath, 'utf8'), raw);
    assert.equal(await readFile(f.path, 'utf8'), operator);
  });
}

test('catalogue-only publications and operator publications advance one opaque pair identity', async (t) => {
  const f = await fixture(t);
  const initial = (await f.store.read())!;
  const baseline = structuredClone(f.installed.authoring);
  const { revision: _revision, contentDigest: _digest, ...tenant } = baseline.tenantConfiguration as Record<string, unknown>;
  const source = { ...baseline, tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, revisionInputs: { authorityRevision: 'synthetic-new-catalogue' } } as never) };
  const replacement = await f.store.prepareCatalogueReplacement([], source);
  await f.store.write(replacement.candidate);
  const latest = (await f.store.read())!;
  assert.equal(latest.storeGeneration, initial.storeGeneration! + 1);
  assert.equal(latest.storePublicationId, replacement.candidate.storePublicationId);
  assert.notEqual(compileStoredAuthoring(initial.compiledAuthoring).revision, compileStoredAuthoring(latest.compiledAuthoring).revision);
  const before = await readFile(f.cataloguePath, 'utf8');
  const changed = nextStoreState(latest, { ...latest, credentialVersions: { RETAINED_CREDENTIAL: 10 } });
  await f.store.write(changed);
  assert.equal(await readFile(f.cataloguePath, 'utf8'), before);
  await assert.rejects(f.store.write(nextStoreState((await f.store.read())!, { ...changed, credentialVersions: { RETAINED_CREDENTIAL: 9 } })), /regress/);
});

test('a withdrawal activates at startup without writing the operator document', async (t) => {
  const f = await fixture(t);
  const current = (await f.store.read())!;
  await f.store.write(nextStoreState(current, { ...current, sealedKeys: {} }));
  const { createAdminConfiguration } = await import('../compiled/admin-configuration.js');
  const { startStandaloneServer } = await import('../runtime/standalone.js');
  const { workspacesComposition } = await import('../access/access.fixtures.js');
  const { testCredentialCustody } = await import('../control-plane/credential-custody.fixtures.js');
  const { createInMemoryAuditJournal } = await import('@tokedex/ports');
  const pending = createAdminConfiguration(f.installed.authoring, { sourceEdits: { [reviewedSourceGroup(f.installed, 'openai.responses').groupId]: { enabled: false } }, addresses: {} });
  const installed = { ...f.installed, authoring: pending.compiledAuthoring, cataloguePredecessors: {
    target: authoringDigest(pending.compiledAuthoring), predecessors: [{ digest: authoringDigest(f.installed.authoring) }],
  } };
  const store = createSplitConfigStore(f.raw, f.env, installed);
  const operator = await readFile(f.path, 'utf8');
  const catalogue = await readFile(f.cataloguePath, 'utf8');
  assert.equal((await store.prepareCatalogueReplacement([])).review.disabled.length, 0);
  const warnings: string[] = [];
  const server = await startStandaloneServer({ store, compiled: installed, baseEnv: { ...f.env, TOKEDEX_OBSERVABILITY: '0' },
    custody: testCredentialCustody(), userManagement: workspacesComposition(), dataPlane: { warn: (message) => warnings.push(message) }, manualPolls: true,
    backends: { contract: { configShared: true, configPollIntervalMs: 2_000, continuationTtlMs: 60_000 }, auditJournal: createInMemoryAuditJournal(), journalDir: '/synthetic/events' } as unknown as Backends,
  });
  try {
    assert.equal(await readFile(f.path, 'utf8'), operator);
    assert.notEqual(await readFile(f.cataloguePath, 'utf8'), catalogue);
    const report = (await store.read())!.catalogueReports![0]!;
    assert.equal(report.acknowledgedAt, null);
    assert.equal(await readFile(report.backup, 'utf8'), catalogue);
    assert.equal((await stat(report.backup)).mode & 0o777, 0o600);
  } finally { await server.close(); }
});




test('an older binary refuses a sealed newer catalogue on polling and startup without replacing it', async (t) => {
  const f = await fixture(t);
  const operator = await readFile(f.path, 'utf8');
  const catalogue = JSON.parse(await readFile(f.cataloguePath, 'utf8'));
  const { revision: _revision, contentDigest: _digest, ...registry } = catalogue.authoring.adapterRegistry;
  catalogue.authoring.adapterRegistry = sealArtifact('adapter-registry-snapshot.v1', {
    ...registry, revisionInputs: { authorityRevision: 'synthetic-newer-binary' },
  });
  catalogue.digest = authoringDigest(catalogue.authoring);
  assert.equal(catalogue.authoring.catalogue.revision, (f.installed.authoring.catalogue as { revision: string }).revision, 'only the adapter registry changed');
  const revisions = { stored: authoringDigest(catalogue.authoring), installed: authoringDigest(f.installed.authoring) };
  assert.notEqual(revisions.stored, revisions.installed);
  const bytes = JSON.stringify(catalogue);
  await writeFile(f.cataloguePath, bytes);
  const older = createSplitConfigStore(f.raw, f.env, f.installed);
  const outOfSync = outOfSyncMessage(f.cataloguePath, bytes, revisions);
  await assert.rejects(older.read(), outOfSync);
  await assert.rejects(older.readAtStartup(), outOfSync);
  assert.ok(await older.revision());
  assert.equal(await readFile(f.cataloguePath, 'utf8'), bytes);
  assert.equal(await readFile(f.path, 'utf8'), operator);
  const hash = createHash('sha256').update(bytes).digest('hex');
  await assert.rejects(stat(`${f.cataloguePath}.unreadable-${hash.slice(0, 16)}`), { code: 'ENOENT' });
});



test('the creating instance remembers its pair for the first write without another read', async (t) => {
  const f = await fixture(t);
  await f.store.write(nextStoreState(f.state, { ...f.state, config: { ...f.state.config, upstreamErrorMessages: false } }));
  assert.equal((await f.store.read())!.config.upstreamErrorMessages, false);
});


test('the control router refreshes and retries a stale split-store writer', async (t) => {
  const f = await fixture(t);
  const a = createSplitConfigStore(f.raw, f.env, f.installed);
  const b = createSplitConfigStore(f.raw, f.env, f.installed);
  const old = (await a.read())!;
  const current = (await b.read())!;
  await b.write(nextStoreState(current, { ...current, config: { ...current.config, upstreamErrorMessages: false } }));
  const { createTestCompiledController } = await import('../control-plane/controller-hosts.fixtures.js');
  const { createControlPlaneApp } = await import('../control-plane/router.js');
  const { testCredentialCustody } = await import('../control-plane/credential-custody.fixtures.js');
  const controller = createTestCompiledController(old, { baseEnv: f.env, installed: f.installed });
  let refreshes = 0;
  const app = createControlPlaneApp({ controller, env: f.env, masterKeyVerifier: old.config.server.masterKeyVerifier,
    custody: testCredentialCustody(), persist: (state, options) => a.write(state, options),
    refresh: async () => { refreshes += 1; controller.apply((await a.read())!); },
  });
  const response = await app.request('/keys/ADDED_CREDENTIAL', { method: 'PUT',
    headers: { authorization: 'Bearer synthetic-master', 'content-type': 'application/json' },
    body: JSON.stringify({ value: 'synthetic-credential' }),
  });
  assert.equal(response.status, 200, await response.text());
  assert.equal(refreshes, 1);
  const saved = (await b.read())!;
  assert.equal(saved.config.upstreamErrorMessages, false);
  assert.ok(saved.sealedKeys?.ADDED_CREDENTIAL);
});




test('a combined store without a catalogue fails the operator schema and leaves both documents untouched', async () => {
  const dir = await mkdtemp('/tmp/catalogue-combined-refusal-');
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const raw = createFileDocumentPairStore(join(dir, 'config.json'));
  const original = JSON.stringify({ config: { server: { port: 0 } }, keys: {}, compiledAuthoring: { obsolete: true } });
  await writeFile(raw.location, original);
  const store = createSplitConfigStore({ ...raw, transaction: async () => { throw new Error('plain read acquired the publication lock'); } }, testEnv(), defaultTestAuthority());
  await assert.rejects(store.read(), /operator configuration must use gateway-operator-config\.v1/);
  assert.deepEqual(await raw.read(), { operator: original });
});

test('catalogue preview reports added, removed and changed public models without key material', async (t) => {
  const f = await fixture(t);
  const { runAdminCommand } = await import('../compiled/admin-command.js');
  const tenant = TenantConfigurationSchema.parse(f.installed.authoring.tenantConfiguration);
  const { revision: _revision, contentDigest: _digest, modelGroups: _groups, ...body } = tenant;
  const [removed, changed] = reviewedSourceGroupPair(f.installed, 'openai.responses');
  const source = { ...f.installed.authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', {
    ...body, deploymentGroups: [removed, { ...changed, enabled: false }],
  } as never) };
  const before = (await f.store.read())!;
  const sourceAuthority = { ...f.installed, authoring: source };
  const baseline = createSplitConfigStore(createFileDocumentPairStore(join(f.path, '..', 'preview.json')), f.env, sourceAuthority);
  await baseline.createIfAbsent(initialStoreState(initializeAdminState(before, sourceAuthority)));
  const next = { ...source, tenantConfiguration: sealArtifact('tenant-configuration.v1', {
    ...body, deploymentGroups: [changed, { ...removed, groupId: 'preview-added-responses', publicModelId: 'preview-added' }],
  } as never) };
  const raw = createFileDocumentPairStore(baseline.location);
  const upgraded = testAuthorityOver(next);
  const store = createSplitConfigStore(raw, f.env, upgraded);
  const bytes = await raw.read();
  const prepared = await store.prepareCatalogueReplacement([]);
  assert.deepEqual(prepared.review.added?.map((entry) => entry.publicModelId), ['preview-added']);
  assert.deepEqual(prepared.review.removed?.map((entry) => entry.publicModelId), [removed.publicModelId]);
  assert.deepEqual(prepared.review.changed?.map((entry) => entry.after.publicModelId), [changed.publicModelId]);
  const backends = { configStore: store } as unknown as Backends;
  const output = await runAdminCommand(['preview'], backends, f.env, upgraded);
  const review = JSON.parse(output);
  for (const field of ['added', 'removed', 'changed', 'addressKeys']) assert.deepEqual(review[field], prepared.review[field as keyof typeof prepared.review]);
  for (const secret of [before.config.server.masterKeyVerifier, before.sealedKeys!.RETAINED_CREDENTIAL!.ciphertext]) assert.equal(output.includes(secret), false);
  assert.deepEqual(await raw.read(), bytes, 'preview never publishes or repairs documents');
});

test('a supported predecessor with retired strategy fields requires exact approval when its detailed diff is unavailable', async (t) => {
  const f = await fixture(t);
  const previous = JSON.parse(await readFile(f.cataloguePath, 'utf8'));
  const { revision: _revision, contentDigest: _digest, ...registry } = RoutingStrategyRegistrySnapshotSchema.parse(f.installed.authoring.routingStrategyRegistry);
  const [strategy, ...rest] = registry.strategies;
  assert.ok(strategy);
  previous.authoring.routingStrategyRegistry = sealArtifact('routing-strategy-registry-snapshot.v1', {
    ...registry,
    strategies: [{ ...strategy, cooldown: {
      shared: { minConsumers: 2, windowMs: 100, cooldownMs: 100, signalThreshold: 2 },
      threshold: 2, windowMs: 100, cooldownMs: 100,
    } }, ...rest],
  });
  previous.digest = authoringDigest(previous.authoring);
  await writeFile(f.cataloguePath, JSON.stringify(previous));
  const original = await f.raw.read();
  const installed = {
    ...f.installed,
    detachedRouters: [{ modelGroupId: 'synthetic-detached', publicModelId: 'synthetic/detached' }],
    cataloguePredecessors: {
      target: authoringDigest(f.installed.authoring),
      predecessors: [{ digest: previous.digest as string }],
    },
  };
  const store = createSplitConfigStore(f.raw, f.env, installed);
  const backends = { configStore: store, journalDir: join(f.path, '..', 'events') } as unknown as Backends;
  const command = (...args: string[]) => runAdminCommand(args, backends, f.env, f.installed);
  await assert.rejects(f.store.prepareCatalogueReplacement([]), /catalogue rebuild --acknowledge/);
  const preview = JSON.parse(await command('preview'));
  assert.equal(await readCatalogueAtBoot(store, async (_port, error) => {
    assert.match(error.message, /recognized predecessor.*needs review/u);
    assert.match(error.message, /cannot compare the stored catalogue/u);
    assert.doesNotMatch(error.message, /unsupported|not a supported automatic predecessor/u);
    assert.equal(error.recovery, 'approval-required');
    assert.ok(error.pending);
    const { reviewDigest } = error.pending;
    assert.match(reviewDigest, /^sha256:[0-9a-f]{64}$/u);
    assert.equal(reviewDigest, preview.reviewDigest);
    const ready = await createCatalogueRecoveryApp(error.recovery, error.pending).request('/readyz');
    assert.equal(ready.status, 503);
    const body = await ready.json();
    const { message } = body as { message: string };
    assert.deepEqual(body, { status: 'unavailable', unavailable: ['catalogue_recovery_required'], message });
    assert.match(message, /recognized predecessor.*needs review.*catalogue status --json.*catalogue preview.*catalogue apply --acknowledge <reviewDigest>/u);
    assert.match(message, /To decline the change, run the earlier release instead/u);
    assert.doesNotMatch(message, /catalogue rebuild/u);
    assert.ok(message.includes(`Review digest: ${reviewDigest}.`));
    assert.doesNotMatch(message.replaceAll(reviewDigest, ''), /unrecognized|sha256:|[0-9a-f]{64}/iu);
    for (const value of [f.path, f.cataloguePath, f.state.config.server.masterKeyVerifier, f.state.sealedKeys!.RETAINED_CREDENTIAL!.ciphertext]) {
      assert.ok(!message.includes(value));
    }
  }), null);
  const status = JSON.parse(await command('status'));
  assert.equal(status.recoveryRequired, true);
  assert.match(status.message, /catalogue apply --acknowledge sha256:[0-9a-f]{64}$/mu);
  assert.equal(preview.unknownSemanticChange, true);
  for (const field of ['added', 'removed', 'changed', 'addressKeys']) assert.equal(preview[field], null);
  assert.equal(preview.previousCatalogueRevision, createHash('sha256').update(original.catalogue!).digest('hex'));
  assert.equal(preview.candidateDigest, installed.cataloguePredecessors.target);
  await assert.rejects(command('apply'), /catalogue apply requires --acknowledge <reviewDigest>/);
  const unapproved = await store.prepareCatalogueReplacement([]);
  await assert.rejects(store.write(unapproved.candidate), /requires approval/);
  assert.deepEqual(await f.raw.read(), original);

  // A different stored document still needs review even if it carries the same sealed authoring.
  await writeFile(f.cataloguePath, JSON.stringify(previous, null, 2));
  await assert.rejects(command('apply', '--acknowledge', preview.reviewDigest), /approval does not match/);
  await writeFile(f.cataloguePath, original.catalogue!);
  await command('apply', '--acknowledge', preview.reviewDigest);
  const restarted = await store.readAtStartup();
  assert.deepEqual(restarted?.catalogueAuthoring, installed.authoring);
  assert.deepEqual(restarted?.sealedKeys, f.state.sealedKeys);
  assert.equal((await f.raw.read()).operator, original.operator);

  // Rebuild is not a way around the review: the same predecessor fails full admission, but preview compares it.
  await writeFile(f.cataloguePath, original.catalogue!);
  const restored = await f.raw.read();
  const digest = createHash('sha256').update(original.catalogue!).digest('hex');
  await assert.rejects(command('rebuild', '--acknowledge', digest), /the stored catalogue is readable; use catalogue preview and catalogue apply/u);
  assert.deepEqual(await f.raw.read(), restored);
  await assert.rejects(stat(`${f.cataloguePath}.unreadable-${digest.slice(0, 16)}`), { code: 'ENOENT' });
});


test('a recognized predecessor without a prepared review offers recovery without approval or private details', async () => {
  const ready = await createCatalogueRecoveryApp('approval-required').request('/readyz');
  assert.equal(ready.status, 503);
  assert.deepEqual(await ready.json(), {
    status: 'unavailable',
    unavailable: ['catalogue_recovery_required'],
    message: 'The gateway recognised the stored catalogue but could not prepare a catalogue review. Nothing was applied. ' +
      'Inference and administration are unavailable. Use a compatible release or restore a complete pre-upgrade backup.',
  });
});

test('a key-only write and following refresh reuse the validated catalogue and derived authority', async (t) => {
  const f = await fixture(t);
  let admissions = 0;
  const store = createSplitConfigStore(f.raw, f.env, { authoring: f.installed.authoring, admit: (compiled) => {
    admissions += 1;
    return f.installed.admit(compiled);
  } });
  const before = (await store.read())!;
  const count = admissions;
  const candidate = nextStoreState(before, { ...before, config: { ...before.config,
    server: { ...before.config.server, masterKeyVerifier: computeMasterKeyVerifier('synthetic-cache-rotation', f.env) } },
    sealedKeys: {},
  });
  await store.write(candidate, { guard: unchangedStoreStateGuard(before) });
  assert.ok(await store.revision());
  const refreshed = (await store.read())!;
  assert.equal(refreshed.storePublicationId, candidate.storePublicationId);
  assert.deepEqual(refreshed.config.server.masterKeyVerifier, candidate.config.server.masterKeyVerifier);
  assert.deepEqual(refreshed.sealedKeys ?? {}, {});
  assert.equal(refreshed.credentialVersions?.RETAINED_CREDENTIAL, 9);
  assert.equal(admissions, count, 'writing and reading a new operator publication compile nothing');
});


test('a prevalidated routing write still rejects a concurrent publication before it changes durable state', async (t) => {
  const f = await fixture(t);
  const other = createSplitConfigStore(f.raw, f.env, f.installed);
  const before = (await other.read())!;
  const winner = nextStoreState(before, { ...before, config: { ...before.config, upstreamErrorMessages: false } });
  let race = true;
  const store = createSplitConfigStore({ ...f.raw, async transaction(operation) {
    if (race) {
      race = false;
      await other.write(winner);
    }
    return f.raw.transaction(operation);
  } }, f.env, f.installed);
  await store.read();
  const generated = createAdminConfiguration(f.installed.authoring, {
    ...before.adminConfiguration!.aliases,
    sourceEdits: { [reviewedSourceGroup(f.installed, 'openai.responses').groupId]: { listed: false } },
  });
  const candidate = nextStoreState(before, { ...before,
    adminConfiguration: generated.adminConfiguration, compiledAuthoring: generated.compiledAuthoring });
  const retryAuthority = structuredClone({ adminConfiguration: generated.adminConfiguration, compiledAuthoring: generated.compiledAuthoring });
  await assert.rejects(store.write(candidate, { guard: unchangedStoreStateGuard(before) }), StoreGenerationConflictError);
  Object.assign(candidate.adminConfiguration!.aliases.sourceEdits[reviewedSourceGroup(f.installed, 'openai.responses').groupId]!, { listed: true });
  assert.deepEqual(await store.read(), winner, 'failed candidate derivation must not replace the durable winner');
  const retry = nextStoreState(winner, { ...winner, ...retryAuthority });
  await store.write(retry, { guard: unchangedStoreStateGuard(winner) });
  assert.deepEqual(await store.read(), retry);
});

test('changed catalogue bytes and aliases invalidate cached authority and invalid changes fail closed', async (t) => {
  const f = await fixture(t);
  let admissions = 0;
  const store = createSplitConfigStore(f.raw, f.env, { authoring: f.installed.authoring, admit: (compiled) => {
    admissions += 1;
    return f.installed.admit(compiled);
  } });
  await store.read();
  const initial = admissions;
  const bytes = await readFile(f.cataloguePath, 'utf8');
  await writeFile(f.cataloguePath, `${bytes}\n`);
  await store.read();
  assert.ok(admissions > initial, 'different bytes require admission even with identical JSON');
  const operator = JSON.parse(await readFile(f.path, 'utf8'));
  operator.adminConfiguration.aliases.sourceEdits[reviewedSourceGroup(f.installed, 'openai.responses').groupId] = { enabled: false };
  await writeFile(f.path, JSON.stringify(operator));
  const editedCount = admissions;
  const edited = (await store.read())!;
  assert.ok(admissions > editedCount, 'changed operator intent requires admission');
  await store.read();
  assert.equal(admissions, editedCount + 1, 'the new intent is remembered');
  const corrupt = JSON.parse(bytes);
  corrupt.digest = `sha256:${'0'.repeat(64)}`;
  await writeFile(f.cataloguePath, JSON.stringify(corrupt));
  await assert.rejects(store.read(), /seal mismatch/);
  await assert.rejects(store.read(), /seal mismatch/);
  await writeFile(f.cataloguePath, bytes);
  operator.adminConfiguration.aliases.sourceEdits[reviewedSourceGroup(f.installed, 'openai.responses').groupId] = { enabled: 'invalid' };
  await writeFile(f.path, JSON.stringify(operator));
  await assert.rejects(store.read(), /boolean/);
  await assert.rejects(store.read(), /boolean/);
  const tampered = structuredClone(edited);
  (tampered.compiledAuthoring!.catalogue as Record<string, unknown>)['contentDigest'] = `sha256:${'0'.repeat(64)}`;
  await writeFile(f.path, JSON.stringify({ ...operator, adminConfiguration: {
    ...operator.adminConfiguration, aliases: edited.adminConfiguration!.aliases,
  } }));
  const durable = (await store.read())!;
  await assert.rejects(store.write(nextStoreState(durable, tampered)), /digest/);
});


test('a key-only write with invalid operator configuration fails closed', async (t) => {
  const f = await fixture(t);
  const before = (await f.store.read())!;
  const pair = await f.raw.read();
  const candidate = nextStoreState(before, { ...before, config: { ...before.config,
    server: { ...before.config.server, port: -1 },
  } });
  await assert.rejects(f.store.write(candidate, { guard: unchangedStoreStateGuard(before) }), /server.port/);
  assert.deepEqual(await f.raw.read(), pair);
  assert.deepEqual(await f.store.read(), before);
});



test('a wrong successor remains a generation conflict when the operator publication is ahead of the catalogue', async (t) => {
  const f = await fixture(t);
  const initial = (await f.store.read())!;
  await f.store.write(nextStoreState(initial, { ...initial, config: { ...initial.config, upstreamErrorMessages: false } }));
  const before = (await f.store.read())!;
  const pair = await f.raw.read();
  assert.ok(JSON.parse(pair.operator!).storeGeneration > JSON.parse(pair.catalogue!).storeGeneration);
  const candidate = nextStoreState(before, before);
  await assert.rejects(f.store.write({ ...candidate, storeGeneration: before.storeGeneration! }), StoreGenerationConflictError);
  assert.deepEqual(await f.raw.read(), pair);
});

test('an in-place mutation of a read result cannot bypass publication validation', async (t) => {
  const f = await fixture(t);
  const before = (await f.store.read())!;
  const pristine = structuredClone(before);
  const pair = await f.raw.read();
  // The closure a read hands out is shared and immutable; one altered in a copy is refused.
  const alter = (state: typeof before) => { (state.compiledAuthoring!.catalogue as Record<string, unknown>)['contentDigest'] = `sha256:${'0'.repeat(64)}`; };
  assert.throws(() => alter(before), TypeError);
  const altered = structuredClone(before);
  alter(altered);
  await assert.rejects(f.store.write(nextStoreState(before, altered)), /digest/);
  // The rest of a state is the reader's own copy.
  Object.assign(before.adminConfiguration!.publication, { bindingDigest: `sha256:${'0'.repeat(64)}` });
  await assert.rejects(f.store.write(nextStoreState(before, before)), /digest/);
  assert.deepEqual(await f.raw.read(), pair);
  assert.deepEqual(await f.store.read(), pristine);
  assert.deepEqual(await f.store.read(), await createSplitConfigStore(f.raw, f.env, f.installed).read());
});


test('key-only writes retain custom models and forged custom-model intent fails closed', async (t) => {
  const f = await fixture(t);
  const before = (await f.store.read())!;
  const model = { publicModelId: 'my-qwen', baseUrl: 'http://vllm.test:8000', upstreamModelId: 'Qwen/Qwen2.5-7B-Instruct',
    credential: { environment: 'AA_OPERATOR_KEY_VLLM' }, listed: true };
  const generated = createAdminConfiguration(before.catalogueAuthoring, before.adminConfiguration!.aliases, [model]);
  assert.deepEqual(generated.compiledAuthoring, before.compiledAuthoring);
  const added = nextStoreState(before, { ...before, adminConfiguration: generated.adminConfiguration,
    compiledAuthoring: generated.compiledAuthoring });
  await f.store.write(added, { guard: unchangedStoreStateGuard(before) });
  const other = createSplitConfigStore(f.raw, f.env, f.installed);
  const fresh = (await other.read())!;
  assert.deepEqual(fresh.adminConfiguration!.customModels, [model]);
  await f.store.write(nextStoreState(fresh, { ...fresh, config: { ...fresh.config, upstreamErrorMessages: false } }),
    { guard: unchangedStoreStateGuard(fresh) });
  const after = (await f.store.read())!;
  assert.deepEqual(after.adminConfiguration!.customModels, [model]);
  assert.deepEqual(after, await other.read());
  const pair = await f.raw.read();
  const forged = nextStoreState(after, { ...after, adminConfiguration: { ...after.adminConfiguration!,
    customModels: [{ ...model, baseUrl: 'https://elsewhere.example.com' }] } });
  await assert.rejects(f.store.write(forged, { guard: unchangedStoreStateGuard(after) }), /binding.*digest/i);
  assert.deepEqual(await f.raw.read(), pair);
  assert.deepEqual(await f.store.read(), after);
});



test('stored and apply activation refuse new Endpoint facts without rewriting either row', async (t) => {
  const f = await fixture(t, defaultTestAuthority());
  const installed = await f.store.prepareCatalogueReplacement([]);
  await f.store.write(installed.candidate);
  const current = (await createSplitConfigStore(f.raw, f.env, f.installed).read())!;
  assert.ok(f.installed.resolve(current));
  const readableBytes = await readFile(f.cataloguePath, 'utf8');
  for (const kind of ['upstream', 'native', 'unused-contract', 'added', 'modelId', 'endpointId'] as const) {
    const candidate = changedEndpointAuthoring(f.installed.authoring, kind);
    const operatorBytes = await readFile(f.path, 'utf8');
    await writeFile(f.cataloguePath, readableBytes);
    const refused = /upstream \(anthropic-messages, .*does not own.*(?:native|contract|domain|modelId|endpointId).*install a package that declares it/;
    await assert.rejects(createSplitConfigStore(f.raw, f.env, f.installed).prepareCatalogueReplacement([], candidate), refused, kind);
    assert.equal(await readFile(f.path, 'utf8'), operatorBytes);
    assert.equal(await readFile(f.cataloguePath, 'utf8'), readableBytes);
    const catalogue = JSON.parse(readableBytes);
    catalogue.authoring = candidate; catalogue.digest = authoringDigest(candidate);
    const bytes = JSON.stringify(catalogue);
    await writeFile(f.cataloguePath, bytes);
    const fresh = createSplitConfigStore(f.raw, f.env, f.installed);
    await assert.rejects(fresh.read(), refused, kind);
    await assert.rejects(fresh.readAtStartup(), refused, kind);
    await assert.rejects(fresh.prepareCatalogueReplacement([], candidate), refused, kind);
    assert.equal(await readFile(f.path, 'utf8'), operatorBytes);
    assert.equal(await readFile(f.cataloguePath, 'utf8'), bytes);
  }
});

function outOfSyncMessage(location: string, bytes: string, revisions?: { stored: string; installed: string }): (error: Error) => true {
  const digest = createHash('sha256').update(bytes).digest('hex');
  return (error) => {
    for (const line of [
      "The stored catalogue and this gateway's catalogue are out of sync",
      `Stored catalogue: ${location}`,
      `Stored catalogue revision: ${revisions?.stored ?? 'sha256:'}`,
      `Installed catalogue revision: ${revisions?.installed ?? 'sha256:'}`,
      `File digest for rebuild: ${digest}`,
      'Keys, users and settings are safe; nothing was changed.',
      `catalogue rebuild --acknowledge ${digest}`,
      'If a newer gateway stored this catalogue, upgrade this gateway or restore a backup instead.',
    ]) assert.ok(error.message.includes(line), `missing ${JSON.stringify(line)} in ${error.message}`);
    return true;
  };
}

for (const kind of ['envelope', 'artifact'] as const) {
  test(`${kind} schema refusal reports the real byte digest and catalogue rebuild retains disabled operator addresses`, async (t) => {
    const f = await fixture(t);
    const operator = JSON.parse(await readFile(f.path, 'utf8'));
    operator.adminConfiguration.aliases.addresses['openai.responses'] = {
      'team-retired': { replaces: null, target: { sourceGroupId: 'synthetic-retired-group' } },
    };
    const operatorBytes = `${JSON.stringify(operator, null, 3)}\n`;
    await writeFile(f.path, operatorBytes);
    const catalogue = JSON.parse(await readFile(f.cataloguePath, 'utf8'));
    delete catalogue.authoring.adapterRegistry.revision;
    catalogue.digest = authoringDigest(catalogue.authoring);
    const bytes = `${JSON.stringify(kind === 'envelope'
      ? { schemaVersion: 'obsolete', authoring: { unknownSemanticFeature: 'retired' } }
      : catalogue, null, 3)}\n`;
    await writeFile(f.cataloguePath, bytes);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const backup = `${f.cataloguePath}.unreadable-${digest.slice(0, 16)}`;
    const refused = outOfSyncMessage(f.cataloguePath, bytes, { stored: 'unknown', installed: authoringDigest(f.installed.authoring) });
    const { runCatalogueCommand } = await import('../compiled/admin-command.js');
    const diagnostic = JSON.parse(await runCatalogueCommand(['status', '--store', f.path], f.env, undefined, f.installed));
    assert.equal(diagnostic.recoveryRequired, true);
    refused(new Error(diagnostic.message));
    await assert.rejects(f.store.readAtStartup(), refused);
    assert.equal(await readFile(f.path, 'utf8'), operatorBytes);
    assert.equal(await readFile(f.cataloguePath, 'utf8'), bytes);
    await assert.rejects(stat(backup), { code: 'ENOENT' });
    const output = JSON.parse(await runCatalogueCommand(['rebuild', '--acknowledge', digest, '--store', f.path], f.env, () => {}, f.installed));
    assert.equal(output.recovery.reason, 'schema');
    assert.equal(output.recovery.hash, digest);
    assert.equal(output.recovery.backup, backup);
    assert.equal(await readFile(backup, 'utf8'), bytes);
    assert.equal(await readFile(f.path, 'utf8'), operatorBytes);
    assert.ok(output.disabled.some((entry: { kind: string; id: string; reference: string }) =>
      entry.kind === 'address' && entry.id === 'openai.responses/team-retired' && entry.reference === 'synthetic-retired-group'));
    const restarted = (await f.store.readAtStartup())!;
    assert.deepEqual(restarted.catalogueAuthoring, f.installed.authoring);
    assert.deepEqual(restarted.adminConfiguration!.aliases, operator.adminConfiguration.aliases);
  });
}

test('catalogue apply and preview refuse unreadable predecessors before opening audit or changing storage', async (t) => {
  const f = await fixture(t);
  const operator = await readFile(f.path, 'utf8');
  const catalogue = JSON.parse(await readFile(f.cataloguePath, 'utf8'));
  catalogue.digest = `sha256:${'0'.repeat(64)}`;
  const journalDir = join(f.path, '..', 'unopened-events');
  const { runCatalogueCommand } = await import('../compiled/admin-command.js');
  for (const bytes of [undefined, '{ synthetic truncated catalogue\n', JSON.stringify(catalogue),
    JSON.stringify({ schemaVersion: 'obsolete', authoring: { unknownSemanticFeature: 'retired' } })]) {
    if (bytes === undefined) await rm(f.cataloguePath);
    else await writeFile(f.cataloguePath, bytes);
    const digest = createHash('sha256').update(bytes ?? '').digest('hex');
    for (const command of ['apply', 'preview']) {
      await assert.rejects(runCatalogueCommand([command, '--store', f.path], {
        ...f.env, TOKEDEX_CONTROL_JOURNAL_DIR: journalDir,
      }, undefined, f.installed), outOfSyncMessage(f.cataloguePath, bytes ?? '', {
        stored: 'unknown', installed: authoringDigest(f.installed.authoring),
      }));
      assert.equal(await readFile(f.path, 'utf8'), operator);
      if (bytes === undefined) await assert.rejects(stat(f.cataloguePath), { code: 'ENOENT' });
      else assert.equal(await readFile(f.cataloguePath, 'utf8'), bytes);
      await assert.rejects(stat(`${f.cataloguePath}.unreadable-${digest.slice(0, 16)}`), { code: 'ENOENT' });
      await assert.rejects(stat(journalDir), { code: 'ENOENT' });
    }
  }
});

test('catalogue digest canonicalization failure refuses apply and preserves exact bytes during requested and startup rebuild', async (t) => {
  const f = await fixture(t);
  const operator = await readFile(f.path, 'utf8');
  const catalogue = JSON.parse(await readFile(f.cataloguePath, 'utf8'));
  catalogue.authoring.probeField = '\ud800';
  const bytes = `${JSON.stringify(catalogue, null, 3)}\n`;
  assert.ok(bytes.includes('\\ud800'));
  await writeFile(f.cataloguePath, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const backup = `${f.cataloguePath}.unreadable-${digest.slice(0, 16)}`;
  const { runCatalogueCommand } = await import('../compiled/admin-command.js');
  await assert.rejects(runCatalogueCommand(['apply', '--store', f.path], f.env, undefined, f.installed),
    outOfSyncMessage(f.cataloguePath, bytes, { stored: 'unknown', installed: authoringDigest(f.installed.authoring) }));
  assert.equal(await readFile(f.cataloguePath, 'utf8'), bytes);
  assert.equal(await readFile(f.path, 'utf8'), operator);
  await assert.rejects(stat(backup), { code: 'ENOENT' });
  const output = JSON.parse(await runCatalogueCommand(['rebuild', '--acknowledge', digest, '--store', f.path], f.env, () => {}, f.installed));
  assert.deepEqual({ hash: output.recovery.hash, backup: output.recovery.backup, reason: output.recovery.reason },
    { hash: digest, backup, reason: 'seal mismatch' });
  assert.equal(await readFile(backup, 'utf8'), bytes);
  assert.equal(await readFile(f.path, 'utf8'), operator);
  await writeFile(f.cataloguePath, bytes);
  const restarted = (await f.store.readAtStartup())!;
  assert.equal(restarted.catalogueRecovery?.reason, 'seal mismatch');
  assert.equal(restarted.catalogueRecovery?.hash, digest);
  assert.equal(restarted.catalogueRecovery?.backup, backup);
  assert.equal(await readFile(backup, 'utf8'), bytes);
  assert.equal(await readFile(f.path, 'utf8'), operator);
  assert.deepEqual(restarted.catalogueAuthoring, f.installed.authoring);
});

test('an out-of-sync catalogue refuses startup with the rebuild command, and catalogue rebuild backs it up and keeps operator state', async (t) => {
  const f = await fixture(t);
  const operator = await readFile(f.path, 'utf8');
  const catalogue = JSON.parse(await readFile(f.cataloguePath, 'utf8'));
  const { revision: _revision, contentDigest: _digest, ...registry } = catalogue.authoring.adapterRegistry;
  catalogue.authoring.adapterRegistry = sealArtifact('adapter-registry-snapshot.v1', {
    ...registry, revisionInputs: { authorityRevision: 'synthetic-other-binary' },
  });
  catalogue.digest = authoringDigest(catalogue.authoring);
  catalogue.storeGeneration = 7;
  const bytes = JSON.stringify(catalogue);
  await writeFile(f.cataloguePath, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const backup = `${f.cataloguePath}.unreadable-${digest.slice(0, 16)}`;
  const { runCatalogueCommand } = await import('../compiled/admin-command.js');
  const { openControlEventJournal } = await import('../control-plane/journal/control-event-journal.js');
  const warnings: string[] = [];
  const store = createSplitConfigStore(f.raw, f.env, f.installed, (message) => warnings.push(message));
  const command = (args: readonly string[], env = f.env) => runCatalogueCommand(
    [...args, '--store', f.path], env, (message) => warnings.push(message), f.installed,
  );
  const rebuild = (env = f.env) => command(['rebuild', '--acknowledge', digest], env);
  const unchanged = async () => {
    assert.equal(await readFile(f.cataloguePath, 'utf8'), bytes);
    assert.equal(await readFile(f.path, 'utf8'), operator);
    await assert.rejects(stat(backup), { code: 'ENOENT' });
  };
  await assert.rejects(store.readAtStartup(), outOfSyncMessage(f.cataloguePath, bytes));
  await assert.rejects(command(['rebuild']), /requires --acknowledge/);
  await assert.rejects(command(['rebuild', '--acknowledge', '0'.repeat(64)]), /stored catalogue digest.*nothing was changed/);
  await unchanged();

  const holder = openControlEventJournal({ dir: join(f.path, '..', 'events') });
  try {
    await assert.rejects(rebuild(), /audit journal unavailable.*writer_conflict/);
    await unchanged();
    assert.equal(holder.readAll().length, 0, 'refused rebuild never recorded an intent');
  } finally { holder.close(); }
  await assert.rejects(rebuild({ ...f.env, TOKEDEX_CONTROL_JOURNAL_MODE: 'off' }), /audit is disabled/);
  await unchanged();

  const output = JSON.parse(await rebuild({ ...f.env, TOKEDEX_CONTROL_JOURNAL_MODE: 'local-best-effort' }));
  assert.deepEqual(Object.keys(output.recovery).sort(), ['backup', 'hash', 'reason', 'timestamp']);
  assert.deepEqual({ hash: output.recovery.hash, backup: output.recovery.backup, reason: output.recovery.reason }, { hash: digest, backup, reason: 'schema' });
  assert.equal(await readFile(backup, 'utf8'), bytes);
  assert.equal((await stat(backup)).mode & 0o777, 0o600);
  assert.equal(await readFile(f.path, 'utf8'), operator);
  assert.equal(warnings.filter((warning) => warning.startsWith('{') && JSON.parse(warning).event === 'catalogue_rebuilt').length, 1);

  const restarted = (await createSplitConfigStore(f.raw, f.env, f.installed).readAtStartup())!;
  assert.deepEqual(restarted.catalogueRecovery, output.recovery);
  assert.equal(restarted.storeGeneration, 8, 'rebuild advances the catalogue publication, not the older operator publication');
  assert.deepEqual(restarted.sealedKeys, f.state.sealedKeys);
  assert.deepEqual(restarted.catalogueAuthoring, f.installed.authoring);
  const reader = openControlEventJournal({ dir: join(f.path, '..', 'events') });
  try {
    const events = reader.readAll().map((entry) => entry.record as Record<string, any>);
    assert.deepEqual(events.map((event) => event.eventType), ['control.change.requested', 'control.change.completed']);
    const [requested, completed] = events;
    assert.equal(requested!.source, 'control_cli');
    assert.deepEqual(requested!.actor, { kind: 'operator', id: null, authMethod: 'none' });
    assert.deepEqual(requested!.resource, { type: 'config', id: 'catalogue.rebuild' });
    assert.equal(requested!.data.action, 'catalogue.release.apply');
    assert.deepEqual(requested!.data.changedFields, ['compiledAuthoring']);
    assert.deepEqual(requested!.revisions, { candidate: storeRevisionIdentity(restarted) }, 'unreadable state has no invented before revision');
    assert.equal(completed!.correlation.operationId, requested!.correlation.operationId);
    assert.deepEqual(completed!.revisions, requested!.revisions);
    assert.equal(completed!.data.outcome, 'committed');
  } finally { reader.close(); }
  const rebuiltDigest = createHash('sha256').update(await readFile(f.cataloguePath, 'utf8')).digest('hex');
  await assert.rejects(command(['rebuild', '--acknowledge', rebuiltDigest]), /readable; use catalogue preview and catalogue apply --acknowledge <reviewDigest>/);
});

test('catalogue rebuild follows best-effort append failure and explicit unaudited override policy', async (t) => {
  const f = await fixture(t);
  const operator = await readFile(f.path, 'utf8');
  const bytes = '{ synthetic obsolete catalogue\n';
  await writeFile(f.cataloguePath, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const backup = `${f.cataloguePath}.unreadable-${digest.slice(0, 16)}`;
  const warnings: string[] = [];
  // node:test restored a case's `t.mock` replacements when the case ended.
  onTestFinished(() => { vi.restoreAllMocks(); });
  vi.spyOn(console, 'warn').mockImplementation((message: string) => warnings.push(message));
  const { createInMemoryAuditJournal } = await import('@tokedex/ports');
  const journal = createInMemoryAuditJournal();
  onTestFinished(() => journal.close());
  const attempted: string[] = [];
  const auditJournal = { ...journal, async append(record: Record<string, unknown>) {
    attempted.push(String(record['eventType']));
    if (record['eventType'] === 'control.change.requested') throw new Error('synthetic intent append failure');
    return journal.append(record);
  } };
  const { runAdminCommand, runCatalogueCommand } = await import('../compiled/admin-command.js');
  const output = JSON.parse(await runAdminCommand(['rebuild', '--acknowledge', digest], {
    configStore: f.store, auditJournal,
  } as unknown as Backends, { ...f.env, TOKEDEX_CONTROL_JOURNAL_MODE: 'local-best-effort' }, f.installed));
  assert.deepEqual(attempted, ['control.change.requested', 'control.change.completed']);
  const events = (await journal.readAll()).map((entry) => entry.record as Record<string, any>);
  assert.deepEqual(events.map((event) => event.eventType), ['control.change.completed']);
  assert.equal(events[0]!.data.outcome, 'committed');
  assert.equal(warnings.filter((message) => message.includes('intent append failed (best-effort mode)')).length, 1);
  assert.deepEqual(output.recovery, (await f.store.read())!.catalogueRecovery);
  assert.equal(await readFile(f.path, 'utf8'), operator);
  assert.equal(await readFile(backup, 'utf8'), bytes);

  await writeFile(f.cataloguePath, bytes);
  const override = JSON.parse(await runCatalogueCommand(['rebuild', '--acknowledge', digest, '--store', f.path], {
    ...f.env, TOKEDEX_CONTROL_JOURNAL_MODE: 'off', TOKEDEX_CONTROL_ALLOW_UNAUDITED_MUTATIONS: 'true',
  }, undefined, f.installed));
  assert.deepEqual(override.recovery, (await f.store.read())!.catalogueRecovery);
  assert.equal(await readFile(f.path, 'utf8'), operator);
  assert.equal(await readFile(backup, 'utf8'), bytes);
  await assert.rejects(stat(join(f.path, '..', 'events')), { code: 'ENOENT' });
  assert.equal(warnings.filter((message) => message.includes('SECURITY WARNING') && message.includes('UNAUDITED')).length, 1);
});

test('catalogue rebuild stages no writes, detects either document moving, and refuses a backup collision', async (t) => {
  const f = await fixture(t);
  const operator = await readFile(f.path, 'utf8');
  const bytes = '{ synthetic unreadable catalogue\n';
  await writeFile(f.cataloguePath, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const backup = `${f.cataloguePath}.unreadable-${digest.slice(0, 16)}`;
  for (const path of [f.path, f.cataloguePath]) {
    const plan = await f.store.prepareCatalogueRebuild(digest);
    assert.equal(await readFile(f.path, 'utf8'), operator);
    assert.equal(await readFile(f.cataloguePath, 'utf8'), bytes);
    await assert.rejects(stat(backup), { code: 'ENOENT' });
    const concurrent = `${await readFile(path, 'utf8')}\n`;
    await writeFile(path, concurrent);
    await assert.rejects(plan.persist(), StoreGenerationConflictError);
    assert.equal(await readFile(path, 'utf8'), concurrent, 'the concurrent writer wins');
    await assert.rejects(stat(backup), { code: 'ENOENT' });
    await writeFile(path, path === f.path ? operator : bytes);
  }
  await writeFile(backup, 'synthetic pre-existing backup');
  const { runCatalogueCommand } = await import('../compiled/admin-command.js');
  await assert.rejects(runCatalogueCommand(['rebuild', '--acknowledge', digest, '--store', f.path], f.env, undefined, f.installed), /backup collision/);
  assert.equal(await readFile(f.path, 'utf8'), operator);
  assert.equal(await readFile(f.cataloguePath, 'utf8'), bytes);
  assert.equal(await readFile(backup, 'utf8'), 'synthetic pre-existing backup');
  const { openControlEventJournal } = await import('../control-plane/journal/control-event-journal.js');
  const reader = openControlEventJournal({ dir: join(f.path, '..', 'events') });
  try {
    const events = reader.readAll().map((entry) => entry.record as Record<string, any>);
    assert.deepEqual(events.map((event) => event.eventType), ['control.change.requested', 'control.change.completed']);
    assert.equal(events[1]!.data.outcome, 'failed');
    assert.equal(events[1]!.data.reasonCode, 'persist_failed');
    assert.equal(events[0]!.correlation.operationId, events[1]!.correlation.operationId);
  } finally { reader.close(); }
});

test('catalogue rebuild persists after durable intent and reconciles a lost terminal against the repaired publication', async (t) => {
  const f = await fixture(t);
  const operator = await readFile(f.path, 'utf8');
  const bytes = '{ synthetic truncated catalogue\n';
  await writeFile(f.cataloguePath, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const backup = `${f.cataloguePath}.unreadable-${digest.slice(0, 16)}`;
  const { createInMemoryAuditJournal } = await import('@tokedex/ports');
  const journal = createInMemoryAuditJournal();
  const auditJournal = { ...journal, async append(record: Record<string, unknown>) {
    if (record['eventType'] === 'control.change.completed') throw new Error('synthetic terminal append failure');
    if (record['eventType'] === 'control.change.requested') {
      await assert.rejects(stat(backup), { code: 'ENOENT' });
      assert.equal(await readFile(f.cataloguePath, 'utf8'), bytes);
    }
    return journal.append(record);
  } };
  const documents: ConfigDocumentPairStore = { ...f.raw, async transaction(operation) {
    assert.deepEqual((await journal.readAll()).map((entry) => (entry.record as Record<string, unknown>)['eventType']), ['control.change.requested'], 'intent landed before entering the storage transaction');
    return f.raw.transaction(operation);
  } };
  const store = createSplitConfigStore(documents, f.env, f.installed, () => {});
  const { runAdminCommand } = await import('../compiled/admin-command.js');
  const output = JSON.parse(await runAdminCommand(['rebuild', '--acknowledge', digest], {
    configStore: store, auditJournal,
  } as unknown as Backends, f.env, f.installed));
  assert.equal(await readFile(f.path, 'utf8'), operator);
  assert.equal(await readFile(backup, 'utf8'), bytes);
  const durable = (await store.read())!;
  assert.deepEqual(output.recovery, durable.catalogueRecovery);
  const { createMutationCoordinator } = await import('../control-plane/mutation-coordinator.js');
  const coordinator = createMutationCoordinator({ journal: auditJournal, mode: 'local-required' });
  try {
    assert.deepEqual(await coordinator.reconcile(durable), { reconciled: 1 });
    const events = (await journal.readAll()).map((entry) => entry.record as Record<string, any>);
    assert.deepEqual(events.map((event) => event.eventType), ['control.change.requested', 'control.change.reconciled']);
    assert.equal(events[0]!.revisions.candidate, storeRevisionIdentity(durable));
    assert.equal(events[1]!.data.resolution, 'committed');
    assert.equal(events[0]!.correlation.operationId, events[1]!.correlation.operationId);
  } finally { await coordinator.close(); await journal.close(); }
});
