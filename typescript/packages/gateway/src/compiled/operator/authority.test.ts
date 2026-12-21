import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { compileCatalogueAdapterBindings } from '../../../../engine/src/catalogue/compiled-bindings.js';
import { createOperatorAdapterRegistry } from './composition.js';
import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../../provider-configuration/src/compiled-validation.fixtures.js';
import { createUpstreamCapabilityAuthority, sealArtifact } from '@tokedex/provider-configuration';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  getAdapterRegistrySnapshot,
  getBehaviorContractRegistrySnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
} from '@tokedex/provider-runtime-assets/compiled-authority';
const ADAPTER_REGISTRY_SNAPSHOT = getAdapterRegistrySnapshot();
const BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT = getBehaviorContractRegistrySnapshot();
const PROJECTION_CONTRACT_REGISTRY_SNAPSHOT = getProjectionContractRegistrySnapshot();
const ROUTING_STRATEGY_REGISTRY_SNAPSHOT = getRoutingStrategyRegistrySnapshot();

import { compiledOpenAiChatBinding } from '../standard-bindings.js';
import { compileOperatorAuthority, OPERATOR_CAPABILITY_PROFILE, OPERATOR_IMPLEMENTATION_ID, OPERATOR_NO_CREDENTIAL, OPERATOR_PROVIDER_ID, OPERATOR_TENANT_ID } from '@tokedex/custom-models';
import { narrowOperatorDeclarations } from './declarations.js';

const REGISTRIES = {
  reviewedAdapterRegistry: ADAPTER_REGISTRY_SNAPSHOT,
  projectionContractRegistry: PROJECTION_CONTRACT_REGISTRY_SNAPSHOT,
  routingStrategyRegistry: ROUTING_STRATEGY_REGISTRY_SNAPSHOT,
  behaviorContractRegistry: BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT,
};

function admitted() {
  return narrowOperatorDeclarations([
    { publicModelId: 'my-qwen', baseUrl: 'http://vllm:8000', upstreamModelId: 'Qwen/Qwen2.5-7B-Instruct', protocol: 'openai.chat-completions', credential: { environment: 'AA_OPERATOR_KEY_VLLM' } },
    { publicModelId: 'Local Llama', baseUrl: 'https://llama.example.com/serving', upstreamModelId: 'llama3.2', protocol: 'openai.chat-completions', listed: false },
  ], { policy: { allowPrivateNetworkOrigins: true }, reservedCredentialNames: new Set(), custody: true });
}

test('operator models compile into their own strict, single-deployment Chat groups', () => {
  const authority = compileOperatorAuthority(admitted(), REGISTRIES, compiledOpenAiChatBinding());
  const { compiled } = authority;
  const binding = compiledOpenAiChatBinding();
  assert.equal(compiled.tenantId, OPERATOR_TENANT_ID);
  assert.equal(compiled.deploymentGroups.length, 2);
  for (const group of compiled.deploymentGroups) {
    assert.equal(group.clientDialectId, binding.clientDialectId);
    assert.deepEqual(
      { id: group.projectionContract.projectionContractId, version: group.projectionContract.projectionContractVersion },
      { id: binding.projectionContractId, version: binding.projectionContractVersion },
      'operator groups bind exactly the gateway Chat contract',
    );
    assert.deepEqual(singleWireOperation(group).fidelityAdmission.requestModes, ['strict']);
    assert.deepEqual(singleWireOperation(group).fidelityAdmission.degradationDecisions, []);
    assert.equal(group.totalNativeAttemptCeiling, 1);
    assert.equal(group.deploymentIds.length, 1);
  }
  assert.deepEqual(compiled.deploymentGroups.map((group) => [group.publicModelId, group.discovery.listed]), [['Local Llama', false], ['my-qwen', true]].sort());
  for (const deployment of compiled.deployments) {
    assert.equal(deployment.providerId, OPERATOR_PROVIDER_ID);
    assert.equal(deployment.trustedImplementationId, OPERATOR_IMPLEMENTATION_ID);
    assert.match(deployment.providerApiOrigin, /^https:\/\/operator-[0-9a-f]{16}\.invalid$/u, 'the artifact never records the real base URL');
  }
  assert.deepEqual(new Set(compiled.deployments.map((deployment) => deployment.credentialResolverRef.reference)), new Set(['AA_OPERATOR_KEY_VLLM', OPERATOR_NO_CREDENTIAL]));
  assert.doesNotMatch(JSON.stringify(compiled), /vllm:8000|llama\.example\.com/u);
  for (const group of compiled.deploymentGroups) {
    assert.deepEqual(singleWireOperation(group).effectiveBehaviorBindings.map((binding) => binding.behaviorContractId).sort(), [
      'behavior.chat.history.v1', 'behavior.openai.chat-completions.function-roundtrip.v1', 'behavior.openai.chat-completions.reasoning.v1', 'behavior.openai.chat-completions.streaming.v1',
    ], 'the native Chat effort contract is the only reasoning control');
  }
});


test('the operator profile refuses a deployment naming a non-operator ProviderApi', () => {
  const { compiled } = compileOperatorAuthority(admitted(), REGISTRIES, compiledOpenAiChatBinding());
  const candidate = structuredClone(compiled);
  candidate.deployments[0]!.providerApiId = 'fixture-non-operator-api';
  const { revision: _revision, contentDigest: _digest, ...body } = candidate;
  assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body),
    createUpstreamCapabilityAuthority(REGISTRIES.behaviorContractRegistry, { operatorProfiles: [OPERATOR_CAPABILITY_PROFILE] })), /does not own operator ProviderApi/);
});

test('the engine independently refuses an operator deployment borrowing a reviewed ProviderApi', async () => {
  const authority = compileOperatorAuthority(admitted(), REGISTRIES, compiledOpenAiChatBinding());
  const adapters = createOperatorAdapterRegistry(authority, { policy: { allowPrivateNetworkOrigins: true } });
  const behaviors = authority.capabilityAuthority;
  const validator = { validate: (candidate: unknown) => candidate as typeof authority.compiled };
  try {
    assert.equal(compileCatalogueAdapterBindings(authority.compiled, adapters, validator, behaviors).length, authority.compiled.deployments.length);
    const candidate = structuredClone(authority.compiled);
    candidate.deployments[0]!.providerApiId = 'openai-chat-completions';
    const { revision: _revision, contentDigest: _digest, ...body } = candidate;
    assert.throws(() => compileCatalogueAdapterBindings(sealArtifact('compiled-provider-configuration.v1', body), adapters, validator, behaviors), /does not own operator ProviderApi/);
  } finally {
    await adapters.close();
  }
});


test('the explicit operator profile is copied and frozen without changing the registry digest', () => {
  const profile = structuredClone(OPERATOR_CAPABILITY_PROFILE);
  const authority = createUpstreamCapabilityAuthority(REGISTRIES.behaviorContractRegistry, { operatorProfiles: [profile] });
  profile.behaviorBindings[0]!.parameterBindings.push({ parameterId: 'forged', parameterDomainId: 'forged' });
  assert.equal(authority.operatorProfiles![0]!.behaviorBindings[0]!.parameterBindings.length, 0);
  assert.ok(Object.isFrozen(authority.operatorProfiles![0]!.behaviorBindings[0]!.parameterBindings));
  assert.equal(authority.behaviorRegistryContentDigest, REGISTRIES.behaviorContractRegistry.contentDigest);
});
