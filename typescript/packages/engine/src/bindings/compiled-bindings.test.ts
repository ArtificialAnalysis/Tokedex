import { fixtureChatControlApplicability, validateFixtureCompiled as validateCompiledProviderConfiguration, compileFixtureProviderConfiguration as compileProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import { testStaticAuthentication } from '../compiled-authentication.fixtures.js';
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { OPENAI_COMPATIBLE_HOSTS } from '../../../providers/openai-compatible/src/hosts.js';

import {
  sealArtifact,
  TenantConfigurationSchema,
  type AdapterRegistrySnapshot,
  type CompiledProviderConfiguration,
  type TenantConfiguration,
} from '@tokedex/provider-configuration';
import {
  fixtureAdapterRegistry,
  fixtureBehaviorContractRegistry,
  fixtureCatalogue,
  fixtureProjectionContractRegistry,
  fixtureRoutingStrategyRegistry,
  fixtureTenant,
} from '../../../provider-configuration/src/provider-configuration.fixtures.js';
import { CompiledBindingError } from './binding-error.js';
import {
  approvedCompiledRequestGuard,
  approvedCompiledChatControls,
  compileCatalogueAdapterBindings,
  createCompiledRoute,
  resolveCompiledEndpoint,
  type CompiledProviderFactoryInput,
  type TrustedAdapterRegistry,
} from './compiled-bindings.js';

it('fixture bearer fallback accepts only installed compatible host profiles', async () => {
  const deployment = compiled().deployments[0]!;
  const identity = { tenantId: 'fixture', deployment };
  const { authProfile: _profile, ...operation } = deployment.operations[0]!;
  let reads = 0;
  const authentication = testStaticAuthentication(() => () => { reads++; return 'synthetic-fixture-key'; });
  const request = { method: 'POST', url: 'https://fixture.invalid/invoke', headers: {}, body: '{}' };
  const context = { signal: new AbortController().signal, registerSensitiveValues: () => {} };
  await assert.rejects(async () => authentication.resolve(identity, { ...operation, authProfileId: 'unreviewed-fixture.bearer' })(request, context), /Unsupported fixture authorization profile/);
  assert.equal(reads, 0);
  for (const host of OPENAI_COMPATIBLE_HOSTS) {
    const headers = await authentication.resolve(identity, { ...operation, authProfileId: `${host.providerId}.bearer` })(request, context);
    assert.equal(new Headers(headers).get('authorization'), 'Bearer synthetic-fixture-key');
  }
  assert.equal(reads, OPENAI_COMPATIBLE_HOSTS.length);
});


it('a frozen literal endpoint is resolved once, while a mutable, slotted or refused one is resolved every time', () => {
  const deepFreeze = <T>(value: T): T => {
    if (value !== null && typeof value === 'object') { for (const entry of Object.values(value)) deepFreeze(entry); Object.freeze(value); }
    return value;
  };
  const deployment = compiled().deployments[0]!;
  const literal = deepFreeze(structuredClone({ ...deployment, providerApiOrigin: 'https://literal.fixture.invalid' }));
  const first = resolveCompiledEndpoint({ tenantId: 'production', deployment: literal });
  assert.equal(first.origin, 'https://literal.fixture.invalid');
  assert.equal(resolveCompiledEndpoint({ tenantId: 'production', deployment: literal }), first, 'a frozen literal endpoint is remembered');

  const mutable = structuredClone({ ...deployment, providerApiOrigin: 'https://mutable.fixture.invalid' });
  resolveCompiledEndpoint({ tenantId: 'production', deployment: mutable });
  mutable.providerApiOrigin = 'https://mutable.fixture.invalid/{unknown}';
  assert.throws(() => resolveCompiledEndpoint({ tenantId: 'production', deployment: mutable }), /Invalid reviewed tenant endpoint binding/u);

  let reads = 0;
  const slotted = deepFreeze(structuredClone({ ...deployment, providerApiOrigin: 'https://{resource}.fixture.invalid',
    slots: { resource: { kind: 'host-label' as const, pattern: '^[a-z]+$' } },
    slotResolverRefs: { resource: { kind: 'environment' as const, reference: 'FIXTURE_RESOURCE' } } }));
  const resolver = { resolve: () => { reads += 1; return reads === 1 ? 'first' : 'second'; } };
  assert.equal(resolveCompiledEndpoint({ tenantId: 'production', deployment: slotted }, resolver).origin, 'https://first.fixture.invalid');
  assert.equal(resolveCompiledEndpoint({ tenantId: 'production', deployment: slotted }, resolver).origin, 'https://second.fixture.invalid');

  const refused = deepFreeze(structuredClone({ ...deployment, providerApiOrigin: 'https://refused.fixture.invalid/{unknown}' }));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.throws(() => resolveCompiledEndpoint({ tenantId: 'production', deployment: refused }), /Invalid reviewed tenant endpoint binding/u);
  }
});

