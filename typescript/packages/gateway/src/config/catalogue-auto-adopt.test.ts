import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'vitest';
import { createInMemoryAuditJournal, type ConfigDocumentPair, type ConfigDocumentPairStore } from '@tokedex/ports';
import { TenantConfigurationSchema } from '@tokedex/provider-configuration';
import { readCatalogueKeyScopes, type CatalogueKeyScopes } from './catalogue-key-scopes.js';
import { accessStore, droppingHost, models, without } from './catalogue-upgrade.fixtures.js';
import { predecessorStore } from './predecessor-store.fixtures.js';
import { COOLDOWN, leastBusyAuthoring } from './retired-catalogue-shapes.fixtures.js';
import { CatalogueOutOfSync, createSplitConfigStore } from './split-store.js';
import { nextStoreState } from './store-state.js';
import { authoringDigest } from '../compiled/admin-configuration.js';
import type { CompiledGatewayAuthoring } from '../compiled/authoring.js';
import { createAdminConfiguration } from '../compiled/admin-configuration.js';
import { RESERVED_ADDRESS_PREFIX } from '../compiled/operator/declarations.js';
import { createInstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { testAuthorityOver } from '../compiled/installed-authority.fixtures.js';
import { createControlCoordinatorFromEnv } from '../control-plane/mutation-coordinator.js';
import { readCatalogueForStartup } from '../runtime/catalogue-recovery.js';
import { runAdminCommand } from '../compiled/admin-command.js';
import type { Backends } from '../runtime/backends.js';

type Options = NonNullable<Parameters<typeof predecessorStore>[1]>;

/** A store an earlier build left with `old`, started by a build installing `current`, with these access-store key scopes. */
async function upgrade(old: CompiledGatewayAuthoring, current: Options['current'], options: Omit<Options, 'current' | 'warn'> = {}, keyScopes: CatalogueKeyScopes | 'no reader' = []) {
  const warnings: string[] = [];
  const f = await predecessorStore(old, { ...options, ...(current === undefined ? {} : { current }), warn: (message) => warnings.push(message) });
  const before = await f.documents.read();
  const journal = createInMemoryAuditJournal();
  const start = (store = f.open()) => readCatalogueForStartup(store, () => createControlCoordinatorFromEnv(f.env, store.location, { journal }),
    keyScopes === 'no reader' ? undefined : async () => keyScopes);
  const { review, candidate } = await f.open().prepareCatalogueReplacement(keyScopes === 'no reader' ? 'unavailable' : keyScopes);
  assert.deepEqual(await f.documents.read(), before, 'preview writes nothing');
  return { f, before, start, review, candidate, warnings, journal };
}

/** Startup refuses with exactly preview's reasons, and writes nothing. */
async function assertStops(run: Awaited<ReturnType<typeof upgrade>>, reason: RegExp) {
  assert.equal(run.review.verdict, 'review');
  const refused = await run.start().then(() => assert.fail('startup adopted an upgrade that needs review'), (error: unknown) => error);
  assert.ok(refused instanceof CatalogueOutOfSync, String(refused));
  assert.equal(refused.recovery, 'approval-required');
  assert.deepEqual(refused.reasons, run.review.reasons, 'startup and preview give the same reasons');
  assert.match(refused.reasons.join('\n'), reason);
  for (const line of run.review.reasons) assert.ok(refused.message.includes(`  - ${line}`), 'the printed steps list each reason');
  assert.deepEqual(await run.f.documents.read(), run.before, 'nothing was written');
  assert.equal(run.f.backups.size, 0);
  assert.deepEqual(await run.journal.readAll(), []);
}

test('startup adopts an automatic upgrade: the catalogue apply would write, its backup and a report with the verdict', async () => {
  const { full, single } = models();
  const run = await upgrade(without(full, [single.groupId]), testAuthorityOver(full));
  assert.deepEqual([run.review.verdict, run.review.reasons], ['automatic', []]);
  const state = (await run.start())!;
  const { catalogueReports: adoptedReports, ...adopted } = state;
  const { catalogueReports: candidateReports, ...candidate } = run.candidate;
  assert.deepEqual(adopted, candidate, 'startup installs exactly the candidate catalogue apply would write');
  const report = adoptedReports!.at(-1)!;
  const { timestamp: _adoptedAt, ...adoptedReport } = report;
  const { timestamp: _previewedAt, ...candidateReport } = candidateReports!.at(-1)!;
  assert.deepEqual(adoptedReport, candidateReport);
  assert.deepEqual([report.verdict, report.reasons, report.acknowledgedAt], ['automatic', [], null]);
  assert.equal(run.f.backups.get(report.backup), run.before.catalogue, 'the replaced catalogue document is saved in the same write');
  assert.match(report.backup, /\/replaced-[0-9a-f]{16}$/u);
  assert.equal(run.before.operator, (await run.f.documents.read()).operator, 'the operator document is unchanged');
  assert.deepEqual((await run.journal.readAll()).map((entry) => (entry.record as { eventType: string }).eventType), ['control.change.requested', 'control.change.completed']);
  assert.deepEqual(run.warnings.map((line) => JSON.parse(line) as unknown), [{ event: 'catalogue_adopted', verdict: 'automatic', report: report.id,
    source: report.source, target: report.target, backup: report.backup }]);
  const published = await run.f.documents.read();
  assert.deepEqual((await run.start())!.catalogueReports, state.catalogueReports, 'a restart reads the adopted catalogue');
  assert.deepEqual(await run.f.documents.read(), published, 'and writes nothing');
});

test('startup adopts the retired least-busy routing shape and its report lists the retired behaviour', async () => {
  const { full } = models();
  const run = await upgrade(leastBusyAuthoring(full).authoring, testAuthorityOver(full));
  const report = (await run.start())!.catalogueReports!.at(-1)!;
  assert.equal(report.verdict, 'automatic');
  assert.equal(report.retiredBehaviour?.[0]?.shape, 'least-busy-routing.v1');
  assert.ok(report.dependencyChanges !== undefined);
});

test('two gateways starting on the same store adopt the upgrade once and both serve it', async () => {
  const { full, single } = models();
  const run = await upgrade(without(full, [single.groupId]), testAuthorityOver(full));
  const [first, second] = await Promise.all([run.start(), run.start()]);
  assert.equal(first!.storePublicationId, second!.storePublicationId);
  assert.equal(first!.catalogueReports!.length, 1);
  assert.equal(run.f.backups.get(first!.catalogueReports![0]!.backup), run.before.catalogue);
  const outcomes = (await run.journal.readAll()).map((entry) => entry.record as { eventType: string; data: { outcome?: string; reasonCode?: string } })
    .filter(({ eventType }) => eventType === 'control.change.completed').map(({ data }) => data.reasonCode ?? data.outcome).sort();
  assert.deepEqual(outcomes, ['committed', 'write_conflict'], 'one gateway adopts; the other loses the write and reads the adopted store');
});

test('a router member added by the new catalogue is adopted and listed as a router change', async () => {
  const installed = createInstalledCompiledGatewayAuthority();
  const tenant = TenantConfigurationSchema.parse(installed.authoring.tenantConfiguration);
  const router = installed.detachedRouters![0]!;
  const member = installed.memberRoots!.members.find((id) => tenant.deploymentGroups.some((group) => group.groupId === id))!;
  const run = await upgrade(without(installed.authoring, [member]), installed);
  assert.deepEqual([run.review.verdict, run.review.reasons], ['automatic', []]);
  const report = (await run.start())!.catalogueReports!.at(-1)!;
  const changed = report.routerChanges!.filter((change) => change.routerId === router.modelGroupId);
  assert.ok(changed.length > 0, JSON.stringify(report.routerChanges));
  assert.ok(changed.every(({ before, after }) => before !== null && after !== null));
});

test('startup stops, writing nothing, when a built-in router would have no members', async () => {
  const installed = createInstalledCompiledGatewayAuthority();
  const router = installed.detachedRouters![0]!;
  const admitted = installed.admit(createAdminConfiguration(installed.authoring, undefined, undefined, installed.memberRoots).compiled, installed.authoring);
  const review = admitted.composition.admittedPlan!.detachedRouterReview as unknown as { routers: { id: string; row: { clientDialects: { candidates: { groupId: string }[] }[] } }[] };
  const members = review.routers.find(({ id }) => id === router.modelGroupId)!.row.clientDialects.flatMap(({ candidates }) => candidates.map(({ groupId }) => groupId));
  const newer = without(installed.authoring, members);
  await assertStops(await upgrade(installed.authoring, { ...installed, authoring: newer }), new RegExp(`^Router ${JSON.stringify(router.publicModelId)} `, 'mu'));
});

test('startup stops, writing nothing, when an alias would be disabled', async () => {
  const { full, single } = models();
  const dialect = single.clientDialectId;
  await assertStops(await upgrade(full, testAuthorityOver(without(full, [single.groupId])),
    { aliases: { sourceEdits: {}, addresses: { [dialect]: { 'synthetic-alias': { target: { sourceGroupId: single.groupId }, replaces: null } } } } }), /^Alias /mu);
});

test('startup stops, writing nothing, when the new catalogue serves a custom model\'s id', async () => {
  const { full, single } = models();
  await assertStops(await upgrade(without(full, [single.groupId]), testAuthorityOver(full), { customModels: [{ publicModelId: single.publicModelId,
    baseUrl: 'http://synthetic.test:8000', upstreamModelId: 'synthetic-upstream', protocol: 'openai.chat-completions',
    credential: { environment: 'SYNTHETIC_OPERATOR_KEY' }, price: { free: true } }] }), /^Custom model /mu);
});

test('startup stops, writing nothing, when an access-store key scoped to a model would lose it', async () => {
  const { full, single } = models();
  const scopes = await readCatalogueKeyScopes(accessStore([{ keyId: 'scoped-key', allowedModels: [single.publicModelId] }]));
  await assertStops(await upgrade(full, testAuthorityOver(without(full, [single.groupId])), {}, scopes), /^Key "scoped-key" would lose access/mu);
});

test('startup stops, writing nothing, when a scoped key would lose one protocol of its model', async () => {
  const { full, multi } = models();
  const lost = multi[0]!;
  const scopes = await readCatalogueKeyScopes(accessStore([{ keyId: 'scoped-key', allowedModels: [lost.publicModelId] }]));
  await assertStops(await upgrade(full, testAuthorityOver(without(full, [lost.groupId])), {}, scopes), new RegExp(`on ${lost.clientDialectId}\\.$`, 'mu'));
});

test('startup stops, writing nothing, when the comparison cannot be computed', async () => {
  const { full } = models();
  await assertStops(await upgrade(leastBusyAuthoring(full, { ...COOLDOWN, cooldownMs: 30001 }).authoring, testAuthorityOver(full)), /cannot compare/u);
});

test('startup stops, writing nothing, when key scopes cannot be read or no reader is given', async () => {
  const { full, single } = models();
  for (const scopes of ['unavailable', 'no reader'] as const) {
    await assertStops(await upgrade(without(full, [single.groupId]), testAuthorityOver(full), {}, scopes), /could not read API key scopes/u);
  }
});

test('catalogue apply refuses an approval that is not a preview review digest, and writes nothing', async () => {
  const { full, single } = models();
  const dialect = single.clientDialectId;
  const automatic = await upgrade(without(full, [single.groupId]), testAuthorityOver(full));
  const stopped = await upgrade(full, testAuthorityOver(without(full, [single.groupId])),
    { aliases: { sourceEdits: {}, addresses: { [dialect]: { 'synthetic-alias': { target: { sourceGroupId: single.groupId }, replaces: null } } } } });
  assert.deepEqual([automatic.review.verdict, stopped.review.verdict], ['automatic', 'review']);
  for (const run of [automatic, stopped]) {
    const backends = { configStore: run.f.open(), auditJournal: createInMemoryAuditJournal(),
      openAccessForReview: async () => ({ store: { load: async () => ({ revision: 1, keys: [], entities: [] }) }, close: async () => {} }) } as unknown as Backends;
    for (const approval of ['self', 'sha256:0', run.review.reviewDigest.toUpperCase()]) {
      await assert.rejects(runAdminCommand(['apply', '--acknowledge', approval], backends, run.f.env, run.f.current),
        /catalogue approval must be the reviewDigest from catalogue preview/u, approval);
    }
    assert.deepEqual(await run.f.documents.read(), run.before);
    assert.equal(run.f.backups.size, 0);
  }
});

test('with TOKEDEX_CATALOGUE_UPGRADE=review, startup stops even when the review allows the upgrade, and says why', async () => {
  const { full, single } = models();
  const run = await upgrade(without(full, [single.groupId]), testAuthorityOver(full), { env: { TOKEDEX_CATALOGUE_UPGRADE: 'review' } });
  assert.equal(run.review.verdict, 'automatic', 'the setting does not change the review');
  const refused = await run.start().then(() => assert.fail('adopted with upgrades set to review'), (error: unknown) => error);
  assert.ok(refused instanceof CatalogueOutOfSync);
  assert.equal(refused.recovery, 'approval-required');
  assert.deepEqual(refused.reasons, ['TOKEDEX_CATALOGUE_UPGRADE is review, so this gateway adopts a catalogue upgrade only through catalogue apply, even one its review allows.']);
  assert.match(refused.message, /catalogue apply --acknowledge/u);
  assert.deepEqual(await run.f.documents.read(), run.before);
  assert.equal(run.f.backups.size, 0);
});

test('an invalid TOKEDEX_CATALOGUE_UPGRADE refuses startup and writes nothing', async () => {
  const { full } = models();
  const run = await upgrade(full, testAuthorityOver(full), { env: { TOKEDEX_CATALOGUE_UPGRADE: 'always' } });
  await assert.rejects(run.start(), /TOKEDEX_CATALOGUE_UPGRADE must be auto or review \(got "always"\)/u);
  const long = await upgrade(full, testAuthorityOver(full), { env: { TOKEDEX_CATALOGUE_UPGRADE: `review${'x'.repeat(100)}` } });
  await assert.rejects(long.start(), (error: Error) => error.message.includes(`(got "review${'x'.repeat(34)}...")`));
  assert.deepEqual(await run.f.documents.read(), run.before);
});

for (const settingsChanged of [false, true]) test(`putting the replaced catalogue back lets the earlier build read the store again, settings changed after adoption=${settingsChanged}`, async () => {
  const { full, single } = models();
  const old = without(full, [single.groupId]);
  const run = await upgrade(old, testAuthorityOver(full));
  const store = run.f.open();
  const adopted = (await run.start(store))!;
  if (settingsChanged) await store.write(nextStoreState(adopted, { ...adopted, config: { ...adopted.config, upstreamErrorMessages: false } }));
  const earlier = () => createSplitConfigStore(run.f.documents, run.f.env, testAuthorityOver(old));
  const backupName = adopted.catalogueReports!.at(-1)!.backup;
  const refused = await earlier().readAtStartup().then(() => assert.fail('the earlier build started on the adopted catalogue'), (error: unknown) => error);
  assert.ok(refused instanceof CatalogueOutOfSync);
  assert.equal(refused.recovery, 'review');
  assert.match(refused.message, /^A newer release of the gateway upgraded this store/u);
  assert.ok(refused.message.includes(`This gateway's catalogue was kept as ${backupName}.`), refused.message);
  assert.match(refused.message, /1\. Roll forward: run the newer release/u);
  assert.match(refused.message, /2\. Or go back to this release: .*put the kept catalogue back/u);
  const status = await earlier().inspectCatalogueStartup!([]);
  assert.equal(status?.refusal?.message, refused.message, 'catalogue status says the same');
  // The command the refusal prints puts the kept catalogue back.
  const printed = /catalogue restore --backup '?([^' ]+)'? --acknowledge ([0-9a-f]{64})/u.exec(refused.message);
  assert.equal(printed?.[1], backupName, refused.message);
  await (await earlier().prepareCatalogueRestore(printed[1]!, printed[2]!)).persist();
  assert.equal((await run.f.documents.read()).catalogue, run.f.backups.get(backupName));
  const restored = (await earlier().readAtStartup())!;
  assert.equal(authoringDigest(restored.catalogueAuthoring!), authoringDigest(old));
  assert.equal(restored.config.upstreamErrorMessages, settingsChanged ? false : adopted.config.upstreamErrorMessages);
});

