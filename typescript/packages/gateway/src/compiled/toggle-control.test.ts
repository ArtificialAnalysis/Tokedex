import assert from 'node:assert/strict';
import { onTestFinished, test } from 'vitest';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { testEnv } from '../test-env.fixtures.js';
import { createControlPlaneApp } from '../control-plane/router.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import type { MutationCoordinator, MutationDescriptor } from '../control-plane/mutation-coordinator.js';
import { initialStoreState, nextStoreState, type StoreState } from '../config/store-state.js';
import { compactInstalledAuthority } from './admin-authoring.fixtures.js';
import { createAdminAddressManager } from './admin-addresses.js';
import { createAdminGroupManager } from './admin-groups.js';
import { initializeAdminState, resolveAdminState } from './admin-lifecycle.js';
import type { AdminModelGroup } from './admin-configuration.js';
import { createCompiledGatewayController } from './controller.js';
import { createCompiledGatewayDepsFromStore } from './from-store.js';
import { compileStoredAuthoring } from './authoring.js';
import { createCompiledGroupManager } from './group-authoring.js';
import { MAX_MODEL_TOGGLE_CHANGES, type ModelToggleChange } from './toggle-changes.js';

const PRIMARY = 'openai-fixture-openai-chat-none-tools-chat';
const OTHER = 'openai-fixture-openai-responses-namespace-chat';
const REVIEWED = 'aa-fast';
const OPERATOR = 'team-fixture';
const ENV = testEnv({ TOKEDEX_OBSERVABILITY: '0' });
const MASTER = 'batch-toggle-fixture';
const installed = compactInstalledAuthority([PRIMARY, OTHER], [REVIEWED]);
const operator: AdminModelGroup = {
  strategy: { reviewed: { modelGroupStrategyId: 'model-group.ordered.v1', modelGroupStrategyVersion: '2.0.0' } },
  members: [PRIMARY, OTHER].map((id) => ({ sourceGroupIds: { 'openai.chat-completions': id } })),
  maxRequestNativeAttempts: 2,
  fallbackEligibleFailureClasses: ['rate-limited'],
  enabled: true,
  listed: true,
};

function change(kind: ModelToggleChange['kind'], id: string, patch: Pick<ModelToggleChange, 'enabled' | 'listed'>): ModelToggleChange {
  return { kind, id, ...patch, expected: { enabled: true, listed: true } };
}

