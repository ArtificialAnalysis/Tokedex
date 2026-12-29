import { singleWireOperation } from './group-operations.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { EndpointSchema, DeploymentSchema, CompiledDeploymentSchema } from './schemas.js';
import { sealArtifact } from './artifact-digests.js';
import { fixtureCapabilityAuthority, validateFixtureCompiled as validateCompiledProviderConfiguration } from './compiled-validation.fixtures.js';
import { compileFallbackFixture, testFallbackFixture } from './provider-managed-fallback.fixtures.js';

const target = 'fixture-anthropic-manual-budget';

test('request-capability fallback relaxation retains fidelity, replay and delegation equality', () => {
  const input = testFallbackFixture();
  const source = input.tenantConfiguration.deploymentGroups.find((group) => group.groupId === 'anthropic-fixture-anthropic-manual-budget-alias-messages')!;
  const deployment = structuredClone(input.tenantConfiguration.deployments.find((entry) => entry.deploymentId === source.deploymentIds[0])!);
  deployment.deploymentId += '-fallback-control';
  input.tenantConfiguration.deployments.push(deployment);
  const peer = structuredClone(source);
  peer.groupId += '-fallback-control';
  peer.publicModelId += '-fallback-control';
  peer.deploymentIds = [deployment.deploymentId];
  peer.behaviorSelections = peer.behaviorSelections.filter((binding) => binding.behaviorContractId !== 'behavior.chat.image-input.v1');
  input.tenantConfiguration.deploymentGroups.push(peer);
  source.routing.fallbackRules = [{ failureClassId: 'provider-unavailable', fallbackGroupIds: [peer.groupId] }];
  source.routing.maxRequestNativeAttempts = 2;
  const compiled = compileFallbackFixture(input);
  assert.doesNotThrow(() => validateCompiledProviderConfiguration(compiled));
  for (const mismatch of ['fidelity', 'replay', 'delegation'] as const) {
    const changed = structuredClone(compiled);
    const group = changed.deploymentGroups.find((entry) => entry.groupId === peer.groupId)!;
    const member = changed.deployments.find((entry) => entry.deploymentId === deployment.deploymentId)!;
    for (const operation of [singleWireOperation(group), ...member.operations]) {
      if (mismatch === 'replay') operation.replayContractId += '.different';
      else if (mismatch === 'fidelity') operation.fidelityAdmission = { defaultMode: 'strict', requestModes: ['strict'], degradationDecisions: [] };
      else {
        operation.effectiveBehaviorBindings.push({ behaviorContractId: 'behavior.anthropic.messages.default-fallback.v1', parameterBindings: [] });
        operation.effectiveBehaviorBindings.sort((left, right) => left.behaviorContractId.localeCompare(right.behaviorContractId));
      }
    }
    if (mismatch === 'delegation') group.capabilities = [...group.capabilities, 'routing.provider-managed-fallback.default'].sort();
    const { revision: _revision, contentDigest: _digest, ...body } = changed;
    const authority = fixtureCapabilityAuthority(compiled);
    assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body), {
      ...authority, getUpstreamCapability: (api, model) => {
        const declaration = authority.getUpstreamCapability(api, model);
        return mismatch !== 'delegation' || declaration === undefined || api !== member.providerApiId || model !== member.upstreamModelId ? declaration : {
          ...declaration, routes: declaration.routes.map((route) => ({ ...route, behaviorBindings: [...route.behaviorBindings,
            { behaviorContractId: 'behavior.anthropic.messages.default-fallback.v1', parameterBindings: [] }] })),
        };
      },
    }), /incompatible fallback/, mismatch);
  }
});

test('endpoint and compiled deployment deprecations accept only calendar dates', () => {
  const input = testFallbackFixture();
  const endpoint = input.catalogue.endpoints[0]!;
  const deployment = compileFallbackFixture(input).deployments[0]!;
  for (const [schema, value] of [[EndpointSchema, endpoint], [CompiledDeploymentSchema, deployment]] as const) {
    assert.equal(schema.parse({ ...value, deprecatedAt: '2028-02-29' }).deprecatedAt, '2028-02-29');
    for (const deprecatedAt of ['2027-02-29', '2028-02-29T00:00:00Z', null]) {
      assert.equal(schema.safeParse({ ...value, deprecatedAt }).success, false);
    }
  }
});

test('endpoint-wide image permission is rejected at catalogue and compiled boundaries', () => {
  const input = testFallbackFixture();
  const endpoint = input.catalogue.endpoints[0]!;
  const deployment = compileFallbackFixture(input).deployments[0]!;
  for (const [schema, value] of [[EndpointSchema, endpoint], [CompiledDeploymentSchema, deployment]] as const) {
    assert.equal(schema.safeParse(value).success, true);
    for (const acceptsImageInput of [true, false, null, 'true', 1]) assert.equal(schema.safeParse({ ...value, acceptsImageInput }).success, false);
  }
});

