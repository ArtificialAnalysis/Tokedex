import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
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
import { compileOperatorAuthority, createOperatorProjectionRegistry } from '@tokedex/custom-models';
import { createOperatorAdapterRegistry } from './composition.js';
import { narrowOperatorDeclarations } from './declarations.js';

const binding = compiledOpenAiChatBinding();
const authority = compileOperatorAuthority(
  narrowOperatorDeclarations([{ publicModelId: 'my-qwen', baseUrl: 'https://models.example.com', upstreamModelId: 'qwen', protocol: 'openai.chat-completions' }], {
    policy: { allowPrivateNetworkOrigins: false }, reservedCredentialNames: new Set(), custody: false,
  }),
  { reviewedAdapterRegistry: ADAPTER_REGISTRY_SNAPSHOT, projectionContractRegistry: PROJECTION_CONTRACT_REGISTRY_SNAPSHOT, routingStrategyRegistry: ROUTING_STRATEGY_REGISTRY_SNAPSHOT, behaviorContractRegistry: BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT },
  binding,
);
const group = authority.compiled.deploymentGroups[0]!;
const deployment = authority.compiled.deployments[0]!;

test('the operator projection is the gateway Chat contract, asserted under the operator tenant only, strict and without degradations', () => {
  const registry = createOperatorProjectionRegistry(PROJECTION_CONTRACT_REGISTRY_SNAPSHOT, binding);
  const projection = registry.get(binding.trustedProjectionImplementationId, binding.trustedProjectionImplementationVersion);
  assert.ok(projection !== undefined);
  assert.equal(registry.get(binding.trustedProjectionImplementationId, '0.0.0'), undefined);
  assert.equal(registry.get('projection.gateway.anthropic-messages.v2', '2.0.0'), undefined, 'no other reviewed projection is reachable');
  assert.doesNotThrow(() => projection.assertProjection({ tenantId: 'operator', group, projection: group.projectionContract }));
  assert.throws(() => projection.assertProjection({ tenantId: 'production', group, projection: group.projectionContract }), /operator tenant only/u);
  const bestEffort = { ...group, operations: [{ ...singleWireOperation(group), fidelityAdmission: { ...singleWireOperation(group).fidelityAdmission, requestModes: ['strict', 'best_effort'] } }] } as typeof group;
  assert.throws(() => projection.assertProjection({ tenantId: 'operator', group: bestEffort, projection: group.projectionContract }), /strict, same-dialect/u);
  const degraded = { ...group, operations: [{ ...singleWireOperation(group), fidelityAdmission: { ...singleWireOperation(group).fidelityAdmission, degradationDecisions: [{} as never] } }] } as typeof group;
  assert.throws(() => projection.assertProjection({ tenantId: 'operator', group: degraded, projection: group.projectionContract }), /strict, same-dialect/u);
});

test('the operator binding holds only its own admitted model, under the operator tenant', async () => {
  const registry = createOperatorAdapterRegistry(authority, { policy: { allowPrivateNetworkOrigins: false } });
  try {
    const implementation = registry.get('operator.openai-compatible');
    assert.ok(implementation !== undefined);
    assert.doesNotThrow(() => implementation.assertBinding({ tenantId: 'operator', deployment }));
    for (const [label, tenantId, candidate] of [
      ['reviewed tenant', 'production', deployment],
      ['another origin', 'operator', { ...deployment, providerApiOrigin: 'https://models.example.com' }],
      ['another credential', 'operator', { ...deployment, credentialResolverRef: { kind: 'environment', reference: 'OPENAI_API_KEY' } }],
      ['another provider', 'operator', { ...deployment, providerId: 'openai' }],
      ['an unknown deployment', 'operator', { ...deployment, deploymentId: 'operator-unknown' }],
    ] as const) {
      assert.throws(() => implementation.assertBinding({ tenantId, deployment: candidate as typeof deployment }), /outside this operator binding/u, label);
    }
    assert.equal(registry.get('openai.direct'), undefined);
  } finally {
    await registry.close();
  }
});
