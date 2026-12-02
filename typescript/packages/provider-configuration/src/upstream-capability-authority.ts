import type { AdapterManifest, BehaviorContractDefinition, ParameterDomainDefinition, UpstreamCapabilityDeclaration } from './schemas.js';
import type { OperatorCapabilityProfile } from './operator-capabilities.js';
import { hasImmutableUpstreamCapabilityAuthority } from './internal/upstream-capability-authority.js';

export interface UpstreamCapabilityAuthority {
  readonly operatorProfiles?: readonly OperatorCapabilityProfile[];
  readonly behaviorRegistryContentDigest: string;
  getUpstreamCapability(providerApiId: string, upstreamModelId: string): UpstreamCapabilityDeclaration | undefined;
  getBehaviorContract(id: string): BehaviorContractDefinition | undefined;
  getParameterDomain(id: string): ParameterDomainDefinition | undefined;
  getAdapterManifest(adapterId: string, adapterVersion: string): AdapterManifest | undefined;
}

/** Only factory-owned frozen registries and private lookup maps permit identity-based proof reuse. */
export function isImmutableUpstreamCapabilityAuthority(authority: UpstreamCapabilityAuthority): boolean {
  return hasImmutableUpstreamCapabilityAuthority(authority);
}
