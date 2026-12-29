import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { providerManagedFallbackAuthority } from '@tokedex/provider-configuration/provider-managed-fallback';
import type { CompiledDeploymentGroup, CompiledDeployment, BehaviorContractDefinition, ParameterDomainDefinition } from '@tokedex/provider-configuration';

export function admitProviderManagedFallback(group: CompiledDeploymentGroup, members: readonly CompiledDeployment[],
  contracts: ReadonlyMap<string, BehaviorContractDefinition>, domains: ReadonlyMap<string, ParameterDomainDefinition>) {
  const authorities = group.operations.map((slice) => {
    const memberBindings = members.filter((member) => memberSlice(group, member) === slice).map((member) => {
      const operation = member.operations.find((candidate) => candidate.operationId === slice.operationId);
      if (operation === undefined) throw new Error('provider-managed fallback member has no Group operation');
      return operation.effectiveBehaviorBindings;
    });
    const authority = providerManagedFallbackAuthority(slice.effectiveBehaviorBindings, memberBindings, { contracts, domains });
    if (JSON.stringify(authority.bindings) !== JSON.stringify(slice.effectiveBehaviorBindings)) {
      throw new Error('Group selects unavailable provider-managed fallback');
    }
    return authority;
  });
  return Object.freeze({
    targetModelIds: Object.freeze([...new Set(authorities.flatMap((authority) => authority.targetModelIds))]),
    defaultEnabled: authorities.some((authority) => authority.defaultEnabled),
  });
}
