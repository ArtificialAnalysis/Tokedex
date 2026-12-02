import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { onTestFinished, test } from 'vitest';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { createFileDocumentPairStore } from '../config/file-document-pair.js';
import { createSplitConfigStore } from '../config/split-store.js';
import { initializeAdminState } from './admin-lifecycle.js';
import { runLocal } from './built-cli.fixtures.js';
import { createInstalledCompiledGatewayAuthority } from './installed-authority.js';

test('local removal operations clear stale source and reviewed ModelGroup reports and preserve live edits', async (t) => {
  const dir = await mkdtemp('/tmp/stale-edits-cli-');
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const env = { HOME: dir, USERPROFILE: dir, TOKEDEX_VERIFIER_ROOT: 'e'.repeat(64),
    TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64), TOKEDEX_OBSERVABILITY: 'off', TOKEDEX_CONTROL_JOURNAL_MODE: 'local-required' };
  const installed = createInstalledCompiledGatewayAuthority();
  const pair = createSplitConfigStore(createFileDocumentPairStore(`${dir}/.tokedex/config.json`), env, installed);
  // `tokedex-gateway`'s verbs always run on the shipped authority, so take any reviewed Group it has.
  // Built-in routers ship outside its tenant, which has no reviewed ModelGroup to keep an edit for.
  const tenant = installed.authoring.tenantConfiguration as { deploymentGroups: Array<{ groupId: string }>; modelGroups?: unknown };
  assert.equal(tenant.modelGroups, undefined);
  const liveSource = tenant.deploymentGroups[0]!.groupId;
  await pair.createIfAbsent(initializeAdminState({ config: { server: { port: 0,
    masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } } }, installed, {
    sourceEdits: { 'retired-source': { listed: false }, [liveSource]: { listed: false } },
    modelGroupEdits: { 'retired-reviewed': { listed: false } }, addresses: {},
  }));
  const store = `${dir}/.tokedex/config.json`;
  const status = async () => (await runLocal('catalogue.status', { store }, env)).status as { disabled: Array<{ kind: string }> };
  assert.deepEqual(await runLocal('source-edits.remove', { store, id: 'retired-source' }, env), { removed: 'retired-source' });
  assert.deepEqual(await runLocal('model-group-edits.remove', { store, id: 'retired-reviewed' }, env), { removed: 'retired-reviewed' });
  assert.deepEqual((await status()).disabled, []);
  const saved = (await pair.read())!.adminConfiguration!.aliases;
  assert.deepEqual(saved.sourceEdits, { [liveSource]: { listed: false } });
  assert.equal(saved.modelGroupEdits, undefined);
});

test('source-edits order saves a live Group\'s provider order through the local store, and --default-order clears it', async () => {
  const dir = await mkdtemp('/tmp/source-order-cli-');
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const env = { HOME: dir, USERPROFILE: dir, TOKEDEX_VERIFIER_ROOT: 'e'.repeat(64),
    TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64), TOKEDEX_OBSERVABILITY: 'off', TOKEDEX_CONTROL_JOURNAL_MODE: 'local-required' };
  const installed = createInstalledCompiledGatewayAuthority();
  const pair = createSplitConfigStore(createFileDocumentPairStore(`${dir}/.tokedex/config.json`), env, installed);
  // `tokedex-gateway`'s verbs always run on the shipped authority, so take any Group several providers serve, by trait.
  const compiled = installed.authority.input as { deployments: Array<{ deploymentId: string; providerId: string }> };
  const providerOf = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment.providerId]));
  const tenant = installed.authoring.tenantConfiguration as { deploymentGroups: Array<{ groupId: string; deploymentIds: string[] }> };
  const providersOf = (deploymentIds: readonly string[]) => [...new Set(deploymentIds.map((id) => providerOf.get(id)!))];
  const group = tenant.deploymentGroups.find((candidate) => providersOf(candidate.deploymentIds).length >= 2);
  assert.ok(group, 'a Group several providers serve');
  const providers = providersOf(group.deploymentIds);
  const last = providers.at(-1)!;
  await pair.createIfAbsent(initializeAdminState({ config: { server: { port: 0,
    masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) } } }, installed));
  const store = `${dir}/.tokedex/config.json`;
  assert.deepEqual(await runLocal('source-edits.order', { store, id: group.groupId, providerOrder: last }, env),
    { sourceEdit: { id: group.groupId, providerOrder: [last], order: [last, ...providers.slice(0, -1)] } });
  assert.deepEqual((await pair.read())!.adminConfiguration!.aliases.sourceEdits, { [group.groupId]: { routing: { providerOrder: [last] } } });
  await assert.rejects(runLocal('source-edits.order', { store, id: group.groupId, providerOrder: `${last},fixture-nowhere` }, env), /does not serve/u);
  assert.deepEqual(await runLocal('source-edits.order', { store, id: group.groupId, defaultOrder: true }, env),
    { sourceEdit: { id: group.groupId, providerOrder: null, order: providers } });
  assert.deepEqual((await pair.read())!.adminConfiguration!.aliases.sourceEdits, {});
});
