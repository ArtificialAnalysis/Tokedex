import { CatalogueArtifactSchema } from '@tokedex/provider-configuration';
import { declareFixtureUpstreams, fixtureChatControlApplicability } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import { compileFixtureProviderConfiguration as compileFixture, validateFixtureCompiled as validateCompiledProviderConfiguration, fixtureCapabilityAuthority } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
// Test-only sealed authority for proving that the gateway has no provider
// control-flow branch: a fourth exposure arrives solely through compiled data
// and explicitly installed trusted composition.
import {
  ProjectionContractRegistrySnapshotSchema,
  RoutingStrategyRegistrySnapshotSchema,
  sealArtifact,
  TenantConfigurationSchema,
  type CompiledProviderConfiguration,
  type TenantConfiguration,
} from '@tokedex/provider-configuration';
import type { ProviderClient } from '@tokedex/core';
import {
  AdapterRegistrySnapshotSchema,
  BehaviorContractRegistrySnapshotSchema,
} from '@tokedex/provider-configuration';
import {
  fixtureAdapterRegistry,
  fixtureBehaviorContractRegistry,
  fixtureCatalogue,
} from '../../../provider-configuration/src/provider-configuration.fixtures.js';
import type { CompileCompiledGroupsOptions } from '@tokedex/engine';

export const SYNTHETIC_FOURTH_ADDRESS = {
  tenantId: 'tenant-test',
  clientDialectId: 'test.chat',
  publicModelId: 'synthetic-fourth',
} as const;

// A non-Chat-Completions exposure whose member carries the reviewed claim that
// tools need effort `none`: the Engine's tool rule fires here too, and this is
// what proves the Chat-specific public reason does not travel with it. The
// Group stays strict, so it has no approximation and refuses.
const EFFORT_NONE_DOMAIN = 'domain.synthetic-fourth.effort-none.v1';
const EFFORT_NONE_REASONING = 'behavior.chat.reasoning.v1';
const TOOLS_EFFORT_NONE_PIN = {
  degradationId: 'pin-reasoning-effort-none-with-tools', operationId: 'chat.completions',
  when: { semanticFeatureId: 'advisory.reasoning-effort' as const, canonicalPath: '$.reasoning.effort' },
  action: 'approximate' as const, semanticClass: 'advisory' as const,
  resultContract: { kind: 'reported-degradation' as const, reportCode: 'provider.degradation.synthetic-fourth.tools_reasoning_effort_none' },
};
const TOOLS_EFFORT_NONE_CARRIER = { clientDialectId: SYNTHETIC_FOURTH_ADDRESS.clientDialectId, reportCarrierId: 'fidelity-report-header', contractVersion: 'degradation-report.v1' as const };

