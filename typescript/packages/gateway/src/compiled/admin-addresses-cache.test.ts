import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createAdminAddressManager } from './admin-addresses.js';
import { createAdminConfiguration } from './admin-configuration.js';
import { compactAdminAuthoring, compactInstalledAuthority } from './admin-authoring.fixtures.js';
import { initializeAdminState, resolveAdminState, type AdminInstalledAuthority } from './admin-lifecycle.js';
import { reuseAuthorityForUnchangedInputs } from './authority-reuse.js';

const GROUP = 'openai-fixture-openai-responses-namespace-chat';
const MODEL = 'fixture/fixture-openai-responses-namespace';

function fixture() {
  const authoring = compactAdminAuthoring([GROUP]);
  const installed: AdminInstalledAuthority = {
    authoring,
    admit: () => ({}) as never,
    initialAdminConfiguration: createAdminConfiguration(authoring),
  };
  const state = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: '' } } }, installed);
  return { installed, state, manager: createAdminAddressManager(installed) };
}

test('an unchanged address view compares its snapshot without recompiling saved authoring', () => {
  const { state: { compiledAuthoring: saved, ...rest }, manager } = fixture();
  const catalogue = saved!.catalogue;
  // A copy of the saved closure that counts its reads: the closure itself is immutable.
  const state = { ...rest, compiledAuthoring: { ...saved! } };
  let reads = 0;
  Object.defineProperty(state.compiledAuthoring, 'catalogue', {
    enumerable: true,
    get() { reads++; return catalogue; },
  });
  const first = manager.view(state);
  assert.ok(reads > 1, 'the first view reads and compiles the saved catalogue');
  reads = 0;
  const second = manager.view(state);
  assert.equal(reads, 1, 'only snapshot equality reads the catalogue; compilation would read it again');
  assert.deepEqual(second, first);
  assert.notEqual(second, first, 'each reader receives its own result');
});

test('address views refresh after source edits, disabled references and key scope updates', () => {
  const { installed, state, manager } = fixture();
  const scoped = { ...state, config: { ...state.config, virtualKeys: [{ keyId: 'scoped-fixture', allowedModels: [MODEL] }] } };
  assert.deepEqual(manager.view(scoped).problems, []);
  const disabled = manager.editSource(scoped, GROUP, { enabled: false });
  const disabledView = manager.view(disabled);
  assert.equal(disabledView.intent.sourceEdits[GROUP]?.enabled, false);
  assert.ok(disabledView.problems.some((problem) => problem.includes('scoped-fixture')));
  assert.deepEqual(manager.view(manager.editSource(disabled, GROUP, { enabled: true })).problems, []);

  const stale = initializeAdminState(state, installed, { sourceEdits: { 'retired-fixture': { enabled: false } }, addresses: {} });
  assert.ok(manager.view(stale).problems.some((problem) => problem.includes('retired-fixture')));
  assert.deepEqual(manager.view(manager.removeStaleSourceEdit(stale, 'retired-fixture')).problems, []);

  const allowedModels = ['unavailable-fixture'];
  const key = { keyId: 'old-fixture-key', allowedModels };
  const changed = { ...state, config: { ...state.config, virtualKeys: [key] } };
  assert.ok(manager.view(changed).problems.some((problem) => problem.includes('old-fixture-key')));
  key.keyId = 'new-fixture-key';
  assert.ok(manager.view(changed).problems.some((problem) => problem.includes('new-fixture-key')));
  allowedModels.splice(0, 1, MODEL);
  assert.deepEqual(manager.view(changed).problems, [], 'in-place key scope edits also invalidate the snapshot');
});



test('address reads reuse the current admitted publication and still reject altered inputs', () => {
  const installed = compactInstalledAuthority([GROUP]);
  const state = initializeAdminState({ config: { server: { port: 0, masterKeyVerifier: '' } } }, installed);
  let resolutions = 0;
  const resolve = reuseAuthorityForUnchangedInputs((current) => {
    resolutions++;
    return resolveAdminState(current, installed);
  });
  resolve(state);
  const manager = createAdminAddressManager({ ...installed, resolve });
  const expected = createAdminAddressManager({ authoring: installed.authoring, admit: installed.admit }).view(state);
  assert.deepEqual(manager.view(state), expected);
  assert.equal(resolutions, 1, 'the initial read uses the authority already verified at startup');

  const changed = manager.editSource(state, GROUP, { listed: false });
  resolve(changed);
  const afterPrepare = resolutions;
  assert.equal(manager.view(changed).intent.sourceEdits[GROUP]?.listed, false);
  assert.equal(resolutions, afterPrepare, 'the response reuses the publication already admitted during preparation');

  const corruptIntent = structuredClone(changed);
  Object.assign(corruptIntent.adminConfiguration!.publication, { bindingDigest: `sha256:${'0'.repeat(64)}` });
  assert.throws(() => manager.view(corruptIntent), /publication binding digest/);
  const corruptAuthoring = structuredClone(changed);
  Object.assign(corruptAuthoring.compiledAuthoring!, { schemaVersion: 'invalid-fixture-version' });
  assert.throws(() => manager.view(corruptAuthoring), /compiled authoring schemaVersion/);
  assert.equal(manager.view(changed).intent.sourceEdits[GROUP]?.listed, false, 'failed reads do not replace the valid view');
});
