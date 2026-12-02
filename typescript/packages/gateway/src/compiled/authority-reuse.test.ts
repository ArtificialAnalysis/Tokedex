import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { StoreState } from '../config/store-state.js';
import { initializeAdminState, resolveAdminState } from './admin-lifecycle.js';
import { reuseAuthorityForUnchangedInputs } from './authority-reuse.js';
import type { CompiledGatewayAuthority } from './from-store.js';
import { defaultTestAuthority } from './installed-authority.fixtures.js';

function state(adminConfiguration: unknown, compiledAuthoring: unknown, sealedKeys: Record<string, string> = {}): StoreState {
  return { adminConfiguration, compiledAuthoring, sealedKeys } as unknown as StoreState;
}

function counting() {
  let calls = 0;
  const resolve = reuseAuthorityForUnchangedInputs(() => {
    calls += 1;
    return { resolution: calls } as unknown as CompiledGatewayAuthority;
  });
  return { resolve, calls: () => calls };
}

test('unchanged authority inputs reuse the resolved authority, whatever else the state carries', () => {
  const { resolve, calls } = counting();
  const first = resolve(state({ aliases: 1 }, { tenant: 1 }));
  assert.equal(resolve(state({ aliases: 1 }, { tenant: 1 }, { OPENAI_API_KEY: 'sealed' })), first);
  // The same inputs read back from a shared store are new objects.
  assert.equal(resolve(JSON.parse(JSON.stringify(state({ aliases: 1 }, { tenant: 1 }))) as StoreState), first);
  assert.equal(calls(), 1);
});


test('a failed resolution is not remembered', () => {
  let calls = 0;
  const resolve = reuseAuthorityForUnchangedInputs(() => {
    calls += 1;
    throw new Error('unadmitted');
  });
  assert.throws(() => resolve(state({ aliases: 1 }, { tenant: 1 })), /unadmitted/);
  assert.throws(() => resolve(state({ aliases: 1 }, { tenant: 1 })), /unadmitted/);
  assert.equal(calls, 2);
});


test('the installed resolver reads only the inputs its reuse is keyed on', () => {
  const installed = defaultTestAuthority();
  const saved = initializeAdminState({ config: {  server: { port: 0 } }, keys: {} } as unknown as StoreState, installed);
  const other = {
    storeGeneration: (saved.storeGeneration ?? 0) + 7,
    storePublicationId: 'guard-other-publication',
    adminConfiguration: saved.adminConfiguration,
    compiledAuthoring: saved.compiledAuthoring,
    config: {  server: { port: 4321 } },

    keys: { GUARD_PLAINTEXT: 'guard-placeholder' },
    sealedKeys: { GUARD_SEALED: { placeholder: true } },
    credentialVersions: { GUARD_SEALED: 3 },
  } as unknown as StoreState;
  for (const field of Object.keys(other) as Array<keyof StoreState>) {
    if (field !== 'adminConfiguration' && field !== 'compiledAuthoring') assert.notDeepEqual(other[field], saved[field], field);
  }
  const admitted = (state: StoreState) => {
    const { tenantId, input } = resolveAdminState(state, installed);
    return { tenantId, input };
  };
  assert.deepEqual(admitted(other), admitted(saved));
});