function behaviorBindings(effortNoneTools = false) {
  return [
    { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
    { behaviorContractId: 'behavior.chat.streaming.v1', parameterBindings: [] },
    ...(effortNoneTools ? [
      { behaviorContractId: 'behavior.chat.tools.v1', parameterBindings: [] },
      { behaviorContractId: EFFORT_NONE_REASONING, parameterBindings: [{ parameterId: 'reasoning.effort', parameterDomainId: EFFORT_NONE_DOMAIN }] },
    ] : []),
  ];
}

function behaviorRegistry(effortNoneTools: boolean) {
  const base = fixtureBehaviorContractRegistry();
  if (!effortNoneTools) return base;
  const { contentDigest: _contentDigest, revision: _revision, ...body } = base;
  return BehaviorContractRegistrySnapshotSchema.parse(sealArtifact('behavior-contract-registry-snapshot.v1', {
    ...body,
    behaviorContracts: [...body.behaviorContracts, {
      behaviorContractId: EFFORT_NONE_REASONING, capabilityId: 'reasoning.control',
      semanticOperationId: 'chat.completions', phase: 'cross-phase' as const, area: 'reasoning' as const,
      parameterRequirements: [{ parameterId: 'reasoning.effort', required: true }], requiredBehaviorContractIds: [],
    }],
    parameterDomains: [...body.parameterDomains, {
      parameterDomainId: EFFORT_NONE_DOMAIN, parameterId: 'reasoning.effort',
      bindingScope: { kind: 'unscoped' },
      domain: { kind: 'enum' as const, values: ['none'] },
    }],
  }));
}

function adapterRegistry(effortNoneTools: boolean) {
  const base = fixtureAdapterRegistry();
  if (!effortNoneTools) return base;
  const { contentDigest: _contentDigest, revision: _revision, ...body } = base;
  return AdapterRegistrySnapshotSchema.parse(sealArtifact('adapter-registry-snapshot.v1', {
    ...body,
    manifests: body.manifests.map((manifest) => manifest.trustedImplementationId === 'synthetic-one-adapter-implementation'
      ? { ...manifest, operations: manifest.operations.map((operation) => ({ ...operation, behaviorCeiling: behaviorBindings(true),
        degradationRules: [...operation.degradationRules, TOOLS_EFFORT_NONE_PIN], reportCarriers: [...operation.reportCarriers, TOOLS_EFFORT_NONE_CARRIER] })) }
      : manifest),
  }));
}

function tenant(twoMembers = false, effortNoneTools = false): TenantConfiguration {
  const deployments = [{
    deploymentId: 'synthetic-one-test-deployment', endpointId: 'synthetic-one-endpoint',
    providerTenantId: 'synthetic-one-test', operationIds: ['chat.completions'], fidelityPolicyId: effortNoneTools ? 'synthetic-tools-effort-none' : 'synthetic-strict',
    continuationPolicies: [{ operationId: 'chat.completions', continuationDomainId: 'canonical-history', continuationPolicyId: 'caller-replay' }],
    behaviorSelections: [{ operationId: 'chat.completions', bindings: behaviorBindings(effortNoneTools) }], limits: { maxNativeAttempts: 1 }, enabled: true,
  }, ...(twoMembers ? [{
    deploymentId: 'synthetic-one-test-deployment-fallback', endpointId: 'synthetic-one-endpoint',
    providerTenantId: 'synthetic-one-test', operationIds: ['chat.completions'], fidelityPolicyId: 'synthetic-strict',
    continuationPolicies: [{ operationId: 'chat.completions', continuationDomainId: 'canonical-history', continuationPolicyId: 'caller-replay' }],
    behaviorSelections: [{ operationId: 'chat.completions', bindings: behaviorBindings(effortNoneTools) }], limits: { maxNativeAttempts: 1 }, enabled: true,
  }] : [])];
  return TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
    schemaVersion: 'tenant-configuration.v1' as const,
    revisionInputs: { authorityRevision: 'compiled-gateway-synthetic-fourth-v1' },
    tenantId: SYNTHETIC_FOURTH_ADDRESS.tenantId,
    providerTenants: [{
      providerTenantId: 'synthetic-one-test', providerId: 'synthetic-one',
      credentialResolverRef: { kind: 'environment', reference: 'SYNTHETIC_ONE_API_KEY' },
      enabledEndpointIds: ['synthetic-one-endpoint'],
    }],
    fidelityPolicies: [{ policyVersion: 'fidelity-admission-policy.v1', policyId: 'synthetic-strict', mode: 'strict' },
      ...(effortNoneTools ? [{ policyVersion: 'fidelity-admission-policy.v1' as const, policyId: 'synthetic-tools-effort-none', mode: 'best_effort' as const, defaultMode: 'strict' as const,
        operationApprovals: [{ operationId: 'chat.completions', clientDialectId: SYNTHETIC_FOURTH_ADDRESS.clientDialectId, reportCarrierId: 'fidelity-report-header', approvedDegradationIds: [TOOLS_EFFORT_NONE_PIN.degradationId] }] }] : [])],
    deployments,
    deploymentGroups: [{
      groupId: 'synthetic-fourth-chat', clientDialectId: SYNTHETIC_FOURTH_ADDRESS.clientDialectId, publicModelId: SYNTHETIC_FOURTH_ADDRESS.publicModelId,
      projectionContractRef: { projectionContractId: 'synthetic-fourth-projection', projectionContractVersion: '1.0.0' },
      enabled: true, discovery: { listed: true }, deploymentIds: twoMembers ? ['synthetic-one-test-deployment', 'synthetic-one-test-deployment-fallback'] : ['synthetic-one-test-deployment'], operationId: 'chat.completions',
      behaviorSelections: behaviorBindings(effortNoneTools),
      routing: { routingStrategyRef: { routingStrategyId: 'synthetic-fourth-routing', routingStrategyVersion: '1.0.0' }, maxTotalNativeAttempts: twoMembers ? 2 : 1, withinGroupRetryableFailureClasses: ['timeout', 'provider-unavailable'], fallbackRules: [] },
    }],
  }));
}

