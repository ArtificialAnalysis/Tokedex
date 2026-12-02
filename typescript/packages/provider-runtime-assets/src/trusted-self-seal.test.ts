import assert from 'node:assert/strict';
import { test } from 'vitest';

import type { CatalogueRegistries } from '@tokedex/provider-configuration/catalogue-file';

import { testCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import {
  getAdapterRegistrySnapshot,
  getBehaviorContractRegistrySnapshot,
  getModelGroupStrategyRegistrySnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
} from './compiled-runtime-authority.js';
const ADAPTER_REGISTRY_SNAPSHOT = getAdapterRegistrySnapshot();
const BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT = getBehaviorContractRegistrySnapshot();
const PROJECTION_CONTRACT_REGISTRY_SNAPSHOT = getProjectionContractRegistrySnapshot();
const ROUTING_STRATEGY_REGISTRY_SNAPSHOT = getRoutingStrategyRegistrySnapshot();
const MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT = getModelGroupStrategyRegistrySnapshot();
import {
  createTrustedDirectAdapterRegistry,
  createTrustedGatewayBehaviorRegistry,
  createTrustedGatewayModelGroupStrategyRegistry,
  createTrustedGatewayProjectionRegistry,
  createTrustedGatewayRoutingStrategyRegistry,
} from './trusted-composition.js';
import { testCatalogueRegistries } from './trusted-registries.fixtures.js';

// A forged body keeps the sealed revision and content digest, so the installed
// pin still matches; only the registry's own self-seal check can refuse it.
const SELF_SEAL_REFUSAL = /content digest does not match its canonical content/u;

const FORGERIES = [
  {
    registry: 'adapter', installed: ADAPTER_REGISTRY_SNAPSHOT, pinned: createTrustedDirectAdapterRegistry,
    forge: (body: any) => { body.manifests[0].operations[0].behaviorCeiling.pop(); },
  },
  {
    registry: 'projectionContract', installed: PROJECTION_CONTRACT_REGISTRY_SNAPSHOT, pinned: createTrustedGatewayProjectionRegistry,
    forge: (body: any) => { body.contracts[0].behaviorCeiling.pop(); },
  },
  {
    registry: 'routingStrategy', installed: ROUTING_STRATEGY_REGISTRY_SNAPSHOT, pinned: createTrustedGatewayRoutingStrategyRegistry,
    forge: (body: any) => { body.strategies[0].maximumNativeAttempts += 1; },
  },
  {
    registry: 'modelGroupStrategy', installed: MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT, pinned: createTrustedGatewayModelGroupStrategyRegistry,
    forge: (body: any) => { body.strategies[0].maximumNativeAttempts -= 1; },
  },
  {
    registry: 'behaviorContract', installed: BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT, pinned: createTrustedGatewayBehaviorRegistry,
    forge: (body: any) => { body.parameterDomains.find((domain: any) => domain.domain.kind === 'enum').domain.values.push('fixture-forged-value'); },
  },
] as const;

const forged = <Snapshot>(snapshot: Snapshot, forge: (body: any) => void): Snapshot => {
  const copy = structuredClone(snapshot) as any;
  forge(copy);
  return copy as Snapshot;
};

for (const { registry, installed, pinned, forge } of FORGERIES) {
  test(`the pinned ${registry} factory refuses a forged body that keeps the installed digest`, () => {
    const forgery = forged(installed, forge);
    assert.equal((forgery as { contentDigest: string }).contentDigest, installed.contentDigest);
    assert.doesNotThrow(() => (pinned as (snapshot: unknown) => unknown)(installed));
    assert.throws(() => (pinned as (snapshot: unknown) => unknown)(forgery), SELF_SEAL_REFUSAL);
  });

  test(`the pin-free ${registry} builder refuses a forged test catalogue body that keeps its digest`, () => {
    const registries = testCatalogue().registries;
    const forgery = { ...registries, [registry]: forged(registries[registry as keyof CatalogueRegistries], forge) } as CatalogueRegistries;
    assert.doesNotThrow(() => testCatalogueRegistries({ registries }));
    assert.throws(() => testCatalogueRegistries({ registries: forgery }), SELF_SEAL_REFUSAL);
  });
}
