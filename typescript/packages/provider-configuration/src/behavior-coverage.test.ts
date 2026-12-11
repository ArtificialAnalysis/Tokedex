import assert from 'node:assert/strict';
import { test } from 'vitest';
import { assertClassifiedChatControlBindings, CLASSIFIED_CHAT_CONTROLS, CLASSIFIED_RESPONSES_CONTROLS, isParameterDomainCovered } from './behavior-coverage.js';
import type { BehaviorContractDefinition, ParameterDomainDefinition } from './schemas.js';
import { compileFallbackFixture, testFallbackFixture, twoMemberFallbackFixture, FALLBACK_GROUP_ID } from './provider-managed-fallback.fixtures.js';
import { declareFixtureUpstreams, fixtureCapabilityAuthority, validateFixtureCompiled as validateCompiledProviderConfiguration } from './compiled-validation.fixtures.js';
import { sealArtifact } from './artifact-digests.js';
import { createUpstreamCapabilityAuthority } from './upstream-capabilities.js';

const range = (minimum: number, maximum: number, step = 1): ParameterDomainDefinition['domain'] => ({ kind: 'integer-range', minimum, maximum, step });
const values = (...entries: (string | number | boolean)[]): ParameterDomainDefinition['domain'] => ({ kind: 'enum', values: entries });

function controlFixture(index = 0, controls: typeof CLASSIFIED_CHAT_CONTROLS | typeof CLASSIFIED_RESPONSES_CONTROLS = CLASSIFIED_CHAT_CONTROLS) {
  const definition: BehaviorContractDefinition = structuredClone({ ...controls[index]!,
    area: index < 3 ? 'tools' : 'structured-output', phase: 'request',
    parameterRequirements: [{ parameterId: 'control.honoring', required: true }], requiredBehaviorContractIds: [],
  });
  const domain: ParameterDomainDefinition = { parameterDomainId: 'fixture.control', parameterId: 'control.honoring', bindingScope: { kind: 'unscoped' }, domain: values('EXACT') };
  const bindings = [{ behaviorContractId: definition.behaviorContractId, parameterBindings: [{ parameterId: 'control.honoring', parameterDomainId: domain.parameterDomainId }] }];
  const authority = { getBehaviorContract: () => definition, getParameterDomain: () => domain };
  return { definition, domain, bindings, authority };
}


test('classified Chat serving rejects a ceiling union even when trusted lookups authorize it', () => {
  const fixture = controlFixture();
  fixture.domain.domain = values('EXACT', 'LOSS_REQUIRED');
  assert.doesNotThrow(() => assertClassifiedChatControlBindings(fixture.bindings, fixture.authority, 'ceiling/group-union', 'chat.completions'));
  assert.throws(() => assertClassifiedChatControlBindings(fixture.bindings, fixture.authority, 'serving-singleton', 'chat.completions'), /classified Chat control witness/);
});

test('standalone compiled loader rejects a serving union with resealed trusted registry authority', () => {
  const input = testFallbackFixture();
  const fixture = controlFixture();
  input.behaviorContractRegistry.behaviorContracts = [...input.behaviorContractRegistry.behaviorContracts.filter((definition) => definition.behaviorContractId !== fixture.definition.behaviorContractId), fixture.definition];
  input.behaviorContractRegistry.parameterDomains.push(fixture.domain);
  const deployment = input.tenantConfiguration.deployments.find((candidate) => candidate.behaviorSelections.some((selection) => selection.operationId === 'chat.completions'))!;
  deployment.behaviorSelections.find((selection) => selection.operationId === 'chat.completions')!.bindings.push(...fixture.bindings);
  input.catalogue.endpoints.find((endpoint) => endpoint.endpointId === deployment.endpointId)!.routes.find((route) => route.operationId === 'chat.completions')!.behaviorBindings.push(...fixture.bindings);
  for (const manifest of input.adapterRegistry.manifests) for (const operation of manifest.operations) {
    if (operation.operationId === 'chat.completions') operation.behaviorCeiling = [...operation.behaviorCeiling.filter((binding) => binding.behaviorContractId !== fixture.definition.behaviorContractId), ...fixture.bindings];
  }
  const compiled = compileFallbackFixture(input);
  assert.doesNotThrow(() => validateCompiledProviderConfiguration(compiled));
  const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(compiled);
  const domain = body.parameterDomainDefinitions.find((candidate) => candidate.parameterDomainId === fixture.domain.parameterDomainId)!;
  domain.domain = values('EXACT', 'LOSS_REQUIRED');
  fixture.domain.domain = values('EXACT', 'LOSS_REQUIRED');
  const registry = declareFixtureUpstreams(input.catalogue, input.behaviorContractRegistry);
  const authority = createUpstreamCapabilityAuthority(registry);
  body.revisionInputs.behaviorContractRegistry = { revision: registry.revision, contentDigest: registry.contentDigest };
  assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body), authority), /classified Chat control witness/);
  assert.throws(() => compileFallbackFixture(input), /classified Chat control witness/);
});