export function syntheticFourthCompiled(options: { readonly twoMembers?: boolean; readonly effortNoneTools?: boolean } = {}): CompiledProviderConfiguration {
  const twoMembers = options.twoMembers === true;
  const effortNoneTools = options.effortNoneTools === true;
  const catalogue = fixtureCatalogue();
  const { contentDigest: _contentDigest, revision: _revision, ...catalogueBody } = catalogue;
  const projectionRegistry = ProjectionContractRegistrySnapshotSchema.parse(sealArtifact('projection-contract-registry-snapshot.v1', {
    schemaVersion: 'projection-contract-registry-snapshot.v1', revisionInputs: { authorityRevision: 'compiled-gateway-synthetic-fourth-v1' },
    contracts: [{
      projectionContractId: 'synthetic-fourth-projection', projectionContractVersion: '1.0.0',
      clientDialectId: SYNTHETIC_FOURTH_ADDRESS.clientDialectId,
      semanticOperationId: 'chat.completions', nativeProtocolId: SYNTHETIC_FOURTH_ADDRESS.clientDialectId, nativeOperationId: 'synthetic-fourth.chat.create',
      requestContractId: 'synthetic-one.request.v1', responseContractId: 'synthetic-one.response.v1', streamContractId: 'synthetic-one.stream.v1', replayContractId: 'synthetic-one.replay.v1', errorContractId: 'synthetic-one.error.v1',
      continuationDomainId: 'canonical-history', continuationPolicyId: 'caller-replay', trustedImplementationId: 'projection.synthetic-fourth', trustedImplementationVersion: '1.0.0',
      behaviorCeiling: behaviorBindings(effortNoneTools), fidelityCeiling: { allowedRequestModes: ['strict'], allowedDegradationIds: [], reportCarriers: [] },
    }],
  }));
  const routingRegistry = RoutingStrategyRegistrySnapshotSchema.parse(sealArtifact('routing-strategy-registry-snapshot.v1', {
    schemaVersion: 'routing-strategy-registry-snapshot.v1', revisionInputs: { authorityRevision: 'compiled-gateway-synthetic-fourth-v1' },
    strategies: [{ routingStrategyId: 'synthetic-fourth-routing', routingStrategyVersion: '1.0.0', maximumNativeAttempts: twoMembers ? 2 : 1, withinGroupRetryableFailureClasses: ['timeout', 'provider-unavailable'], fallbackEligibleFailureClasses: ['timeout', 'provider-unavailable'] }],
  }));
  return compileProviderConfiguration({
    catalogue: sealArtifact('catalogue.v1', {
      ...catalogueBody,
      endpoints: catalogue.endpoints.map((endpoint) => endpoint.endpointId === 'synthetic-one-endpoint'
        ? { ...endpoint, routes: [{ ...endpoint.routes[0]!, behaviorBindings: behaviorBindings(effortNoneTools),
          ...(effortNoneTools ? { degradationIds: [...endpoint.routes[0]!.degradationIds, TOOLS_EFFORT_NONE_PIN.degradationId] } : {}) }] }
        : endpoint),
    }),
    tenantConfiguration: tenant(twoMembers, effortNoneTools), adapterRegistry: adapterRegistry(effortNoneTools), behaviorContractRegistry: behaviorRegistry(effortNoneTools),
    projectionContractRegistry: projectionRegistry, routingStrategyRegistry: routingRegistry,
  });
}

export function syntheticFourthComposition(
  source: CompiledProviderConfiguration,
  createProvider: () => ProviderClient,
  options: { readonly effortNoneTools?: boolean } = {},
): CompileCompiledGroupsOptions {
  const adapters = adapterRegistry(options.effortNoneTools === true);
  const routing = source.routingStrategies[0]!;
  return {
    adapters: {
      adapterRegistryContentDigest: adapters.contentDigest,
      get(implementationId) {
        const manifest = adapters.manifests.find((candidate) => candidate.trustedImplementationId === implementationId);
        return manifest === undefined ? undefined : {
          implementationId, providerId: 'synthetic-one', manifests: [manifest], assertBinding() {}, resolveRequestGuard: () => () => {}, resolveChatControlApplicability: fixtureChatControlApplicability, createProvider,
        };
      },
    },
    projections: {
      projectionRegistryContentDigest: source.revisionInputs.projectionContractRegistryDigest,
      get(implementationId, implementationVersion) {
        return implementationId === 'projection.synthetic-fourth' && implementationVersion === '1.0.0'
          ? { implementationId, implementationVersion, assertProjection() {}, prepareCanonicalRequest: ({ request }) => request, admitFidelity() {}, createStreamProjection: () => ({ project: () => [{}] }) }
          : undefined;
      },
    },
    routingStrategies: {
      routingStrategyRegistryContentDigest: source.revisionInputs.routingStrategyRegistryDigest,
      get(routingStrategyId, routingStrategyVersion) {
        return routing.routingStrategyId === routingStrategyId && routing.routingStrategyVersion === routingStrategyVersion ? routing : undefined;
      },
    },
    behaviors: {
      ...fixtureCapabilityAuthority(source),
      behaviorRegistryContentDigest: source.revisionInputs.behaviorContractRegistry.contentDigest,
      getBehaviorContract: (id) => source.behaviorContractDefinitions.find((definition) => definition.behaviorContractId === id),
      getParameterDomain: (id) => source.parameterDomainDefinitions.find((domain) => domain.parameterDomainId === id),
    },
    validator: { validate: validateCompiledProviderConfiguration },
  };
}

function compileProviderConfiguration(input: Parameters<typeof compileFixture>[0]) {
  return compileFixture({ ...input, behaviorContractRegistry: declareFixtureUpstreams(
    CatalogueArtifactSchema.parse(input.catalogue), BehaviorContractRegistrySnapshotSchema.parse(input.behaviorContractRegistry)),
  });
}
