import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createInMemoryAuditJournal, type ConfigDocumentPair, type ConfigDocumentPairStore } from '@tokedex/ports';
import { contentDigest, TenantConfigurationSchema, type CompiledProviderConfiguration, type JsonValue } from '@tokedex/provider-configuration';
import { catalogueChangeCounts, catalogueChangeLine } from '@tokedex/gateway-dashboard/client';
import { readCatalogueKeyScopes, type CatalogueKeyScopes } from './catalogue-key-scopes.js';
import { accessStore, droppingHost, models, without } from './catalogue-upgrade.fixtures.js';
import { predecessorStore } from './predecessor-store.fixtures.js';
import { COOLDOWN, leastBusyAuthoring } from './retired-catalogue-shapes.fixtures.js';
import { CatalogueOutOfSync, catalogueReviewSummary, createSplitConfigStore, exposureSummaryOf } from './split-store.js';
import { nextStoreState } from './store-state.js';
import { authoringDigest } from '../compiled/admin-configuration.js';
import type { CompiledGatewayAuthoring } from '../compiled/authoring.js';
import { createAdminConfiguration } from '../compiled/admin-configuration.js';
import { RESERVED_ADDRESS_PREFIX } from '../compiled/operator/declarations.js';
import type { InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { builtInRouterTestAuthority, testAuthorityOver } from '../compiled/installed-authority.fixtures.js';
import { createControlCoordinatorFromEnv } from '../control-plane/mutation-coordinator.js';
import { createCatalogueRecoveryApp, readCatalogueForStartup } from '../runtime/catalogue-recovery.js';
import { pendingMigrationsCheck, runAdminCommand, runCatalogueCommand } from '../compiled/admin-command.js';
import { createBackendsFromEnv, type Backends } from '../runtime/backends.js';
import { formatCatalogueResult } from '../cli-terminal.js';

type Options = NonNullable<Parameters<typeof predecessorStore>[1]>;

/** A store an earlier build left with `old`, started by a build installing `current`, with these access-store key scopes. */
async function upgrade(old: CompiledGatewayAuthoring, current: Options['current'], options: Omit<Options, 'current' | 'warn'> = {}, keyScopes: CatalogueKeyScopes | 'no reader' = []) {
  const warnings: string[] = [];
  const f = await predecessorStore(old, { ...options, ...(current === undefined ? {} : { current }), warn: (message) => warnings.push(message) });
  const before = await f.documents.read();
  const journal = createInMemoryAuditJournal();
  const start = (store = f.open()) => readCatalogueForStartup(store, () => createControlCoordinatorFromEnv(f.env, store.location, { journal }),
    keyScopes === 'no reader' ? undefined : async () => keyScopes);
  const { review, candidate, modelChanges } = await f.open().prepareCatalogueReplacement(keyScopes === 'no reader' ? 'unavailable' : keyScopes);
  assert.deepEqual(await f.documents.read(), before, 'preview writes nothing');
  return { f, before, start, review, candidate, modelChanges, warnings, journal, env: { ...f.env, ...options.env } };
}

/** What the build that published `authoring` recorded it served, as this build derives the plan. */
function servedSummary(installed: InstalledCompiledGatewayAuthority, authoring: CompiledGatewayAuthoring) {
  const admitted = installed.admit(createAdminConfiguration(authoring, undefined, undefined, installed.memberRoots).compiled, authoring);
  return exposureSummaryOf(admitted, installed.detachedRouters!);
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
  assert.deepEqual(JSON.parse(run.warnings[0]!), { event: 'catalogue_adopted', verdict: 'automatic', report: report.id,
    source: report.source, target: report.target, backup: report.backup });
  assert.deepEqual(run.warnings.slice(1), ["Catalogue updated: 1 model added, 0 changed, 0 removed. The dashboard's catalogue banner and `catalogue status --json` show what changed for each model."],
    'a person reading the log gets one sentence after the structured line');
  const published = await run.f.documents.read();
  assert.deepEqual((await run.start())!.catalogueReports, state.catalogueReports, 'a restart reads the adopted catalogue');
  assert.deepEqual(await run.f.documents.read(), published, 'and writes nothing');
});