for (const malformed of ['union', 'duplicate-conflict'] as const) test(`compiler and resealed loader reject trusted route ${malformed} with a distinct selected singleton`, () => {
  const input = testFallbackFixture();
  const fixture = controlFixture();
  const trustedDomain = { ...structuredClone(fixture.domain), parameterDomainId: 'fixture.trusted-control', bindingScope: { kind: 'ceiling-only' as const } };
  const lossDomain = { ...structuredClone(trustedDomain), parameterDomainId: 'fixture.trusted-loss', domain: values('LOSS_REQUIRED') };
  const trustedBinding = structuredClone(fixture.bindings[0]!);
  trustedBinding.parameterBindings[0]!.parameterDomainId = trustedDomain.parameterDomainId;
  input.behaviorContractRegistry.behaviorContracts = [...input.behaviorContractRegistry.behaviorContracts.filter((definition) => definition.behaviorContractId !== fixture.definition.behaviorContractId), fixture.definition];
  input.behaviorContractRegistry.parameterDomains.push(fixture.domain, trustedDomain, lossDomain);
  const deployment = input.tenantConfiguration.deployments.find((candidate) => candidate.behaviorSelections.some((selection) => selection.operationId === 'chat.completions'))!;
  deployment.behaviorSelections.find((selection) => selection.operationId === 'chat.completions')!.bindings.push(...fixture.bindings);
  const route = input.catalogue.endpoints.find((endpoint) => endpoint.endpointId === deployment.endpointId)!.routes.find((candidate) => candidate.operationId === 'chat.completions')!;
  route.behaviorBindings.push(trustedBinding);
  for (const manifest of input.adapterRegistry.manifests) for (const operation of manifest.operations) {
    if (operation.operationId === 'chat.completions') operation.behaviorCeiling = [...operation.behaviorCeiling.filter((binding) => binding.behaviorContractId !== fixture.definition.behaviorContractId), ...fixture.bindings];
  }
  const compiled = compileFallbackFixture(input);
  assert.doesNotThrow(() => validateCompiledProviderConfiguration(compiled));
  const resealed = () => {
    const registry = declareFixtureUpstreams(input.catalogue, input.behaviorContractRegistry);
    const authority = { ...createUpstreamCapabilityAuthority(registry), getAdapterManifest: fixtureCapabilityAuthority(compiled).getAdapterManifest };
    const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(compiled);
    body.revisionInputs.behaviorContractRegistry = { revision: registry.revision, contentDigest: registry.contentDigest };
    return () => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body), authority);
  };
  // Distinct trusted and selected domain IDs are valid when both serving facts are singleton.
  assert.doesNotThrow(resealed());
  if (malformed === 'union') trustedDomain.domain = values('EXACT', 'LOSS_REQUIRED');
  else {
    const conflicting = structuredClone(trustedBinding);
    conflicting.parameterBindings[0]!.parameterDomainId = lossDomain.parameterDomainId;
    route.behaviorBindings.push(conflicting);
  }
  assert.throws(resealed(), /classified Chat control witness/);
  assert.throws(() => compileFallbackFixture(input), malformed === 'union'
    ? /incompatible or wider parameter domain/
    : /Duplicate behaviorContractId on endpoint route/);
});