function fixture(modelId = target) {
  const input = testFallbackFixture();
  const endpoint = input.catalogue.endpoints.find((entry) => entry.upstreamModelId === modelId && entry.providerApiId === 'anthropic-messages')!;
  const model = input.catalogue.models.find((entry) => entry.modelId === endpoint.modelId)!;
  // Exercise Model defaults independently of the generated host-specific facts.
  model.maxOutputTokens = endpoint.maxOutputTokens;
  model.contextWindowTokens = endpoint.contextWindowTokens;
  delete endpoint.maxOutputTokens;
  delete endpoint.contextWindowTokens;
  const deployment = input.tenantConfiguration.deployments.find((entry) => entry.endpointId === endpoint.endpointId)!;
  return { input, model, endpoint, deployment };
}


test('the requiring adapter accepts an Endpoint-only or Deployment-only maximum and refuses no maximum', () => {
  for (const layer of ['none', 'endpoint', 'deployment'] as const) {
    const { input, model, endpoint, deployment } = fixture();
    delete model.maxOutputTokens;
    if (layer === 'endpoint') endpoint.maxOutputTokens = 96_000;
    if (layer === 'deployment') for (const member of input.tenantConfiguration.deployments) {
      if (member.endpointId === endpoint.endpointId) member.limits.maxOutputTokens = 96_000;
    }
    if (layer === 'none') assert.throws(() => compileFallbackFixture(input), /has no reviewed maximum output tokens/);
    else assert.equal(compileFallbackFixture(input).deployments.find((entry) => entry.deploymentId === deployment.deploymentId)!.limits.maxOutputTokens, 96_000);
  }
});


test('other adapters do not require a maximum even when their provider is named anthropic', () => {
  const { input } = fixture();
  const modelId = input.catalogue.endpoints.find((entry) => entry.upstreamModelId === 'fixture-openai-chat-none-tools')!.modelId;
  const model = input.catalogue.models.find((entry) => entry.modelId === modelId)!;
  delete model.maxOutputTokens;
  const api = input.catalogue.providerApis.find((entry) => entry.providerApiId === 'openai-responses')!;
  const originalProvider = api.providerId; api.providerId = 'anthropic';
  const endpoints = new Set(input.catalogue.endpoints.filter((entry) => entry.providerApiId === api.providerApiId).map((entry) => entry.endpointId));
  for (const tenant of input.tenantConfiguration.providerTenants) if (tenant.providerId === originalProvider && tenant.enabledEndpointIds.some((id) => endpoints.has(id))) tenant.providerId = 'anthropic';
  // The shared account must remain coherent across its other APIs too.
  for (const other of input.catalogue.providerApis) if (other.providerId === originalProvider) other.providerId = 'anthropic';
  assert.doesNotThrow(() => compileFallbackFixture(input));
});

test('ModelGroup discovery takes the minimum resolved member context window', () => {
  const { input } = fixture();
  const group = input.tenantConfiguration.modelGroups!.find((entry) => entry.publicModelId === 'aa/fast')!;
  const groupIds = new Set(group.models.flatMap((member) => member.deploymentGroups.map((entry) => entry.groupId)));
  const deploymentIds = new Set(input.tenantConfiguration.deploymentGroups.filter((entry) => groupIds.has(entry.groupId)).flatMap((entry) => entry.deploymentIds));
  for (const endpoint of input.catalogue.endpoints) endpoint.contextWindowTokens = 900_000;
  const members = input.tenantConfiguration.deployments.filter((entry) => deploymentIds.has(entry.deploymentId));
  assert.ok(members.length > 1);
  members[0]!.limits.contextWindowTokens = 300_000;
  const compiled = compileFallbackFixture(input);
  assert.ok(compiled.modelGroups!.find((entry) => entry.publicModelId === group.publicModelId)!.clientDialects.every((entry) => entry.contextWindowTokens === 300_000));
});

test('authored limit fields retain strict objects and numeric bounds', () => {
  const { endpoint, deployment } = fixture();
  for (const [field, maximum] of [['maxOutputTokens', 1_000_000], ['contextWindowTokens', 100_000_000]] as const) {
    for (const value of [0, -1, 1.5, maximum + 1, '100']) {
      assert.equal(EndpointSchema.safeParse({ ...endpoint, [field]: value }).success, false);
      assert.equal(DeploymentSchema.safeParse({ ...deployment, limits: { ...deployment.limits, [field]: value } }).success, false);
    }
    for (const value of [1, maximum]) {
      assert.equal(EndpointSchema.safeParse({ ...endpoint, [field]: value }).success, true);
      assert.equal(DeploymentSchema.safeParse({ ...deployment, limits: { ...deployment.limits, [field]: value } }).success, true);
    }
  }
  assert.equal(EndpointSchema.safeParse({ ...endpoint, unknownLimit: 1 }).success, false);
  assert.equal(DeploymentSchema.safeParse({ ...deployment, limits: { ...deployment.limits, unknownLimit: 1 } }).success, false);
});
