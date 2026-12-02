import {
  AdapterRegistrySnapshotSchema,
  BehaviorContractRegistrySnapshotSchema,
  CatalogueArtifactSchema,
  sealArtifact,
  type CompiledProviderConfiguration,
  type ModelMetadataArtifact,
} from '@tokedex/provider-configuration';
import {
  compileFixtureProviderConfiguration,
  registerFixtureBehaviorAuthority,
  validateFixtureCompiled,
} from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import { testCatalogueRegistries, testCatalogueModelMetadata } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { installTrustedAdapters } from '../../../provider-runtime-assets/src/trusted-adapters.js';
import { composeInstalledCompiledGatewayAuthority } from '../compiled/installed-authority.fixtures.js';
import { compactAdminAuthoring, compactAuthoringRegistries } from '../compiled/admin-authoring.fixtures.js';
import type { CompiledGatewayAuthoring } from '../compiled/authoring.js';

export interface TransportAuthorityFixture {
  readonly authoring: CompiledGatewayAuthoring;
  readonly compiled: CompiledProviderConfiguration;
}

/** Generate the sealed loopback fixture once; every process still admits its own copy. */
export function createTransportAuthorityFixture(targetOrigin: string, controlOrigin: string): TransportAuthorityFixture {
  const selected = compactAuthoringRegistries(compactAdminAuthoring([
    'deepinfra-fixture-deepinfra-chat-chat-completions',
    'xai-fixture-xai-chat-chat',
  ]));
  const replaced = JSON.parse(
    JSON.stringify(selected)
      .replaceAll('https://api.deepinfra.com', targetOrigin)
      .replaceAll('https://api.x.ai', controlOrigin)
      .replaceAll('DEEPINFRA', 'ZAI')
      .replaceAll('deepinfra', 'zai'),
  ) as CompiledGatewayAuthoring;
  const metadata = replaced.modelMetadata as ModelMetadataArtifact;
  metadata.endpoints.sort((a, b) => (a.endpointId < b.endpointId ? -1 : a.endpointId > b.endpointId ? 1 : 0));
  metadata.models.sort((a, b) => (a.modelId < b.modelId ? -1 : a.modelId > b.modelId ? 1 : 0));
  const reseal = (value: unknown) => {
    const {
      revision: _revision,
      contentDigest: _digest,
      ...body
    } = value as {
      schemaVersion: string;
      revision: string;
      contentDigest: string;
      revisionInputs: Parameters<typeof sealArtifact>[1]['revisionInputs'];
    };
    return sealArtifact(body.schemaVersion, body);
  };
  const authoring: CompiledGatewayAuthoring = {
    ...replaced,
    catalogue: reseal(replaced.catalogue),
    tenantConfiguration: reseal(replaced.tenantConfiguration),
    adapterRegistry: reseal(replaced.adapterRegistry),
    behaviorContractRegistry: reseal(replaced.behaviorContractRegistry),
    projectionContractRegistry: reseal(replaced.projectionContractRegistry),
    routingStrategyRegistry: reseal(replaced.routingStrategyRegistry),
    modelGroupStrategyRegistry: reseal(replaced.modelGroupStrategyRegistry),
    modelMetadata: reseal(replaced.modelMetadata),
  };
  const compiled = compileFixtureProviderConfiguration(authoring as Parameters<typeof compileFixtureProviderConfiguration>[0]);
  return { authoring, compiled };
}

/** Admit serialized fixture bytes through the real installed-source and compiled-plan checks. */
export function installTransportAuthorityFixture({ authoring, compiled }: TransportAuthorityFixture) {
  registerFixtureBehaviorAuthority(
    BehaviorContractRegistrySnapshotSchema.parse(authoring.behaviorContractRegistry),
    AdapterRegistrySnapshotSchema.parse(authoring.adapterRegistry),
  );
  const registries = testCatalogueRegistries({
    registries: {
      adapter: authoring.adapterRegistry,
      behaviorContract: authoring.behaviorContractRegistry,
      projectionContract: authoring.projectionContractRegistry,
      routingStrategy: authoring.routingStrategyRegistry,
      modelGroupStrategy: authoring.modelGroupStrategyRegistry,
    },
  } as Parameters<typeof testCatalogueRegistries>[0]);
  const adapters = installTrustedAdapters(AdapterRegistrySnapshotSchema.parse(authoring.adapterRegistry), compiled.deployments);
  const origins = new Map(CatalogueArtifactSchema.parse(authoring.catalogue).providerApis.map((api) => [api.providerId, api.origin]));
  return composeInstalledCompiledGatewayAuthority({
    compiled,
    authoring,
    composition: () => ({
      ...registries,
      adapters: {
        ...adapters,
        get(id) {
          const adapter = adapters.get(id);
          if (adapter === undefined) return undefined;
          return {
            ...adapter,
            assertBinding({ deployment }) {
              if (deployment.providerApiOrigin !== origins.get(deployment.providerId)) throw new Error('outside fixture origin');
            },
          };
        },
      },
      validator: { validate: validateFixtureCompiled },
      modelMetadata: testCatalogueModelMetadata({ modelMetadata: authoring.modelMetadata } as Parameters<typeof testCatalogueModelMetadata>[0]),
    }),
  });
}

/** A separately installed loopback authority; no shipped catalogue bytes change. */
export function transportAuthority(targetOrigin: string, controlOrigin: string) {
  return installTransportAuthorityFixture(createTransportAuthorityFixture(targetOrigin, controlOrigin));
}
