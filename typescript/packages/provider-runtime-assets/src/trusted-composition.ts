import { restoreBuildValidatedCompiledGroups } from '@tokedex/engine/internal/build-validated-groups';
import { admitCompiledGroups, CompiledBindingError, CompiledGroupError, type AdmittedCompiledGroupPlan, type CompileCompiledGroupsOptions, type TrustedAdapterRegistry, type TrustedBehaviorRegistry, type TrustedModelGroupStrategyRegistry, type TrustedProjectionRegistry, type TrustedRoutingStrategyRegistry } from '@tokedex/engine';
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
import { buildValidatedFor } from './installed-build-validated.js';
import { getInstalledRuntime } from './installed-runtime.js';
import { createTrustedModelMetadata } from './trusted-model-metadata.js';
import { attachInstalledRouters } from './installed-routers.js';
import {
  buildBehaviorRegistry,
  buildDirectAdapterRegistry,
  buildModelGroupStrategyRegistry,
  buildProjectionRegistry,
  buildRoutingStrategyRegistry,
  deepFreeze,
} from './trusted-registries.js';

export { validateCompiledAuthority, createTrustedModelMetadata, deepFreeze };
export { attachInstalledRouters, installedRouterDefinitions, installedRouterStrategies } from './installed-routers.js';

export { assertCloudCredentialBinding, exchangeBindingCredentials, resolveAuthProfile, workloadIdentityBindingCredentials, workloadIdentityOf, signingBindingCredentials, trustedBindingCredentials, trustedChatPathPrefix } from './trusted-adapters.js';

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

let installedComposition: InstalledComposition | undefined;

/**
 * The complete trusted composition for this package's installed authority.
 * It is a pure function of the bundled assets, so it is built once and shared
 * by every engine, Router and gateway in the process. No holder can alter it:
 * the composition, each registry, and every adapter, projection and strategy a
 * registry hands out are deeply frozen.
 */
export function getInstalledComposition(): InstalledComposition {
  if (installedComposition !== undefined) return installedComposition;
  const runtime = getInstalledRuntime();
  const composition: InstalledComposition = {
    adapters: createTrustedDirectAdapterRegistry(runtime.registries.adapter),
    projections: createTrustedGatewayProjectionRegistry(runtime.registries.projectionContract),
    routingStrategies: createTrustedGatewayRoutingStrategyRegistry(runtime.registries.routingStrategy),
    behaviors: createTrustedGatewayBehaviorRegistry(runtime.registries.behaviorContract),
    modelGroupStrategies: createTrustedGatewayModelGroupStrategyRegistry(runtime.registries.modelGroupStrategy),
    // One pinned artifact prices calls and ranks cost and quality ModelGroups.
    modelMetadata: createTrustedModelMetadata(runtime.modelMetadata),
    validator: { validate: validateCompiledAuthority },
  };
  // A registry answers only for entries of its installed snapshot, so these lookups reach everything it hands out.
  const { adapter, projectionContract, routingStrategy } = runtime.registries;
  for (const manifest of adapter.manifests) deepFreeze(composition.adapters.get(manifest.trustedImplementationId));
  for (const contract of projectionContract.contracts) {
    deepFreeze(composition.projections.get(contract.trustedImplementationId, contract.trustedImplementationVersion));
  }
  for (const strategy of routingStrategy.strategies) {
    deepFreeze(composition.routingStrategies.get(strategy.routingStrategyId, strategy.routingStrategyVersion));
  }
  return installedComposition = deepFreeze(composition);
}

function freezeValue<Value>(value: Value, seen: WeakSet<object>): Value {
  if (value !== null && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const child of Object.values(value)) freezeValue(child, seen);
    if (!Object.isFrozen(value)) Object.freeze(value);
  }
  return value;
}

const frozenMetadata = new WeakMap<ModelMetadataIndex, ModelMetadataIndex>();

/**
 * `metadata` behind a frozen facade whose every answer is deeply frozen, so a
 * plan admitted once can be shared. One facade per metadata object: the facade
 * over the installed metadata is the one a Group restore accepts.
 */
