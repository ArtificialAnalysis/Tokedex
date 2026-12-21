import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { providerManagedFallbackAuthority } from '@tokedex/provider-configuration/provider-managed-fallback';
import type { CompiledDeploymentGroup, CompiledDeployment, BehaviorContractDefinition, ParameterDomainDefinition } from '@tokedex/provider-configuration';

export function admitProviderManagedFallback(group: CompiledDeploymentGroup, members: readonly CompiledDeployment[],
  contracts: ReadonlyMap<string, BehaviorContractDefinition>, domains: ReadonlyMap<string, ParameterDomainDefinition>) {
  const memberBindings = members.map((member) => {
    const operation = member.operations.find((candidate) => candidate.operationId === singleWireOperation(group).operationId);
    if (operation === undefined) throw new Error('provider-managed fallback member has no Group operation');
    return operation.effectiveBehaviorBindings;
  });
  const authority = providerManagedFallbackAuthority(singleWireOperation(group).effectiveBehaviorBindings, memberBindings,
    { contracts, domains });
  if (JSON.stringify(authority.bindings) !== JSON.stringify(singleWireOperation(group).effectiveBehaviorBindings)) {
    throw new Error('Group selects unavailable provider-managed fallback');
  }
  return Object.freeze({ targetModelIds: Object.freeze([...authority.targetModelIds]), defaultEnabled: authority.defaultEnabled });
}
