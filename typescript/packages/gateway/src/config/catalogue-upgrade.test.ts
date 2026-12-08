import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createInMemoryAuditJournal, type ConfigDocumentPair, type ConfigDocumentPairStore } from '@tokedex/ports';
import { CatalogueArtifactSchema, TenantConfigurationSchema, sealArtifact } from '@tokedex/provider-configuration';
import { ModelMetadataArtifactSchema } from '@tokedex/provider-configuration/model-metadata';
import { createSplitConfigStore, CatalogueOutOfSync } from './split-store.js';
import { initialStoreState, nextStoreState, storeRevisionIdentity } from './store-state.js';
import { authoringDigest } from '../compiled/admin-configuration.js';
import { defaultTestAuthority, testAuthorityOver } from '../compiled/installed-authority.fixtures.js';
import { changedEndpointAuthoring } from '../compiled/endpoint-authority.fixtures.js';
import { disabledAdminEntries, initializeAdminState } from '../compiled/admin-lifecycle.js';
import { testEnv } from '../test-env.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { runAdminCommand } from '../compiled/admin-command.js';
import type { Backends } from '../runtime/backends.js';
import { readCatalogueAtBoot, readCatalogueForStartup, startCatalogueRecoveryServer } from '../runtime/catalogue-recovery.js';
import { startStandaloneServer } from '../runtime/standalone.js';
import { AuditDisabledError, AuditUnavailableError, createControlCoordinatorFromEnv } from '../control-plane/mutation-coordinator.js';
import { acknowledgeCatalogueReport } from '../compiled/catalogue-report.js';
import { workspacesComposition } from '../access/access.fixtures.js';

/** Startup's access-store key scopes for a store with no scoped keys. */
const noScopedKeys = async () => [];
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';

// `unprefixed` stores the previous catalogue as written before public model IDs gained their maker prefix.
// `retiredAlias` points the saved alias at the source the new catalogue drops, so the upgrade would disable it.
async function fixture(incompatible: boolean, unprefixed = false, retiredAlias = false) {
  const current = defaultTestAuthority();
  const before = incompatible ? changedEndpointAuthoring(current.authoring, 'native') : structuredClone(current.authoring);
  const catalogue = CatalogueArtifactSchema.parse(before.catalogue);
  catalogue.models.push({ modelId: 'synthetic-retired-model', displayName: 'Synthetic retired model' });
  const { revision: _cr, contentDigest: _cd, ...catalogueBody } = catalogue;
  const metadata = ModelMetadataArtifactSchema.parse(before.modelMetadata);
  const endpoint = metadata.endpoints[0]!;
  endpoint.prices.input = '0.123456';
  endpoint.schedule.at(-1)!.prices.input = '0.123456';
  const { revision: _mr, contentDigest: _md, ...metadataBody } = metadata;
  const tenant = TenantConfigurationSchema.parse(before.tenantConfiguration);
  const source = { ...tenant.deploymentGroups[0]!, groupId: 'synthetic-retired-source', publicModelId: 'synthetic-retired-target' };
  tenant.deploymentGroups.push(source);
  const renamed = tenant.deploymentGroups.find((group) => group.clientDialectId === source.clientDialectId && group.publicModelId.includes('/'))!;
  if (unprefixed) for (const group of tenant.deploymentGroups) group.publicModelId = group.publicModelId.replace(/^[^/]+\//u, '');
  const { revision: _tr, contentDigest: _td, ...tenantBody } = tenant;
  const old = testAuthorityOver({ ...before, catalogue: sealArtifact('catalogue.v1', catalogueBody), modelMetadata: sealArtifact('model-metadata.v3', metadataBody),
    tenantConfiguration: sealArtifact('tenant-configuration.v1', tenantBody) });
  const aliases = { sourceEdits: {}, addresses: { [source.clientDialectId]: {
    'synthetic-retained-alias': { target: { sourceGroupId: retiredAlias ? source.groupId : renamed.groupId }, replaces: null },
    ...(unprefixed ? { 'synthetic-renamed-alias': { target: { sourceGroupId: renamed.groupId }, replaces: null } } : {}),
  } } };
  const aliasId = `${source.clientDialectId}/synthetic-retained-alias`;
  let pair: ConfigDocumentPair = {};
  const backups = new Map<string, string>();
  const documents: ConfigDocumentPairStore = {
    location: '/synthetic/config.json', catalogueLocation: '/synthetic/catalogue.json',
    catalogueBackupLocation: (id) => `/synthetic/${id}`,
    readCatalogueBackup: async (id) => backups.get(`/synthetic/${id}`),
    read: async () => ({ ...pair }),
    async transaction(operation) {
      const mutation = operation(pair);
      if (mutation.catalogueBackup) backups.set(this.catalogueBackupLocation(mutation.catalogueBackup.id), mutation.catalogueBackup.document);
      pair = { ...pair, ...(mutation.operator === undefined ? {} : { operator: mutation.operator }), ...(mutation.catalogue === undefined ? {} : { catalogue: mutation.catalogue }) };
      return mutation.result;
    },
  };
  const env = testEnv();
  const previous = createSplitConfigStore(documents, env, old);
  await previous.createIfAbsent(initialStoreState(initializeAdminState({ credentialVersions: { SYNTHETIC_RETAINED: 7 },
    config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) },
      upstreamErrorMessages: true } }, old, aliases)));
  assert.ok(!disabledAdminEntries((await previous.read())!, old).some((entry) => entry.id === aliasId), 'alias is available before upgrade');
  const original = await documents.read();
  const installed = { authoring: current.authoring, admit: current.admit, cataloguePredecessors: {
    target: authoringDigest(current.authoring), predecessors: [{ digest: authoringDigest(old.authoring) }],
  } };
  const open = () => createSplitConfigStore(documents, env, installed, () => {});
  const journal = createInMemoryAuditJournal();
  const startup = (store = open()) => readCatalogueForStartup(store, () => createControlCoordinatorFromEnv(env, store.location, { journal }), noScopedKeys);
  return { current, old, env, documents, backups, original, installed, open, startup, journal, aliases, aliasId, endpointId: endpoint.endpointId, renamed };
}