export function frozenModelMetadata(metadata: ModelMetadataIndex): ModelMetadataIndex {
  const kept = frozenMetadata.get(metadata);
  if (kept !== undefined) return kept;
  const values = new WeakSet<object>();
  const { price, sources, schedule, intelligence, costPerTask, timePerTask, variants } = metadata;
  freezeValue(metadata, new WeakSet());
  const facade: ModelMetadataIndex = Object.freeze({
    modelMetadataContentDigest: metadata.modelMetadataContentDigest,
    priceLedgerDigest: metadata.priceLedgerDigest,
    publishedMetrics: freezeValue(structuredClone(metadata.publishedMetrics), values),
    rankingAsOf: metadata.rankingAsOf,
    price: (endpointId: string) => freezeValue(price.call(metadata, endpointId), values),
    sources: (endpointId: string) => freezeValue(sources.call(metadata, endpointId), values),
    schedule: (endpointId: string) => freezeValue(schedule.call(metadata, endpointId), values),
    intelligence: (modelId: string, variantId: string) => freezeValue(intelligence.call(metadata, modelId, variantId), values),
    costPerTask: (modelId: string, variantId: string) => freezeValue(costPerTask.call(metadata, modelId, variantId), values),
    timePerTask: (modelId: string, variantId: string) => freezeValue(timePerTask.call(metadata, modelId, variantId), values),
    variants: (modelId: string) => freezeValue(variants.call(metadata, modelId), values),
  });
  frozenMetadata.set(metadata, facade);
  return facade;
}

/**
 * The installed document's Group admission under a host's composition,
 * restored from the Group index the package build admitted when its record
 * names these bytes. The build admitted them under the installed registries
 * and model metadata, so the composition must hold those (the metadata itself
 * or its frozenModelMetadata facade), and its validator, which a restore
 * otherwise skips, must approve the installed document as it is. Each
 * registration is read once, and the restore runs on exactly what was checked.
 * Undefined otherwise: the caller then admits the document itself.
 */
export function restoreInstalledGroupPlan(composition: CompileCompiledGroupsOptions): AdmittedCompiledGroupPlan | undefined {
  const runtime = getInstalledRuntime();
  const buildValidated = buildValidatedFor(runtime);
  if (buildValidated === undefined) return undefined;
  const installed = getInstalledComposition();
  const { adapters, projections, routingStrategies, behaviors, modelGroupStrategies, modelMetadata, validator } = composition;
  if (adapters !== installed.adapters || projections !== installed.projections || routingStrategies !== installed.routingStrategies
    || behaviors !== installed.behaviors || modelGroupStrategies !== installed.modelGroupStrategies
    || modelMetadata !== installed.modelMetadata && modelMetadata !== frozenModelMetadata(installed.modelMetadata)) return undefined;
  // Ordinary admission refuses a mutable validator, whose policy could change after it approved.
  if (!Object.isFrozen(validator)) return undefined;
  const validate = validator.validate;
  const checked: CompileCompiledGroupsOptions = Object.freeze({ adapters, projections, routingStrategies, behaviors, modelGroupStrategies, modelMetadata,
    validator: Object.freeze({ validate: (input: unknown, authority: Parameters<typeof validate>[1]) => validate.call(validator, input, authority) }) });
  if (checked.validator.validate(runtime.compiled, behaviors) !== runtime.compiled) return undefined;
  return restoreBuildValidatedCompiledGroups(runtime.compiled, buildValidated.groups, checked);
}

let installedPlan: ReturnType<typeof attachInstalledRouters> | undefined;

/**
 * The installed document's admitted plan with the built-in routers attached.
 * Group admission is a pure function of the installed bytes and registries, so
 * the plan is restored from the Group index the package build admitted when
 * its record names these bytes, and admitted here otherwise. The registries'
 * callbacks come from the installed composition either way.
 */
export function getInstalledRouterPlan(): ReturnType<typeof attachInstalledRouters> {
  if (installedPlan !== undefined) return installedPlan;
  const runtime = getInstalledRuntime();
  const composition = getInstalledComposition();
  return installedPlan = attachInstalledRouters(restoreInstalledGroupPlan(composition) ?? admitCompiledGroups(runtime.compiled, composition));
}
