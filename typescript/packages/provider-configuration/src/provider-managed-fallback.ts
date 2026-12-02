export const PROVIDER_MANAGED_NAMED_FALLBACK = 'routing.provider-managed-fallback.named';
export const PROVIDER_MANAGED_DEFAULT_FALLBACK = 'routing.provider-managed-fallback.default';
export const SHARED_FALLBACK_TARGET_PARAMETERS: readonly string[] = ['routing.provider-managed-fallback.target-model'];

export interface FallbackBehaviorBinding {
  readonly behaviorContractId: string;
  readonly parameterBindings: readonly { readonly parameterId: string; readonly parameterDomainId: string }[];
}
export interface FallbackBehaviorRegistry {
  readonly contracts: ReadonlyMap<string, { readonly capabilityId: string }>;
  readonly domains: ReadonlyMap<string, { readonly parameterId: string; readonly domain: { readonly kind: string; readonly values?: readonly unknown[] } }>;
}

export function fallbackTargetModelIds(bindings: readonly FallbackBehaviorBinding[], registry: FallbackBehaviorRegistry): readonly string[] {
  const named = bindings.filter((binding) => registry.contracts.get(binding.behaviorContractId)?.capabilityId === PROVIDER_MANAGED_NAMED_FALLBACK);
  if (named.length === 0) return [];
  if (named.length !== 1) throw new Error('provider-managed fallback selects multiple named contracts');
  const parameter = named[0]!.parameterBindings.find((binding) => SHARED_FALLBACK_TARGET_PARAMETERS.includes(binding.parameterId));
  const domain = parameter === undefined ? undefined : registry.domains.get(parameter.parameterDomainId);
  const values = domain?.domain.values;
  if (parameter === undefined || domain?.parameterId !== parameter.parameterId || domain.domain.kind !== 'enum'
    || values === undefined || values.length === 0 || values.some((value) => typeof value !== 'string' || value.length === 0)
    || new Set(values).size !== values.length) throw new Error('provider-managed fallback requires a distinct model-id enum');
  return values as readonly string[];
}

/**
 * A Group's provider-managed fallback is what any member offers: the named
 * binding stays when some member has it, with the union of members' targets
 * its selection admits, and the default stays when some member has it.
 * Registry domains stay intact. Per request the engine sends a fallback only
 * through a member that offers it itself (`memberProviderManagedFallback`).
 */
export function providerManagedFallbackAuthority<Binding extends FallbackBehaviorBinding>(
  selection: readonly Binding[], members: readonly (readonly Binding[])[], registry: FallbackBehaviorRegistry,
): { readonly bindings: Binding[]; readonly targetModelIds: readonly string[]; readonly defaultEnabled: boolean } {
  if (members.length === 0) throw new Error('provider-managed fallback requires Group members');
  const capability = (binding: FallbackBehaviorBinding) => registry.contracts.get(binding.behaviorContractId)?.capabilityId;
  const selectedTargets = fallbackTargetModelIds(selection, registry);
  const offered = members.map((bindings) => memberProviderManagedFallback(bindings, registry));
  const targetModelIds = [...new Set(selectedTargets)].filter((target) => offered.some((member) => member.targetModelIds.includes(target))).sort();
  const defaultEnabled = selection.some((binding) => capability(binding) === PROVIDER_MANAGED_DEFAULT_FALLBACK) && offered.some((member) => member.defaultEnabled);
  return { targetModelIds, defaultEnabled, bindings: selection.filter((binding) => {
    if (capability(binding) === PROVIDER_MANAGED_NAMED_FALLBACK) return targetModelIds.length > 0;
    if (capability(binding) === PROVIDER_MANAGED_DEFAULT_FALLBACK) return defaultEnabled;
    return true;
  }) };
}

/** The named targets and default fallback one member offers through its own bindings. */
export function memberProviderManagedFallback(bindings: readonly FallbackBehaviorBinding[], registry: FallbackBehaviorRegistry): { readonly targetModelIds: readonly string[]; readonly defaultEnabled: boolean } {
  return {
    targetModelIds: fallbackTargetModelIds(bindings, registry),
    defaultEnabled: bindings.some((binding) => registry.contracts.get(binding.behaviorContractId)?.capabilityId === PROVIDER_MANAGED_DEFAULT_FALLBACK),
  };
}