for (const incompatible of [false, true]) test(`${incompatible ? 'incompatible' : 'compatible'} known predecessor adopts once with backup, precise prices and durable report`, async () => {
  const f = await fixture(incompatible);
  const store = f.open();
  const state = (await f.startup(store))!;
  const report = state.catalogueReports![0]!;
  assert.equal(authoringDigest(state.catalogueAuthoring!), authoringDigest(f.current.authoring));
  assert.equal((await f.documents.read()).operator, f.original.operator, 'operator text including keys, settings, scopes and floors is unchanged');
  assert.equal(f.backups.get(report.backup), f.original.catalogue);
  assert.equal(report.source, authoringDigest(f.old.authoring));
  assert.equal(report.target, authoringDigest(f.current.authoring));
  assert.equal(report.acknowledgedAt, null);
  assert.deepEqual([report.modelsAdded, report.modelsRemoved], [[], ['synthetic-retired-target']], 'public model ids, never catalogue Model ids');
  assert.deepEqual(state.adminConfiguration!.aliases, f.aliases, 'the original alias declaration remains saved');
  assert.deepEqual([report.verdict, report.disabled], ['automatic', []]);
  assert.deepEqual((await f.journal.readAll()).map((entry) => (entry.record as { eventType: string }).eventType), ['control.change.requested', 'control.change.completed']);
  assert.match(JSON.stringify(report.priceChanges.find((entry) => entry.endpointId === f.endpointId)?.before), /0.123456/);
  const published = await f.documents.read();
  const restarted = f.open();
  assert.deepEqual((await restarted.readAtStartup())?.catalogueReports, state.catalogueReports);
  assert.deepEqual(await f.documents.read(), published, 'equal authority is idempotent');
  const operatorChange = nextStoreState(state, { ...state, config: { ...state.config, upstreamErrorMessages: false } });
  await store.write(operatorChange);
  assert.deepEqual((await f.open().read())?.catalogueReports, state.catalogueReports);
  const backends = { configStore: f.open(), auditJournal: createInMemoryAuditJournal() } as unknown as Backends;
  const status = JSON.parse(await runAdminCommand(['status'], backends, f.env, f.current));
  assert.equal(status.reports[0].id, report.id);
  await assert.rejects(runAdminCommand(['acknowledge', '--acknowledge', 'not-this-report'], backends, f.env, f.current), /unknown catalogue report ID/);
  await runAdminCommand(['acknowledge', '--acknowledge', report.id], backends, f.env, f.current);
  const events = await backends.auditJournal!.readAll();
  assert.match(JSON.stringify(events), new RegExp(`catalogue.report.${report.id}`));
  assert.match(JSON.stringify(events), /control.change.completed/);
  const acknowledged = (await f.open().readAtStartup())!.catalogueReports![0]!;
  assert.ok(acknowledged.acknowledgedAt);
  await runAdminCommand(['acknowledge', '--acknowledge', report.id], backends, f.env, f.current);
  assert.deepEqual((await f.open().read())!.catalogueReports![0], acknowledged, 'acknowledgement is idempotent');
});


