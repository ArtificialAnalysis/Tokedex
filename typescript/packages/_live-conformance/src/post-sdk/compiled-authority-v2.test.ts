import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createUpstreamCapabilityAuthority } from '@tokedex/provider-configuration';
import { getAdapterRegistrySnapshot, getBehaviorContractRegistrySnapshot, getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
const ADAPTER_REGISTRY_SNAPSHOT = getAdapterRegistrySnapshot();
const BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT = getBehaviorContractRegistrySnapshot();
import { admitCompiledAuthorityV2 } from './compiled-authority-v2.js';

function isDeepFrozen(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return true;
  return Object.isFrozen(value) && Object.values(value).every(isDeepFrozen);
}

test('an admitted compiled authority is a deep-frozen private copy that is handed back as it is', () => {
  const admitted = admitCompiledAuthorityV2(COMPILED_PROVIDER_CONFIGURATION);
  assert.notEqual(admitted, COMPILED_PROVIDER_CONFIGURATION);
  assert.deepEqual(admitted, COMPILED_PROVIDER_CONFIGURATION);
  assert.ok(isDeepFrozen(admitted));
  assert.throws(() => { (admitted.deployments as unknown[]).pop(); }, TypeError);
  assert.equal(admitCompiledAuthorityV2(admitted), admitted);
});

test('an equal or edited copy of an admitted authority is validated in full', () => {
  const admitted = admitCompiledAuthorityV2(COMPILED_PROVIDER_CONFIGURATION);
  const copy = structuredClone(admitted);
  const readmitted = admitCompiledAuthorityV2(copy);
  assert.notEqual(readmitted, admitted);
  assert.notEqual(readmitted, copy);
  assert.deepEqual(readmitted, admitted);
  const edited = structuredClone(admitted);
  edited.tenantId = `${edited.tenantId}-edited`;
  assert.throws(() => admitCompiledAuthorityV2(edited), /does not match/);
});

test('an authority admitted under one capability authority is validated again under another', () => {
  const installed = admitCompiledAuthorityV2(COMPILED_PROVIDER_CONFIGURATION);
  const authority = createUpstreamCapabilityAuthority(BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT, { adapterRegistry: ADAPTER_REGISTRY_SNAPSHOT });
  const explicit = admitCompiledAuthorityV2(installed, authority);
  assert.notEqual(explicit, installed);
  assert.equal(admitCompiledAuthorityV2(explicit, authority), explicit);
  assert.notEqual(admitCompiledAuthorityV2(explicit), explicit);
  assert.notEqual(admitCompiledAuthorityV2(explicit, createUpstreamCapabilityAuthority(BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT, { adapterRegistry: ADAPTER_REGISTRY_SNAPSHOT })), explicit);
});
