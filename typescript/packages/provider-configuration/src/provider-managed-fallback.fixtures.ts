import { compileFixtureProviderConfiguration as compileProviderConfiguration } from './compiled-validation.fixtures.js';
import { declareFixtureUpstreams, registerFixtureBehaviorAuthority } from './compiled-validation.fixtures.js';
import { testArtifact, testCatalogue } from './catalogue-file.fixtures.js';
import { selectGroup, traits } from './catalogue-traits.fixtures.js';
import { sealArtifact } from './artifact-digests.js';
import type { CatalogueArtifact, TenantConfiguration, AdapterRegistrySnapshot, BehaviorContractRegistrySnapshot, ProjectionContractRegistrySnapshot,
  RoutingStrategyRegistrySnapshot, ModelGroupStrategyRegistrySnapshot } from './schemas.js';
import type { ModelMetadataArtifact } from './model-metadata.js';

export const FALLBACK_NAMED_ID = 'behavior.anthropic.messages.named-fallback.v1';
export const FALLBACK_DEFAULT_ID = 'behavior.anthropic.messages.default-fallback.v1';
export const FALLBACK_PARAMETER_ID = 'routing.provider-managed-fallback.target-model';
// The test catalogue's named-fallback source: the Messages Group that binds it, and the target domain its Endpoint names.
export const FALLBACK_GROUP_ID = 'anthropic-fixture-anthropic-named-fallback-messages';
export const FALLBACK_ENDPOINT_DOMAIN = 'domain.anthropic.fixture-anthropic-named-fallback.messages.fallback-targets.v1';
export const FALLBACK_CEILING_DOMAIN = 'domain.anthropic.messages.fallback-targets.v1';

/** Fallback domains name release identities, not public addresses or wire spellings. */
export function fallbackModelId(publicModelId: string): string {
  return selectGroup(testCatalogue(), traits.publicAddress(publicModelId), traits.onProviderApi('anthropic-messages')).group.canonicalModelId;
}

export interface FallbackFixture {
  catalogue: CatalogueArtifact;
  tenantConfiguration: TenantConfiguration;
  adapterRegistry: AdapterRegistrySnapshot;
  behaviorContractRegistry: BehaviorContractRegistrySnapshot;
  projectionContractRegistry: ProjectionContractRegistrySnapshot;
  routingStrategyRegistry: RoutingStrategyRegistrySnapshot;
  modelGroupStrategyRegistry: ModelGroupStrategyRegistrySnapshot;
  modelMetadata: ModelMetadataArtifact;
}

export function testFallbackFixture(): FallbackFixture {
  const read = (name: string) => testArtifact(name) as never;
  return { catalogue: read('catalogue.v1.json'), tenantConfiguration: read('tenant.v1.json'), adapterRegistry: read('adapter-registry.v1.json'),
    behaviorContractRegistry: read('behavior-contract-registry.v1.json'), projectionContractRegistry: read('projection-contract-registry.v1.json'),
    routingStrategyRegistry: read('routing-strategy-registry.v1.json'), modelGroupStrategyRegistry: read('model-group-strategy-registry.v1.json'), modelMetadata: read('model-metadata.v1.json') };
}

export function compileFallbackFixture(input: FallbackFixture) {
  const reseal = <T extends { readonly revision: string; readonly contentDigest: string; readonly revisionInputs: object }>(domain: string, value: T): T => {
    const { revision: _revision, contentDigest: _digest, ...body } = value;
    return sealArtifact(domain, body as never);
  };
  const compiled = compileProviderConfiguration({ ...input,
    catalogue: reseal('catalogue.v1', input.catalogue), tenantConfiguration: reseal('tenant-configuration.v1', input.tenantConfiguration),
    adapterRegistry: reseal('adapter-registry-snapshot.v1', input.adapterRegistry),
    behaviorContractRegistry: reseal('behavior-contract-registry-snapshot.v1', input.behaviorContractRegistry),
    projectionContractRegistry: reseal('projection-contract-registry-snapshot.v1', input.projectionContractRegistry),
  });
  registerFixtureBehaviorAuthority(reseal('behavior-contract-registry-snapshot.v1', input.behaviorContractRegistry), reseal('adapter-registry-snapshot.v1', input.adapterRegistry));
  return compiled;
}

/** Removes named fallback from every source but one Messages Group, so a fixture can rewrite the shared ceiling freely. */
function withOneNamedSource(input: FallbackFixture, groupId: string): FallbackFixture {
  const group = input.tenantConfiguration.deploymentGroups.find((candidate) => candidate.groupId === groupId)!;
  const deploymentIds = new Set(group.deploymentIds);
  const endpointIds = new Set(input.tenantConfiguration.deployments.filter((deployment) => deploymentIds.has(deployment.deploymentId)).map((deployment) => deployment.endpointId));
  const keep = (binding: { behaviorContractId: string }) => binding.behaviorContractId !== FALLBACK_NAMED_ID;
  for (const endpoint of input.catalogue.endpoints) if (!endpointIds.has(endpoint.endpointId)) for (const route of endpoint.routes) route.behaviorBindings = route.behaviorBindings.filter(keep);
  for (const deployment of input.tenantConfiguration.deployments) if (!deploymentIds.has(deployment.deploymentId)) {
    for (const selection of deployment.behaviorSelections) selection.bindings = selection.bindings.filter(keep);
  }
  for (const candidate of input.tenantConfiguration.deploymentGroups) if (candidate !== group) candidate.behaviorSelections = candidate.behaviorSelections.filter(keep);
  return input;
}

