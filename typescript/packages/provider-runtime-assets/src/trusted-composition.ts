import { admitCompiledGroups, CompiledBindingError, CompiledGroupError, type CompileCompiledGroupsOptions, type TrustedAdapterRegistry, type TrustedBehaviorRegistry, type TrustedModelGroupStrategyRegistry, type TrustedProjectionRegistry, type TrustedRoutingStrategyRegistry } from '@tokedex/engine';
import type { TrustedModelMetadata } from '@tokedex/provider-configuration';
import { assertArtifactDigest } from '@tokedex/provider-configuration/artifact-digests';
import type { ModelMetadataIndex } from '@tokedex/provider-configuration/model-metadata';
import {
  AdapterRegistrySnapshotSchema,
  type AdapterRegistrySnapshot,
  type BehaviorContractRegistrySnapshot,
  type ModelGroupStrategyRegistrySnapshot,
  type ProjectionContractRegistrySnapshot,
  type RoutingStrategyRegistrySnapshot,
} from '@tokedex/provider-configuration/schemas';
import { validateCompiledAuthority } from './compiled-validation.js';
import { getInstalledRuntime } from './installed-runtime.js';
import { createTrustedModelMetadata } from './trusted-model-metadata.js';
import { attachInstalledRouters } from './installed-routers.js';
import {
  buildBehaviorRegistry,
  buildDirectAdapterRegistry,
  buildModelGroupStrategyRegistry,
  buildProjectionRegistry,
  buildRoutingStrategyRegistry,
} from './trusted-registries.js';

export { validateCompiledAuthority, createTrustedModelMetadata };
export { attachInstalledRouters, installedRouterDefinitions, installedRouterStrategies } from './installed-routers.js';

export { exchangeBindingCredentials, resolveAuthProfile, signingBindingCredentials, trustedBindingCredentials, trustedChatPathPrefix } from './trusted-adapters.js';

// Each factory admits only the registry this package installed. The pins come
// from those installed bytes, never from the snapshot a caller passes in.
const pinned = (installed: string, refuse: () => Error) => (contentDigest: string) => {
  if (contentDigest !== installed) throw refuse();
};

/** Build the installed direct-provider composition from reviewed manifest bytes. */
export function createTrustedDirectAdapterRegistry(snapshot: AdapterRegistrySnapshot): TrustedAdapterRegistry {
  const runtime = getInstalledRuntime();
  const admit = pinned(runtime.registries.adapter.contentDigest,
    () => new CompiledBindingError('installed adapter registry is not the reviewed direct registry'));
  const reviewed = AdapterRegistrySnapshotSchema.parse(snapshot);
  assertArtifactDigest('adapter-registry-snapshot.v1', reviewed);
  admit(reviewed.contentDigest);
  return buildDirectAdapterRegistry(reviewed, admit, runtime.compiled.deployments);
}

/** Build the closed, digest-pinned routing authority for compiled Groups. */
export function createTrustedGatewayRoutingStrategyRegistry(snapshot: RoutingStrategyRegistrySnapshot): TrustedRoutingStrategyRegistry {
  return buildRoutingStrategyRegistry(snapshot, pinned(getInstalledRuntime().registries.routingStrategy.contentDigest,
    () => new CompiledGroupError('installed routing strategy registry is not the reviewed gateway routing registry')));
}

/** Build the closed, digest-pinned cross-model selection authority for ModelGroups. */
export function createTrustedGatewayModelGroupStrategyRegistry(snapshot: ModelGroupStrategyRegistrySnapshot): TrustedModelGroupStrategyRegistry {
  return buildModelGroupStrategyRegistry(snapshot, pinned(getInstalledRuntime().registries.modelGroupStrategy.contentDigest,
    () => new CompiledGroupError('installed ModelGroup strategy registry is not the reviewed gateway ModelGroup strategy registry')));
}

/** Build the closed behavior authority used by Engine Group admission. */
export function createTrustedGatewayBehaviorRegistry(snapshot: BehaviorContractRegistrySnapshot): TrustedBehaviorRegistry {
  const runtime = getInstalledRuntime();
  return buildBehaviorRegistry(snapshot, pinned(runtime.registries.behaviorContract.contentDigest,
    () => new CompiledGroupError('installed behavior registry is not the reviewed gateway behavior registry')), runtime.registries.adapter);
}

/** Build the closed, trusted registration set for reviewed gateway projections. */
export function createTrustedGatewayProjectionRegistry(snapshot: ProjectionContractRegistrySnapshot): TrustedProjectionRegistry {
  return buildProjectionRegistry(snapshot, pinned(getInstalledRuntime().registries.projectionContract.contentDigest,
    () => new CompiledGroupError('installed projection registry is not the reviewed gateway projection registry')));
}

/** The trusted registries, model metadata and validator a host admits the installed authority through. */
export type InstalledComposition = CompileCompiledGroupsOptions & {
  readonly modelGroupStrategies: TrustedModelGroupStrategyRegistry;
  readonly modelMetadata: ModelMetadataIndex & TrustedModelMetadata;
};

/** Build the complete trusted composition for this package's installed authority. */
export function createInstalledComposition(): InstalledComposition {
  const runtime = getInstalledRuntime();
  return Object.freeze({
    adapters: createTrustedDirectAdapterRegistry(runtime.registries.adapter),
    projections: createTrustedGatewayProjectionRegistry(runtime.registries.projectionContract),
    routingStrategies: createTrustedGatewayRoutingStrategyRegistry(runtime.registries.routingStrategy),
    behaviors: createTrustedGatewayBehaviorRegistry(runtime.registries.behaviorContract),
    modelGroupStrategies: createTrustedGatewayModelGroupStrategyRegistry(runtime.registries.modelGroupStrategy),
    // One pinned artifact prices calls and ranks cost and quality ModelGroups.
    modelMetadata: createTrustedModelMetadata(runtime.modelMetadata),
    validator: { validate: validateCompiledAuthority },
  });
}

let installedPlan: ReturnType<typeof attachInstalledRouters> | undefined;

export function getInstalledRouterPlan(): ReturnType<typeof attachInstalledRouters> {
  if (installedPlan !== undefined) return installedPlan;
  const composition = createInstalledComposition();
  Object.values(composition).forEach(Object.freeze);
  return installedPlan = attachInstalledRouters(admitCompiledGroups(getInstalledRuntime().compiled, composition));
}
