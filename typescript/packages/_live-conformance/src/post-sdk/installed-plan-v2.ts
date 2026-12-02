import { getAdapterRegistrySnapshot, getBehaviorContractRegistrySnapshot } from '@tokedex/provider-runtime-assets/compiled-authority';
const ADAPTER_REGISTRY_SNAPSHOT = getAdapterRegistrySnapshot();
const BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT = getBehaviorContractRegistrySnapshot();
import { createUpstreamCapabilityAuthority, type UpstreamCapabilityAuthority } from '@tokedex/provider-configuration';
import { planScenarios } from '../framework/plan.js';

let authority: UpstreamCapabilityAuthority | undefined;

/** The post-SDK host composition supplies its installed registry to the fake-only planner. */
export function planInstalledScenariosV2(
  manifest: Parameters<typeof planScenarios>[0],
  compiled: Parameters<typeof planScenarios>[1],
) {
  return planScenarios(manifest, compiled, authority ??= createUpstreamCapabilityAuthority(BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT, { adapterRegistry: ADAPTER_REGISTRY_SNAPSHOT }));
}
