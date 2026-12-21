import {
  CompiledProviderConfigurationSchema,
  contentDigest,
  deploymentOperation,
  sealArtifact,
  validateCompiledProviderConfiguration,
  createUpstreamCapabilityAuthority,
  BehaviorContractRegistrySnapshotSchema,
  type CompiledDeployment,
  type CompiledProviderConfiguration,
} from '@tokedex/provider-configuration';
import { implementationClosureDigest } from '../implementation-closure.js';
import {
  createScenarioContractDefinition,
  createScenarioContractRegistrySnapshot,
} from '../scenario-contract-registry.js';
import type {
  ExecutionContractDefinition,
  RouteContractIdentity,
  ScenarioCase,
  ScenarioContractRegistrySnapshot,
  SourceRevision,
} from '../types.js';

const providers = ['provider-alpha', 'provider-beta'] as const;

const executorContractRevision = contentDigest('synthetic.executor-contract.revision.v1', { version: 1 });
const scenarioRevisions = {
  foundation: contentDigest('synthetic.scenario.foundation.revision.v1', { version: 1 }),
  alpha: contentDigest('synthetic.scenario.alpha.revision.v1', { version: 1 }),
  beta: contentDigest('synthetic.scenario.beta.revision.v1', { version: 1 }),
} as const;

export const syntheticSourceRevision: SourceRevision = Object.freeze({
  kind: 'git',
  repositoryId: 'synthetic/repository',
  objectFormat: 'sha1',
  commitOid: '1'.repeat(40),
  treeOid: '2'.repeat(40),
  checkoutState: 'clean',
});

export function syntheticExecutionContract(): ExecutionContractDefinition {
  return {
    executorContractId: 'executor.synthetic.v1',
    executorContractRevision,
    implementationClosureDigest: implementationClosureDigest([
      {
        repoRelativePath: 'synthetic/assertions.ts',
        contentDigest: contentDigest('synthetic.file.assertions.v1', { version: 1 }),
      },
      {
        repoRelativePath: 'synthetic/normalization.ts',
        contentDigest: contentDigest('synthetic.file.normalization.v1', { version: 1 }),
      },
      {
        repoRelativePath: 'synthetic/request-construction.ts',
        contentDigest: contentDigest('synthetic.file.request-construction.v1', { version: 1 }),
      },
    ]),
    supportedEvidencePredicateIds: [
      'predicate.capture.v1',
      'predicate.call-id.v1',
      'predicate.terminal.v1',
      'predicate.usage.v1',
    ],
    evidencePredicateDefinitions: [
      { evidencePredicateId: 'predicate.capture.v1', requiredEvidencePredicateIds: [] },
      { evidencePredicateId: 'predicate.call-id.v1', requiredEvidencePredicateIds: [] },
      {
        evidencePredicateId: 'predicate.terminal.v1',
        requiredEvidencePredicateIds: ['predicate.capture.v1'],
      },
      {
        evidencePredicateId: 'predicate.usage.v1',
        requiredEvidencePredicateIds: ['predicate.terminal.v1'],
      },
    ],
  };
}

export function syntheticScenarioContractRegistry(
  caseCount: 1 | 2 = 2,
): ScenarioContractRegistrySnapshot {
  const foundation = createScenarioContractDefinition({
    scenarioContractId: 'scenario.foundation.v1',
    scenarioRevision: scenarioRevisions.foundation,
    executorContractId: 'executor.synthetic.v1',
    executorContractRevision,
    evidencePredicateIds: ['predicate.capture.v1'],
  });
  const alpha = createScenarioContractDefinition({
    scenarioContractId: 'scenario.alpha.v1',
    scenarioRevision: scenarioRevisions.alpha,
    executorContractId: 'executor.synthetic.v1',
    executorContractRevision,
    evidencePredicateIds: [
      'predicate.capture.v1',
      'predicate.call-id.v1',
      'predicate.terminal.v1',
      'predicate.usage.v1',
    ],
    requiredScenarioContractIds: ['scenario.foundation.v1'],
  });
  const beta = createScenarioContractDefinition({
    scenarioContractId: 'scenario.beta.v1',
    scenarioRevision: scenarioRevisions.beta,
    executorContractId: 'executor.synthetic.v1',
    executorContractRevision,
    evidencePredicateIds: ['predicate.capture.v1', 'predicate.terminal.v1'],
    requiredScenarioContractIds: ['scenario.foundation.v1'],
  });
  const scenarioContracts = caseCount === 1 ? [foundation, alpha] : [foundation, alpha, beta];
  return createScenarioContractRegistrySnapshot({
    schemaVersion: 'live-conformance-scenario-contract-registry.v1',
    registryRevision: contentDigest('synthetic.scenario-contract-registry.revision.v1', {
      scenarioContractIds: scenarioContracts.map((contract) => contract.scenarioContractId),
    }),
    executionContracts: [syntheticExecutionContract()],
    scenarioContracts,
  });
}