export function twoMemberFallbackFixture(firstTargets: readonly string[], secondTargets: readonly string[], mode: 'strict' | 'best_effort') {
  const resolve = (publicModelId: string) => publicModelId === 'fixture-third-target' ? publicModelId : fallbackModelId(publicModelId);
  firstTargets = firstTargets.map(resolve);
  secondTargets = secondTargets.map(resolve);
  const input = withOneNamedSource(testFallbackFixture(), FALLBACK_GROUP_ID);
  delete input.tenantConfiguration.modelGroups;
  const group = input.tenantConfiguration.deploymentGroups.find((candidate) => candidate.groupId === FALLBACK_GROUP_ID)!;
  const primary = input.tenantConfiguration.deployments.find((candidate) => candidate.deploymentId === group.deploymentIds[0])!;
  const endpoint = input.catalogue.endpoints.find((candidate) => candidate.endpointId === primary.endpointId)!;
  const route = endpoint.routes.find((candidate) => candidate.operationId === group.operationId)!;
  const member = structuredClone(primary);
  const peer = structuredClone(endpoint);
  const peerDomainId = 'domain.fixture.messages.fallback-targets.v1';
  const union = [...new Set([...firstTargets, ...secondTargets])];
  input.behaviorContractRegistry.parameterDomains.find((candidate) => candidate.parameterDomainId === FALLBACK_ENDPOINT_DOMAIN)!.domain = { kind: 'enum', values: [...firstTargets] };
  input.behaviorContractRegistry.parameterDomains.find((candidate) => candidate.parameterDomainId === FALLBACK_CEILING_DOMAIN)!.domain = { kind: 'enum', values: union };
  input.behaviorContractRegistry.parameterDomains.push({ parameterDomainId: peerDomainId, parameterId: FALLBACK_PARAMETER_ID, bindingScope: { kind: 'unscoped' }, domain: { kind: 'enum', values: [...secondTargets] } });
  member.deploymentId += '--peer'; peer.endpointId += '--peer'; peer.upstreamModelId = 'fixture-fallback-peer'; member.endpointId = peer.endpointId;
  for (const binding of peer.routes.flatMap((operation) => operation.behaviorBindings)) for (const parameter of binding.parameterBindings) {
    if (parameter.parameterId === FALLBACK_PARAMETER_ID) parameter.parameterDomainId = peerDomainId;
  }
  for (const binding of member.behaviorSelections.flatMap((operation) => operation.bindings)) for (const parameter of binding.parameterBindings) {
    if (parameter.parameterId === FALLBACK_PARAMETER_ID) parameter.parameterDomainId = peerDomainId;
  }
  for (const binding of group.behaviorSelections) for (const parameter of binding.parameterBindings) {
    if (parameter.parameterId === FALLBACK_PARAMETER_ID) parameter.parameterDomainId = FALLBACK_CEILING_DOMAIN;
  }
  const policyId = 'fixture-fallback-' + mode;
  if (mode === 'strict') input.tenantConfiguration.fidelityPolicies.push({ policyId, policyVersion: 'fidelity-admission-policy.v1', mode });
  else {
    for (const memberRoute of [route, peer.routes.find((candidate) => candidate.operationId === group.operationId)!]) {
      if (!memberRoute.degradationIds.includes('hoist-non-leading-instruction')) memberRoute.degradationIds.push('hoist-non-leading-instruction');
    }
    input.tenantConfiguration.fidelityPolicies.push({ policyId, policyVersion: 'fidelity-admission-policy.v1', mode, defaultMode: 'best_effort', operationApprovals: [{ operationId: group.operationId,
      clientDialectId: 'anthropic.messages', reportCarrierId: 'fidelity-report-header', approvedDegradationIds: ['hoist-non-leading-instruction'] }] });
  }
  primary.fidelityPolicyId = policyId; member.fidelityPolicyId = policyId;
  // Every Group sharing the primary inherits its replacement policy.
  const custom = new Set(input.behaviorContractRegistry.behaviorContracts.filter((contract) => contract.capabilityId === 'tools.custom-roundtrip').map((contract) => contract.behaviorContractId));
  for (const candidate of input.tenantConfiguration.deploymentGroups) if (candidate.deploymentIds.includes(primary.deploymentId)) {
    candidate.behaviorSelections = candidate.behaviorSelections.filter((binding) => !custom.has(binding.behaviorContractId));
  }
  input.catalogue.endpoints.push(peer); input.tenantConfiguration.deployments.push(member);
  input.tenantConfiguration.providerTenants.find((candidate) => candidate.providerTenantId === primary.providerTenantId)!.enabledEndpointIds.push(peer.endpointId);
  group.deploymentIds.push(member.deploymentId);
  input.behaviorContractRegistry = declareFixtureUpstreams(input.catalogue, input.behaviorContractRegistry, true);
  return input;
}