test('catalogue apply without the preview review digest is refused and writes nothing, whatever the verdict', async () => {
  const { full, single } = models();
  const dialect = single.clientDialectId;
  const automatic = await upgrade(without(full, [single.groupId]), testAuthorityOver(full));
  const stopped = await upgrade(full, testAuthorityOver(without(full, [single.groupId])),
    { aliases: { sourceEdits: {}, addresses: { [dialect]: { 'synthetic-alias': { target: { sourceGroupId: single.groupId }, replaces: null } } } } });
  for (const run of [automatic, stopped]) {
    assert.equal(run.review.detachedPlan, undefined, 'no router plan changes, so only the digest rule refuses');
    const backends = { configStore: run.f.open(), auditJournal: createInMemoryAuditJournal(), openAccessForReview: accessStore([]) } as unknown as Backends;
    await assert.rejects(runAdminCommand(['apply'], backends, run.f.env, run.f.current), /catalogue apply requires --acknowledge <reviewDigest> from catalogue preview/u);
    assert.deepEqual(await run.f.documents.read(), run.before);
    assert.equal(run.f.backups.size, 0);
    assert.deepEqual(await run.journal.readAll(), []);
  }
  assert.deepEqual([automatic.review.verdict, stopped.review.verdict], ['automatic', 'review']);
});

