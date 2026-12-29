import { ReasoningEffortSchema, type AdapterManifest, type BehaviorContractBinding, type CompiledDeployment, type CompiledOperationContract } from './schemas.js';
import type { UpstreamCapabilityAuthority } from './upstream-capability-authority.js';

/** A provider-issued tool proof is opaque wire state. It grants no model control. */
export function isOpaqueGoogleToolContinuation(binding: BehaviorContractBinding): boolean {
  const [parameter] = binding.parameterBindings;
  return binding.behaviorContractId === 'behavior.google.generate-content.opaque-signed-tool-continuation.v1'
    && binding.parameterBindings.length === 1
    && parameter?.parameterId === 'continuation.signed-state-kind'
    && parameter.parameterDomainId === 'domain.google.signed-tool-state.v1';
}

/** Trusted host policy, separate from the sealed capability declarations. */
export interface OperatorCapabilityProfile {
  readonly providerId: string;
  readonly providerApiPrefix: string;
  readonly adapterId: string;
  readonly adapterVersion: string;
  readonly trustedImplementationId: string;
  readonly operationId: string;
  readonly nativeOperationId: string;
  /** The model borrows an installed provider API. */
  readonly providerHosted?: true;
  readonly native?: CompiledDeployment['native'];
  readonly behaviorBindings: readonly BehaviorContractBinding[];
  /**
   * The losses a deployment under this profile may be approved for when a
   * client calls it on another API. Absent: none, so its Groups stay strict.
   */
  readonly degradationIds?: readonly string[];
}

type BehaviorLookup = Pick<UpstreamCapabilityAuthority, 'getBehaviorContract' | 'getParameterDomain'>;

const NATIVE_REASONING_PARAMETERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'openai.chat-completions': ['reasoning.effort'],
  'openai.responses': ['reasoning.effort', 'reasoning.summary', 'reasoning.context'],
  'anthropic.messages': ['reasoning.effort', 'reasoning.mode', 'reasoning.thinking-budget-tokens'],
  'google.generate-content': ['reasoning.thinking-budget-tokens', 'reasoning.include-thoughts'],
});

/** Reviewed request controls that an encoder can carry for a model of unknown capabilities. */
export function customReasoningBindings(
  dialectId: string,
  ceiling: readonly BehaviorContractBinding[],
  registry: BehaviorLookup,
): readonly BehaviorContractBinding[] {
  const allowed = NATIVE_REASONING_PARAMETERS[dialectId] ?? [];
  return ceiling.flatMap(({ behaviorContractId, parameterBindings }) => {
    const contract = registry.getBehaviorContract(behaviorContractId);
    // The Messages origin check admits only the custom model's own opaque replay.
    if (dialectId === 'anthropic.messages' && contract && ['reasoning.signed-state', 'reasoning.redacted-state', 'continuation.signed-tool-state'].includes(contract.capabilityId)) {
      if (parameterBindings.some(({ parameterId }) => parameterId !== 'continuation.signed-state-kind')) return [];
      return [{ behaviorContractId, parameterBindings }];
    }
    if (contract?.capabilityId !== 'reasoning.control' && contract?.capabilityId !== 'reasoning.include-thoughts') return [];
    const carried = parameterBindings.filter(({ parameterId, parameterDomainId }) => {
      if (!allowed.includes(parameterId)) return false;
      const domain = registry.getParameterDomain(parameterDomainId)?.domain;
      if (domain === undefined) return false;
      if (parameterId === 'reasoning.effort') return domain.kind === 'enum' && domain.values.every((value) => ReasoningEffortSchema.safeParse(value).success);
      if (parameterId === 'reasoning.mode') return domain.kind === 'enum' && domain.values.length === 1 && domain.values[0] === 'adaptive';
      return true;
    });
    if (carried.length === 0 || contract.parameterRequirements.some(({ parameterId, required }) => required && !carried.some((parameter) => parameter.parameterId === parameterId))) return [];
    return [{ behaviorContractId, parameterBindings: carried }];
  });
}

/** A custom deployment may select only the reasoning bindings of its installed adapter operation. */
export function operatorOwnsParameters(
  profile: OperatorCapabilityProfile,
  operation: Pick<CompiledOperationContract, 'operationId' | 'nativeOperationId'>,
  binding: BehaviorContractBinding,
  registry: BehaviorLookup,
  manifest: AdapterManifest | undefined,
): boolean {
  if (binding.parameterBindings.length === 0) return true;
  if (manifest?.trustedImplementationId !== profile.trustedImplementationId
    || manifest.adapterId !== profile.adapterId || manifest.adapterVersion !== profile.adapterVersion) return false;
  const ceiling = manifest.operations.find((candidate) => candidate.operationId === operation.operationId && candidate.nativeOperationIds.includes(operation.nativeOperationId));
  const reviewed = ceiling === undefined ? undefined : customReasoningBindings(ceiling.providerDialectId, ceiling.behaviorCeiling, registry)
    .find(({ behaviorContractId }) => behaviorContractId === binding.behaviorContractId);
  return reviewed !== undefined && binding.parameterBindings.every(({ parameterId, parameterDomainId }) => reviewed.parameterBindings.some((parameter) => (
    parameter.parameterId === parameterId && parameter.parameterDomainId === parameterDomainId
    )));
}