it('captures one trusted guard per approved operation and fails closed without its resolver', () => {
  const source = compiled();
  const base = registry();
  const deployment = source.deployments[0]!;
  const implementation = base.get(deployment.trustedImplementationId)!;
  let resolutions = 0;
  const guard = () => {};
  implementation.resolveRequestGuard = () => { resolutions++; return guard; };
  const trusted = { ...base, get: () => implementation };
  const [binding] = compileCatalogueAdapterBindings(source, trusted, { validate: validateCompiledProviderConfiguration }, behaviors());
  assert.ok(binding);
  assert.equal(resolutions, deployment.operations.length);
  implementation.resolveRequestGuard = () => { throw new Error('replaced'); };
  const operationId = deployment.operations[0]!.operationId;
  assert.equal(approvedCompiledRequestGuard(binding, operationId), guard);
  assert.equal(approvedCompiledChatControls(binding, operationId), false);
  implementation.resolveChatControlApplicability = () => true;
  assert.equal(approvedCompiledChatControls(binding, operationId), false);
  let captured: CompiledProviderFactoryInput | undefined;
  const fresh = base.get(deployment.trustedImplementationId)!;
  const targetGuard = () => {};
  const guardCapabilities = new Map<string, readonly string[]>();
  fresh.resolveRequestGuard = (operation, capabilityIds) => {
    guardCapabilities.set(operation.operationId, capabilityIds);
    return targetGuard;
  };
  fresh.createProvider = (input) => { captured = input; return {} as never; };
  const [target] = compileCatalogueAdapterBindings(source, { ...base, get: () => fresh }, { validate: validateCompiledProviderConfiguration }, behaviors());
  createCompiledRoute(target!, { operationId, authentication: testStaticAuthentication() });
  assert.equal(captured?.requestGuard, approvedCompiledRequestGuard(target!, operationId));
  assert.equal(captured?.requestGuard, targetGuard);
  assert.notEqual(captured?.requestGuard, guard);
  assert.equal(captured?.capabilityIds, guardCapabilities.get(operationId), 'guard and factory share captured capability authority');
  assert.deepEqual(captured?.capabilityIds, [...new Set(deployment.operations[0]!.effectiveBehaviorBindings.map((binding) =>
    source.behaviorContractDefinitions.find((definition) => definition.behaviorContractId === binding.behaviorContractId)!.capabilityId))]);
  assert.ok(Object.isFrozen(captured?.capabilityIds));
  const invalid = structuredClone(source);
  invalid.deployments[0]!.operations[0]!.requestContractId = 'uninstalled';
  let invalidResolutions = 0;
  fresh.resolveRequestGuard = () => { invalidResolutions++; return targetGuard; };
  assert.throws(() => compileCatalogueAdapterBindings(invalid, { ...base, get: () => fresh }, { validate: () => invalid }, behaviors()), CompiledBindingError);
  assert.equal(invalidResolutions, 0, 'tuple validation precedes guard resolution');
  for (const resolver of [undefined, 42, () => undefined]) {
    const broken = { ...fresh, resolveRequestGuard: resolver } as unknown as typeof fresh;
    assert.throws(() => compileCatalogueAdapterBindings(source, { ...base, get: () => broken }, { validate: validateCompiledProviderConfiguration }, behaviors()), CompiledBindingError);
    const unknown = { ...fresh, resolveChatControlApplicability: resolver } as unknown as typeof fresh;
    assert.throws(() => compileCatalogueAdapterBindings(source, { ...base, get: () => unknown }, { validate: validateCompiledProviderConfiguration }, behaviors()), CompiledBindingError);
  }
  assert.throws(() => approvedCompiledRequestGuard(binding, 'not-installed'), CompiledBindingError);
});