test('catalogue rebuild refuses a readable recognized predecessor even with its exact document hash, and writes nothing', async () => {
  const { full, single } = models();
  const run = await upgrade(full, testAuthorityOver(without(full, [single.groupId])));
  const digest = createHash('sha256').update(run.before.catalogue!).digest('hex');
  await assert.rejects(run.f.open().prepareCatalogueRebuild!(digest), /the stored catalogue is readable; use catalogue preview and catalogue apply --acknowledge <reviewDigest>/u);
  assert.deepEqual(await run.f.documents.read(), run.before);
  assert.equal(run.f.backups.size, 0);
});

for (const stored of ['unparseable', 'missing'] as const) test(`with TOKEDEX_CATALOGUE_UPGRADE=review, startup ${stored === 'missing' ? 'creates a missing catalogue' : 'stops on an unparseable catalogue and asks for catalogue rebuild'}`, async () => {
  const { full } = models();
  const f = await predecessorStore(full, { current: testAuthorityOver(full) });
  let pair: ConfigDocumentPair = { operator: (await f.documents.read()).operator!, ...(stored === 'missing' ? {} : { catalogue: '{ not json' }) };
  const backups = new Map<string, string>();
  const documents: ConfigDocumentPairStore = { ...f.documents, read: async () => ({ ...pair }),
    transaction(operation) {
      const mutation = operation(pair);
      if (mutation.catalogueBackup) backups.set(mutation.catalogueBackup.id, mutation.catalogueBackup.document);
      pair = { ...pair, ...(mutation.operator === undefined ? {} : { operator: mutation.operator }), ...(mutation.catalogue === undefined ? {} : { catalogue: mutation.catalogue }) };
      return Promise.resolve(mutation.result);
    } };
  const env = { ...f.env, TOKEDEX_CATALOGUE_UPGRADE: 'review' };
  const store = createSplitConfigStore(documents, env, f.installed);
  const before = { ...pair };
  const started = readCatalogueForStartup(store, () => createControlCoordinatorFromEnv(env, store.location, { journal: createInMemoryAuditJournal() }), async () => []);
  if (stored === 'missing') {
    assert.ok((await started) !== undefined);
    assert.ok(pair.catalogue !== undefined, 'the missing catalogue is created');
    return;
  }
  const refused = await started.then(() => assert.fail('startup rebuilt an unparseable catalogue in review mode'), (error: unknown) => error);
  assert.ok(refused instanceof CatalogueOutOfSync, String(refused));
  assert.equal(refused.recovery, 'rebuild');
  assert.match(refused.message, /catalogue rebuild --acknowledge [0-9a-f]{64}/u);
  assert.deepEqual(pair, before, 'nothing was written');
  assert.equal(backups.size, 0);
});

