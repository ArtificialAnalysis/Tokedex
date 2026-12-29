import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import type { CompiledOperationContract, JsonValue } from '@tokedex/provider-configuration';
import type { CatalogueRuntime } from '@tokedex/provider-configuration/catalogue-file';
import { compiledGroupDefaultEffortRequest, compiledRequestBehaviorBindings, compiledRequestDecisionRelevant } from '@tokedex/engine';
import { createInvocationSecretRegistry, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { decodeChatSdkRequest, decodeRequest } from '@tokedex/codecs/openai-chat';
import { decodeCompiledAnthropicRequest } from '@tokedex/codecs/anthropic';
import { decodeCompiledGoogleGenerateContentRequest } from '@tokedex/codecs/google';
import { decodeCanonicalResponsesRequest } from '@tokedex/codecs/responses';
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
type Deployment = CatalogueRuntime['compiled']['deployments'][number];
type Keying = 'keyed' | 'unkeyed';
const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;

// Which fields of a member and of its proof Group enter a member cell's key. A
// cell proves that one deployment answers one request shape through a route
// pinned to that member, with no fallback and one attempt on a first turn, so
// a field stays out only when it cannot change what that route sends or
// receives. A new field fails typecheck here until it is classified, and an
// unclassified one found at run time leaves the cell unresolved.
const DEPLOYMENT_KEYING = {
  adapterManifestRef: 'keyed', credentialResolverRef: 'keyed', deploymentId: 'keyed', enabled: 'keyed', endpointId: 'keyed', limits: 'keyed', modelId: 'keyed', modelPathSegments: 'keyed',
  native: 'keyed', nativeTransport: 'keyed', providerApiId: 'keyed', providerApiOrigin: 'keyed', providerId: 'keyed', providerTenantId: 'keyed',
  slotResolverRefs: 'keyed', slots: 'keyed', trustedImplementationId: 'keyed', upstreamModelId: 'keyed', wireModelId: 'keyed',
  // Entered scoped to the cell, beside the route.
  operations: 'unkeyed',
  // Outside the synchronous request a cell proves.
  deprecatedAt: 'unkeyed', nativeBatch: 'unkeyed', nativeBatchTransport: 'unkeyed', variants: 'unkeyed',
  // Measured speed sets the charge for a cut stream; it never shapes a request.
  outputTokensPerSecond: 'unkeyed',
} as const satisfies Record<keyof Deployment, Keying>;
const GROUP_KEYING = {
  addressable: 'keyed', canonicalModelId: 'keyed', capabilities: 'keyed', clientDialectId: 'keyed', deploymentIds: 'keyed', enabled: 'keyed',
  groupId: 'keyed', projectionContract: 'keyed', publicModelId: 'keyed', routing: 'keyed', totalNativeAttemptCeiling: 'keyed',
  discovery: 'unkeyed',
  // Keyed as the one operation they compose, below.
  operations: 'unkeyed', continuationPolicyId: 'unkeyed', defaultReasoningEffort: 'unkeyed', alwaysSendDefaultReasoningEffort: 'unkeyed', defaultReasoningSummary: 'unkeyed',
  // Retries and fallback act only after a failed attempt, and the proof route
  // pins one member, with one attempt on a first turn.
  routingStrategy: 'unkeyed',
} as const satisfies Record<keyof Group, Keying>;
const ROUTING_KEYING = {
  capabilityRoutes: 'keyed', fallbackRules: 'keyed', maxTotalNativeAttempts: 'keyed', whenUnavailableGroupId: 'keyed',
  // Act only after a failed attempt.
  maxRequestNativeAttempts: 'unkeyed', withinGroupRetryableFailureClasses: 'unkeyed',
} as const satisfies Record<keyof Group['routing'], Keying>;

function keyed<T extends object>(value: T, keying: Record<keyof T, Keying>): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([field]) => {
    if (!Object.hasOwn(keying, field)) throw new Error('Unclassified cell authority field');
    return keying[field as keyof T] === 'keyed';
  })) as Partial<T>;
}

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