function syntheticTenant(): TenantConfiguration {
  const original = fixtureTenant();
  const { contentDigest: _contentDigest, revision: _revision, ...unsealed } = original;
  const originalDeployment = original.deployments[0]!;
  return TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
    ...unsealed,
    fidelityPolicies: [{
      policyVersion: 'fidelity-admission-policy.v1', policyId: 'synthetic-strict', mode: 'strict',
    }],
    providerTenants: [{
      providerTenantId: 'synthetic-one-test', providerId: 'synthetic-one',
      credentialResolverRef: { kind: 'environment', reference: 'SYNTHETIC_ONE_API_KEY' },
      enabledEndpointIds: ['synthetic-one-endpoint'],
    }],
    deployments: [{
      ...originalDeployment,
      deploymentId: 'synthetic-one-test-deployment', endpointId: 'synthetic-one-endpoint', providerTenantId: 'synthetic-one-test',
      fidelityPolicyId: 'synthetic-strict',
      behaviorSelections: [{ operationId: 'chat.completions', bindings: [
        { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
        { behaviorContractId: 'behavior.chat.streaming.v1', parameterBindings: [] },
      ] }],
    }],
  }));
}

function syntheticCatalogue() {
  const original = fixtureCatalogue();
  const { contentDigest: _contentDigest, revision: _revision, ...unsealed } = original;
  return sealArtifact('catalogue.v1', {
    ...unsealed,
    endpoints: original.endpoints.map((endpoint) => endpoint.endpointId === 'synthetic-one-endpoint'
      ? {
          ...endpoint,
          routes: [{
            ...endpoint.routes[0]!,
            behaviorBindings: [
              { behaviorContractId: 'behavior.chat.history.v1', parameterBindings: [] },
              { behaviorContractId: 'behavior.chat.streaming.v1', parameterBindings: [] },
            ],
          }],
        }
      : endpoint),
  });
}

function compiled(): CompiledProviderConfiguration {
  return compileProviderConfiguration({
    catalogue: syntheticCatalogue(), tenantConfiguration: syntheticTenant(),
    adapterRegistry: fixtureAdapterRegistry(), behaviorContractRegistry: fixtureBehaviorContractRegistry(),
    projectionContractRegistry: fixtureProjectionContractRegistry(),
    routingStrategyRegistry: fixtureRoutingStrategyRegistry(),
  });
}

function registry(
  snapshot: AdapterRegistrySnapshot = fixtureAdapterRegistry(),
  onFactory: (input: CompiledProviderFactoryInput) => void = () => {},
): TrustedAdapterRegistry {
  return {
    adapterRegistryContentDigest: snapshot.contentDigest,
    get: (implementationId) => {
      const manifest = snapshot.manifests.find((item) => item.trustedImplementationId === implementationId);
      return manifest === undefined ? undefined : {
        implementationId, providerId: 'synthetic-one', manifests: [manifest],
        assertBinding: () => {},
        resolveRequestGuard: () => () => {},
        resolveChatControlApplicability: fixtureChatControlApplicability,
        createProvider: (input) => {
          onFactory(input);
          return {} as never;
        },
      };
    },
  };
}
const behaviors = (snapshot = fixtureBehaviorContractRegistry()) => ({
  behaviorRegistryContentDigest: snapshot.contentDigest,
  getAdapterManifest: (id: string, version: string) => fixtureAdapterRegistry().manifests.find((manifest) => manifest.adapterId === id && manifest.adapterVersion === version),
  getBehaviorContract: (id: string) => snapshot.behaviorContracts.find((contract) => contract.behaviorContractId === id),
  getParameterDomain: (id: string) => snapshot.parameterDomains.find((domain) => domain.parameterDomainId === id),
  getUpstreamCapability: (providerApiId: string, upstreamModelId: string) => snapshot.upstreamCapabilities.find((entry) => entry.providerApiId === providerApiId && entry.upstreamModelId === upstreamModelId),
});