// Key scopes that read as `first` until `changeAfter` reads, then as one more scoped key.
function changingScopes(changeAfter: number) {
  let reads = 0;
  const first = accessStore([{ keyId: 'scoped-key', allowedModels: ['synthetic/other'] }]);
  const second = accessStore([{ keyId: 'scoped-key', allowedModels: ['synthetic/other'] }, { keyId: 'new-key', allowedModels: ['synthetic/another'] }]);
  return { open: () => (reads++ < changeAfter ? first : second)(), reads: () => reads };
}

test('a key scope change after the review refuses the catalogue apply under the access lock and writes nothing', async () => {
  const { full, single } = models();
  const f = await predecessorStore(full, { current: testAuthorityOver(without(full, [single.groupId])) });
  const before = await f.documents.read();
  // preview and apply's own review read the same scopes; the publication's re-read sees the new key.
  const scopes = changingScopes(2);
  const backends = { configStore: f.open(), auditJournal: createInMemoryAuditJournal(), openAccessForReview: scopes.open } as unknown as Backends;
  const preview = JSON.parse(await runAdminCommand(['preview'], backends, f.env, f.current)) as { reviewDigest: string };
  await assert.rejects(runAdminCommand(['apply', '--acknowledge', preview.reviewDigest], backends, f.env, f.current),
    /API key scopes changed after the review\. Nothing was changed; run tokedex-gateway catalogue preview again/u);
  assert.equal(scopes.reads(), 3);
  assert.deepEqual(await f.documents.read(), before);
  assert.equal(f.backups.size, 0);
  // A new preview binds the new scopes, and its apply publishes.
  const again = JSON.parse(await runAdminCommand(['preview'], backends, f.env, f.current)) as { reviewDigest: string };
  await runAdminCommand(['apply', '--acknowledge', again.reviewDigest], backends, f.env, f.current);
  assert.notEqual((await f.documents.read()).catalogue, before.catalogue);
});

