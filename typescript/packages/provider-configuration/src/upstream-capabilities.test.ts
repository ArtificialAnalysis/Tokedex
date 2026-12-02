import assert from 'node:assert/strict';
import { it } from 'vitest';
import { fixtureAdapterRegistry, fixtureBehaviorContractRegistry } from './provider-configuration.fixtures.js';
import { ParameterDomainDefinitionSchema } from './schemas.js';
import { createUpstreamCapabilityAuthority, isImmutableUpstreamCapabilityAuthority } from './upstream-capabilities.js';
import * as portableAuthority from './upstream-capability-authority.js';

it('recognizes only authorities whose lookup state this module owns immutably', () => {
  const registry = fixtureBehaviorContractRegistry();
  const adapters = fixtureAdapterRegistry();
  const authority = createUpstreamCapabilityAuthority(registry, { adapterRegistry: adapters });
  assert.equal(isImmutableUpstreamCapabilityAuthority(authority), true);
  assert.equal(Object.isFrozen(authority), true);
  assert.equal(portableAuthority.isImmutableUpstreamCapabilityAuthority(authority), true);
  assert.deepEqual(Object.keys(portableAuthority), ['isImmutableUpstreamCapabilityAuthority']);
  assert.equal(isImmutableUpstreamCapabilityAuthority(Object.freeze({ ...authority })), false);
  const first = registry.behaviorContracts[0]!;
  const admitted = authority.getBehaviorContract(first.behaviorContractId)!;
  assert.equal(Object.isFrozen(admitted), true);
  assert.notEqual(admitted, first);
  first.capabilityId = 'changed.after.authority.construction';
  assert.notEqual(admitted.capabilityId, first.capabilityId);
});



it('requires an explicit scope, unique named owners, or an explicit unscoped policy', () => {
  const domain = { parameterDomainId: 'fixture.domain', parameterId: 'fixture.mode', domain: { kind: 'enum', values: ['low'] } };
  assert.throws(() => ParameterDomainDefinitionSchema.parse(domain), /bindingScope/);
  for (const bindingScope of [{ kind: 'ceiling-only' }, { kind: 'unscoped' }, { kind: 'upstreams', upstreams: [{ providerApiId: 'fixture-api', upstreamModelId: 'fixture-model' }] }]) {
    assert.doesNotThrow(() => ParameterDomainDefinitionSchema.parse({ ...domain, bindingScope }));
  }
  assert.throws(() => ParameterDomainDefinitionSchema.parse({ ...domain, bindingScope: { kind: 'upstreams', upstreams: [] } }));
  assert.throws(() => ParameterDomainDefinitionSchema.parse({ ...domain, bindingScope: { kind: 'upstreams', upstreams: Array(2).fill({ providerApiId: 'fixture-api', upstreamModelId: 'fixture-model' }) } }), /Duplicate upstream/);
});
