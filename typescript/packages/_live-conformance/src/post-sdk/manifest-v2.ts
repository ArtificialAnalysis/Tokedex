import { deploymentOperation } from '@tokedex/provider-configuration/group-operations';
import { planAdaptiveConformanceSupportV2 } from './adaptive-conformance-v2.js';
import { selectPostSdkGroupDeploymentV2 } from './binding-v2.js';
import { contentDigest, type CompiledDeployment, type CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { createScenarioContractDefinition, createScenarioContractRegistrySnapshot } from '../framework/scenario-contract-registry.js';
import { createScenarioManifest } from '../framework/scenario-manifest.js';
import { routeContractIdentity } from '../framework/route-identity.js';
import type { RouteContractIdentity, ScenarioManifest, ScenarioParameterValue } from '../framework/types.js';
import { externalGatewayExecutorClosureDigestFromRecordsV2, externalGatewayExecutorRevisionV2, nativeRequestPredicateFromCompiledV2, type ExternalGatewayImplementationSourceRecordV2 } from './external-gateway-contract-v2.js';

function route(deployment: CompiledDeployment): RouteContractIdentity {
  if (deployment.operations.length !== 1) throw new Error('post-SDK manifest requires one compiled operation per deployment');
  return routeContractIdentity(deployment, deploymentOperation(deployment));
}

/**
 * Builds one reviewed current-config post-SDK case. Callers choose the Group
 * and behavior explicitly; this helper never selects a provider or model.
 */
export function createPostSdkCurrentConfigManifestV2(input: {
  readonly compiled: CompiledProviderConfiguration;
  readonly reviewId: string;
  readonly implementationClosureDigest: string;
  readonly caseId: string;
  readonly groupId: string;
  /** Controller-accounted calls for an explicitly reviewed continuation. */
  readonly minCalls?: number;
  readonly maxCalls?: number;
  readonly behaviorContractIds: readonly string[];
  /** Exact compiled-domain values required by selected behavior contracts. */
  readonly parameterValues?: readonly ScenarioParameterValue[];
  /** Selects the trusted streaming native wire where the operation has one. */
  readonly externalNativeStream?: boolean;
  /** Exact source bytes for the external-gateway implementation closure. */
  readonly externalGatewayImplementationSources?: readonly ExternalGatewayImplementationSourceRecordV2[];
  /** Sealed scenario provenance, never an optional evidence-row label. */
  readonly boundary?: 'in-artifact-sdk' | 'external-proxy';
  /** Dedicated, sealed one-call diagnostic authority. */
  readonly diagnosticContract?: Readonly<
    | { readonly scenarioContractId: 'scenario.post-sdk.adaptive-diagnostic.initial.v5'; readonly executorContractId: 'executor.post-sdk.adaptive-diagnostic.initial.v5' }
    | { readonly scenarioContractId: 'scenario.post-sdk.anthropic.history-diagnostic.buffered.v2'; readonly executorContractId: 'executor.post-sdk.anthropic.history-diagnostic.buffered.v2' }
  >;
}): ScenarioManifest {
  const minCalls = input.minCalls ?? 1;
  const maxCalls = input.maxCalls ?? 1;
  if (!Number.isSafeInteger(minCalls) || !Number.isSafeInteger(maxCalls) || minCalls < 1 || maxCalls < minCalls) {
    throw new Error('post-SDK manifest requires a positive ordered call range');
  }
  const { group, deployment } = selectPostSdkGroupDeploymentV2(input.compiled, input.groupId);
  const operation = deploymentOperation(deployment);
  if (planAdaptiveConformanceSupportV2({ compiled: input.compiled, groupId: input.groupId, behaviorContractIds: input.behaviorContractIds, parameterValues: input.parameterValues ?? [] }).status === 'unsupported') throw new Error('unsupported adaptive conformance: not declared by compiled Group; seal a new actual plan before execution');
  const effective = new Set(operation.effectiveBehaviorBindings.map((item) => item.behaviorContractId));
  if (input.behaviorContractIds.length === 0 || input.behaviorContractIds.some((item) => !effective.has(item))) throw new Error('post-SDK manifest behavior is outside the selected compiled operation');
  const boundary = input.boundary ?? 'in-artifact-sdk';
  const externalNativeRequestPredicate = boundary === 'external-proxy'
    ? nativeRequestPredicateFromCompiledV2({ deployment, operation, ...(input.externalNativeStream === undefined ? {} : { stream: input.externalNativeStream }) })
    : undefined;
  const executorVariant = boundary === "external-proxy"
    ? `.${input.externalNativeStream === true ? "streamed" : "buffered"}`
    : "";
  const contractVersion = boundary === 'in-artifact-sdk' && input.behaviorContractIds.includes('behavior.anthropic.messages.adaptive-reasoning.v1') ? 'v3' : 'v2';
  const executorContractId = input.diagnosticContract?.executorContractId ?? `executor.post-sdk.current-config.${boundary}.${group.groupId}${executorVariant}.${contractVersion}`;
  if (boundary === 'external-proxy' && (
    input.externalGatewayImplementationSources === undefined ||
    input.implementationClosureDigest !== externalGatewayExecutorClosureDigestFromRecordsV2(input.externalGatewayImplementationSources)
  )) throw new Error('external proxy manifest requires the sealed gateway executor source closure and native request predicate');
  const executorContractRevision = boundary === 'external-proxy'
    ? externalGatewayExecutorRevisionV2({ groupId: group.groupId, implementationClosureDigest: input.implementationClosureDigest, predicate: externalNativeRequestPredicate! })
    : contentDigest('executor.post-sdk.current-config.v2', { groupId: group.groupId, boundary, implementationClosureDigest: input.implementationClosureDigest });
  const finalSdkFetchPredicateId = 'evidence.post-sdk.final-sdk-fetch.v2';
  const externalProxyPredicateId = 'evidence.post-sdk.external-proxy-dispatch.v2';
  const predicateIds = boundary === 'external-proxy' ? [finalSdkFetchPredicateId, externalProxyPredicateId] : [finalSdkFetchPredicateId];
  const scenarioContractId = input.diagnosticContract?.scenarioContractId ?? `scenario.post-sdk.current-config.${input.caseId}.${contractVersion}`;
  const parameterValues = input.parameterValues ?? [];
  const scenarioRevision = contentDigest('scenario.post-sdk.current-config.v2', {
    caseId: input.caseId,
    groupId: group.groupId,
    boundary,
    minCalls,
    maxCalls,
    behaviorContractIds: input.behaviorContractIds,
    parameterValues,
  });
  const scenarioContract = createScenarioContractDefinition({ scenarioContractId, scenarioRevision, executorContractId, executorContractRevision, evidencePredicateIds: predicateIds });
  const registry = createScenarioContractRegistrySnapshot({
    schemaVersion: 'live-conformance-scenario-contract-registry.v1',
    registryRevision: contentDigest('registry.post-sdk.current-config.v2', { scenarioContractId, executorContractRevision }),
    executionContracts: [{ executorContractId, executorContractRevision, implementationClosureDigest: input.implementationClosureDigest, supportedEvidencePredicateIds: predicateIds, evidencePredicateDefinitions: [{ evidencePredicateId: finalSdkFetchPredicateId, requiredEvidencePredicateIds: [] }, ...(boundary === 'external-proxy' ? [{ evidencePredicateId: externalProxyPredicateId, requiredEvidencePredicateIds: [finalSdkFetchPredicateId] }] : [])] }],
    scenarioContracts: [scenarioContract],
  });
  return createScenarioManifest({
    schemaVersion: 'live-conformance-scenario-manifest.v1', manifestId: input.diagnosticContract === undefined ? 'post-sdk.current-config.v2' : input.diagnosticContract.scenarioContractId === 'scenario.post-sdk.adaptive-diagnostic.initial.v5' ? 'post-sdk.adaptive-diagnostic.initial.v5' : 'post-sdk.anthropic.history-diagnostic.buffered.v2', review: { decision: 'approved', reviewId: input.reviewId },
    source: { reviewedSourceDigest: input.compiled.revisionInputs.reviewedSourceDigest, compiledConfigurationRevision: input.compiled.revision, compiledConfigurationDigest: input.compiled.contentDigest },
    scenarioContractRegistry: registry,
    cases: [{ caseId: input.caseId, scenarioContractId, scenarioRevision, minCalls, maxCalls, route: route(deployment), behaviorContractIds: [...input.behaviorContractIds], parameterValues: [...parameterValues] }],
  });
}