test('startup reviews again when key scopes change between its review and its adoption', async () => {
  const { full, single } = models();
  const f = await predecessorStore(without(full, [single.groupId]), { current: testAuthorityOver(full) });
  const scopes = changingScopes(1);
  const keyScopes = () => readCatalogueKeyScopes(scopes.open);
  const store = f.open();
  const state = await readCatalogueForStartup(store, () => createControlCoordinatorFromEnv(f.env, store.location, { journal: createInMemoryAuditJournal() }), keyScopes);
  // review (old scopes), publication re-read (new: refused), second review (new), publication re-read (new: adopted).
  assert.equal(scopes.reads(), 4);
  assert.equal(state!.catalogueReports!.at(-1)!.verdict, 'automatic');
  assert.notEqual((await f.documents.read()).catalogue, undefined);
});

test('where the store reads keys inside its publication lock, the re-read uses that and opens no other read', async () => {
  const { full, single } = models();
  const lockedReads: string[] = [];
  const f = await predecessorStore(full, { current: testAuthorityOver(without(full, [single.groupId])),
    lockedKeys: async () => { lockedReads.push('locked'); return [{ keyId: 'scoped-key', type: 'inference', status: 'active', allowedModels: ['synthetic/other'], allowedProviders: null },
      { keyId: 'new-key', type: 'inference', status: 'active', allowedModels: ['synthetic/another'], allowedProviders: null }]; } });
  const before = await f.documents.read();
  const scopes = changingScopes(Number.POSITIVE_INFINITY);
  const backends = { configStore: f.open(), auditJournal: createInMemoryAuditJournal(), openAccessForReview: scopes.open } as unknown as Backends;
  const preview = JSON.parse(await runAdminCommand(['preview'], backends, f.env, f.current)) as { reviewDigest: string };
  await assert.rejects(runAdminCommand(['apply', '--acknowledge', preview.reviewDigest], backends, f.env, f.current), /API key scopes changed after the review/u);
  assert.deepEqual([scopes.reads(), lockedReads], [2, ['locked']], 'preview and apply read through the access store; the publication only through its lock');
  assert.deepEqual(await f.documents.read(), before);
});