test('classified Chat controls reject malformed trusted definitions, bindings and domains', () => {
  const mutations: ((fixture: ReturnType<typeof controlFixture>) => void)[] = [
    ({ definition }) => { definition.behaviorContractId = 'other'; },
    ({ definition }) => { definition.capabilityId = 'other'; },
    ({ definition }) => { definition.semanticOperationId = 'other'; },
    ({ definition }) => { definition.phase = 'response'; },
    ({ definition }) => { definition.area = 'conversation'; },
    ({ definition }) => { definition.parameterRequirements = []; },
    ({ definition }) => { definition.parameterRequirements[0]!.required = false; },
    ({ definition }) => { definition.parameterRequirements.push({ parameterId: 'extra', required: false }); },
    ({ definition }) => { definition.requiredBehaviorContractIds = ['other']; },
    ({ bindings }) => { bindings[0]!.behaviorContractId = 'other'; },
    ({ bindings }) => { bindings.push(structuredClone(bindings[0]!)); },
    ({ bindings }) => { bindings[0]!.parameterBindings = []; },
    ({ bindings }) => { bindings[0]!.parameterBindings.push(structuredClone(bindings[0]!.parameterBindings[0]!)); },
    ({ bindings }) => { bindings[0]!.parameterBindings[0]!.parameterId = 'other'; },
    ({ domain }) => { domain.parameterId = 'other'; },
    ({ domain }) => { domain.parameterDomainId = 'unknown'; },
    ({ domain }) => { domain.domain = range(0, 1); },
    ...[[], ['UNKNOWN'], [true], [1], ['EXACT', true], ['EXACT', 'EXACT'], ['EXACT', 'LOSS_REQUIRED', 'extra']].map((entries) =>
      ({ domain }: ReturnType<typeof controlFixture>) => { domain.domain = values(...entries); }),
  ];
  for (const mutate of mutations) {
    const fixture = controlFixture();
    mutate(fixture);
    assert.throws(() => assertClassifiedChatControlBindings(fixture.bindings, fixture.authority, 'serving-singleton', 'chat.completions'), /classified Chat control witness/);
  }
  const fixture = controlFixture();
  assert.throws(() => assertClassifiedChatControlBindings(fixture.bindings, { ...fixture.authority, getBehaviorContract: () => undefined }, 'serving-singleton', 'chat.completions'));
  assert.throws(() => assertClassifiedChatControlBindings(fixture.bindings, { ...fixture.authority, getParameterDomain: () => undefined }, 'serving-singleton', 'chat.completions'));
  assert.throws(() => assertClassifiedChatControlBindings(fixture.bindings, fixture.authority, 'serving-singleton', 'other'));
});

test('classified Responses controls bind on the Responses operation only, and Chat controls never do', () => {
  for (const index of CLASSIFIED_RESPONSES_CONTROLS.keys()) {
    const fixture = controlFixture(index, CLASSIFIED_RESPONSES_CONTROLS);
    assert.equal(fixture.definition.capabilityId, CLASSIFIED_CHAT_CONTROLS[index]!.capabilityId);
    assert.doesNotThrow(() => assertClassifiedChatControlBindings(fixture.bindings, fixture.authority, 'serving-singleton', 'responses'));
    assert.throws(() => assertClassifiedChatControlBindings(fixture.bindings, fixture.authority, 'serving-singleton', 'chat.completions'), /classified Chat control witness/);
    const chat = controlFixture(index);
    assert.throws(() => assertClassifiedChatControlBindings(chat.bindings, chat.authority, 'serving-singleton', 'responses'), /classified Chat control witness/);
  }
});