function harness(legacy = false, staleOperator = false) {
  const basic: StoreState = { config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(MASTER, ENV) } } };
  const initial = initialStoreState(legacy ? { ...basic, compiledAuthoring: installed.authoring } : initializeAdminState(basic, installed, {
    sourceEdits: {}, addresses: {}, modelGroups: { [OPERATOR]: staleOperator
      ? { ...operator, members: [{ sourceGroupIds: { 'openai.chat-completions': 'retired-fixture' } }] } : operator },
  }, undefined, staleOperator));
  let durable = initial;
  let racing: StoreState | undefined;
  let failPersistence = false;
  const counts = { admissions: 0, prepares: 0, persists: 0, activations: 0, refreshes: 0 };
  const manager = createAdminAddressManager({ ...installed, admit: (input) => {
    counts.admissions++;
    return installed.admit(input);
  } });
  const controller = createCompiledGatewayController(initial, {
    createDeps: (state) => createCompiledGatewayDepsFromStore({ state, baseEnv: ENV, installed: installed.authority,
      authority: legacy ? installed.admit(compileStoredAuthoring(state.compiledAuthoring)) : resolveAdminState(state, installed) }),
  });
  const audited: MutationDescriptor[] = [];
  const coordinator = {
    async runMutation(descriptor: MutationDescriptor, run: { prepare(): unknown; persist(prepared: unknown): Promise<void> | void; activate(prepared: unknown): void }) {
      audited.push(descriptor);
      const prepared = run.prepare();
      await run.persist(prepared);
      run.activate(prepared);
    },
  } as unknown as MutationCoordinator;
  const app = createControlPlaneApp({
    controller: { ...controller,
      prepare: (state) => { counts.prepares++; return controller.prepare(state); },
      activate: (prepared) => { counts.activations++; controller.activate(prepared); },
    },
    masterKeyVerifier: basic.config.server.masterKeyVerifier,
    env: ENV,
    custody: testCredentialCustody(),
    coordinator,
    warn: () => {},
    persist: (next, options) => {
      if (racing !== undefined) { durable = nextStoreState(durable, racing); racing = undefined; }
      options?.guard?.(durable);
      if (failPersistence) throw new Error('synthetic persistence failure');
      counts.persists++;
      durable = next;
    },
    refresh: async () => { counts.refreshes++; controller.apply(durable); },
    compiledGroups: legacy ? createCompiledGroupManager((input) => { counts.admissions++; return installed.admit(input); }) : createAdminGroupManager(installed),
    ...(legacy ? {} : { compiledAddresses: manager }),
  });
  const request = async (body: unknown) => {
    const response = await app.fetch(new Request('http://gateway.test/compiled/toggles', {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { request, counts, audited, manager, state: controller.state, durable: () => durable,
    race: (state: StoreState) => { racing = state; }, failPersistence: () => { failPersistence = true; }, close: controller.close };
}



test('a stale expected flag or invalid target rejects the whole batch without admission or writes', async (t) => {
  const h = harness(); onTestFinished(h.close);
  const before = structuredClone(h.state());
  for (const [second, status] of [
    [{ ...change('group', OTHER, { listed: false }), expected: { enabled: false, listed: false } }, 409],
    [change('modelGroup', 'missing-fixture', { listed: false }), 404],
    [change('group', OTHER, { enabled: false, listed: true }), 400],
  ] as const) {
    assert.equal((await h.request({ changes: [change('group', PRIMARY, { listed: false }), second] })).status, status);
    assert.deepEqual(h.state(), before);
    assert.deepEqual(h.durable(), before);
  }
  assert.deepEqual(h.counts, { admissions: 0, prepares: 0, persists: 0, activations: 0, refreshes: 3 });
  assert.deepEqual(h.audited, []);
});

test('malformed, duplicate, empty and oversized batches are rejected before mutation', async (t) => {
  const h = harness(); onTestFinished(h.close);
  const valid = change('group', PRIMARY, { listed: false });
  for (const body of [
    {}, { changes: [] }, { changes: [valid], extra: true }, { changes: [valid, valid] },
    { changes: [{ ...valid, listed: 'false' }] }, { changes: [{ ...valid, expected: { enabled: true } }] },
    { changes: [{ kind: 'group', id: PRIMARY, expected: valid.expected }] },
    { changes: [{ ...valid, kind: 'deployment' }] }, { changes: [{ ...valid, extra: true }] },
    { changes: Array.from({ length: MAX_MODEL_TOGGLE_CHANGES + 1 }, (_, index) => ({ ...valid, id: `fixture-${index}` })) },
  ]) assert.equal((await h.request(body)).status, 400);
  assert.deepEqual(h.counts, { admissions: 0, prepares: 0, persists: 0, activations: 0, refreshes: 0 });
});

test('a stale operator ModelGroup compares effective flags and refuses an unsupported enable', async (t) => {
  const h = harness(false, true); onTestFinished(h.close);
  const before = structuredClone(h.state());
  const response = await h.request({ changes: [{ kind: 'modelGroup', id: OPERATOR, enabled: true, expected: { enabled: false, listed: false } }] });
  assert.equal(response.status, 400);
  assert.deepEqual(h.state(), before);
  assert.equal(h.counts.admissions, 0);
  assert.equal(h.counts.persists, 0);
});

test('a lost CAS retries against current bodies and preserves unrelated operator edits', async (t) => {
  const h = harness(); onTestFinished(h.close);
  const original = h.state().adminConfiguration!.aliases.modelGroups![OPERATOR]!;
  const newer = createAdminAddressManager(installed).putModelGroup(h.state(), OPERATOR, { ...original, members: [...original.members].reverse() });
  h.race(newer);
  assert.equal((await h.request({ changes: [change('group', PRIMARY, { listed: false }), change('modelGroup', OPERATOR, { listed: false })] })).status, 200);
  assert.deepEqual(h.state().adminConfiguration!.aliases.modelGroups![OPERATOR], { ...original, members: [...original.members].reverse(), listed: false });
  assert.equal(h.counts.refreshes, 2);
  assert.equal(h.counts.persists, 1);
  assert.equal(h.counts.activations, 1);
});

test('a lost CAS with changed target flags fails atomically and persistence failures never activate', async (t) => {
  const stale = harness(); onTestFinished(stale.close);
  stale.race(createAdminAddressManager(installed).editSource(stale.state(), PRIMARY, { listed: false }));
  assert.equal((await stale.request({ changes: [change('group', PRIMARY, { listed: false }), change('modelGroup', OPERATOR, { listed: false })] })).status, 409);
  assert.equal(stale.counts.persists, 0);
  assert.equal(stale.counts.activations, 0);
  assert.equal(stale.state().adminConfiguration!.aliases.modelGroups![OPERATOR]!.listed, true);

  const failed = harness(); onTestFinished(failed.close);
  const before = structuredClone(failed.state());
  failed.failPersistence();
  assert.equal((await failed.request({ changes: [change('group', PRIMARY, { listed: false }), change('group', OTHER, { listed: false })] })).status, 500);
  assert.deepEqual(failed.state(), before);
  assert.deepEqual(failed.durable(), before);
  assert.equal(failed.counts.activations, 0);
});

test('a gateway without address administration batches inventory Groups in one compilation and transaction', async (t) => {
  const h = harness(true); onTestFinished(h.close);
  assert.equal((await h.request({ changes: [change('group', PRIMARY, { listed: false }), change('group', OTHER, { listed: false })] })).status, 200);
  assert.deepEqual(h.counts, { admissions: 1, prepares: 1, persists: 1, activations: 1, refreshes: 1 });
  const groups = compileStoredAuthoring(h.state().compiledAuthoring).deploymentGroups;
  for (const id of [PRIMARY, OTHER]) assert.equal(groups.find((group) => group.groupId === id)!.discovery.listed, false);
});