test('catalogue rebuild refuses a known predecessor this build compares but no longer admits for serving, and writes nothing', async () => {
  const { full } = models();
  const run = await upgrade(leastBusyAuthoring(full).authoring, testAuthorityOver(full));
  assert.equal(run.review.verdict, 'automatic', 'preview compares the retired shape');
  const digest = createHash('sha256').update(run.before.catalogue!).digest('hex');
  await assert.rejects(run.f.open().prepareCatalogueRebuild!(digest), /the stored catalogue is readable; use catalogue preview and catalogue apply/u);
  assert.deepEqual(await run.f.documents.read(), run.before);
  assert.equal(run.f.backups.size, 0);
});

test('a key scoped to a built-in router counts the router on both sides: it loses the router when its members go, and nothing when unchanged', async () => {
  const installed = createInstalledCompiledGatewayAuthority();
  const router = installed.detachedRouters![0]!;
  const admitted = installed.admit(createAdminConfiguration(installed.authoring, undefined, undefined, installed.memberRoots).compiled, installed.authoring);
  const review = admitted.composition.admittedPlan!.detachedRouterReview as unknown as { routers: { id: string; row: { clientDialects: { clientDialectId: string; candidates: { groupId: string }[] }[] } }[] };
  const row = review.routers.find(({ id }) => id === router.modelGroupId)!.row;
  const scopes = await readCatalogueKeyScopes(accessStore([{ keyId: 'router-key', allowedModels: [router.publicModelId] }]));
  const unchanged = await upgrade(installed.authoring, installed, {}, scopes);
  assert.deepEqual(unchanged.review.scopedAccessLost, []);
  const members = row.clientDialects.flatMap(({ candidates }) => candidates.map(({ groupId }) => groupId));
  const emptied = await upgrade(installed.authoring, { ...installed, authoring: without(installed.authoring, members) }, {}, scopes);
  assert.deepEqual(emptied.review.scopedAccessLost, [{ keyId: 'router-key', addresses: row.clientDialects.map(({ clientDialectId }) => `${router.publicModelId} on ${clientDialectId}`).sort() }]);
  assert.ok(emptied.review.reasons.includes(`Key "router-key" would lose access to ${emptied.review.scopedAccessLost![0]!.addresses.join(', ')}.`));
});

