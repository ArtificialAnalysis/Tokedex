import { contentDigest, sealArtifact } from '@tokedex/provider-configuration';
import {
  getAdapterRegistrySnapshot,
  getBehaviorContractRegistrySnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
} from '@tokedex/provider-runtime-assets/compiled-runtime-authority';

/** An invented empty catalogue, retaining only the installed execution contracts. */
export function emptyAuthority() {
  const digest = contentDigest('empty-sdk-fixture', {});
  const behaviorRegistry = getBehaviorContractRegistrySnapshot();
  return sealArtifact('compiled-provider-configuration.v1', {
    schemaVersion: 'compiled-provider-configuration.v1' as const,
    revisionInputs: {
      reviewedSourceDigest: digest, selectorDigest: digest, catalogueDigest: digest,
      tenantConfigurationDigest: digest, adapterRegistryDigest: getAdapterRegistrySnapshot().contentDigest,
      behaviorContractRegistry: { revision: behaviorRegistry.revision, contentDigest: behaviorRegistry.contentDigest },
      projectionContractRegistryDigest: getProjectionContractRegistrySnapshot().contentDigest,
      routingStrategyRegistryDigest: getRoutingStrategyRegistrySnapshot().contentDigest,
      compilerContractVersion: 'provider-configuration-compiler.v1' as const,
      schemaContractVersion: 'provider-configuration-schema.v1' as const,
    },
    tenantId: 'empty-sdk-fixture',
    behaviorContractDefinitions: [], parameterDomainDefinitions: [], deployments: [],
    deploymentGroups: [], projectionContracts: [], routingStrategies: [],
  });
}