function syntheticDocuments() {
  const behaviorContractDefinitions = [
    {
      behaviorContractId: 'behavior.conversation.history.v1',
      capabilityId: 'conversation.history',
      semanticOperationId: 'conversation.generate',
      phase: 'replay' as const,
      area: 'conversation' as const,
      parameterRequirements: [],
      requiredBehaviorContractIds: [],
    },
    {
      behaviorContractId: 'behavior.output.bounded.v1',
      capabilityId: 'conversation.output-bounds',
      semanticOperationId: 'conversation.generate',
      phase: 'response' as const,
      area: 'conversation' as const,
      parameterRequirements: [{ parameterId: 'max-output-items', required: true }],
      requiredBehaviorContractIds: ['behavior.conversation.history.v1'],
    },
    {
      behaviorContractId: 'behavior.response.mode.v1',
      capabilityId: 'conversation.response-mode',
      semanticOperationId: 'conversation.generate',
      phase: 'response' as const,
      area: 'conversation' as const,
      parameterRequirements: [{ parameterId: 'response-mode', required: true }],
      requiredBehaviorContractIds: ['behavior.conversation.history.v1'],
    },
  ];
  const parameterDomainDefinitions = [
    {
      parameterDomainId: 'domain.max-output-items.small',
      parameterId: 'max-output-items',
      bindingScope: { kind: 'unscoped' as const },
      domain: { kind: 'integer-range' as const, minimum: 1, maximum: 5, step: 2 },
    },
    {
      parameterDomainId: 'domain.response-mode.reviewed',
      parameterId: 'response-mode',
      bindingScope: { kind: 'unscoped' as const },
      domain: { kind: 'enum' as const, values: [1, 'two'] },
    },
  ];
  const deployments = providers.map((providerId): CompiledDeployment => ({
    deploymentId: `${providerId === 'provider-alpha' ? 'Provider Alpha' : 'Provider Beta'} Deployment`,
    providerId,
    providerApiId: `${providerId === 'provider-alpha' ? 'Provider Alpha' : 'Provider Beta'} API`,
    providerApiOrigin: `https://${providerId}.invalid`,
    adapterManifestRef: { adapterId: `${providerId}-adapter`, adapterVersion: '1.0.0' },
    trustedImplementationId: `${providerId}-implementation`,
    modelId: `${providerId === 'provider-alpha' ? 'Model ALPHA' : 'Model BETA'}`,
    endpointId: `${providerId === 'provider-alpha' ? 'Endpoint Alpha' : 'Endpoint Beta'}`,
    upstreamModelId: `${providerId === 'provider-alpha' ? 'Upstream Alpha' : 'Upstream Beta'}`,
    providerTenantId: `${providerId === 'provider-alpha' ? 'Tenant Alpha' : 'Tenant Beta'}`,
    credentialResolverRef: { kind: 'resolver', reference: `${providerId}-resolver` },
    limits: { maxNativeAttempts: 1 },
    enabled: true,
    operations: [
      {
        operationId: 'conversation.generate',
        providerDialectId: `${providerId}.protocol.v1`,
        nativeOperationId: `${providerId}.generate`,
        authProfileId: `${providerId}.auth.v1`,
        requestContractId: `${providerId}.request.v1`,
        responseContractId: `${providerId}.response.v1`,
        streamContractId: `${providerId}.stream.v1`,
        replayContractId: `${providerId}.replay.v1`,
        errorContractId: `${providerId}.failure.v1`,
        continuationDomainId: 'canonical-history',
        continuationPolicyId: 'caller-replay',
        effectiveBehaviorBindings: [
          { behaviorContractId: 'behavior.conversation.history.v1', parameterBindings: [] },
          {
            behaviorContractId: 'behavior.output.bounded.v1',
            parameterBindings: [
              { parameterId: 'max-output-items', parameterDomainId: 'domain.max-output-items.small' },
            ],
          },
          {
            behaviorContractId: 'behavior.response.mode.v1',
            parameterBindings: [
              { parameterId: 'response-mode', parameterDomainId: 'domain.response-mode.reviewed' },
            ],
          },
        ],
        fidelityAdmission: {
          defaultMode: 'strict',
          requestModes: ['strict'],
          degradationDecisions: [],
        },
      },
    ],
  }));
  const behaviorRegistry = BehaviorContractRegistrySnapshotSchema.parse(sealArtifact('behavior-contract-registry-snapshot.v1', {
    schemaVersion: 'behavior-contract-registry-snapshot.v1', revisionInputs: { authorityRevision: 'synthetic' },
    behaviorContracts: behaviorContractDefinitions, parameterDomains: parameterDomainDefinitions,
    upstreamCapabilities: deployments.map((deployment) => ({ providerApiId: deployment.providerApiId, upstreamModelId: deployment.upstreamModelId, modelId: deployment.modelId, endpointId: deployment.endpointId,
      adapterManifestRef: deployment.adapterManifestRef, native: null,
      routes: deployment.operations.map((operation) => ({ operationId: operation.operationId, nativeOperationId: operation.nativeOperationId, behaviorBindings: operation.effectiveBehaviorBindings, degradationIds: [] })),
    })),
  }));
  const authority = createUpstreamCapabilityAuthority(behaviorRegistry);
  const compiled = CompiledProviderConfigurationSchema.parse(
    sealArtifact('compiled-provider-configuration.v1', {
      schemaVersion: 'compiled-provider-configuration.v1' as const,
      revisionInputs: {
        reviewedSourceDigest: contentDigest('synthetic.reviewed-source.v1', { providers }),
        selectorDigest: contentDigest('synthetic.selector.v1', { providers }),
        catalogueDigest: contentDigest('synthetic.catalogue.v1', { providers }),
        tenantConfigurationDigest: contentDigest('synthetic.tenant.v1', { providers }),
        adapterRegistryDigest: contentDigest('synthetic.adapters.v1', { providers }),
        projectionContractRegistryDigest: contentDigest('synthetic.projections.v1', { providers }),
        routingStrategyRegistryDigest: contentDigest('synthetic.routing.v1', { providers }),
        behaviorContractRegistry: { revision: behaviorRegistry.revision, contentDigest: behaviorRegistry.contentDigest },
        compilerContractVersion: 'provider-configuration-compiler.v1' as const,
        schemaContractVersion: 'provider-configuration-schema.v1' as const,
      },
      tenantId: 'synthetic-tenant',
      behaviorContractDefinitions,
      parameterDomainDefinitions,
      deployments,
      deploymentGroups: [],
      projectionContracts: [],
      routingStrategies: [],
    }),
  );
  return { compiled: validateCompiledProviderConfiguration(compiled, authority), authority };
}