test('a key scoped to a built-in router stops the upgrade when the stored router plan cannot be computed', async () => {
  const installed = createInstalledCompiledGatewayAuthority();
  const router = installed.detachedRouters![0]!;
  // Only the stored side fails to admit: its routers cannot be resolved for the comparison.
  const older = without(installed.authoring, [installed.memberRoots!.members[0]!]);
  const storedFails = { ...installed, admit: ((compiled, authoring) => {
    if (authoringDigest(authoring as never) === authoringDigest(older)) throw new Error('synthetic: the stored catalogue cannot be admitted');
    return installed.admit(compiled, authoring);
  }) as typeof installed.admit };
  const scoped = await upgrade(older, storedFails, {}, await readCatalogueKeyScopes(accessStore([{ keyId: 'router-key', allowedModels: [router.publicModelId] }, { keyId: 'other-key', allowedModels: ['synthetic/other'] }])));
  assert.deepEqual(scoped.review.scopedRoutersUncompared, ['router-key']);
  assert.ok(scoped.review.reasons.includes('Key "router-key" names a built-in router this gateway cannot compare with the stored catalogue, so it cannot check whether the key would lose it.'), scoped.review.reasons.join('\n'));
  const unscoped = await upgrade(older, storedFails, {}, []);
  assert.equal(unscoped.review.scopedRoutersUncompared, undefined);
});

test('a key scoped to a built-in router and a provider loses it when the provider leaves a member whose address the operator released', async () => {
  const installed = createInstalledCompiledGatewayAuthority();
  const compiled = createAdminConfiguration(installed.authoring, undefined, undefined, installed.memberRoots).compiled;
  const plan = installed.admit(compiled, installed.authoring).composition.admittedPlan!;
  const routerIds = new Set(installed.detachedRouters!.map(({ modelGroupId }) => modelGroupId));
  const providerOf = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment.providerId]));
  const groups = new Map(compiled.deploymentGroups.map((group) => [group.groupId, group]));
  const providers = (groupId: string) => new Set(groups.get(groupId)!.deploymentIds.map((id) => providerOf.get(id)!));
  const fallbacks = new Set(compiled.deploymentGroups.flatMap(({ routing }) => [...routing.fallbackRules.flatMap((rule) => rule.fallbackGroupIds), ...(routing.capabilityRoutes ?? []).map(({ groupId }) => groupId)]));
  // A member Group with a provider no other candidate of its router uses, and a host left once that provider goes.
  const picked = plan.modelGroups.filter(({ modelGroupId, providers: limit }) => routerIds.has(modelGroupId) && limit === undefined).flatMap((router) => router.clientDialects.flatMap((dialect) =>
    dialect.candidates.flatMap(({ groupId }) => {
      const group = groups.get(groupId)!;
      if (group.addressable === false || fallbacks.has(groupId) || providers(groupId).size < 2) return [];
      const others = new Set(dialect.candidates.filter((other) => other.groupId !== groupId).flatMap((other) => [...providers(other.groupId)]));
      return [...providers(groupId)].filter((provider) => !others.has(provider)).map((provider) => ({ router, dialect: dialect.clientDialectId, group, provider }));
    })))[0]!;
  // The operator released the member's own address: the runtime keeps it under its member-only id.
  const aliases = { sourceEdits: {}, addresses: { [picked.dialect]: { [picked.group.publicModelId]: { target: null, replaces: picked.group.groupId } } } };
  const scopes = await readCatalogueKeyScopes(accessStore([{ keyId: 'router-key', allowedModels: [picked.router.publicModelId], allowedProviders: [picked.provider] }]));
  const run = await upgrade(installed.authoring, { ...installed, authoring: droppingHost(installed.authoring, picked.group.groupId, picked.provider) }, { aliases } as never, scopes);
  assert.deepEqual(run.review.scopedAccessLost, [{ keyId: 'router-key', addresses: [`${picked.router.publicModelId} on ${picked.dialect}`] }]);
});