test('unrecognized or newer catalogue refuses without writes and boots a health-only recovery listener', async () => {
  const f = await fixture(false);
  const store = createSplitConfigStore(f.documents, f.env, f.current);
  await assert.rejects(store.readAtStartup(), CatalogueOutOfSync);
  await assert.rejects(startStandaloneServer({ store,
    baseEnv: new Proxy(f.env, { get(target, property) {
      if (property === 'TOKEDEX_PROVIDER_KEY_POOLS_FILE') assert.fail('catalogue refusal must precede provider pool reads');
      return Reflect.get(target, property);
    } }),
    get compiled() { return assert.fail('catalogue refusal must precede provider authority construction'); },
    get custody() { return assert.fail('catalogue refusal must precede credential custody'); },
    get userManagement() { return assert.fail('catalogue refusal must precede access composition'); },
  }), CatalogueOutOfSync);
  assert.deepEqual(await f.documents.read(), f.original);
  assert.equal(f.backups.size, 0);
  let recovery: Awaited<ReturnType<typeof startCatalogueRecoveryServer>> | undefined;
  try {
    const result = await readCatalogueAtBoot(store, async (port, error) => {
      assert.match(error.message, /catalogue preview/);
      assert.match(error.message, /catalogue apply/);
      assert.doesNotMatch(error.message, /catalogue rebuild/);
      recovery = await startCatalogueRecoveryServer(port, error.recovery, async () => {});
    });
    assert.equal(result, null, 'boot owner must return before access/provider composition');
    const base = `http://127.0.0.1:${recovery!.port}`;
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    const ready = await fetch(`${base}/readyz`);
    assert.equal(ready.status, 503);
    const reason = await ready.text();
    assert.match(reason, /catalogue_recovery_required/);
    assert.match(reason, /cannot adopt the stored catalogue automatically/);
    assert.match(reason, /catalogue status --json.*catalogue preview.*catalogue apply --acknowledge <reviewDigest>/);
    assert.doesNotMatch(reason, /recognized predecessor|catalogue rebuild/);
    for (const path of ['/v1/models', '/v1/chat/completions', '/control/catalogue/reports', '/auth/v1/config']) assert.equal((await fetch(`${base}${path}`)).status, 503);
    assert.deepEqual(await f.documents.read(), f.original);
  } finally { await recovery?.close(); }
  const broken = { ...store, readAtStartup: async () => { throw new Error('backend transport failed'); } };
  await assert.rejects(readCatalogueAtBoot(broken, async () => { assert.fail('unrelated errors must not recover'); }), /backend transport failed/);
});


test('a known predecessor whose upgrade would disable an alias stops at startup and writes nothing', async () => {
  const f = await fixture(false, false, true);
  const refused = await f.startup().then(() => assert.fail('adopted an upgrade that disables an alias'), (error: unknown) => error);
  assert.ok(refused instanceof CatalogueOutOfSync);
  assert.equal(refused.recovery, 'approval-required');
  const reason = refused.reasons.find((line) => line.startsWith(`Alias ${JSON.stringify(f.aliasId)} would be disabled`));
  assert.ok(reason, refused.reasons.join('\n'));
  assert.match(reason, /synthetic-retired-source/);
  assert.match(reason, /missing or incompatible reviewed source Group/);
  assert.deepEqual(await f.documents.read(), f.original);
  assert.equal(f.backups.size, 0);
  assert.deepEqual(await f.journal.readAll(), []);
});