function routeIdentity(deployment: CompiledDeployment): RouteContractIdentity {
  const operation = deploymentOperation(deployment);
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
      operation.effectiveBehaviorBindings,
    ),
    fidelityAdmissionDigest: contentDigest('live-conformance-fidelity-admission.v1', operation.fidelityAdmission),
  };
}

export function syntheticScenarioCase(
  compiled: CompiledProviderConfiguration,
  deploymentIndex: number,
  caseId: string,
  maxOutputItems = 3,
): ScenarioCase {
  const deployment = compiled.deployments[deploymentIndex];
  if (deployment === undefined) throw new Error(`Missing synthetic deployment ${String(deploymentIndex)}`);
  const scenarioContract = deploymentIndex === 0
    ? { scenarioContractId: 'scenario.alpha.v1', scenarioRevision: scenarioRevisions.alpha }
    : { scenarioContractId: 'scenario.beta.v1', scenarioRevision: scenarioRevisions.beta };
  return {
    caseId,
    ...scenarioContract,
    minCalls: 1,
    maxCalls: 1,
    route: routeIdentity(deployment),
    behaviorContractIds: [
      'behavior.conversation.history.v1',
      'behavior.output.bounded.v1',
      'behavior.response.mode.v1',
    ],
    parameterValues: [
      {
        behaviorContractId: 'behavior.output.bounded.v1',
        parameterId: 'max-output-items',
        value: maxOutputItems,
      },
      {
        behaviorContractId: 'behavior.response.mode.v1',
        parameterId: 'response-mode',
        value: 1,
      },
    ],
  };
}

export function syntheticCapabilityAuthority() { return syntheticDocuments().authority; }
export function syntheticCompiledConfiguration(): CompiledProviderConfiguration { return syntheticDocuments().compiled; }