test('each model change is described outside the digested review: in the stop message and the report, and the digest covers the review alone', async () => {
  const { full } = models();
  const deployments = (testAuthorityOver(full).authority.input as CompiledProviderConfiguration).deployments;
  const providerOf = (id: string) => deployments.find((deployment) => deployment.deploymentId === id)!.providerId;
  const group = TenantConfigurationSchema.parse(full.tenantConfiguration).deploymentGroups
    .find((entry) => entry.addressable !== false && new Set(entry.deploymentIds.map(providerOf)).size >= 2)!;
  const dropped = providerOf(group.deploymentIds[0]!);
  const run = await upgrade(full, testAuthorityOver(droppingHost(full, group.groupId, dropped)), { env: { TOKEDEX_CATALOGUE_UPGRADE: 'review' } });
  const { reviewDigest, ...review } = run.review;
  assert.equal(Object.hasOwn(run.review, 'modelChanges'), false, 'the description is beside the digested review, never in it');
  assert.equal(reviewDigest, contentDigest('gateway-catalogue/review.v1', review as unknown as JsonValue), 'the digest is over the review, which holds no description');
  const line = run.modelChanges?.map(catalogueChangeLine).find((entry) => entry.startsWith(`${group.publicModelId} (`));
  assert.ok(line?.includes(`no longer served by ${dropped}`), String(line));
  const refused = await run.start().then(() => assert.fail('review mode adopted the upgrade'), (error: unknown) => error);
  assert.ok(refused instanceof CatalogueOutOfSync && refused.message.includes(`  - ${line}`), String(refused));
  const backends = { configStore: run.f.open(), openAccessForReview: async () => ({ store: { load: async () => ({ revision: 1, keys: [], entities: [] }) }, close: async () => {} }) } as unknown as Backends;
  const checked = JSON.parse(await runAdminCommand(['check'], backends, run.env, run.f.current)) as { outcome: string; message: string };
  assert.equal(checked.outcome, 'needs-approval');
  assert.ok(checked.message.includes(`  - ${line}`) && checked.message.includes('The check changed nothing') && !checked.message.includes('Inference and administration are unavailable'),
    'beside a serving gateway, the check says nothing has stopped');
  assert.deepEqual(run.candidate.catalogueReports!.at(-1)!.modelChanges, run.modelChanges);
  // Preview counts models as the check and the banner do, not addresses.
  const preview = formatCatalogueResult({ color: false, width: 100, home: '/home/operator' }, 'catalogue.preview', { review: { ...run.review, modelChanges: run.modelChanges } });
  const { added, changed, removed } = catalogueChangeCounts(run.modelChanges!);
  assert.match(preview ?? '', new RegExp(`Model changes[\\s\\S]*Added\\s+${added}[\\s\\S]*Changed\\s+${changed}[\\s\\S]*Removed\\s+${removed}`, 'u'), preview);
});