for (const policy of ['required-failure', 'off', 'success'] as const) test(`known predecessor adoption respects startup audit policy: ${policy}`, async () => {
  const f = await fixture(true);
  const store = f.open();
  await assert.rejects(store.readAtStartup(undefined, noScopedKeys), /requires the audited gateway startup owner/);
  assert.deepEqual(await f.documents.read(), f.original);
  assert.equal(f.backups.size, 0);
  const journal = { ...f.journal, async append(event: Parameters<typeof f.journal.append>[0]) {
    if (event.eventType === 'control.change.requested') {
      assert.deepEqual(await f.documents.read(), f.original, 'audit intent precedes catalogue persistence');
      assert.equal(f.backups.size, 0, 'audit intent precedes backup creation');
      if (policy === 'required-failure') throw new Error('synthetic audit intent failure');
    }
    return f.journal.append(event);
  } };
  const boot = () => readCatalogueAtBoot(store, async () => { assert.fail('audit errors must not become catalogue recovery'); },
    () => createControlCoordinatorFromEnv({ ...f.env, TOKEDEX_CONTROL_JOURNAL_MODE: policy === 'off' ? 'off' : 'local-required' }, store.location, { journal }), noScopedKeys);
  if (policy !== 'success') {
    await assert.rejects(boot(), policy === 'off' ? AuditDisabledError : AuditUnavailableError);
    assert.deepEqual(await f.documents.read(), f.original);
    assert.equal(f.backups.size, 0);
  } else {
    assert.equal((await boot())!.catalogueReports!.length, 1);
    assert.deepEqual((await f.journal.readAll()).map((entry) => (entry.record as { eventType: string }).eventType), ['control.change.requested', 'control.change.completed']);
    assert.equal(f.backups.size, 1);
  }
});

for (const laterPublication of [false, true]) test(`known upgrade lost terminal reconciles only its exact persisted candidate, later publication=${laterPublication}`, async () => {
  const f = await fixture(true);
  const journal = { ...f.journal, async append(record: Parameters<typeof f.journal.append>[0]) {
    if (record.eventType === 'control.change.completed') throw new Error('synthetic lost upgrade terminal');
    return f.journal.append(record);
  } };
  const candidate = (await readCatalogueForStartup(f.open(), () => createControlCoordinatorFromEnv(f.env, '/synthetic/config.json', { journal }), noScopedKeys))!;
  const reopened = f.open();
  const durable = (await reopened.read())!;
  assert.equal(storeRevisionIdentity(durable), storeRevisionIdentity(candidate));
  if (laterPublication) await reopened.write(nextStoreState(durable, { ...durable, config: { ...durable.config, upstreamErrorMessages: false } }));
  const observed = (await f.open().read())!;
  const coordinator = createControlCoordinatorFromEnv(f.env, reopened.location, { journal: f.journal });
  try {
    assert.deepEqual(await coordinator.reconcile(observed), { reconciled: 1 });
    const events = (await f.journal.readAll()).map((entry) => entry.record as {
      eventType: string; revisions: { before: string; candidate: string }; correlation: { operationId: string }; data: { resolution: string };
    });
    assert.deepEqual(events.map((event) => event.eventType), ['control.change.requested', 'control.change.reconciled']);
    assert.equal(events[1]!.data.resolution, laterPublication ? 'unknown' : 'committed');
    const previous = JSON.parse(f.original.catalogue!);
    assert.equal(events[0]!.revisions.before, `store-state.v2:${previous.storeGeneration}:${previous.storePublicationId}`);
    assert.equal(events[0]!.revisions.candidate, storeRevisionIdentity(candidate));
    assert.equal(events[0]!.correlation.operationId, events[1]!.correlation.operationId);
  } finally { await coordinator.close(); }
});

// Builds before the operator codec dropped plaintext keys wrote an empty `keys` map, which still reads as the same state.
async function legacyOperatorFixture() {
  const f = await fixture(false);
  const legacy = JSON.parse((await f.documents.read()).operator!) as Record<string, unknown>;
  await f.documents.transaction(() => ({ operator: `${JSON.stringify({ ...legacy, keys: {} }, null, 2)}\n`, result: undefined }));
  return f;
}
function catalogueFacts(text: string) {
  const { reports, storeGeneration: _generation, storePublicationId: _id, ...rest } = JSON.parse(text) as Record<string, unknown> & { reports: Array<{ acknowledgedAt: string | null }> };
  return { rest, reports };
}