function selection(obligations: Obligations, operation: Operation, kind: string, parameters: Parameters, fidelity?: CellFidelity, projection?: Group) {
  let ids = obligations.cellBindings(operation, kind);
  if (!ids) throw new Error('No maintained dependency selection');
  // Decode the writer's actual native body, including the distinction between
  // a Responses string input and a Chat message history. A request that omits
  // effort is served with the Group's default, so it exercises that binding.
  const decoded = cellRequest(operation, kind, parameters, fidelity);
  const request = decoded && projection ? compiledGroupDefaultEffortRequest(projection, operation, decoded) : decoded;
  if (request) {
    ids = new Set(compiledRequestBehaviorBindings(request, operation, obligations.contracts).map((entry) => entry.behaviorContractId));
    for (const id of ids) obligations.contracts.get(id)?.requiredBehaviorContractIds.forEach((id) => ids!.add(id));
  }
  const projected = projection ? singleWireOperation(projection) : undefined;
  const relevant = (decision: Operation['fidelityAdmission']['degradationDecisions'][number]) => !request || compiledRequestDecisionRelevant(request, decision, operation, projected);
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

// The mode a cell is served under: its own, the whole admission when the cell
// names none, or null when no mode can change how its request is served.
type Mode = CellFidelity | null | undefined;
function modes<T extends string>(modes: readonly T[], mode: Mode): T[] | undefined {
  return mode === null ? undefined : mode ? modes.filter((entry) => entry === mode.fidelity) : [...modes];
}

function scopedOperation<T extends Pick<Operation, 'effectiveBehaviorBindings' | 'fidelityAdmission' | 'reviewedDegradationApprovals'>>(value: T, scope: Selection, fidelity?: Mode) {
  const { defaultMode, requestModes, ...admission } = value.fidelityAdmission;
  return {
    ...value,
    effectiveBehaviorBindings: scope.bindings(value.effectiveBehaviorBindings),
    fidelityAdmission: {
      ...admission,
      defaultMode: fidelity === null ? undefined : fidelity?.fidelity ?? defaultMode,
      requestModes: modes(requestModes, fidelity),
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

function composedOperation(group: Group, slice: Group['operations'][number]) {
  const { continuationPolicyId, defaultReasoningEffort, alwaysSendDefaultReasoningEffort, defaultReasoningSummary } = group;
  return {
    ...slice, clientDialectId: group.clientDialectId, continuationPolicyId,
    ...(defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort }),
    ...(alwaysSendDefaultReasoningEffort === undefined ? {} : { alwaysSendDefaultReasoningEffort }),
    ...(defaultReasoningSummary === undefined ? {} : { defaultReasoningSummary }),
  };
}

/**
 * A Group keyed as the operations its slices and Group-level fields compose,
 * so a key moves with what the Group serves, not with how it is stored. Its
 * members are keyed once, on the Group. A Group with one slice keeps the
 * `operation` key its recorded cells were sealed under.
 */
export function composedGroup(group: Group) {
  const { operations, continuationPolicyId: _policy, defaultReasoningEffort: _effort, alwaysSendDefaultReasoningEffort: _always, defaultReasoningSummary: _summary, ...rest } = group;
  const composed = operations.map((slice) => composedOperation(group, slice));
  return { ...rest, ...(composed.length === 1 ? { operation: composed[0]! } : { operations: composed }) };
}

function scopedGroup(proof: Group, scope: Selection, fidelity: Mode) {
  const operation = composedOperation(proof, singleWireOperation(proof));
  return {
    ...keyed(proof, GROUP_KEYING), routing: keyed(proof.routing, ROUTING_KEYING),
    capabilities: proof.capabilities.filter((id) => scope.capabilities.has(id)),
    operation: scopedOperation(operation, scope, fidelity),
    projectionContract: {
      ...proof.projectionContract, behaviorCeiling: scope.bindings(proof.projectionContract.behaviorCeiling),
      fidelityCeiling: {
        ...proof.projectionContract.fidelityCeiling,
        allowedRequestModes: modes(proof.projectionContract.fidelityCeiling.allowedRequestModes, fidelity),
        allowedDegradationIds: proof.projectionContract.fidelityCeiling.allowedDegradationIds.filter((id) => scope.degradationIds.has(id)),
        reportCarriers: proof.projectionContract.fidelityCeiling.reportCarriers.filter(scope.carrier),
      },
    },
  };
}

function memberAuthority(runtime: CatalogueRuntime, target: Target, scope: Selection, fidelity?: Mode) {
  const member = runtime.compiled.deployments.find((entry) => entry.deploymentId === target.id)!;
  const operation = member.operations.find((entry) => entry.operationId === target.operation && entry.providerDialectId === target.dialect)!;
  const manifest = runtime.registries.adapter.manifests.find((entry) => entry.adapterId === member.adapterManifestRef.adapterId && entry.adapterVersion === member.adapterManifestRef.adapterVersion);
  const adapter = manifest?.operations.find((entry) => entry.operationId === operation.operationId);
  if (!manifest || !adapter) throw new Error('Unresolved adapter operation');
  return {
    route: keyed(member, DEPLOYMENT_KEYING), operation: scopedOperation(operation, scope, fidelity),
    adapter: { adapterId: manifest.adapterId, adapterVersion: manifest.adapterVersion, trustedImplementationId: manifest.trustedImplementationId, operation: scopedAdapter(adapter, operation, scope) },
  };
}

function captureAuthority(runtime: CatalogueRuntime, obligations: Obligations, target: Target, operation: Operation, kind: string, parameters: Parameters, fidelity?: CellFidelity) {
  const original = memberProofGroup(runtime.compiled, target.id, target.dialect);
  const proof = original ? memberProofRoute(runtime, target.id, target.dialect, original.groupId) : undefined;
  // Admission intersects exact binding identities with the proof Group, but
  // implicit effort pinning still reads the member's own fidelity decisions.
  const proofOperation = proof ? singleWireOperation(proof) : undefined;
  const selectedOperation = { ...operation, effectiveBehaviorBindings: proofOperation?.effectiveBehaviorBindings ?? operation.effectiveBehaviorBindings };
  const scope = selection(obligations, selectedOperation, kind, parameters, fidelity, proof);
  // Basic requests omit the header, so they are served under the default mode,
  // not a mode they did not request. With no degradation relevant to the
  // request, every mode serves it alike and the mode stays out of the key.
  const decisions = [operation, proofOperation].flatMap((entry) => entry ? [...entry.fidelityAdmission.degradationDecisions, ...entry.reviewedDegradationApprovals ?? []] : []);
  const mode = fidelity ?? (decisions.some(scope.relevant) ? { fidelity: (proofOperation ?? operation).fidelityAdmission.defaultMode } : null);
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