test('classified validation checks whole-binding duplicates only when relevant and rejects conflicting witnesses', () => {
  const fixture = controlFixture();
  const unrelated = { behaviorContractId: 'fixture.unrelated', parameterBindings: [] };
  const authority = { ...fixture.authority, getBehaviorContract: (id: string) => id === fixture.definition.behaviorContractId ? fixture.definition : undefined };
  assert.doesNotThrow(() => assertClassifiedChatControlBindings([unrelated, unrelated], authority, 'serving-singleton', 'other'));
  assert.throws(() => assertClassifiedChatControlBindings([...fixture.bindings, unrelated, unrelated], authority, 'serving-singleton', 'chat.completions'));
  const lossDomain = { ...fixture.domain, parameterDomainId: 'fixture.loss', domain: values('LOSS_REQUIRED') };
  const conflicting = structuredClone(fixture.bindings[0]!);
  conflicting.parameterBindings[0]!.parameterDomainId = lossDomain.parameterDomainId;
  assert.throws(() => assertClassifiedChatControlBindings([...fixture.bindings, conflicting], {
    ...authority, getParameterDomain: (id) => id === lossDomain.parameterDomainId ? lossDomain : fixture.domain,
  }, 'serving-singleton', 'chat.completions'));
  fixture.bindings[0]!.behaviorContractId = 'fixture.disguised';
  fixture.definition.capabilityId = 'fixture.unrelated';
  assert.throws(() => assertClassifiedChatControlBindings(fixture.bindings, fixture.authority, 'serving-singleton', 'chat.completions'));
  fixture.bindings[0]!.parameterBindings = [];
  assert.throws(() => assertClassifiedChatControlBindings(fixture.bindings, fixture.authority, 'serving-singleton', 'chat.completions'));
});

test('enum union retains typed membership and rejects uncovered or mixed domains', () => {
  assert.equal(isParameterDomainCovered(values('low', 'high'), [values('low'), values('high')]), true);
  assert.equal(isParameterDomainCovered(values('low', 'medium'), [values('low'), values('high')]), false);
  assert.equal(isParameterDomainCovered(values(1, true), [values('1'), values('true')]), false);
  assert.equal(isParameterDomainCovered(values(1), [values(1), range(1, 2)]), false);
  assert.equal(isParameterDomainCovered(values(true, false), [values(true), values(false)]), true);
  assert.equal(isParameterDomainCovered(values('low'), []), false);
});



test('differing-lattice explosion rejects configuration at the deterministic work limit', () => {
  const primes = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61, 67, 71];
  const members = primes.map((step) => range(0, Number.MAX_SAFE_INTEGER, step));
  const complexity = /configuration complexity exceeds 100000 coverage work units; simplify or split/;
  assert.throws(() => isParameterDomainCovered(range(0, Number.MAX_SAFE_INTEGER), members), complexity);
  // Even a later complete cover cannot turn an exhausted partial count into true.
  assert.throws(() => isParameterDomainCovered(range(0, Number.MAX_SAFE_INTEGER), [
    ...members, range(1, Number.MAX_SAFE_INTEGER, 2),
  ]), complexity);
  assert.throws(() => isParameterDomainCovered(range(0, 1), Array.from({ length: 100_001 }, () => range(0, 1))), complexity);
});


function heterogeneousFixture() {
  const input = twoMemberFallbackFixture(['fixture/fixture-anthropic-fallback-target'], ['fixture/fixture-anthropic-fallback-target'], 'strict');
  const group = input.tenantConfiguration.deploymentGroups.find((candidate) => candidate.groupId === FALLBACK_GROUP_ID)!;
  const contractId = 'behavior.fixture.coverage.v1';
  const parameterId = 'fixture.coverage';
  const binding = (domain: string) => ({ behaviorContractId: contractId, parameterBindings: [{ parameterId, parameterDomainId: domain }] });
  input.behaviorContractRegistry.behaviorContracts.push({ behaviorContractId: contractId, capabilityId: 'fixture.coverage',
    semanticOperationId: group.operationId, phase: 'request', area: 'reasoning',
    parameterRequirements: [{ parameterId, required: true }], requiredBehaviorContractIds: [] });
  const ids = ['domain.fixture.low.v1', 'domain.fixture.high.v1', 'domain.fixture.union.v1'];
  input.behaviorContractRegistry.parameterDomains.push(...ids.map((parameterDomainId, i) => ({ parameterDomainId, parameterId,
    bindingScope: { kind: 'unscoped' as const },
    domain: values(...(i === 0 ? ['low'] : i === 1 ? ['high'] : ['low', 'high'])) })));
  for (const [i, id] of group.deploymentIds.entries()) {
    const deployment = input.tenantConfiguration.deployments.find((candidate) => candidate.deploymentId === id)!;
    deployment.behaviorSelections.find((operation) => operation.operationId === group.operationId)!.bindings.push(binding(ids[i]!));
    input.catalogue.endpoints.find((endpoint) => endpoint.endpointId === deployment.endpointId)!.routes
      .find((route) => route.operationId === group.operationId)!.behaviorBindings.push(binding(ids[i]!));
  }
  for (const manifest of input.adapterRegistry.manifests) for (const operation of manifest.operations) {
    if (operation.operationId === group.operationId) operation.behaviorCeiling.push(binding(ids[2]!));
  }
  for (const projection of input.projectionContractRegistry.contracts) {
    if (projection.semanticOperationId === group.operationId) projection.behaviorCeiling.push(binding(ids[2]!));
  }
  group.behaviorSelections.push(binding(ids[2]!));
  return { input, group, contractId, parameterId, ids };
}



