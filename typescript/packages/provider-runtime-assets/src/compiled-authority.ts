// Compatibility entry point for gateway/authoring callers. Runtime hosts use
// the narrower entry directly; both paths share one sealed authority instance.
export {
  getAdapterRegistrySnapshot,
  getBehaviorContractRegistrySnapshot,
  getCompiledProviderConfiguration,
  getModelGroupStrategyRegistrySnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
  validateCompiledAuthority,
} from './compiled-runtime-authority.js';
export { COMPILED_GATEWAY_AUTHORING } from './compiled-authoring.js';
