// Compatibility facade: portable gateway variants import the sealed authority directly
// from provider-runtime-assets, while existing gateway callers keep this path.
export {
  createTrustedDirectAdapterRegistry,
  createTrustedGatewayBehaviorRegistry,
  createTrustedGatewayProjectionRegistry,
  createTrustedGatewayRoutingStrategyRegistry,
} from '@tokedex/provider-runtime-assets/trusted-composition';