test('compiler and loader require integer union coverage without progression holes', () => {
  const { input, ids, contractId } = heterogeneousFixture();
  const replace = (id: string, domain: ParameterDomainDefinition['domain']) => {
    input.behaviorContractRegistry.parameterDomains.find((candidate) => candidate.parameterDomainId === id)!.domain = domain;
  };
  // The adapter/projection ceiling must admit the broader member as well as
  // the even-only Group selection; otherwise route admission fails first.
  const ceilingId = 'domain.fixture.integer-ceiling.v1';
  input.behaviorContractRegistry.parameterDomains.push({
    ...input.behaviorContractRegistry.parameterDomains.find((candidate) => candidate.parameterDomainId === ids[2])!,
    parameterDomainId: ceilingId, domain: range(0, 100),
  });
  const ceilings = [
    ...input.adapterRegistry.manifests.flatMap((manifest) => manifest.operations.map((operation) => operation.behaviorCeiling)),
    ...input.projectionContractRegistry.contracts.map((projection) => projection.behaviorCeiling),
  ];
  for (const ceiling of ceilings) {
    const binding = ceiling.find((candidate) => candidate.behaviorContractId === contractId);
    if (binding) binding.parameterBindings[0]!.parameterDomainId = ceilingId;
  }
  replace(ids[0]!, range(0, 100, 2));
  replace(ids[1]!, range(0, 100));
  replace(ids[2]!, range(0, 100, 2));
  assert.doesNotThrow(() => validateCompiledProviderConfiguration(compileFallbackFixture(input)));
  replace(ids[1]!, range(0, 99, 3));
  replace(ids[0]!, range(0, 98, 2));
  replace(ids[2]!, range(0, 100));
  assert.throws(() => compileFallbackFixture(input), /incompatible or wider parameter domain/);
});

test('one selected member may supply a contract, but missing parameter domains do not imply coverage', () => {
  const { input, group, contractId, ids } = heterogeneousFixture();
  const member = input.tenantConfiguration.deployments.find((candidate) => candidate.deploymentId === group.deploymentIds[1])!;
  const operation = member.behaviorSelections.find((candidate) => candidate.operationId === group.operationId)!;
  operation.bindings = operation.bindings.filter((binding) => binding.behaviorContractId !== contractId);
  group.behaviorSelections.find((binding) => binding.behaviorContractId === contractId)!.parameterBindings[0]!.parameterDomainId = ids[0]!;
  assert.doesNotThrow(() => compileFallbackFixture(input));
  input.behaviorContractRegistry.behaviorContracts.find((contract) => contract.behaviorContractId === contractId)!.parameterRequirements[0]!.required = false;
  const first = input.tenantConfiguration.deployments.find((candidate) => candidate.deploymentId === group.deploymentIds[0])!;
  first.behaviorSelections.find((candidate) => candidate.operationId === group.operationId)!.bindings
    .find((binding) => binding.behaviorContractId === contractId)!.parameterBindings = [];
  assert.throws(() => compileFallbackFixture(input), /incompatible or wider parameter domain/);
});
