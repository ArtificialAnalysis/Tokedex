import { getInstalledRuntime } from "./installed-runtime.js";

export { validateCompiledAuthority } from "./compiled-validation.js";
export const getCompiledProviderConfiguration = () => getInstalledRuntime().compiled;
export const getAdapterRegistrySnapshot = () => getInstalledRuntime().registries.adapter;
export const getBehaviorContractRegistrySnapshot = () => getInstalledRuntime().registries.behaviorContract;
export const getProjectionContractRegistrySnapshot = () => getInstalledRuntime().registries.projectionContract;
export const getRoutingStrategyRegistrySnapshot = () => getInstalledRuntime().registries.routingStrategy;
export const getModelGroupStrategyRegistrySnapshot = () => getInstalledRuntime().registries.modelGroupStrategy;
/** The reviewed model metadata shipped with this package, validated but not yet pinned. */
export const getModelMetadataSnapshot = () => getInstalledRuntime().modelMetadata;