test('a model that gains a protocol is changed, not added, in the report as in its description', async () => {
  const { full, multi } = models();
  const run = await upgrade(without(full, [multi[0]!.groupId]), testAuthorityOver(full));
  const report = (await run.start())!.catalogueReports!.at(-1)!;
  assert.ok(!report.modelsAdded.includes(multi[0]!.publicModelId), String(report.modelsAdded));
  assert.equal(report.modelChanges?.find(({ publicModelId }) => publicModelId === multi[0]!.publicModelId)?.change, 'changed');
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
  const installed = builtInRouterTestAuthority();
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
  const installed = builtInRouterTestAuthority();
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

test('catalogue apply and status list a custom model the new catalogue serves instead', async () => {
  const { full, single } = models();
  const run = await upgrade(without(full, [single.groupId]), testAuthorityOver(full), { customModels: [{ publicModelId: single.publicModelId,
    baseUrl: 'http://synthetic.test:8000', upstreamModelId: 'synthetic-upstream', protocol: 'openai.chat-completions',
    credential: { environment: 'SYNTHETIC_OPERATOR_KEY' }, price: { free: true } }] });
  const backends = { configStore: run.f.open(), auditJournal: createInMemoryAuditJournal(),
    openAccessForReview: async () => ({ store: { load: async () => ({ revision: 1, keys: [], entities: [] }) }, close: async () => {} }) } as unknown as Backends;
  const applied = JSON.parse(await runAdminCommand(['apply', '--acknowledge', run.review.reviewDigest], backends, run.env, run.f.current)) as { customModelsShadowed: string[] };
  assert.deepEqual(applied.customModelsShadowed, [single.publicModelId]);
  const status = JSON.parse(await runAdminCommand(['status'], { ...backends, configStore: run.f.open() } as Backends, run.env, run.f.current)) as { customModelsShadowed: string[] };
  assert.deepEqual(status.customModelsShadowed, [single.publicModelId]);
  // On a terminal too, not only with --json.
  const style = { color: false, width: 100, home: '/home/operator' };
  for (const shown of [formatCatalogueResult(style, 'catalogue.apply', { outcome: applied }), formatCatalogueResult(style, 'catalogue.status', { status })]) {
    assert.ok(shown?.includes(`Custom models the catalogue serves instead`) && shown.includes(`  · ${single.publicModelId}`), shown);
  }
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
  assert.deepEqual(refused.reasons, ['TOKEDEX_CATALOGUE_UPGRADE is review, so this gateway adopts a catalogue upgrade only when it is approved, even one its review allows.']);
  assert.match(refused.message, /catalogue apply --acknowledge/u);
  assert.deepEqual(await run.f.documents.read(), run.before);
  assert.equal(run.f.backups.size, 0);
});

test('startup adopts an upgrade that needs review when TOKEDEX_CATALOGUE_ACKNOWLEDGE is its review digest, and a stale digest applies nothing', async () => {
  const { full, single } = models();
  const dialect = single.clientDialectId;
  const options = { aliases: { sourceEdits: {}, addresses: { [dialect]: { 'synthetic-alias': { target: { sourceGroupId: single.groupId }, replaces: null } } } } };
  const stale = await upgrade(full, testAuthorityOver(without(full, [single.groupId])), { ...options, env: { TOKEDEX_CATALOGUE_ACKNOWLEDGE: `sha256:${'0'.repeat(64)}` } });
  const refused = await stale.start().then(() => assert.fail('a stale approval adopted the upgrade'), (error: unknown) => error);
  assert.ok(refused instanceof CatalogueOutOfSync);
  assert.equal(refused.pending?.reviewDigest, stale.review.reviewDigest);
  assert.ok(refused.message.includes(`Review digest: ${stale.review.reviewDigest}`));
  assert.ok(refused.message.includes(`--set catalogue.acknowledge=${stale.review.reviewDigest}`));
  assert.ok(refused.message.includes(`TOKEDEX_CATALOGUE_ACKNOWLEDGE is sha256:${'0'.repeat(64)}, which approves another review, so nothing was applied.`));
  assert.ok(refused.message.includes(`Entries disabled: 1 (address ${dialect}/synthetic-alias)`), refused.message);
  assert.deepEqual(await stale.f.documents.read(), stale.before, 'nothing was written');
  assert.equal(stale.f.backups.size, 0);
  // The recovery listener serves the digest and how to approve it, without the stored entries the log lists.
  const { message } = await (await createCatalogueRecoveryApp(refused.recovery, refused.pending).request('/readyz')).json() as { message: string };
  assert.ok(message.includes(`--set catalogue.acknowledge=${stale.review.reviewDigest}`), message);
  assert.ok(!message.includes('synthetic-alias'));

  // The same store, restarted with the digest it printed.
  const warnings: string[] = [];
  const approved = createSplitConfigStore(stale.f.documents, { ...stale.env, TOKEDEX_CATALOGUE_ACKNOWLEDGE: stale.review.reviewDigest }, stale.f.installed, (line) => warnings.push(line));
  const { catalogueReports: adoptedReports, ...adopted } = (await stale.start(approved))!;
  const { catalogueReports: _reports, ...candidate } = stale.candidate;
  assert.deepEqual(adopted, candidate, 'startup installs exactly the candidate catalogue apply would write');
  assert.equal(stale.f.backups.get(adoptedReports!.at(-1)!.backup), stale.before.catalogue);
  expect(JSON.parse(warnings[0]!)).toMatchObject({ event: 'catalogue_adopted', verdict: 'review', approvedBy: 'TOKEDEX_CATALOGUE_ACKNOWLEDGE', reviewDigest: stale.review.reviewDigest });
});

test('catalogue check decides as startup does, and writes nothing', async () => {
  const { full, single } = models();
  const dialect = single.clientDialectId;
  const options = { aliases: { sourceEdits: {}, addresses: { [dialect]: { 'synthetic-alias': { target: { sourceGroupId: single.groupId }, replaces: null } } } } };
  const check = async (run: Awaited<ReturnType<typeof upgrade>>, env: Record<string, string> = {}) => {
    const configStore = createSplitConfigStore(run.f.documents, { ...run.env, ...env }, run.f.installed);
    const backends = { configStore, openAccessForReview: async () => ({ store: { load: async () => ({ revision: 1, keys: [], entities: [] }) }, close: async () => {} }) } as unknown as Backends;
    const result = JSON.parse(await runAdminCommand(['check'], backends, { ...run.env, ...env }, run.f.current)) as { outcome: string; changes: boolean; reviewDigest?: string; message: string };
    assert.deepEqual(await run.f.documents.read(), run.before, 'check writes nothing');
    return result;
  };
  const automatic = await upgrade(without(full, [single.groupId]), testAuthorityOver(full));
  const adopts = await check(automatic);
  assert.deepEqual([adopts.outcome, adopts.changes, adopts.reviewDigest], ['adopts', true, automatic.review.reviewDigest]);
  // An upgrade that needs no person is still described before startup adopts it, exactly as the adopted report records it.
  const report = (await automatic.start())!.catalogueReports!.at(-1)!;
  assert.equal(adopts.message, ['Startup adopts this image\'s catalogue: its review finds nothing that needs a person.', '', 'What changes:',
    ...catalogueReviewSummary(automatic.review, report.modelChanges).map((line) => `  - ${line}`)].join('\n'));
  assert.ok(adopts.message.includes(`  - ${single.publicModelId} (${dialect}): added`), adopts.message);
  const stopped = await upgrade(full, testAuthorityOver(without(full, [single.groupId])), options);
  const pending = await check(stopped);
  assert.deepEqual([pending.outcome, pending.changes, pending.reviewDigest], ['needs-approval', false, stopped.review.reviewDigest]);
  assert.ok(pending.message.includes(`--set catalogue.acknowledge=${stopped.review.reviewDigest}`));
  const approved = await check(stopped, { TOKEDEX_CATALOGUE_ACKNOWLEDGE: stopped.review.reviewDigest });
  assert.deepEqual([approved.outcome, approved.changes, approved.reviewDigest], ['acknowledged', true, stopped.review.reviewDigest]);
  assert.ok(approved.message.endsWith(['', 'What changes:', ...catalogueReviewSummary(stopped.review, stopped.modelChanges).map((line) => `  - ${line}`)].join('\n')),
    'an approved upgrade is described too');
  const unrecognized = await upgrade(full, testAuthorityOver(without(full, [single.groupId])), { knownPredecessor: false });
  assert.equal((await check(unrecognized)).outcome, 'refused');
});

test('catalogue check on a database behind this image says whether startup migrates first or the migration Job must run', () => {
  for (const env of [{}, { TOKEDEX_DATABASE_MIGRATE: 'auto' }]) {
    const { outcome, changes, message } = pendingMigrationsCheck(env);
    assert.deepEqual([outcome, changes], ['migrates-first', true]);
    assert.match(message, /migrations this image applies at startup/u);
  }
  for (const mode of ['check', 'off']) {
    const { outcome, changes, message } = pendingMigrationsCheck({ TOKEDEX_DATABASE_MIGRATE: mode });
    assert.deepEqual([outcome, changes], ['migrations-pending', false]);
    assert.ok(message.includes(`TOKEDEX_DATABASE_MIGRATE=${mode} startup refuses them. Run the migration Job (tokedex-gateway migrate) first`), message);
  }
});

test('an invalid TOKEDEX_CATALOGUE_ACKNOWLEDGE refuses startup and check on every path, even an unreadable catalogue, and writes nothing', async () => {
  const { full, single } = models();
  const run = await upgrade(without(full, [single.groupId]), testAuthorityOver(full), { env: { TOKEDEX_CATALOGUE_ACKNOWLEDGE: 'yes' } });
  await assert.rejects(run.start(), /TOKEDEX_CATALOGUE_ACKNOWLEDGE must be the review digest/u);
  assert.deepEqual(await run.f.documents.read(), run.before);
  // A catalogue startup would otherwise rebuild.
  await run.f.documents.transaction(() => ({ catalogue: '{ not a catalogue', result: undefined }));
  const corrupt = await run.f.documents.read();
  await assert.rejects(run.start(), /TOKEDEX_CATALOGUE_ACKNOWLEDGE must be the review digest/u);
  const backends = { configStore: run.f.open(), openAccessForReview: async () => ({ store: { load: async () => ({ revision: 1, keys: [], entities: [] }) }, close: async () => {} }) } as unknown as Backends;
  await assert.rejects(runAdminCommand(['check'], backends, run.env, run.f.current), /TOKEDEX_CATALOGUE_ACKNOWLEDGE must be the review digest/u);
  assert.deepEqual(await run.f.documents.read(), corrupt, 'the unreadable catalogue was not rebuilt');
  assert.equal(run.f.backups.size, 0);
  // Startup and check both open their backends here: the value is refused before any store is opened or migrated.
  const home = join(await mkdtemp(join(tmpdir(), 'tokedex-ack-')), 'store');
  await assert.rejects(createBackendsFromEnv({ TOKEDEX_CATALOGUE_ACKNOWLEDGE: 'yes' }, { storePath: home }), /TOKEDEX_CATALOGUE_ACKNOWLEDGE must be the review digest/u);
  assert.equal(existsSync(home), false, 'no store was opened');
  // check opens with migrations off, yet a TOKEDEX_DATABASE_MIGRATE startup refuses refuses it too, before opening anything.
  await assert.rejects(runCatalogueCommand(['check'], { TOKEDEX_DATABASE_MIGRATE: 'always' }, () => undefined, undefined, 'off'), /TOKEDEX_DATABASE_MIGRATE must be auto, check or off/u);
});

test('a read-only catalogue command opens no Redis, so a Redis outage does not fail the check before an upgrade', async () => {
  const home = join(await mkdtemp(join(tmpdir(), 'tokedex-redis-')), 'config.json');
  // Nothing listens on port 1: opening Redis would fail.
  const env = { TOKEDEX_REDIS_URL: 'redis://127.0.0.1:1' };
  const backends = await createBackendsFromEnv(env, { storePath: home, readOnly: true, warn: () => undefined });
  try { assert.ok(backends.describe().includes('continuation: not opened (read-only)')); }
  finally { await backends.close(); }
});

test('an approval of another review does not count: an upgrade that needs none is adopted, and the unused value is reported', async () => {
  const { full, single } = models();
  const stale = `sha256:${'0'.repeat(64)}`;
  const run = await upgrade(without(full, [single.groupId]), testAuthorityOver(full), { env: { TOKEDEX_CATALOGUE_ACKNOWLEDGE: stale } });
  assert.equal(run.review.verdict, 'automatic');
  const backends = { configStore: run.f.open(), openAccessForReview: async () => ({ store: { load: async () => ({ revision: 1, keys: [], entities: [] }) }, close: async () => {} }) } as unknown as Backends;
  const checked = JSON.parse(await runAdminCommand(['check'], backends, run.env, run.f.current)) as { outcome: string; message: string };
  assert.equal(checked.outcome, 'adopts', 'not acknowledged');
  assert.ok(checked.message.includes(`TOKEDEX_CATALOGUE_ACKNOWLEDGE is ${stale}, which approves another review; it approves nothing here.`), checked.message);
  await run.start();
  const events = run.warnings.filter((line) => line.startsWith('{')).map((line) => JSON.parse(line) as { event: string; configured?: string; approvedBy?: string });
  assert.deepEqual(events.find(({ event }) => event === 'catalogue_acknowledgement_unused')?.configured, stale);
  assert.equal(events.find(({ event }) => event === 'catalogue_adopted')?.approvedBy, undefined, 'the stale value is not recorded as the approval');
  // An adoption the audited owner refuses publishes nothing, so nothing says it was adopted.
  const refused = await upgrade(without(full, [single.groupId]), testAuthorityOver(full), { env: { TOKEDEX_CATALOGUE_ACKNOWLEDGE: stale } });
  await assert.rejects(refused.f.open().readAtStartup(async () => { throw new Error('audit policy refused the write'); }, async () => []), /audit policy refused/u);
  assert.deepEqual(refused.warnings, []);
  assert.deepEqual(await refused.f.documents.read(), refused.before);
});

test('catalogue check reports a missing or unreadable catalogue as a change, as startup writes one', async () => {
  const { full } = models();
  const run = await upgrade(full, testAuthorityOver(full));
  const check = async () => {
    const backends = { configStore: run.f.open(), openAccessForReview: async () => ({ store: { load: async () => ({ revision: 1, keys: [], entities: [] }) }, close: async () => {} }) } as unknown as Backends;
    return JSON.parse(await runAdminCommand(['check'], backends, run.env, run.f.current)) as { outcome: string; changes: boolean };
  };
  await run.f.documents.transaction(() => ({ catalogue: '{ not a catalogue', result: undefined }));
  assert.deepEqual(await check(), { outcome: 'adopts', changes: true, message: 'Startup rebuilds the stored catalogue, which this gateway cannot read, from this image\'s catalogue, keeping the unreadable one as a backup.' });
  // The operator document without any catalogue document beside it.
  const { operator } = await run.f.documents.read();
  const missing = createSplitConfigStore({ ...run.f.documents, read: async () => (operator === undefined ? {} : { operator }) }, run.env, run.f.installed);
  const backends = { configStore: missing, openAccessForReview: async () => ({ store: { load: async () => ({ revision: 1, keys: [], entities: [] }) }, close: async () => {} }) } as unknown as Backends;
  const created = JSON.parse(await runAdminCommand(['check'], backends, run.env, run.f.current)) as { outcome: string; changes: boolean };
  assert.deepEqual([created.outcome, created.changes], ['adopts', true]);
  // Saved settings this build cannot serve refuse check as they refuse the startup that would write the catalogue.
  const unsupported = JSON.stringify({ ...JSON.parse(operator!) as object, schemaVersion: 'operator-configuration.v0' });
  const refusing = createSplitConfigStore({ ...run.f.documents, read: async () => ({ operator: unsupported }) }, run.env, run.f.installed);
  const refusingBackends = { configStore: refusing, openAccessForReview: async () => ({ store: { load: async () => ({ revision: 1, keys: [], entities: [] }) }, close: async () => {} }) } as unknown as Backends;
  await assert.rejects(runAdminCommand(['check'], refusingBackends, run.env, run.f.current), /operator configuration must use/u);
  await assert.rejects(refusing.readAtStartup(), /operator configuration must use/u);
});

test('an invalid TOKEDEX_CATALOGUE_UPGRADE refuses startup and writes nothing', async () => {
  const { full } = models();
  const run = await upgrade(full, testAuthorityOver(full), { env: { TOKEDEX_CATALOGUE_UPGRADE: 'always' } });
  await assert.rejects(run.start(), /TOKEDEX_CATALOGUE_UPGRADE must be auto or review \(got "always"\)/u);
  const long = await upgrade(full, testAuthorityOver(full), { env: { TOKEDEX_CATALOGUE_UPGRADE: `review${'x'.repeat(100)}` } });
  await assert.rejects(long.start(), (error: Error) => error.message.includes(`(got "review${'x'.repeat(34)}...")`));
  assert.deepEqual(await run.f.documents.read(), run.before);
});

test('a release two catalogues behind the store refuses to start and names the backup of its own catalogue', async () => {
  const { full, single, multi } = models();
  const first = without(full, [single.groupId, multi[0]!.groupId]);
  const second = without(full, [single.groupId]);
  const run = await upgrade(first, testAuthorityOver(second));
  const backupName = (await run.start())!.catalogueReports!.at(-1)!.backup;
  const third = testAuthorityOver(full);
  const latest = createSplitConfigStore(run.f.documents, run.f.env, { ...third,
    cataloguePredecessors: { target: authoringDigest(full), predecessors: [{ digest: authoringDigest(second) }] } });
  assert.equal(authoringDigest((await readCatalogueForStartup(latest, () => createControlCoordinatorFromEnv(run.f.env, latest.location, { journal: run.journal }), async () => []))!.catalogueAuthoring!), authoringDigest(full));
  const refused = await createSplitConfigStore(run.f.documents, run.f.env, testAuthorityOver(first)).readAtStartup()
    .then(() => assert.fail('the first release started on a store two catalogues ahead'), (error: unknown) => error);
  assert.ok(refused instanceof CatalogueOutOfSync);
  assert.match(refused.message, /^A newer release of the gateway upgraded this store/u);
  assert.ok(refused.message.includes(`This gateway's catalogue was kept as ${backupName}.`), refused.message);
});

test('a release refuses a store a later release republished an earlier catalogue on, though it lists that catalogue as a predecessor', async () => {
  const { full, single } = models();
  const earlier = without(full, [single.groupId]);
  // The store holds this release's catalogue; a later release republishes the earlier one over it.
  const run = await upgrade(full, testAuthorityOver(earlier));
  const backupName = (await run.start())!.catalogueReports!.at(-1)!.backup;
  const republished = await run.f.documents.read();
  // This release lists the republished catalogue as a predecessor, but the store records that this release's was replaced.
  const self = createSplitConfigStore(run.f.documents, run.f.env, { ...testAuthorityOver(full),
    cataloguePredecessors: { target: authoringDigest(full), predecessors: [{ digest: authoringDigest(earlier) }] } });
  const refused = await readCatalogueForStartup(self, () => createControlCoordinatorFromEnv(run.f.env, self.location, { journal: run.journal }), async () => [])
    .then(() => assert.fail('the release overwrote the catalogue a later release published'), (error: unknown) => error);
  assert.ok(refused instanceof CatalogueOutOfSync && refused.pending !== undefined, String(refused));
  assert.ok(refused.reasons[0]!.includes(`keeping this gateway's at ${backupName}`), refused.reasons[0]);
  assert.match(refused.reasons[0]!, /If that release is newer than this one, run it instead/u);
  assert.deepEqual(await run.f.documents.read(), republished, 'nothing was written');
  // The digests cannot tell this release from a later one shipping the same catalogue again, which an operator
  // approves: it is adopted then, never on its own.
  const approved = createSplitConfigStore(run.f.documents, { ...run.f.env, TOKEDEX_CATALOGUE_ACKNOWLEDGE: refused.pending.reviewDigest }, { ...testAuthorityOver(full),
    cataloguePredecessors: { target: authoringDigest(full), predecessors: [{ digest: authoringDigest(earlier) }] } });
  const adopted = await readCatalogueForStartup(approved, () => createControlCoordinatorFromEnv(run.f.env, approved.location, { journal: run.journal }), async () => []);
  assert.equal(authoringDigest(adopted!.catalogueAuthoring!), authoringDigest(full));
});

test('the stop message says the model changes are unknown when the review cannot compare, and lists custom models a change breaks', () => {
  const review = { added: null, removed: null, changed: null, customModelsShadowed: null, customModelsUnavailable: null, customRouterMembersLost: [], disabled: [] };
  assert.deepEqual(catalogueReviewSummary(review as unknown as Parameters<typeof catalogueReviewSummary>[0]),
    ['Model changes unknown: this gateway cannot compare the stored catalogue with its own.']);
  const compared = { ...review, added: [], removed: [], changed: [], customModelsShadowed: [], customModelsUnavailable: [{ publicModelId: 'acme/custom', reason: 'provider removed' }],
    customRouterMembersLost: [{ modelGroupId: 'team-router', customModel: 'acme/custom' }] };
  assert.deepEqual(catalogueReviewSummary(compared as unknown as Parameters<typeof catalogueReviewSummary>[0]),
    ['Custom models losing their provider: 1 (acme/custom)', 'Custom router members lost: 1 (acme/custom in team-router)']);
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

test('a key scoped to a built-in router is judged on the stored exposure summary when the stored router plan cannot be computed', async () => {
  const installed = builtInRouterTestAuthority();
  const router = installed.detachedRouters![0]!;
  // Only the stored side fails to admit: its routers cannot be resolved for the comparison.
  const older = without(installed.authoring, [installed.memberRoots!.members[0]!]);
  const storedFails = { ...installed, admit: ((compiled, authoring) => {
    if (authoringDigest(authoring as never) === authoringDigest(older)) throw new Error('synthetic: the stored catalogue cannot be admitted');
    return installed.admit(compiled, authoring);
  }) as typeof installed.admit };
  const scopes = await readCatalogueKeyScopes(accessStore([{ keyId: 'router-key', allowedModels: [router.publicModelId] }, { keyId: 'other-key', allowedModels: ['synthetic/other'] }]));
  const scoped = await upgrade(older, storedFails, { exposureSummary: servedSummary(installed, older) }, scopes);
  assert.equal(scoped.review.scopedRoutersUncompared, undefined);
  assert.ok(!scoped.review.scopedAccessLost!.some(({ keyId }) => keyId === 'router-key'), 'the new plan still serves what the store served');
  assert.ok(!scoped.review.reasons.some((reason) => reason.includes('"router-key"')), scoped.review.reasons.join('\n'));
  const unsummarised = await upgrade(older, storedFails, { exposureSummary: null }, scopes);
  assert.deepEqual(unsummarised.review.scopedRoutersUncompared, ['router-key']);
  assert.ok(unsummarised.review.reasons.includes('Key "router-key" names a built-in router this gateway cannot compare with the stored catalogue, so it cannot check whether the key would lose it.'), unsummarised.review.reasons.join('\n'));
  const unscoped = await upgrade(older, storedFails, { exposureSummary: null }, []);
  assert.equal(unscoped.review.scopedRoutersUncompared, undefined);
});

test('a key scoped to a built-in router and a provider loses it when the provider leaves a member whose address the operator released', async () => {
  const installed = builtInRouterTestAuthority();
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

test('from an earlier build, a key scoped to a built-in router adopts the upgrade while the new plan serves what the store served, and stops when it would lose it', async () => {
  const installed = builtInRouterTestAuthority();
  const router = installed.detachedRouters![0]!;
  const scopes = await readCatalogueKeyScopes(accessStore([{ keyId: 'router-key', allowedModels: [router.publicModelId] }, { keyId: 'other-key', allowedModels: ['synthetic/other'] }]));
  // The earlier build resolved its routers under its own router authority, so this build cannot re-derive the plan it stored.
  const served = await upgrade(installed.authoring, installed, {}, scopes);
  assert.deepEqual([served.review.scopedRoutersUncompared, served.review.scopedAccessLost, served.review.verdict], [undefined, [], 'automatic']);
  const admitted = installed.admit(createAdminConfiguration(installed.authoring, undefined, undefined, installed.memberRoots).compiled, installed.authoring);
  const review = admitted.composition.admittedPlan!.detachedRouterReview as unknown as { routers: { id: string; row: { clientDialects: { candidates: { groupId: string }[] }[] } }[] };
  const members = review.routers.find(({ id }) => id === router.modelGroupId)!.row.clientDialects.flatMap(({ candidates }) => candidates.map(({ groupId }) => groupId));
  const emptied = await upgrade(installed.authoring, { ...installed, authoring: without(installed.authoring, members) }, {}, scopes);
  const addresses = Object.keys(servedSummary(installed, installed.authoring).routers[router.publicModelId]!).map((dialect) => `${router.publicModelId} on ${dialect}`).sort();
  assert.deepEqual(emptied.review.scopedAccessLost, [{ keyId: 'router-key', addresses }]);
  assert.ok(emptied.review.reasons.includes(`Key "router-key" would lose access to ${addresses.join(', ')}.`), emptied.review.reasons.join('\n'));
  await assertStops(emptied, /Key "router-key" would lose access to /u);
});

test('from an earlier build, a key loses a client dialect the store served its built-in router on that the new router authority no longer declares', async () => {
  const installed = builtInRouterTestAuthority();
  const router = installed.detachedRouters![0]!;
  const older = without(installed.authoring, [installed.memberRoots!.members[0]!]);
  const summary = servedSummary(installed, older);
  const servedNow = Object.keys(servedSummary(installed, installed.authoring).routers[router.publicModelId]!);
  // The earlier build's router authority declared one more client dialect, and the store served the router on it.
  const dialects = new Set(createAdminConfiguration(installed.authoring, undefined, undefined, installed.memberRoots).compiled.deploymentGroups.map(({ clientDialectId }) => clientDialectId));
  const dropped = [...dialects].sort().find((dialect) => !servedNow.includes(dialect))!;
  assert.ok(dropped !== undefined, 'the catalogue serves a client dialect this router does not');
  const scopes = await readCatalogueKeyScopes(accessStore([{ keyId: 'router-key', allowedModels: [router.publicModelId] }]));
  const served = summary.routers[router.publicModelId]!;
  const run = await upgrade(older, installed, { exposureSummary: { ...summary, routers: { ...summary.routers, [router.publicModelId]: { ...served, [dropped]: Object.values(served)[0]! } } } }, scopes);
  assert.deepEqual(run.review.scopedAccessLost, [{ keyId: 'router-key', addresses: [`${router.publicModelId} on ${dropped}`] }]);
  assert.ok(run.review.reasons.includes(`Key "router-key" would lose access to ${router.publicModelId} on ${dropped}.`), run.review.reasons.join('\n'));
  await assertStops(run, /Key "router-key" would lose access to /u);
});

test('from an earlier build, a key confined to a provider does not lose a client dialect that provider never served the router on', async () => {
  const installed = builtInRouterTestAuthority();
  const older = without(installed.authoring, [installed.memberRoots!.members[0]!]);
  const [before, after] = [servedSummary(installed, older), servedSummary(installed, installed.authoring)];
  // A router, a provider serving it on some client dialect, and a dialect that provider serves it on in neither plan.
  const picked = Object.entries(before.routers).flatMap(([publicModelId, dialects]) => [...new Set(Object.values(dialects).flat())].flatMap((provider) =>
    Object.keys(dialects).filter((dialect) => !dialects[dialect]!.includes(provider) && after.routers[publicModelId]?.[dialect]?.includes(provider) !== true)
      .map((dialect) => ({ publicModelId, provider, dialect }))))[0]!;
  assert.ok(picked !== undefined, 'a router has a member provider that does not serve every dialect');
  const scopes = await readCatalogueKeyScopes(accessStore([{ keyId: 'provider-key', allowedModels: [picked.publicModelId], allowedProviders: [picked.provider] }]));
  const run = await upgrade(older, installed, {}, scopes);
  const verified = await upgrade(older, installed, { storedPlanDigest: 'derived' }, scopes);
  assert.ok(!run.review.scopedAccessLost!.some(({ keyId }) => keyId === 'provider-key'), JSON.stringify(run.review.scopedAccessLost));
  assert.deepEqual([run.review.verdict, run.review.reasons], [verified.review.verdict, verified.review.reasons], 'the summary judges the key as the verified plan does');
});

test('an unverified stored router plan stops a key naming a reserved address this build no longer ships', async () => {
  const installed = builtInRouterTestAuthority();
  const retired = `${RESERVED_ADDRESS_PREFIX}synthetic-retired-router`;
  assert.ok(!installed.detachedRouters!.some(({ publicModelId }) => publicModelId === retired));
  const scopes = await readCatalogueKeyScopes(accessStore([{ keyId: 'retired-key', allowedModels: [retired] }, { keyId: 'other-key', allowedModels: ['synthetic/other'] }]));
  const run = await upgrade(installed.authoring, installed, { storedPlanDigest: `sha256:${'1'.repeat(64)}`, exposureSummary: null }, scopes);
  assert.deepEqual(run.review.scopedRoutersUncompared, ['retired-key']);
  // With a summary, a retired router the store served is a loss on each dialect it served.
  const summarised = await upgrade(installed.authoring, installed, { exposureSummary: { schemaVersion: 'gateway-exposure-summary.v1', routers: { [retired]: { 'openai.chat-completions': ['synthetic-provider'] } } } }, scopes);
  assert.deepEqual([summarised.review.scopedRoutersUncompared, summarised.review.scopedAccessLost], [undefined, [{ keyId: 'retired-key', addresses: [`${retired} on openai.chat-completions`] }]]);
});

test('an operator approval bound to the stored publication is the plan compared, whatever the catalogue document says', async () => {
  const installed = builtInRouterTestAuthority();
  const router = installed.detachedRouters![0]!;
  const scopes = await readCatalogueKeyScopes(accessStore([{ keyId: 'router-key', allowedModels: [router.publicModelId] }]));
  // The catalogue document names the derived plan, but the bound approval names another: the store served that one,
  // which neither the digest nor the document's exposure summary describes.
  const approvedOther = await upgrade(installed.authoring, installed, { storedPlanDigest: 'derived', planApproval: `sha256:${'2'.repeat(64)}` }, scopes);
  assert.deepEqual(approvedOther.review.scopedRoutersUncompared, ['router-key']);
  // An approval that recorded what its plan serves is compared on that record.
  const recorded = await upgrade(installed.authoring, installed, { storedPlanDigest: 'derived', planApproval: `sha256:${'2'.repeat(64)}`,
    exposureSummary: null, planApprovalSummary: servedSummary(installed, installed.authoring) }, scopes);
  assert.deepEqual([recorded.review.scopedRoutersUncompared, recorded.review.scopedAccessLost], [undefined, []]);
  // The catalogue document has no plan digest, and the bound approval names the derived plan: its routers are compared.
  const admitted = installed.admit(createAdminConfiguration(installed.authoring, undefined, undefined, installed.memberRoots).compiled, installed.authoring);
  const review = admitted.composition.admittedPlan!.detachedRouterReview as unknown as { routers: { id: string; row: { clientDialects: { candidates: { groupId: string }[] }[] } }[] };
  const members = review.routers.find(({ id }) => id === router.modelGroupId)!.row.clientDialects.flatMap(({ candidates }) => candidates.map(({ groupId }) => groupId));
  const emptied = await upgrade(installed.authoring, { ...installed, authoring: without(installed.authoring, members) }, { storedPlanDigest: null, planApproval: 'derived' }, scopes);
  assert.equal(emptied.review.scopedRoutersUncompared, undefined);
  assert.deepEqual(emptied.review.scopedAccessLost!.map(({ keyId }) => keyId), ['router-key']);
});
