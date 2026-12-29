import type { BehaviorContractBinding, BehaviorContractDefinition } from '../schemas.js';
import type { BehaviorRegistryIndex } from './behavior-registry.js';
import { indexUnique, compareId } from './lookups.js';
import { isParameterDomainSubset as domainSubset, isParameterDomainCovered } from '../behavior-coverage.js';
import { PROVIDER_MANAGED_NAMED_FALLBACK, SHARED_FALLBACK_TARGET_PARAMETERS } from '../provider-managed-fallback.js';

export function validateBinding(
  binding: BehaviorContractBinding,
  operationId: string,
  registry: BehaviorRegistryIndex,
  label: string,
): BehaviorContractDefinition {
  const contract = registry.contracts.get(binding.behaviorContractId);
  if (contract === undefined) throw new Error(`${label} selects unknown behavior contract ${binding.behaviorContractId}`);
  if (contract.semanticOperationId !== operationId) {
    throw new Error(`${label} behavior contract ${binding.behaviorContractId} has the wrong semantic operation`);
  }
  const requirements = indexUnique(
    contract.parameterRequirements,
    (requirement) => requirement.parameterId,
    `parameter requirement in ${binding.behaviorContractId}`,
  );
  const parameters = indexUnique(
    binding.parameterBindings,
    (parameter) => parameter.parameterId,
    `${label} parameter binding in ${binding.behaviorContractId}`,
  );
  for (const requirement of contract.parameterRequirements) {
    if (requirement.required && !parameters.has(requirement.parameterId)) {
      throw new Error(`${label} omits required parameter ${requirement.parameterId} for ${binding.behaviorContractId}`);
    }
  }
  for (const parameter of binding.parameterBindings) {
    if (!requirements.has(parameter.parameterId)) {
      throw new Error(`${label} supplies unknown parameter ${parameter.parameterId} for ${binding.behaviorContractId}`);
    }
    const domain = registry.domains.get(parameter.parameterDomainId);
    if (domain === undefined) throw new Error(`${label} selects unknown parameter domain ${parameter.parameterDomainId}`);
    if (domain.parameterId !== parameter.parameterId) {
      throw new Error(`${label} parameter domain does not match ${binding.behaviorContractId}`);
    }
  }
  return contract;
}

export function isParameterDomainSubset(
  narrowerId: string,
  broaderId: string,
  registry: BehaviorRegistryIndex,
): boolean {
  if (narrowerId === broaderId) return true;
  const narrower = registry.domains.get(narrowerId);
  const broader = registry.domains.get(broaderId);
  if (narrower === undefined || broader === undefined || narrower.parameterId !== broader.parameterId) return false;
  return domainSubset(narrower.domain, broader.domain);
}

export function assertGroupBehaviorCoverage(
  selection: readonly BehaviorContractBinding[],
  members: readonly (readonly BehaviorContractBinding[])[],
  operationId: string,
  registry: BehaviorRegistryIndex,
  label: string,
): void {
  assertDependencyClosure(selection, registry, label);
  for (const binding of selection) {
    const contract = validateBinding(binding, operationId, registry, label);
    const matching = members.flatMap((bindings) => bindings.filter((member) => member.behaviorContractId === binding.behaviorContractId));
    if (matching.length === 0) throw new Error(`${label} exceeds behavior ceiling: no member selects exact contract ${binding.behaviorContractId}`);
    for (const parameter of binding.parameterBindings) {
      // Named fallback target intersection is independently enforced by its authority helper.
      if (contract.capabilityId === PROVIDER_MANAGED_NAMED_FALLBACK && SHARED_FALLBACK_TARGET_PARAMETERS.includes(parameter.parameterId)) continue;
      const target = registry.domains.get(parameter.parameterDomainId);
      const domains = matching.flatMap((member) => member.parameterBindings
        .filter((candidate) => candidate.parameterId === parameter.parameterId)
        .flatMap((candidate) => {
          const domain = registry.domains.get(candidate.parameterDomainId);
          return domain === undefined || domain.parameterId !== parameter.parameterId ? [] : [domain.domain];
        }));
      if (target === undefined || !isParameterDomainCovered(target.domain, domains)) {
        throw new Error(`${label} has incompatible or wider parameter domain for ${binding.behaviorContractId}/${parameter.parameterId}`);
      }
    }
  }
}

export function assertDependencyClosure(
  bindings: readonly BehaviorContractBinding[],
  registry: BehaviorRegistryIndex,
  label: string,
): void {
  const selected = new Set(bindings.map((binding) => binding.behaviorContractId));
  for (const binding of bindings) {
    const contract = registry.contracts.get(binding.behaviorContractId);
    if (contract === undefined) throw new Error(`${label} selects unknown behavior contract ${binding.behaviorContractId}`);
    for (const requiredId of contract.requiredBehaviorContractIds) {
      if (!selected.has(requiredId)) {
        throw new Error(`${label} behavior contract ${binding.behaviorContractId} lacks required contract ${requiredId}`);
      }
    }
  }
}

export function narrowBehaviorBindings(
  narrower: readonly BehaviorContractBinding[],
  broader: readonly BehaviorContractBinding[],
  operationId: string,
  registry: BehaviorRegistryIndex,
  label: string,
): BehaviorContractBinding[] {
  const narrowerById = indexUnique(narrower, (binding) => binding.behaviorContractId, `${label} behavior binding`);
  const broaderById = indexUnique(broader, (binding) => binding.behaviorContractId, `${label} ceiling behavior binding`);
  for (const binding of broader) validateBinding(binding, operationId, registry, `${label} ceiling`);
  for (const binding of narrower) {
    validateBinding(binding, operationId, registry, label);
    const ceiling = broaderById.get(binding.behaviorContractId);
    if (ceiling === undefined) {
      throw new Error(`${label} exceeds behavior ceiling with ${binding.behaviorContractId}`);
    }
    const ceilingParameters = indexUnique(
      ceiling.parameterBindings,
      (parameter) => parameter.parameterId,
      `${label} ceiling parameter binding in ${binding.behaviorContractId}`,
    );
    for (const parameter of binding.parameterBindings) {
      const ceilingParameter = ceilingParameters.get(parameter.parameterId);
      if (
        ceilingParameter === undefined ||
        !isParameterDomainSubset(parameter.parameterDomainId, ceilingParameter.parameterDomainId, registry)
      ) {
        throw new Error(
          `${label} has incompatible or wider parameter domain for ${binding.behaviorContractId}/${parameter.parameterId}`,
        );
      }
    }
  }
  assertDependencyClosure([...broaderById.values()], registry, `${label} ceiling`);
  assertDependencyClosure([...narrowerById.values()], registry, label);
  return [...narrowerById.values()]
    .map((binding) => ({
      ...binding,
      parameterBindings: [...binding.parameterBindings].sort((a, b) => compareId(a.parameterId, b.parameterId)),
    }))
    .sort((a, b) => compareId(a.behaviorContractId, b.behaviorContractId));
}
