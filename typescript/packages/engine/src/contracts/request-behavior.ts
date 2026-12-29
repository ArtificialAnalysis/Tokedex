import type { BehaviorContractBinding, BehaviorContractDefinition, ParameterDomainDefinition } from '@tokedex/provider-configuration';
import { inParameterDomain } from '@tokedex/provider-configuration/behavior-coverage';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';

/** Closed operational losses; these do not grant declaration or replay surfaces. */
export const CHAT_CONTROL_REQUIREMENTS = Object.freeze([
  { capabilityId: 'tools.named-function-choice', path: '$.toolChoice', semanticFeatureId: 'operational.named-tool-choice', reportCode: 'provider.degradation.tools.named_choice_unhonoured', requested: (request: CanonicalResponseRequest) => typeof request.toolChoice === 'object' && request.toolChoice?.type === 'function' },
  { capabilityId: 'tools.required-choice', path: '$.toolChoice', semanticFeatureId: 'operational.required-tool-choice', reportCode: 'provider.degradation.tools.required_choice_unhonoured', requested: (request: CanonicalResponseRequest) => request.toolChoice === 'required' },
  { capabilityId: 'tools.parallel-calls-disabled', path: '$.parallelToolCalls', semanticFeatureId: 'operational.parallel-tool-calls-false', reportCode: 'provider.degradation.tools.parallel_false_unhonoured', requested: (request: CanonicalResponseRequest) => request.parallelToolCalls === false && (request.tools?.length ?? 0) > 0 },
  { capabilityId: 'output.json-object', path: '$.text.format.type', semanticFeatureId: 'operational.json-object-format', reportCode: 'provider.degradation.output.json_object_unhonoured', requested: (request: CanonicalResponseRequest) => request.text?.format?.type === 'json_object' },
  { capabilityId: 'output.json-schema', path: '$.text.format.type', semanticFeatureId: 'operational.json-schema-format', reportCode: 'provider.degradation.output.json_schema_unhonoured', requested: (request: CanonicalResponseRequest) => request.text?.format?.type === 'json_schema' },
] as const);

// A custom model is exempt from the schema hold: no catalogue fact describes the model it names, wherever it is hosted.
export function heldChatControls(chatControlsApplicable: boolean, catalogueMember: boolean): readonly (typeof CHAT_CONTROL_REQUIREMENTS)[number][] {
  if (chatControlsApplicable) return CHAT_CONTROL_REQUIREMENTS;
  return catalogueMember ? CHAT_CONTROL_REQUIREMENTS.filter((control) => control.capabilityId === 'output.json-schema') : [];
}

export const SCHEMA_REMEDIES = {
  'schema-shape-unsupported': 'This provider cannot guarantee this schema. Set additionalProperties to false and list every property in required on each object, or choose another provider.',
  'schema-guarantee-unavailable': 'Choose a provider that enforces JSON schemas or remove the schema.',
} as const;

export interface BehaviorRequirement {
  readonly capabilityId: string;
  readonly parameters: readonly (readonly [string, unknown])[];
  readonly parameterPaths?: Readonly<Record<string, string>>;
}

/** Same-identity conjunction; omission at either ceiling removes the parameter. */
export function pairedBehaviorBindings(
  ceiling: readonly BehaviorContractBinding[],
  member: readonly BehaviorContractBinding[],
): readonly BehaviorContractBinding[] {
  return member.flatMap((binding) => {
    const restriction = ceiling.find((candidate) => candidate.behaviorContractId === binding.behaviorContractId);
    if (restriction === undefined) return [];
    const common = (parameter: BehaviorContractBinding['parameterBindings'][number]) =>
      binding.parameterBindings.some((entry) => entry.parameterId === parameter.parameterId)
      && restriction.parameterBindings.some((entry) => entry.parameterId === parameter.parameterId);
    return [{ ...binding, parameterBindings: [...binding.parameterBindings, ...restriction.parameterBindings]
      .filter(common).filter((parameter, index, all) => all.findIndex((entry) => entry.parameterId === parameter.parameterId && entry.parameterDomainId === parameter.parameterDomainId) === index) }];
  });
}

export type MemberBehaviorResult = {
  readonly behaviorContractId?: string;
  readonly parameterDomainId?: string;
  readonly path?: string;
} & (
  | { readonly kind: 'supported'; readonly capabilityId: string; readonly parameterBindings: BehaviorContractBinding['parameterBindings'] }
  | { readonly kind: 'missing'; readonly capabilityId: string; readonly missing: 'behavior' | 'parameter-binding' | 'request-value'; readonly parameterId?: string }
  | { readonly kind: 'domain-mismatch'; readonly capabilityId: string; readonly parameterId: string }
  | { readonly kind: 'invalid-authority'; readonly capabilityId: string });