test('after an installed upgrade over a legacy operator document, HTTP acknowledgement and an operator-only write each publish one document', async () => {
  const f = await legacyOperatorFixture();
  const compiled = { ...f.current, cataloguePredecessors: f.installed.cataloguePredecessors };
  const store = createSplitConfigStore(f.documents, f.env, compiled, () => {});
  const server = await startStandaloneServer({ store, baseEnv: f.env, compiled, custody: testCredentialCustody(),
    userManagement: workspacesComposition(),
    backends: { contract: { configShared: true, configPollIntervalMs: 60_000, continuationTtlMs: 60_000 },
      auditJournal: createInMemoryAuditJournal(), journalDir: '/synthetic/acknowledge/events' } as unknown as Backends, manualPolls: true });
  try {
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${server.port}${path}`, { method,
        headers: { authorization: 'Bearer synthetic-master', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return JSON.parse(text) as { reports: Array<{ id: string; acknowledgedAt: string | null }> };
    };
    const upgraded = await f.documents.read();
    assert.match(upgraded.operator!, /"keys": \{\}/, 'the adopted store keeps the legacy operator bytes');
    const id = (await call('GET', '/control/catalogue/reports')).reports[0]!.id;
    const acknowledged = await call('POST', `/control/catalogue/reports/${id}/acknowledge`);
    assert.ok(acknowledged.reports[0]!.acknowledgedAt);
    const afterAck = await f.documents.read();
    assert.equal(afterAck.operator, upgraded.operator, 'acknowledgement leaves the operator document untouched');
    const before = catalogueFacts(upgraded.catalogue!);
    const after = catalogueFacts(afterAck.catalogue!);
    assert.deepEqual(after.rest, before.rest, 'catalogue authoring and digest are unchanged');
    assert.equal(before.reports[0]!.acknowledgedAt, null);
    assert.ok(after.reports[0]!.acknowledgedAt);
    await call('PUT', '/control/observability', { enabled: false });
    const afterSetting = await f.documents.read();
    assert.equal(afterSetting.catalogue, afterAck.catalogue, 'an operator-only write keeps the catalogue bytes');
    assert.equal(JSON.parse(afterSetting.operator!).config.server.observability.enabled, false);
    assert.equal(authoringDigest((await f.open().read())!.catalogueAuthoring!), authoringDigest(f.current.authoring));
  } finally { await server.close(); }
});

test('after an installed upgrade over a legacy operator document, catalogue acknowledge from the admin CLI publishes only the report', async () => {
  const f = await legacyOperatorFixture();
  const id = (await f.startup())!.catalogueReports![0]!.id;
  const upgraded = await f.documents.read();
  const backends = { configStore: f.open(), auditJournal: createInMemoryAuditJournal() } as unknown as Backends;
  await runAdminCommand(['acknowledge', '--acknowledge', id], backends, f.env, f.current);
  const afterAck = await f.documents.read();
  assert.equal(afterAck.operator, upgraded.operator);
  assert.deepEqual(catalogueFacts(afterAck.catalogue!).rest, catalogueFacts(upgraded.catalogue!).rest);
  assert.ok(catalogueFacts(afterAck.catalogue!).reports[0]!.acknowledgedAt);
  assert.equal(authoringDigest((await f.open().read())!.catalogueAuthoring!), authoringDigest(f.current.authoring));
});

for (const legacy of [false, true]) test(`a write that changes operator settings and catalogue reports together is refused, legacy operator=${legacy}`, async () => {
  const f = legacy ? await legacyOperatorFixture() : await fixture(false);
  await f.startup();
  const store = f.open();
  const state = (await store.read())!;
  const upgraded = await f.documents.read();
  const mixed = acknowledgeCatalogueReport({ ...state, config: { ...state.config, upstreamErrorMessages: false } }, state.catalogueReports![0]!.id);
  await assert.rejects(store.write(nextStoreState(state, mixed)), /catalogue replacement cannot change operator configuration/);
  assert.deepEqual(await f.documents.read(), upgraded);
});
