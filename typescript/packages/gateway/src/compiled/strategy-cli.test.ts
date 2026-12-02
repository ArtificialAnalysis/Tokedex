import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import type { TestContext } from 'vitest';
import type { StrategyTree } from '@tokedex/provider-configuration';
import { createTestFileStore } from '../config/file-store.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { initializeAdminState } from './admin-lifecycle.js';
import { createInstalledCompiledGatewayAuthority } from './installed-authority.js';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import type { AdminIntent, AdminModelGroup } from './admin-configuration.js';
import { runLocal } from './built-cli.fixtures.js';

const tree: StrategyTree = { language: 'strategy-tree.v1', strategy: { pipeline: [] }, facts: {}, maximumNativeAttempts: 2, fallbackEligibleFailureClasses: ['provider-unavailable'] };
// `tokedex-gateway`'s verbs always run on the shipped authority, so this only proves the wiring; admin-strategies.test
// proves explain reports the canonical model on the test catalogue. Any addressable Chat Group serves, and one
// whose public id differs from its canonical model is preferred.
const chatGroups = COMPILED_PROVIDER_CONFIGURATION.deploymentGroups.filter((candidate) => candidate.clientDialectId === 'openai.chat-completions'
  && candidate.addressable !== false);
const member = chatGroups.find((candidate) => candidate.publicModelId !== candidate.canonicalModelId) ?? chatGroups[0];
assert.ok(member, 'the shipped catalogue has no addressable Chat Group');
const group: AdminModelGroup = { strategy: { operator: 'authored' }, members: [{ sourceGroupIds: { 'openai.chat-completions': member.groupId } }],
  maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: ['provider-unavailable'], enabled: true, listed: true };

async function fixture(t: TestContext, aliases: AdminIntent = { sourceEdits: {}, addresses: {} }) {
  const dir = await mkdtemp(join(tmpdir(), 'router-strategies-cli-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, '.tokedex', 'config.json');
  const env = { HOME: dir, USERPROFILE: dir, TOKEDEX_VERIFIER_ROOT: 'e'.repeat(64), TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64),
    TOKEDEX_OBSERVABILITY: 'off', TOKEDEX_CONTROL_JOURNAL_MODE: 'local-required' };
  await mkdir(join(dir, '.tokedex'));
  // The local runtime runs the shipped authority, so the store it reads is written under the same one.
  const shipped = createInstalledCompiledGatewayAuthority();
  await createTestFileStore(path, env, shipped).write(initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('strategy-cli-master', env) } } }, shipped, aliases));
  return { path, local: (id: string, input: Record<string, string> = {}) => runLocal(id, { store: path, ...input }, env) };
}

test('local operations persist and list operator strategies', async (t) => {
  const { local } = await fixture(t);
  assert.deepEqual(await local('model-group-strategies.put', { id: 'authored', body: JSON.stringify(tree) }), { strategy: { id: 'authored', outcome: 'created' } });
  assert.deepEqual((await local('model-group-strategies.list')).strategies.definitions[0].tree, tree);
});

test('local operations explain read-only and bound malformed strategy errors without publication', async (t) => {
  const { local, path } = await fixture(t, { sourceEdits: {}, addresses: {}, modelGroupStrategies: { authored: tree }, modelGroups: { team: group } });
  const before = await readFile(path, 'utf8');
  const explained = (await local('model-group-strategies.explain', { id: 'authored', modelGroup: 'team' })).explanations;
  assert.equal(explained[0].explanation.members[0].model, member.canonicalModelId);
  assert.equal(explained[0].explanation.members[0].position, 1);
  assert.equal(await readFile(path, 'utf8'), before, 'explain is read-only');
  await assert.rejects(local('model-group-strategies.put', { id: 'authored', body: JSON.stringify({ ...tree, ['x'.repeat(15_000)]: 0 }) }), (error: unknown) => {
    const { kind, message, problems } = error as { kind: string; message: string; problems: unknown[] };
    assert.equal(kind, 'BadRequest');
    assert.ok(JSON.stringify({ message, problems }).length < 4_096);
    assert.ok(problems.length > 0);
    return true;
  });
  assert.equal(await readFile(path, 'utf8'), before, 'rejected writes never publish');
});

test('local operations remove an unreferenced operator strategy from persisted state', async (t) => {
  const { local, path } = await fixture(t, { sourceEdits: {}, addresses: {}, modelGroupStrategies: { authored: tree } });
  assert.deepEqual(await local('model-group-strategies.remove', { id: 'authored' }), { removed: 'authored' });
  assert.equal(JSON.parse(await readFile(path, 'utf8')).adminConfiguration.aliases.modelGroupStrategies, undefined);
});
