import type { CompileCompiledGroupsOptions } from '@tokedex/engine';
import { validateCompiledProviderConfiguration } from '@tokedex/provider-configuration/compiler';
import type { CatalogueRuntime } from '@tokedex/provider-configuration/catalogue-file';
import { indexModelMetadata } from '@tokedex/provider-configuration/model-metadata';
import { installTrustedAdapters } from './trusted-adapters.js';
import { buildBehaviorRegistry, buildDirectAdapterRegistry, buildModelGroupStrategyRegistry, buildProjectionRegistry, buildRoutingStrategyRegistry, installBuildValidatedProjections } from './trusted-registries.js';

/** Ordinary admission for build tooling and for user-supplied Worker authority. */
export function createRuntimeComposition(runtime: CatalogueRuntime): CompileCompiledGroupsOptions {
  const admit = () => {};
  const behaviors = buildBehaviorRegistry(runtime.registries.behaviorContract, admit, runtime.registries.adapter);
  return {
    adapters: buildDirectAdapterRegistry(runtime.registries.adapter, admit, runtime.compiled.deployments),
    projections: buildProjectionRegistry(runtime.registries.projectionContract, admit),
    routingStrategies: buildRoutingStrategyRegistry(runtime.registries.routingStrategy, admit),
    behaviors,
    ...(runtime.registries.modelGroupStrategy === undefined ? {} : { modelGroupStrategies: buildModelGroupStrategyRegistry(runtime.registries.modelGroupStrategy, admit) }),
    ...(runtime.modelMetadata === undefined ? {} : { modelMetadata: indexModelMetadata(runtime.modelMetadata) }),
    validator: { validate: (input) => validateCompiledProviderConfiguration(input, behaviors) },
  };
}

/** Only restores callbacks and metadata lookups; admission results live in the shipped engine index. */
export function createBuildValidatedRuntimeComposition(runtime: CatalogueRuntime): CompileCompiledGroupsOptions {
  const contracts = new Map(runtime.compiled.behaviorContractDefinitions.map((entry) => [entry.behaviorContractId, entry]));
  const domains = new Map(runtime.compiled.parameterDomainDefinitions.map((entry) => [entry.parameterDomainId, entry]));
  const upstreams = new Map(runtime.registries.behaviorContract.upstreamCapabilities.map((entry) => [JSON.stringify([entry.providerApiId, entry.upstreamModelId]), entry]));
  const behaviors = Object.freeze({
    behaviorRegistryContentDigest: runtime.registries.behaviorContract.contentDigest,
    getBehaviorContract: (id: string) => contracts.get(id),
    getParameterDomain: (id: string) => domains.get(id),
    getUpstreamCapability: (providerApiId: string, upstreamModelId: string) => upstreams.get(JSON.stringify([providerApiId, upstreamModelId])),
    getAdapterManifest: (id: string, version: string) => runtime.registries.adapter.manifests.find((entry) => entry.adapterId === id && entry.adapterVersion === version),
  });
  return {
    adapters: installTrustedAdapters(runtime.registries.adapter, runtime.compiled.deployments),
    projections: installBuildValidatedProjections(runtime.registries.projectionContract),
    routingStrategies: { routingStrategyRegistryContentDigest: runtime.registries.routingStrategy.contentDigest,
      get: (id, version) => runtime.registries.routingStrategy.strategies.find((entry) => entry.routingStrategyId === id && entry.routingStrategyVersion === version) },
    behaviors,
    ...(runtime.modelMetadata === undefined ? {} : { modelMetadata: indexModelMetadata(runtime.modelMetadata) }),
    // This validator cannot admit a replacement or a clone. Replacements take ordinary admission above.
    validator: { validate: (input) => {
      if (input !== runtime.compiled) throw new Error('build-validated authority cannot admit caller input');
      return runtime.compiled;
    } },
  };
}
