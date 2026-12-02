import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';

import {
  AdapterRegistrySnapshotSchema,
  BehaviorContractRegistrySnapshotSchema,
  ProjectionContractRegistrySnapshotSchema,
  RoutingStrategyRegistrySnapshotSchema,
  type CompiledDeployment,
} from '@tokedex/provider-configuration';
import {
  createTrustedDirectAdapterRegistry,
  createTrustedGatewayBehaviorRegistry,
  createTrustedGatewayProjectionRegistry,
  createTrustedGatewayRoutingStrategyRegistry,
} from './trusted-composition.js';
import { productionArtifact } from '../../provider-configuration/src/catalogue-file.fixtures.js';

function snapshot() {
  return AdapterRegistrySnapshotSchema.parse(productionArtifact('adapter-registry.v1.json'));
}

function projectionSnapshot() {
  return ProjectionContractRegistrySnapshotSchema.parse(productionArtifact('projection-contract-registry.v1.json'));
}

function routingStrategySnapshot() {
  return RoutingStrategyRegistrySnapshotSchema.parse(productionArtifact('routing-strategy-registry.v1.json'));
}

function behaviorSnapshot() {
  return BehaviorContractRegistrySnapshotSchema.parse(productionArtifact('behavior-contract-registry.v1.json'));
}

describe('createTrustedDirectAdapterRegistry', () => {
  it('binds only installed trusted IDs and keeps the OpenAI credential resolver lazy', () => {
    const registry = createTrustedDirectAdapterRegistry(snapshot());
    const implementation = registry.get('openai.direct');
    assert.ok(implementation);
    assert.equal(registry.get('unknown.direct'), undefined);
    let credentialReads = 0;
    const input = {
      requestGuard: () => {},
      capabilityIds: [],
      endpoint: () => ({ origin: 'https://api.openai.com', headers: {} }),
      deployment: {
        deploymentId: 'openai-test', providerApiOrigin: 'https://api.openai.com',
        operations: [{ providerDialectId: 'openai.chat-completions' }],
      } as CompiledDeployment,
      operation: { providerDialectId: 'openai.chat-completions', effectiveBehaviorBindings: [] } as never,
      parameterDomains: [],
      authorize: staticRequestAuthorizer({ type: 'bearer', header: 'authorization' }, () => {
        credentialReads += 1;
        return 'not-read-during-construction';
      }),
    };
    const provider = implementation.createProvider(input);
    assert.ok(provider);
    assert.deepEqual(input.endpoint(), { origin: 'https://api.openai.com', headers: {} });
    assert.equal(credentialReads, 0);
  });

  it('rejects an altered or unreviewed registry snapshot', () => {
    const reviewed = snapshot();
    assert.throws(
      () => createTrustedDirectAdapterRegistry({ ...reviewed, contentDigest: 'sha256:wrong' }),
      Error,
    );
  });

  it('registers only exact reviewed gateway projection identities', () => {
    const projections = projectionSnapshot();
    const registry = createTrustedGatewayProjectionRegistry(projections);
    const contract = projections.contracts.find((item) => item.trustedImplementationId === 'projection.gateway.openai-chat.v5');
    assert.ok(contract);
    const implementation = registry.get(contract.trustedImplementationId, contract.trustedImplementationVersion);
    assert.ok(implementation);
    implementation.assertProjection({ tenantId: 'production', group: {} as never, projection: contract });
    assert.throws(() => implementation.assertProjection({
      tenantId: 'production', group: {} as never, projection: { ...contract, clientDialectId: 'wrong' },
    }));
    assert.equal(registry.get('projection.unknown', '1.0.0'), undefined);
  });

  it('registers only the digest-pinned gateway routing strategy', () => {
    const registry = createTrustedGatewayRoutingStrategyRegistry(routingStrategySnapshot());
    const strategy = registry.get('routing.single.v1', '1.0.0');
    assert.ok(strategy);
    assert.equal(strategy.maximumNativeAttempts, 1);
    assert.equal(registry.get('routing.unknown', '1.0.0'), undefined);
  });

  it('registers only the digest-pinned gateway behavior contracts and domains', () => {
    const snapshot = behaviorSnapshot();
    const registry = createTrustedGatewayBehaviorRegistry(snapshot);
    const contract = snapshot.behaviorContracts[0];
    const domain = snapshot.parameterDomains[0];
    assert.ok(contract);
    assert.ok(domain);
    assert.deepEqual(registry.getBehaviorContract(contract.behaviorContractId), contract);
    assert.deepEqual(registry.getParameterDomain(domain.parameterDomainId), domain);
    assert.ok(Object.isFrozen(registry.getBehaviorContract(contract.behaviorContractId)?.parameterRequirements));
    assert.ok(Object.isFrozen(registry.getParameterDomain(domain.parameterDomainId)?.domain));
    assert.equal(registry.getBehaviorContract('behavior.unknown'), undefined);
    assert.equal(registry.getParameterDomain('domain.unknown'), undefined);
  });
});
