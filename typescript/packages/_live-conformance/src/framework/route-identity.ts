import { contentDigest, type CompiledDeployment, type JsonValue } from '@tokedex/provider-configuration';
import type { RouteContractIdentity } from './types.js';

/** The route identity a scenario seals for one compiled Deployment operation. */
export function routeContractIdentity(
  deployment: CompiledDeployment,
  operation: CompiledDeployment['operations'][number],
): RouteContractIdentity {
  return {
    deploymentId: deployment.deploymentId,
    providerId: deployment.providerId,
    providerApiId: deployment.providerApiId,
    adapterManifestRef: deployment.adapterManifestRef,
    trustedImplementationId: deployment.trustedImplementationId,
    modelId: deployment.modelId,
    endpointId: deployment.endpointId,
    upstreamModelId: deployment.upstreamModelId,
    providerTenantId: deployment.providerTenantId,
    operationId: operation.operationId,
    providerDialectId: operation.providerDialectId,
    nativeOperationId: operation.nativeOperationId,
    authProfileId: operation.authProfileId,
    requestContractId: operation.requestContractId,
    responseContractId: operation.responseContractId,
    streamContractId: operation.streamContractId,
    replayContractId: operation.replayContractId,
    errorContractId: operation.errorContractId,
    continuationDomainId: operation.continuationDomainId,
    continuationPolicyId: operation.continuationPolicyId,
    maxNativeAttempts: deployment.limits.maxNativeAttempts,
    effectiveBehaviorBindingsDigest: contentDigest(
      'live-conformance-effective-behavior-bindings.v1',
      operation.effectiveBehaviorBindings as unknown as JsonValue,
    ),
    fidelityAdmissionDigest: contentDigest(
      'live-conformance-fidelity-admission.v1',
      operation.fidelityAdmission as unknown as JsonValue,
    ),
  };
}
