import type { CompiledOperationContract, JsonValue } from '@tokedex/provider-configuration';
import type { CatalogueRuntime } from '@tokedex/provider-configuration/catalogue-file';
import { compiledRequestBehaviorBindings, compiledRequestDecisionRelevant } from '@tokedex/engine';
import { createInvocationSecretRegistry, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { decodeChatSdkRequest, decodeRequest } from '../../packages/codecs/dist/openai-chat/index.js';
import { decodeCompiledAnthropicRequest } from '../../packages/codecs/dist/anthropic/index.js';
import { decodeCompiledGoogleGenerateContentRequest } from '../../packages/codecs/dist/google/index.js';
import { decodeCanonicalResponsesRequest } from '../../packages/codecs/dist/responses/index.js';
import { basicCaptureBody } from '../../integration/endpoint/mock/capture-parameters.ts';
import { COMPILED_NATIVE_WIRES } from '../../integration/endpoint/mock/providers.ts';
import { memberProofGroup, memberProofRoute } from '../../integration/endpoint/targets/member-proof-authority.ts';
import { parameterCellRequest, type capabilityObligations, type CellFidelity } from './capability-obligations.ts';
import type { Target } from './offline-plan.ts';

type Operation = CompiledOperationContract;
type Adapter = CatalogueRuntime['registries']['adapter']['manifests'][number]['operations'][number];
type Group = CatalogueRuntime['compiled']['deploymentGroups'][number];
type Obligations = ReturnType<typeof capabilityObligations>;
type Parameters = Record<string, JsonValue>;
const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;

function responsesRequest(body: Record<string, unknown>): CanonicalResponseRequest {
  const sensitiveValues = createInvocationSecretRegistry(() => 'offline-proof');
  try {
    return decodeCanonicalResponsesRequest(body, {
      request: { dialect: 'openai.responses', clientProfile: 'codex', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict' }, sensitiveValues,
    }).value.request;
  } finally { sensitiveValues.dispose(); }
}

function cellRequest(operation: Operation, kind: string, parameters: Parameters, fidelity?: CellFidelity): CanonicalResponseRequest | undefined {
  if (kind !== 'basic-response' && !fidelity) return undefined;
  const model = 'proof-model';
  const wire = COMPILED_NATIVE_WIRES[operation.providerDialectId];
  if (!wire) throw new Error('Unmapped request dialect');
  const body = fidelity ? parameterCellRequest(kind, model, parameters) : basicCaptureBody(wire, model, parameters);
  switch (operation.providerDialectId) {
    case 'openai.chat-completions': return decodeChatSdkRequest(decodeRequest(body).request);
    case 'openai.responses': return responsesRequest(body);
    case 'anthropic.messages': return decodeCompiledAnthropicRequest(body);
    case 'google.generate-content': return decodeCompiledGoogleGenerateContentRequest(body, { publicModelId: model, stream: false }, 'google.generate-content.request.v2');
    default: throw new Error('Unmapped canonical request');
  }
}

function selection(obligations: Obligations, operation: Operation, kind: string, parameters: Parameters, fidelity?: CellFidelity, projection?: Group['operation']) {
  let ids = obligations.cellBindings(operation, kind);
  if (!ids) throw new Error('No maintained dependency selection');
  // Decode the writer's actual native body, including the distinction between
  // a Responses string input and a Chat message history.
  const request = cellRequest(operation, kind, parameters, fidelity);
  if (request) {
    ids = new Set(compiledRequestBehaviorBindings(request, operation, obligations.contracts).map((entry) => entry.behaviorContractId));
    for (const id of ids) obligations.contracts.get(id)?.requiredBehaviorContractIds.forEach((id) => ids!.add(id));
  }
  const relevant = (decision: Operation['fidelityAdmission']['degradationDecisions'][number]) => !request || compiledRequestDecisionRelevant(request, decision, operation, projection);
  const approvals = (operation.reviewedDegradationApprovals ?? []).filter(relevant);
  return {
    bindings: (entries: Operation['effectiveBehaviorBindings']) => entries.filter((entry) => ids.has(entry.behaviorContractId)),
    capabilities: new Set([...ids].map((id) => obligations.contracts.get(id)?.capabilityId)),
    relevant,
    degradationIds: new Set(approvals.map((entry) => entry.degradationId)),
    carrier: (entry: { clientDialectId: string; reportCarrierId: string }) => approvals.some((decision) => decision.clientDialectId === entry.clientDialectId && decision.reportCarrierId === entry.reportCarrierId),
  };
}
type Selection = ReturnType<typeof selection>;

function scopedOperation<T extends Pick<Operation, 'effectiveBehaviorBindings' | 'fidelityAdmission' | 'reviewedDegradationApprovals'>>(value: T, scope: Selection, fidelity?: CellFidelity) {
  return {
    ...value,
    effectiveBehaviorBindings: scope.bindings(value.effectiveBehaviorBindings),
    fidelityAdmission: {
      ...value.fidelityAdmission,
      ...(fidelity ? { defaultMode: fidelity.fidelity, requestModes: value.fidelityAdmission.requestModes.filter((mode) => mode === fidelity.fidelity) } : {}),
      degradationDecisions: value.fidelityAdmission.degradationDecisions.filter(scope.relevant),
    },
    reviewedDegradationApprovals: (value.reviewedDegradationApprovals ?? []).filter(scope.relevant),
  };
}

function scopedAdapter(adapter: Adapter, operation: Operation, scope: Selection) {
  return {
    ...adapter, behaviorCeiling: scope.bindings(adapter.behaviorCeiling),
    nativeOperationIds: adapter.nativeOperationIds.filter((id) => id === operation.nativeOperationId),
    continuationDomainIds: adapter.continuationDomainIds.filter((id) => id === operation.continuationDomainId),
    continuationPolicyIds: adapter.continuationPolicyIds.filter((id) => id === operation.continuationPolicyId),
    degradationRules: adapter.degradationRules.filter((entry) => scope.degradationIds.has(entry.degradationId)),
    reportCarriers: adapter.reportCarriers.filter(scope.carrier),
  };
}

function scopedGroup(group: Group, scope: Selection, fidelity?: CellFidelity) {
  const { discovery: _discovery, ...proof } = group;
  return {
    ...proof, capabilities: proof.capabilities.filter((id) => scope.capabilities.has(id)),
    operation: scopedOperation(proof.operation, scope, fidelity),
    projectionContract: {
      ...proof.projectionContract, behaviorCeiling: scope.bindings(proof.projectionContract.behaviorCeiling),
      fidelityCeiling: {
        ...proof.projectionContract.fidelityCeiling,
        ...(fidelity ? { allowedRequestModes: proof.projectionContract.fidelityCeiling.allowedRequestModes.filter((mode) => mode === fidelity.fidelity) } : {}),
        allowedDegradationIds: proof.projectionContract.fidelityCeiling.allowedDegradationIds.filter((id) => scope.degradationIds.has(id)),
        reportCarriers: proof.projectionContract.fidelityCeiling.reportCarriers.filter(scope.carrier),
      },
    },
  };
}

function memberAuthority(runtime: CatalogueRuntime, target: Target, scope: Selection, fidelity?: CellFidelity) {
  const member = runtime.compiled.deployments.find((entry) => entry.deploymentId === target.id)!;
  const operation = member.operations.find((entry) => entry.operationId === target.operation && entry.providerDialectId === target.dialect)!;
  const manifest = runtime.registries.adapter.manifests.find((entry) => entry.adapterId === member.adapterManifestRef.adapterId && entry.adapterVersion === member.adapterManifestRef.adapterVersion);
  const adapter = manifest?.operations.find((entry) => entry.operationId === operation.operationId);
  if (!manifest || !adapter) throw new Error('Unresolved adapter operation');
  const { variants: _variants, nativeBatch: _nativeBatch, nativeBatchTransport: _batchTransport, operations: _operations, credentialResolverRef: _credentials, ...route } = member;
  return {
    route, operation: scopedOperation(operation, scope, fidelity),
    adapter: { adapterId: manifest.adapterId, adapterVersion: manifest.adapterVersion, trustedImplementationId: manifest.trustedImplementationId, operation: scopedAdapter(adapter, operation, scope) },
  };
}

function captureAuthority(runtime: CatalogueRuntime, obligations: Obligations, target: Target, operation: Operation, kind: string, parameters: Parameters, fidelity?: CellFidelity) {
  const original = memberProofGroup(runtime.compiled, target.id, target.dialect);
  const proof = original ? memberProofRoute(runtime, target.id, target.dialect, original.groupId) : undefined;
  // Admission intersects exact binding identities with the proof Group, but
  // implicit effort pinning still reads the member's own fidelity decisions.
  const selectedOperation = { ...operation, effectiveBehaviorBindings: proof?.operation.effectiveBehaviorBindings ?? operation.effectiveBehaviorBindings };
  const scope = selection(obligations, selectedOperation, kind, parameters, fidelity, proof?.operation);
  // Basic requests omit the header: their effective default matters, not
  // availability of a different mode they did not request.
  const mode = fidelity ?? { fidelity: (proof?.operation ?? operation).fidelityAdmission.defaultMode };
  return {
    member: memberAuthority(runtime, target, scope, mode),
    proofRoute: proof ? scopedGroup(proof, scope, mode) : null,
  };
}

/** Aggregate cells keep their full graph; member cells use the executed projection. */
export function cellAuthority(runtime: CatalogueRuntime, obligations: Obligations, target: Target, kind: string, parameters: Parameters, dependencies: unknown, fidelity?: CellFidelity): { input: JsonValue; resolved: boolean } {
  if (target.scope !== 'deployment') return { input: json(dependencies), resolved: true };
  try {
    const operation = runtime.compiled.deployments.find((entry) => entry.deploymentId === target.id)?.operations.find((entry) => entry.operationId === target.operation && entry.providerDialectId === target.dialect);
    if (!operation) throw new Error('Unresolved member operation');
    const authority = kind === 'basic-response' || fidelity
      ? captureAuthority(runtime, obligations, target, operation, kind, parameters, fidelity)
      : memberAuthority(runtime, target, selection(obligations, operation, kind, parameters));
    return { input: json(authority), resolved: true };
  } catch {
    // Unknown request shapes and missing dependencies retain the old broad
    // authority for diagnostics, but cannot authorize a mapped proof.
    return { input: json(dependencies), resolved: false };
  }
}