test('a key scoped to a built-in router stops the upgrade when this build derives a different router plan than the store served', async () => {
  const installed = createInstalledCompiledGatewayAuthority();
  const router = installed.detachedRouters![0]!;
  const scopes = await readCatalogueKeyScopes(accessStore([{ keyId: 'router-key', allowedModels: [router.publicModelId] }, { keyId: 'other-key', allowedModels: ['synthetic/other'] }]));
  // The earlier build's router inputs differed, so the plan it stored is not the one this build derives from that catalogue.
  const changed = await upgrade(installed.authoring, installed, { storedPlanDigest: `sha256:${'1'.repeat(64)}` }, scopes);
  assert.deepEqual(changed.review.scopedRoutersUncompared, ['router-key']);
  assert.equal(changed.review.verdict, 'review');
  const same = await upgrade(installed.authoring, installed, {}, scopes);
  assert.deepEqual([same.review.scopedRoutersUncompared, same.review.verdict], [undefined, 'automatic']);
});

test('an unverified stored router plan stops a key naming a reserved address this build no longer ships', async () => {
  const installed = createInstalledCompiledGatewayAuthority();
  const retired = `${RESERVED_ADDRESS_PREFIX}synthetic-retired-router`;
  assert.ok(!installed.detachedRouters!.some(({ publicModelId }) => publicModelId === retired));
  const scopes = await readCatalogueKeyScopes(accessStore([{ keyId: 'retired-key', allowedModels: [retired] }, { keyId: 'other-key', allowedModels: ['synthetic/other'] }]));
  const run = await upgrade(installed.authoring, installed, { storedPlanDigest: `sha256:${'1'.repeat(64)}` }, scopes);
  assert.deepEqual(run.review.scopedRoutersUncompared, ['retired-key']);
});

test('an operator approval bound to the stored publication is the plan compared, whatever the catalogue document says', async () => {
  const installed = createInstalledCompiledGatewayAuthority();
  const router = installed.detachedRouters![0]!;
  const scopes = await readCatalogueKeyScopes(accessStore([{ keyId: 'router-key', allowedModels: [router.publicModelId] }]));
  // The catalogue document names the derived plan, but the bound approval names another: the store served that one.
  const approvedOther = await upgrade(installed.authoring, installed, { planApproval: `sha256:${'2'.repeat(64)}` }, scopes);
  assert.deepEqual(approvedOther.review.scopedRoutersUncompared, ['router-key']);
  // The catalogue document has no plan digest, and the bound approval names the derived plan: its routers are compared.
  const admitted = installed.admit(createAdminConfiguration(installed.authoring, undefined, undefined, installed.memberRoots).compiled, installed.authoring);
  const review = admitted.composition.admittedPlan!.detachedRouterReview as unknown as { routers: { id: string; row: { clientDialects: { candidates: { groupId: string }[] }[] } }[] };
  const members = review.routers.find(({ id }) => id === router.modelGroupId)!.row.clientDialects.flatMap(({ candidates }) => candidates.map(({ groupId }) => groupId));
  const emptied = await upgrade(installed.authoring, { ...installed, authoring: without(installed.authoring, members) }, { storedPlanDigest: null, planApproval: 'derived' }, scopes);
  assert.equal(emptied.review.scopedRoutersUncompared, undefined);
  assert.deepEqual(emptied.review.scopedAccessLost!.map(({ keyId }) => keyId), ['router-key']);
});