/** Conjunction over the whole request; never treats a Group union as member evidence. */
export function evaluateMemberBehavior(
  requirements: readonly BehaviorRequirement[],
  ceiling: readonly BehaviorContractBinding[],
  member: readonly BehaviorContractBinding[],
  definitions: ReadonlyMap<string, BehaviorContractDefinition>,
  domains: ReadonlyMap<string, ParameterDomainDefinition>,
  values: Readonly<Record<string, unknown>>,
  operationId: string,
): readonly MemberBehaviorResult[] {
  const invalid = member.flatMap((binding): MemberBehaviorResult[] => {
    const definition = definitions.get(binding.behaviorContractId);
    if (definition === undefined) return [{ kind: 'invalid-authority', capabilityId: binding.behaviorContractId }];
    if (definition.semanticOperationId !== operationId
      || definition.requiredBehaviorContractIds.some((id) => !member.some((candidate) => candidate.behaviorContractId === id))
      || definition.parameterRequirements.some((requirement) => requirement.required && !binding.parameterBindings.some((parameter) => parameter.parameterId === requirement.parameterId))
      || binding.parameterBindings.some((parameter) => domains.get(parameter.parameterDomainId)?.parameterId !== parameter.parameterId)) {
      return [{ kind: 'invalid-authority', capabilityId: definition.capabilityId }];
    }
    return [];
  });
  if (invalid.length > 0) return invalid;
  return requirements.flatMap((requirement): MemberBehaviorResult[] => {
    const { capabilityId, parameters } = requirement;
    const allowed = ceiling.filter((binding) => definitions.get(binding.behaviorContractId)?.capabilityId === capabilityId);
    const selected = pairedBehaviorBindings(allowed, member);
    if (selected.length === 0) return [{ kind: 'missing', capabilityId, missing: 'behavior' }];
    const results: MemberBehaviorResult[] = [];
    for (const [parameterId] of parameters) {
      if (!selected.some((binding) => binding.parameterBindings.some((parameter) => parameter.parameterId === parameterId))) {
        results.push({ kind: 'missing', capabilityId, missing: 'parameter-binding', parameterId });
      }
    }
    const exercised = selected.filter((binding) => binding.parameterBindings.some((parameter) => parameters.some(([id]) => id === parameter.parameterId)));
    for (const binding of exercised.length > 0 ? exercised : selected) {
      const definition = definitions.get(binding.behaviorContractId);
      if (definition === undefined) { results.push({ kind: 'invalid-authority', capabilityId }); continue; }
      for (const parameter of binding.parameterBindings) {
        const domain = domains.get(parameter.parameterDomainId);
        if (domain === undefined || domain.parameterId !== parameter.parameterId) {
          results.push({ kind: 'invalid-authority', capabilityId }); continue;
        }
        // Parameters without canonical extractors are validated by their code-owned lane.
        if (!Object.hasOwn(values, parameter.parameterId)) continue;
        const value = values[parameter.parameterId];
        if (value === undefined || value === null) {
          if (definition.parameterRequirements.some((entry) => entry.parameterId === parameter.parameterId && entry.required)) results.push({ kind: 'missing', capabilityId, missing: 'request-value', parameterId: parameter.parameterId, behaviorContractId: binding.behaviorContractId, parameterDomainId: domain.parameterDomainId });
        } else if (!inParameterDomain(value, domain.domain)) results.push({ kind: 'domain-mismatch', capabilityId, parameterId: parameter.parameterId, behaviorContractId: binding.behaviorContractId, parameterDomainId: domain.parameterDomainId });
      }
    }
    return results.length === 0
      ? (exercised.length > 0 ? exercised : selected).map((binding) => ({ kind: 'supported', capabilityId, behaviorContractId: binding.behaviorContractId, parameterBindings: binding.parameterBindings }))
      : results.map((result) => {
        const path = 'parameterId' in result && result.parameterId !== undefined ? requirement.parameterPaths?.[result.parameterId] : undefined;
        return path === undefined ? result : { ...result, path };
      });
  });
}

export const MESSAGES_SCHEMA = '$.output_config.format.schema';

export const GOOGLE_SCHEMA = '$.generationConfig.responseJsonSchema';
