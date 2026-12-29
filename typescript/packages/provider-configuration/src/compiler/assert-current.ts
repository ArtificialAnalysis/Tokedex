import {
  type CompiledProviderConfiguration,
  type CatalogueArtifact,
  type TenantConfiguration,
  BehaviorContractRegistrySnapshotSchema,
  AdapterRegistrySnapshotSchema,
  CatalogueArtifactSchema,
  TenantConfigurationSchema,
  ProjectionContractRegistrySnapshotSchema,
  RoutingStrategyRegistrySnapshotSchema,
  ModelGroupStrategyRegistrySnapshotSchema,
} from '../schemas.js';
import { validateCompiledProviderConfiguration } from './validate.js';
import { createUpstreamCapabilityAuthority } from '../upstream-capabilities.js';
import { assertArtifactDigest } from '../artifact-digests.js';
import { compileProviderConfiguration } from './compile.js';
import { canonicalJson, type JsonValue } from '../canonical-json.js';

/**
 * Pass the same `modelMetadata` generation used: without it a cost or quality
 * ModelGroup is refused here exactly as generation refuses it.
 */
export function assertCompiledConfigurationCurrent(
  compiledInput: CompiledProviderConfiguration,
  current: {
    readonly catalogue: CatalogueArtifact;
    readonly tenantConfiguration: TenantConfiguration;
    readonly adapterRegistry: unknown;
    readonly behaviorContractRegistry: unknown;
    readonly projectionContractRegistry: unknown;
    readonly routingStrategyRegistry: unknown;
    readonly modelGroupStrategyRegistry?: unknown;
    readonly modelMetadata?: unknown;
  },
): void {
  const compiled = validateCompiledProviderConfiguration(compiledInput, createUpstreamCapabilityAuthority(BehaviorContractRegistrySnapshotSchema.parse(current.behaviorContractRegistry), { adapterRegistry: AdapterRegistrySnapshotSchema.parse(current.adapterRegistry) }));
  const catalogue = CatalogueArtifactSchema.parse(current.catalogue);
  const tenant = TenantConfigurationSchema.parse(current.tenantConfiguration);
  const registry = AdapterRegistrySnapshotSchema.parse(current.adapterRegistry);
  const behaviorContractRegistry = BehaviorContractRegistrySnapshotSchema.parse(current.behaviorContractRegistry);
  const projectionContractRegistry = ProjectionContractRegistrySnapshotSchema.parse(current.projectionContractRegistry);
  const routingStrategyRegistry = RoutingStrategyRegistrySnapshotSchema.parse(current.routingStrategyRegistry);
  assertArtifactDigest('compiled-provider-configuration.v1', compiled);
  assertArtifactDigest('catalogue.v1', catalogue);
  assertArtifactDigest('tenant-configuration.v1', tenant);
  assertArtifactDigest('adapter-registry-snapshot.v1', registry);
  assertArtifactDigest('behavior-contract-registry-snapshot.v1', behaviorContractRegistry);
  assertArtifactDigest('projection-contract-registry-snapshot.v1', projectionContractRegistry);
  assertArtifactDigest('routing-strategy-registry-snapshot.v1', routingStrategyRegistry);
  if (
    compiled.revisionInputs.catalogueDigest !== catalogue.contentDigest ||
    compiled.revisionInputs.tenantConfigurationDigest !== tenant.contentDigest ||
    compiled.revisionInputs.adapterRegistryDigest !== registry.contentDigest ||
    compiled.revisionInputs.behaviorContractRegistry.revision !== behaviorContractRegistry.revision ||
    compiled.revisionInputs.behaviorContractRegistry.contentDigest !== behaviorContractRegistry.contentDigest ||
    compiled.revisionInputs.projectionContractRegistryDigest !== projectionContractRegistry.contentDigest ||
    compiled.revisionInputs.routingStrategyRegistryDigest !== routingStrategyRegistry.contentDigest ||
    (compiled.revisionInputs.modelGroupStrategyRegistryDigest !== undefined
      && (current.modelGroupStrategyRegistry === undefined
        || compiled.revisionInputs.modelGroupStrategyRegistryDigest
          !== ModelGroupStrategyRegistrySnapshotSchema.parse(current.modelGroupStrategyRegistry).contentDigest))
  ) {
    throw new Error('Compiled provider configuration is stale for the current inputs');
  }
  const expected = compileProviderConfiguration({
    catalogue,
    tenantConfiguration: tenant,
    adapterRegistry: registry,
    behaviorContractRegistry,
    projectionContractRegistry,
    routingStrategyRegistry,
    ...(current.modelGroupStrategyRegistry === undefined ? {} : { modelGroupStrategyRegistry: current.modelGroupStrategyRegistry }),
    ...(current.modelMetadata === undefined ? {} : { modelMetadata: current.modelMetadata }),
  });
  if (canonicalJson(compiled as unknown as JsonValue) !== canonicalJson(expected as unknown as JsonValue)) {
    throw new Error('Compiled provider configuration does not match deterministic compilation of current inputs');
  }
}