describe('compileCatalogueAdapterBindings', () => {
  it('validates every public input and rejects tampering before trusted registry access', () => {
    const source = compiled();
    const validator = {
      calls: 0,
      validate(input: unknown) {
        this.calls += 1;
        return validateCompiledProviderConfiguration(input);
      },
    };
    const adapters = registry();
    let registryCalls = 0;
    const trusted = { ...adapters, get(id: string) { registryCalls += 1; return adapters.get(id); } };

    assert.equal(compileCatalogueAdapterBindings(source, trusted, validator, behaviors()).length, 1);
    assert.equal(compileCatalogueAdapterBindings(source, trusted, validator, behaviors()).length, 1);
    assert.equal(validator.calls, 2, 'public calls always validate with the original receiver');
    const admittedRegistryCalls = registryCalls;

    source.deployments[0]!.upstreamModelId = 'tampered-model';
    assert.throws(() => compileCatalogueAdapterBindings(source, trusted, validator, behaviors()), (error: unknown) => {
      assert.ok(error instanceof CompiledBindingError);
      assert.match(error.message, /compiled provider configuration is invalid$/);
      assert.ok(error.cause instanceof Error);
      assert.match(error.cause.message, /content digest/);
      return true;
    });
    assert.equal(validator.calls, 3);
    assert.equal(registryCalls, admittedRegistryCalls, 'invalid bytes cannot reach trusted binding admission');
  });



  it('fails closed before a factory could run for unknown implementation, digest, and contract mismatch', () => {
    const source = compiled();
    let factoryCalls = 0;
    assert.throws(
      () => compileCatalogueAdapterBindings(source, { ...registry(undefined, () => { factoryCalls += 1; }), get: () => undefined }, { validate: validateCompiledProviderConfiguration }, behaviors()),
      CompiledBindingError,
    );
    assert.throws(
      () => compileCatalogueAdapterBindings(source, { ...registry(), adapterRegistryContentDigest: 'sha256:wrong' }, { validate: validateCompiledProviderConfiguration }, behaviors()),
      CompiledBindingError,
    );
    const snapshot = fixtureAdapterRegistry();
    const altered = { ...snapshot, manifests: snapshot.manifests.map((manifest) => (
      manifest.adapterId === 'synthetic-one-adapter' ? { ...manifest, adapterVersion: '2.0.0' } : manifest
    )) } as AdapterRegistrySnapshot;
    assert.throws(() => compileCatalogueAdapterBindings(source, registry(altered), { validate: validateCompiledProviderConfiguration }, behaviors()), CompiledBindingError);
    assert.equal(factoryCalls, 0, 'binding failure occurs before any adapter factory or credential resolver');
  });

  it('admits only digest-bound synthetic behavior subsets before any factory or credential resolver', () => {
    const source = structuredClone(compiled());
    const operation = source.deployments[0]!.operations[0]!;
    const contract = {
      behaviorContractId: 'behavior.synthetic.options.v1', capabilityId: 'synthetic.options',
      semanticOperationId: 'chat.completions', phase: 'request' as const, area: 'reasoning' as const,
      parameterRequirements: [{ parameterId: 'mode', required: false }, { parameterId: 'limit', required: true }],
      requiredBehaviorContractIds: [],
    };
    const modeCeiling = { parameterDomainId: 'domain.synthetic.mode.ceiling.v1', parameterId: 'mode', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum' as const, values: ['low', 'medium', 'high'] } };
    const modeNarrow = { parameterDomainId: 'domain.synthetic.mode.narrow.v1', parameterId: 'mode', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum' as const, values: ['low', 'medium'] } };
    const modeWide = { parameterDomainId: 'domain.synthetic.mode.wide.v1', parameterId: 'mode', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'enum' as const, values: ['low', 'medium', 'high', 'xhigh'] } };
    const limitCeiling = { parameterDomainId: 'domain.synthetic.limit.ceiling.v1', parameterId: 'limit', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'integer-range' as const, minimum: 0, maximum: 100, step: 10 } };
    const limitNarrow = { parameterDomainId: 'domain.synthetic.limit.narrow.v1', parameterId: 'limit', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'integer-range' as const, minimum: 20, maximum: 80, step: 20 } };
    const limitWide = { parameterDomainId: 'domain.synthetic.limit.wide.v1', parameterId: 'limit', bindingScope: { kind: 'unscoped' as const }, domain: { kind: 'integer-range' as const, minimum: 0, maximum: 110, step: 10 } };
    const digest = 'sha256:behavior-synthetic';
    const allDomains = [modeCeiling, modeNarrow, modeWide, limitCeiling, limitNarrow, limitWide];
    const bindings = [
      { behaviorContractId: contract.behaviorContractId, parameterBindings: [
        { parameterId: 'mode', parameterDomainId: modeNarrow.parameterDomainId },
        { parameterId: 'limit', parameterDomainId: limitNarrow.parameterDomainId },
      ] },
    ];
    operation.effectiveBehaviorBindings = bindings;
    source.behaviorContractDefinitions = [contract];
    source.parameterDomainDefinitions = [modeNarrow, limitNarrow];
    source.revisionInputs.behaviorContractRegistry.contentDigest = digest;

    const adapterSnapshot = structuredClone(fixtureAdapterRegistry());
    const manifest = adapterSnapshot.manifests.find((item) => item.adapterId === 'synthetic-one-adapter')!;
    manifest.operations[0]!.behaviorCeiling = [{ behaviorContractId: contract.behaviorContractId, parameterBindings: [
      { parameterId: 'mode', parameterDomainId: modeCeiling.parameterDomainId },
      { parameterId: 'limit', parameterDomainId: limitCeiling.parameterDomainId },
    ] }];
    const trusted = {
      ...behaviors(),
      getUpstreamCapability: (providerApiId: string, upstreamModelId: string) => providerApiId === source.deployments[0]!.providerApiId && upstreamModelId === source.deployments[0]!.upstreamModelId ? {
        providerApiId, upstreamModelId, modelId: source.deployments[0]!.modelId, endpointId: source.deployments[0]!.endpointId, adapterManifestRef: source.deployments[0]!.adapterManifestRef, native: null,
        routes: [{ operationId: operation.operationId, nativeOperationId: operation.nativeOperationId, behaviorBindings: manifest.operations[0]!.behaviorCeiling, degradationIds: [] }],
      } : undefined,
      behaviorRegistryContentDigest: digest,
      getBehaviorContract: (id: string) => id === contract.behaviorContractId ? contract : undefined,
      getParameterDomain: (id: string) => allDomains.find((domain) => domain.parameterDomainId === id),
    };
    // These cases deliberately exercise the binding seam after parsing. The
    // trusted validator stands in for a compiler that had already parsed bytes.
    const trustedValidator = { validate: (value: unknown) => value as CompiledProviderConfiguration };
    let factories = 0;
    const adapters = registry(adapterSnapshot, () => { factories += 1; });
    const admit = (candidate: CompiledProviderConfiguration) => compileCatalogueAdapterBindings(candidate, adapters, trustedValidator, trusted);
    const rejectAt = (mutate: (candidate: CompiledProviderConfiguration) => void, stage: RegExp) => {
      const candidate = structuredClone(source); mutate(candidate);
      assert.throws(() => admit(candidate), (error: unknown) => {
        assert.ok(error instanceof CompiledBindingError);
        assert.match(error.message, stage);
        return true;
      });
    };

    assert.equal(admit(source).length, 1, 'baseline narrower enum and range are admitted');
    const optionalOmitted = structuredClone(source);
    optionalOmitted.deployments[0]!.operations[0]!.effectiveBehaviorBindings[0]!.parameterBindings = [
      { parameterId: 'limit', parameterDomainId: limitNarrow.parameterDomainId },
    ];
    assert.equal(admit(optionalOmitted).length, 1, 'optional parameter omission remains within the ceiling');
    rejectAt((candidate) => { candidate.revisionInputs.behaviorContractRegistry.contentDigest = 'sha256:forged'; }, /behavior registry digest/);
    rejectAt((candidate) => { candidate.behaviorContractDefinitions[0]!.capabilityId = 'forged.options'; }, /installed contract/);
    rejectAt((candidate) => { candidate.deployments[0]!.operations[0]!.effectiveBehaviorBindings[0]!.parameterBindings = [{ parameterId: 'mode', parameterDomainId: modeNarrow.parameterDomainId }]; }, /installed contract/);
    rejectAt((candidate) => { candidate.deployments[0]!.operations[0]!.effectiveBehaviorBindings[0]!.parameterBindings.push({ parameterId: 'foreign', parameterDomainId: modeNarrow.parameterDomainId }); }, /installed contract/);
    rejectAt((candidate) => { candidate.deployments[0]!.operations[0]!.effectiveBehaviorBindings[0]!.parameterBindings[0]!.parameterDomainId = 'domain.synthetic.unknown.v1'; }, /installed contract/);
    rejectAt((candidate) => { candidate.deployments[0]!.operations[0]!.effectiveBehaviorBindings[0]!.parameterBindings[0]!.parameterDomainId = limitNarrow.parameterDomainId; }, /installed contract/);
    rejectAt((candidate) => {
      candidate.parameterDomainDefinitions = [modeWide, limitWide];
      candidate.deployments[0]!.operations[0]!.effectiveBehaviorBindings[0]!.parameterBindings = [
        { parameterId: 'mode', parameterDomainId: modeWide.parameterDomainId },
        { parameterId: 'limit', parameterDomainId: limitWide.parameterDomainId },
      ];
    }, /installed contract/);
    assert.equal(factories, 0, 'all admissions and rejections happen before factory or credential resolution');
  });
});

