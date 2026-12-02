import { createFileDocumentPairStore } from '../config/file-document-pair.js';
import { createStoreDocumentCodec } from '../config/store-document.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { describe, it } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { createControlPlaneApp } from '../control-plane/router.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { createTestFileStore } from '../config/file-store.fixtures.js';
import { createCompiledGatewayController } from './controller.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { createAdminGroupManager } from './admin-groups.js';
import { initializeAdminState, resolveAdminState } from './admin-lifecycle.js';
import { nextStoreState } from '../config/store-state.js';
import { unchangedStoreStateGuard } from '../config/store.js';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { defaultTestAuthority, resealedTestAuthority } from './installed-authority.fixtures.js';
import type { InstalledCompiledGatewayAuthority } from './installed-authority.js';
import type { StoreState } from '../config/store-state.js';
import { startStandaloneServer } from '../runtime/standalone.js';
import { workspacesComposition } from '../access/access.fixtures.js';
import { testEnv } from '../test-env.fixtures.js';
import { servesCalls } from './served-groups.fixtures.js';

const ENV = testEnv({ ANTHROPIC_API_KEY: 'compiled-group-control-anthropic-ready' });
const MASTER = 'compiled-control-master';

function initialState(env = ENV): StoreState {
  return {
    config: {

      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, env) },
    },
  };
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(`http://gateway.test${path}`, {
    ...init,
    headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

type Group = CompiledProviderConfiguration['deploymentGroups'][number];

/** Listed in discovery when its bindings are ready. */
const discoverable = (group: Group) => servesCalls(group) && group.discovery?.listed !== false;

/**
 * The binding under test, picked by trait: the first reference (sorted) that some discoverable public id is served
 * only through, while another discoverable id is served without it.
 */
function bindingRoles(installed: InstalledCompiledGatewayAuthority): { readonly all: readonly string[]; readonly omitted: string; readonly heldBack: ReadonlySet<string>; readonly bound: ReadonlySet<string> } {
  const compiled = installed.authority.input as CompiledProviderConfiguration;
  const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const references = (group: Group) => new Set(group.deploymentIds.map((id) => deployments.get(id)?.credentialResolverRef.reference));
  const groups = compiled.deploymentGroups.filter(discoverable);
  const ids = [...new Set(groups.map((group) => group.publicModelId))];
  const roles = (reference: string) => ({
    heldBack: new Set(ids.filter((id) => groups.every((group) => group.publicModelId !== id || (references(group).size === 1 && references(group).has(reference))))),
    bound: new Set(groups.filter((group) => !references(group).has(reference)).map((group) => group.publicModelId)),
  });
  const all = [...new Set(compiled.deployments.map((deployment) => deployment.credentialResolverRef.reference))].sort();
  const omitted = all.find((reference) => roles(reference).heldBack.size > 0 && roles(reference).bound.size > 0);
  if (omitted === undefined) throw new Error('the catalogue has no binding that some discoverable public id is served only through while another is served without it');
  return { all, omitted, ...roles(omitted) };
}

async function listedWith(installed: InstalledCompiledGatewayAuthority, references: readonly string[]): Promise<Set<string>> {
  const env = testEnv(Object.fromEntries(references.map((reference) => [reference, `group-control-${reference}`])));
  const state = initializeAdminState(initialState(env), installed);
  const controller = createCompiledGatewayController(state, {
    createDeps: (next) => createCompiledGatewayDepsFromStore({
      state: next, baseEnv: env, authority: resolveAdminState(next, installed), installed: installed.authority,
    }),
  });
  const models = await controller.fetch(request('/v1/models'));
  assert.equal(models.status, 200);
  return new Set(((await models.json()) as { data: { id: string }[] }).data.map((model) => model.id));
}

async function assertBindingGatesDiscovery(installed: InstalledCompiledGatewayAuthority): Promise<void> {
  const { all, omitted, heldBack, bound } = bindingRoles(installed);
  const ready = await listedWith(installed, all);
  assert.deepEqual([...heldBack].filter((id) => !ready.has(id)), [], `with ${omitted} present, the Groups that need only it are listed`);
  const listed = await listedWith(installed, all.filter((reference) => reference !== omitted));
  assert.deepEqual([...heldBack].filter((id) => listed.has(id)), [], `missing ${omitted} must keep the Groups that need only it out of discovery`);
  assert.deepEqual([...bound].filter((id) => !listed.has(id)), [], 'every Group whose bindings are present is published');
}

/** The test authority, resealed with every Group of the first-choice held-back ids unlisted. */
function hiddenFirstChoiceAuthority(): InstalledCompiledGatewayAuthority {
  const { heldBack } = bindingRoles(defaultTestAuthority());
  return resealedTestAuthority((tenant) => ({
    ...tenant,
    deploymentGroups: tenant.deploymentGroups.map((group) => heldBack.has(group.publicModelId) ? { ...group, discovery: { ...group.discovery, listed: false } } : group),
  }));
}

describe('compiled Group control-plane activation', () => {
  it('does not publish a Group whose exact credential binding is missing, and publishes the bound ones', async () => {
    await assertBindingGatesDiscovery(defaultTestAuthority());
  });

  it('picks the binding from discoverable Groups only, so an unlisted Group cannot stand in for a held-back one', async () => {
    const hidden = hiddenFirstChoiceAuthority();
    const first = bindingRoles(defaultTestAuthority());
    const chosen = bindingRoles(hidden);
    assert.deepEqual([...chosen.heldBack].filter((id) => first.heldBack.has(id)), [], 'no unlisted id is held back');
    await assertBindingGatesDiscovery(hidden);
  });

  it('durably toggles sparse source edits and has no raw Group creation route', async () => {
    const installed = defaultTestAuthority();
    const state = initializeAdminState(initialState(), installed);
    const controller = createCompiledGatewayController(state, {
      createDeps: (next) => createCompiledGatewayDepsFromStore({
        state: next, baseEnv: ENV, authority: resolveAdminState(next, installed), installed: installed.authority,
      }),
    });
    const persisted: StoreState[] = [];
    const app = createControlPlaneApp({
      controller,
      masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV),
      persist: (next) => { persisted.push(next); },
      custody: testCredentialCustody(),
      env: ENV,
      compiledGroups: createAdminGroupManager(installed),
    });
    const tenant = state.compiledAuthoring!.tenantConfiguration as { deploymentGroups: Array<Record<string, unknown>> };
    const sourceGroup = tenant.deploymentGroups[0]!;
    const groupId = sourceGroup['groupId'] as string;

    const before = await controller.fetch(request('/v1/compiled/groups'));
    assert.equal(before.status, 200);

    const disabled = await app.fetch(request('/compiled/groups/' + groupId, {
      method: 'PATCH', body: JSON.stringify({ enabled: false }),
    }));
    assert.equal(disabled.status, 200);
    assert.equal((await disabled.json()).enabled, false);
    assert.equal(persisted.length, 1, 'candidate persisted before controller activation');
    assert.equal(controller.state().compiledAuthoring === persisted[0]?.compiledAuthoring, true, 'activated state is the durable candidate');

    const inventory = await controller.fetch(request('/v1/compiled/groups'));
    const disabledGroup = (await inventory.json()).data.find((group: { groupId: string }) => group.groupId === groupId);
    assert.equal(disabledGroup.enabled, false, 'the live compiled inventory reflects the activated Group');

    const enabled = await app.fetch(request('/compiled/groups/' + groupId, {
      method: 'PATCH', body: JSON.stringify({ enabled: true }),
    }));
    assert.equal(enabled.status, 200);
    assert.equal((await enabled.json()).discovery.listed, true);

    const added = { ...sourceGroup, groupId: 'control-added-group', publicModelId: 'control-added-model' };
    const created = await app.fetch(request('/compiled/groups', { method: 'POST', body: JSON.stringify(added) }));
    assert.equal(created.status, 404, 'raw Group creation has no route');
    assert.equal(persisted.length, 2, 'raw Group input must not be persisted');
    const models = await controller.fetch(request('/v1/models'));
    assert.ok(!(await models.json()).data.some((model: { id: string }) => model.id === 'control-added-model'));
  });

  it('persists sparse disables across a restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aa-compiled-group-restart-'));
    const store = createTestFileStore(join(dir, 'config.json'), ENV);
    const installed = defaultTestAuthority();
    const state = initialState();
    await store.write(initializeAdminState(state, installed));
    const tenant = installed.authoring.tenantConfiguration as { deploymentGroups: Array<Record<string, unknown>> };
    const groupId = tenant.deploymentGroups[0]!['groupId'] as string;
    const baseEnv = { ...ENV, TOKEDEX_OBSERVABILITY: '0' };

    const start = () => startStandaloneServer({
      store,
      baseEnv,

      compiled: installed,
      custody: testCredentialCustody(),
      userManagement: workspacesComposition(),
    });
    try {
      const first = await start();
      try {
        const disabled = await fetch(`http://127.0.0.1:${first.port}/control/compiled/groups/${groupId}`, {
          method: 'PATCH',
          headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        });
        assert.equal(disabled.status, 200);
      } finally {
        await first.close();
      }

      const durable = await store.read();
      const durableTenant = durable!.compiledAuthoring!.tenantConfiguration as { deploymentGroups: Array<{ groupId: string; enabled: boolean }> };
      assert.equal(durableTenant.deploymentGroups.find((group) => group.groupId === groupId)?.enabled, false);
      assert.equal(durable!.adminConfiguration!.aliases.sourceEdits[groupId]?.enabled, false);

      const restarted = await start();
      try {
        // The master key does not reach `/v1`; it reads the served inventory from the control plane.
        const inventory = await fetch(`http://127.0.0.1:${restarted.port}/control/v1/catalogue/groups`, {
          headers: { authorization: `Bearer ${MASTER}` },
        });
        assert.equal(inventory.status, 200);
        const body = await inventory.json() as { data: Array<{ groupId: string; enabled: boolean }> };
        assert.equal(body.data.find((group) => group.groupId === groupId)?.enabled, false);
      } finally {
        await restarted.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