describe('independent upstream route ownership', () => {
  const brokenValidator = { validate: (candidate: unknown) => candidate as CompiledProviderConfiguration };
  const resealed = (candidate: CompiledProviderConfiguration) => {
    const { revision: _revision, contentDigest: _digest, ...body } = candidate;
    return sealArtifact('compiled-provider-configuration.v1', body);
  };

  it('refuses an undeclared upstream carrying otherwise owned bindings with a broken validator', () => {
    const candidate = compiled();
    let factories = 0;
    const adapters = registry(fixtureAdapterRegistry(), () => { factories += 1; });
    assert.equal(compileCatalogueAdapterBindings(candidate, adapters, brokenValidator, behaviors()).length, 1);
    candidate.deployments[0]!.upstreamModelId = 'fixture-undeclared-upstream';
    assert.throws(() => compileCatalogueAdapterBindings(resealed(candidate), adapters, brokenValidator, behaviors()), /does not own capability declaration/);
    assert.equal(factories, 0);
  });

  for (const field of ['operationId', 'nativeOperationId'] as const) {
    it(`refuses a manifest-allowed ${field} absent from the upstream route with a broken validator`, () => {
      const candidate = compiled();
      const snapshot = structuredClone(fixtureAdapterRegistry());
      const deployment = candidate.deployments[0]!;
      const operation = deployment.operations[0]!;
      const manifest = snapshot.manifests.find((entry) => entry.trustedImplementationId === deployment.trustedImplementationId)!;
      const allowed = manifest.operations.find((entry) => entry.operationId === operation.operationId)!;
      if (field === 'operationId') manifest.operations.push({ ...structuredClone(allowed), operationId: 'fixture.extra-operation' });
      else allowed.nativeOperationIds.push('fixture.extra-native-operation');
      const { revision: _revision, contentDigest: _digest, ...body } = snapshot;
      const installed = sealArtifact('adapter-registry-snapshot.v1', body);
      candidate.revisionInputs.adapterRegistryDigest = installed.contentDigest;
      let factories = 0;
      const adapters = registry(installed, () => { factories += 1; });
      assert.equal(compileCatalogueAdapterBindings(resealed(candidate), adapters, brokenValidator, behaviors()).length, 1);
      operation[field] = field === 'operationId' ? 'fixture.extra-operation' : 'fixture.extra-native-operation';
      assert.throws(() => compileCatalogueAdapterBindings(resealed(candidate), adapters, brokenValidator, behaviors()), /does not own operation/);
      assert.equal(factories, 0);
    });
  }
});
