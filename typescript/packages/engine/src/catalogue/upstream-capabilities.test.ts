import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { declareFixtureUpstreams } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import { testStaticAuthentication } from './compiled-authentication.fixtures.js';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { decodeCompiledAnthropicRequest } from '@tokedex/codecs/anthropic';
import {
  compileProviderConfiguration, createUpstreamCapabilityAuthority, sealArtifact, validateCompiledProviderConfiguration,
  type BehaviorContractRegistrySnapshot, type CompiledDeployment, type CompiledProviderConfiguration,
} from '@tokedex/provider-configuration';
import { productionCatalogue, testArtifact, testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { testFallbackFixture } from '../../../provider-configuration/src/provider-managed-fallback.fixtures.js';
import { testCatalogueRegistries } from '../../../provider-runtime-assets/src/trusted-registries.fixtures.js';
import { selectGroups, traits } from '../../../provider-configuration/src/catalogue-traits.fixtures.js';
import { compileCatalogueAdapterBindings, createCompiledRoute } from './compiled-bindings.js';
import { CompiledGroupEngine } from './compiled-groups.js';

const selected = (manual: boolean) => selectGroups(testCatalogue(), traits.onClientDialect('anthropic.messages'),
  manual ? traits.manualThinking : traits.not(traits.manualThinking), traits.adaptiveThinking,
  ...(manual ? [] : [traits.not(traits.namedFallback)]))[0]!.deployments[0]!.upstreamModelId;
const MANUAL = selected(true);
const ADAPTIVE_OWNER = selected(false);
const FALLBACK_OWNER = selectGroups(testCatalogue(), traits.onClientDialect('anthropic.messages'), traits.namedFallback,
  traits.binds('behavior.anthropic.messages.default-fallback.v1'))[0]!.deployments[0]!.upstreamModelId;
const ADAPTIVE = 'behavior.anthropic.messages.adaptive-reasoning.v1';
const read = () => testArtifact('compiled.v1.json') as CompiledProviderConfiguration;
const registry = () => testArtifact('behavior-contract-registry.v1.json') as BehaviorContractRegistrySnapshot;
const deployment = (compiled: CompiledProviderConfiguration, upstream: string) => compiled.deployments.find((entry) => entry.upstreamModelId === upstream)!;

function reseal(compiled: CompiledProviderConfiguration) {
  const { revision: _revision, contentDigest: _contentDigest, ...body } = compiled;
  return sealArtifact('compiled-provider-configuration.v1', body);
}

/** A closed deployment-only artifact keeps Group re-derivation from masking the ownership check. */
function closed(compiled: CompiledProviderConfiguration, target: CompiledDeployment) {
  // Exercise synchronous operation ownership independently of the Batch transport pin.
  delete target.nativeBatchTransport;
  compiled.deployments = [target];
  compiled.deploymentGroups = []; compiled.projectionContracts = []; compiled.routingStrategies = [];
  delete compiled.modelGroups; delete compiled.modelGroupStrategies; delete compiled.revisionInputs.modelGroupStrategyRegistryDigest;
  const bindings = target.operations.flatMap((operation) => operation.effectiveBehaviorBindings);
  const contracts = new Set(bindings.map((binding) => binding.behaviorContractId));
  const domains = new Set(bindings.flatMap((binding) => binding.parameterBindings.map((parameter) => parameter.parameterDomainId)));
  compiled.behaviorContractDefinitions = compiled.behaviorContractDefinitions.filter((entry) => contracts.has(entry.behaviorContractId));
  compiled.parameterDomainDefinitions = compiled.parameterDomainDefinitions.filter((entry) => domains.has(entry.parameterDomainId));
  return reseal(compiled);
}

function admission(input: unknown, bypassValidator = false, authority = createUpstreamCapabilityAuthority(registry(), { adapterRegistry: testCatalogue().registries.adapter })) {
  const calls = { factories: 0, credentials: 0, transports: 0 };
  const adapters = testCatalogueRegistries(testCatalogue()).adapters;
  const load = () => compileCatalogueAdapterBindings(input, {
    adapterRegistryContentDigest: adapters.adapterRegistryContentDigest,
    get(id) {
      const implementation = adapters.get(id);
      return implementation === undefined ? undefined : { ...implementation, createProvider(candidate) {
        calls.factories += 1;
        return implementation.createProvider({ ...candidate,
          authorize: async () => { calls.credentials += 1; throw new Error('refused authority reached authorization'); },
          fetchImpl: async () => { calls.transports += 1; throw new Error('refused authority reached transport'); },
        });
      } };
    },
  }, { validate: bypassValidator ? (candidate) => candidate as CompiledProviderConfiguration : (candidate) => validateCompiledProviderConfiguration(candidate, authority) }, authority);
  return { calls, load };
}

function ownedDomain(upstream: string, parameterId: string) {
  return deployment(read(), upstream).operations[0]!.effectiveBehaviorBindings.find((binding) => binding.behaviorContractId === ADAPTIVE)!.parameterBindings.find((parameter) => parameter.parameterId === parameterId)!.parameterDomainId;
}

function forged(kind: string, changeEndpointId: boolean) {
  const compiled = read();
  const target = deployment(compiled, kind === 'ceiling-only' ? FALLBACK_OWNER : MANUAL);
  const donor = deployment(compiled, ADAPTIVE_OWNER);
  const operation = target.operations[0]!;
  const parameter = (id: string) => operation.effectiveBehaviorBindings.find((binding) => binding.behaviorContractId === ADAPTIVE)!.parameterBindings.find((entry) => entry.parameterId === id)!;
  if (kind === 'effort') parameter('reasoning.effort').parameterDomainId = ownedDomain(ADAPTIVE_OWNER, 'reasoning.effort');
  if (kind === 'mode') parameter('reasoning.mode').parameterDomainId = ownedDomain(ADAPTIVE_OWNER, 'reasoning.mode');
  if (kind === 'native') {
    target.native = structuredClone(donor.native!);
    operation.effectiveBehaviorBindings = operation.effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId === 'behavior.chat.history.v1');
  }
  if (kind === 'default-fallback' || kind === 'named-fallback') {
    const source = deployment(compiled, FALLBACK_OWNER).operations[0]!;
    operation.effectiveBehaviorBindings.push(structuredClone(source.effectiveBehaviorBindings.find((binding) => binding.behaviorContractId === `behavior.anthropic.messages.${kind}.v1`)!));
  }
  if (kind === 'ceiling-only') operation.effectiveBehaviorBindings.find((binding) => binding.behaviorContractId === 'behavior.anthropic.messages.named-fallback.v1')!.parameterBindings[0]!.parameterDomainId = 'domain.anthropic.messages.fallback-targets.v1';
  if (changeEndpointId) target.endpointId = donor.endpointId;
  // Pull donor definitions from the installed registry, not from invented candidate data.
  const trusted = registry();
  compiled.behaviorContractDefinitions = trusted.behaviorContracts;
  compiled.parameterDomainDefinitions = trusted.parameterDomains;
  return { candidate: closed(compiled, target), target };
}

describe('upstream-owned compiled capabilities', () => {
  it('loads a closed honest declaration without opening a credential or creating a provider', () => {
    const compiled = read();
    const f = admission(closed(compiled, deployment(compiled, MANUAL)));
    assert.equal(f.load().length, 1);
    assert.deepEqual(f.calls, { factories: 0, credentials: 0, transports: 0 });
  });

  for (const kind of ['effort', 'mode', 'native', 'default-fallback', 'named-fallback', 'ceiling-only']) {
    for (const changeEndpointId of [false, true]) {
      it(`refuses the resealed ${kind} transplant ${changeEndpointId ? 'with a forged Endpoint identity' : 'at its reviewed Endpoint'}`, () => {
        const { candidate, target } = forged(kind, changeEndpointId);
        const authority = createUpstreamCapabilityAuthority(registry());
        const refused = (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /does not own/);
          assert.ok(error.message.includes(target.deploymentId));
          assert.ok(error.message.includes(`(${target.providerApiId}, ${target.upstreamModelId})`));
          assert.match(error.message, changeEndpointId ? /endpointId/ : /native|contract|domain/);
          assert.match(error.message, /; install a package that declares it$/);
          assert.doesNotMatch(error.message, /catalogue (?:rebuild|apply)|re-apply/);
          return true;
        };
        assert.throws(() => validateCompiledProviderConfiguration(candidate, authority), refused);
        const f = admission(candidate);
        assert.throws(f.load, refused);
        assert.deepEqual(f.calls, { factories: 0, credentials: 0, transports: 0 });
      });
    }
  }


  it('independently rejects each transplant at the binding seam when the injected validator is broken', () => {
    for (const kind of ['effort', 'mode', 'native', 'default-fallback', 'named-fallback', 'ceiling-only']) {
      const { candidate } = forged(kind, false);
      const f = admission(candidate, true);
      assert.throws(f.load, /does not own/, kind);
      assert.deepEqual(f.calls, { factories: 0, credentials: 0, transports: 0 });
    }
  });

  it('bounds an explicitly unscoped domain by the Endpoint declaration too', () => {
    const snapshot = registry();
    snapshot.parameterDomains.find((entry) => entry.parameterDomainId === ownedDomain(ADAPTIVE_OWNER, 'reasoning.effort'))!.bindingScope = { kind: 'unscoped' };
    const { revision: _revision, contentDigest: _contentDigest, ...body } = snapshot;
    const authoritySnapshot = sealArtifact('behavior-contract-registry-snapshot.v1', body);
    const authority = createUpstreamCapabilityAuthority(authoritySnapshot);
    const { candidate } = forged('effort', false);
    candidate.parameterDomainDefinitions = candidate.parameterDomainDefinitions.map((entry) => authoritySnapshot.parameterDomains.find((domain) => domain.parameterDomainId === entry.parameterDomainId)!);
    candidate.revisionInputs.behaviorContractRegistry = { revision: authoritySnapshot.revision, contentDigest: authoritySnapshot.contentDigest };
    assert.throws(() => validateCompiledProviderConfiguration(reseal(candidate), authority), /domain .* bound/);
    assert.throws(admission(reseal(candidate), true, authority).load, /domain .* bound/);
  });

  it('refuses a changed declaration on an unactivated Endpoint during compilation', () => {
    const input = testFallbackFixture();
    const endpoint = input.catalogue.endpoints.find((entry) => entry.upstreamModelId === MANUAL)!;
    endpoint.native = structuredClone(input.catalogue.endpoints.find((entry) => entry.upstreamModelId === ADAPTIVE_OWNER)!.native!);
    input.tenantConfiguration.deployments = []; input.tenantConfiguration.deploymentGroups = []; delete input.tenantConfiguration.modelGroups;
    const { revision: _revision, contentDigest: _contentDigest, ...body } = input.catalogue;
    const { revision: _tenantRevision, contentDigest: _tenantDigest, ...tenant } = input.tenantConfiguration;
    assert.throws(() => compileProviderConfiguration({ ...input, catalogue: sealArtifact('catalogue.v1', body), tenantConfiguration: sealArtifact('tenant-configuration.v1', tenant) }), /does not own native/);
  });

});

it('refuses a Google thinking-level transplant through validator and independent binding admission', () => {
  const compiled = read();
  const google = compiled.deployments.filter((entry) => entry.providerApiId === 'google-generate-content');
  const domains = registry().parameterDomains;
  const level = (entry: CompiledDeployment) => entry.operations[0]!.effectiveBehaviorBindings.flatMap((binding) => binding.parameterBindings)
    .find((parameter) => domains.find((domain) => domain.parameterDomainId === parameter.parameterDomainId)?.parameterId === 'reasoning.effort');
  const target = google.find((entry) => level(entry) !== undefined)!;
  const donor = google.find((entry) => level(entry)?.parameterDomainId !== level(target)!.parameterDomainId && level(entry) !== undefined)!;
  assert.ok(target && donor, 'the fixture needs two independently owned thinking-level domains');
  level(target)!.parameterDomainId = level(donor)!.parameterDomainId;
  const candidate = closed(compiled, target);
  const authority = createUpstreamCapabilityAuthority(registry());
  assert.throws(() => validateCompiledProviderConfiguration(candidate, authority), /does not own domain/);
  assert.throws(admission(candidate).load, /does not own domain/);
  assert.throws(admission(candidate, true).load, /does not own domain/);
});

it('a two-owner thinking-budget domain grants no authority to an unrelated Google upstream', () => {
  const input = testFallbackFixture();
  const budget = input.behaviorContractRegistry.parameterDomains.find((domain) => domain.parameterDomainId === 'domain.google.thinking-budget.v1')!;
  const owner = input.catalogue.endpoints.find((endpoint) => endpoint.routes.some((route) => route.behaviorBindings.some((binding) => binding.parameterBindings.some((parameter) => parameter.parameterDomainId === budget.parameterDomainId))))!;
  input.catalogue.endpoints.push({ ...structuredClone(owner), endpointId: 'fixture-google-budget-peer', upstreamModelId: 'fixture-google-budget-peer' });
  input.behaviorContractRegistry = declareFixtureUpstreams(input.catalogue, input.behaviorContractRegistry);
  const declared = input.behaviorContractRegistry.parameterDomains.find((domain) => domain.parameterDomainId === budget.parameterDomainId)!;
  assert.equal(declared.bindingScope.kind, 'upstreams');
  if (declared.bindingScope.kind === 'upstreams') assert.equal(declared.bindingScope.upstreams.length, 2);
  const { revision: _revision, contentDigest: _digest, ...catalogue } = input.catalogue;
  const compiled = compileProviderConfiguration({ ...input, catalogue: sealArtifact('catalogue.v1', catalogue) });
  const target = compiled.deployments.find((entry) => entry.providerApiId === owner.providerApiId && entry.upstreamModelId !== owner.upstreamModelId)!;
  const binding = target.operations[0]!.effectiveBehaviorBindings.find((entry) => entry.parameterBindings.some((parameter) => parameter.parameterId === 'reasoning.effort'))!;
  binding.parameterBindings.push({ parameterId: budget.parameterId, parameterDomainId: budget.parameterDomainId });
  const candidate = closed(compiled, target);
  const authority = createUpstreamCapabilityAuthority(input.behaviorContractRegistry);
  assert.throws(() => validateCompiledProviderConfiguration(candidate, authority), /does not own .*domain/);
  assert.throws(admission(candidate, false, authority).load, /does not own .*domain/);
  assert.throws(admission(candidate, true, authority).load, /does not own .*domain/);
});

it('refuses a cross-ProviderApi key borrow even when both APIs declare the same upstream model', () => {
  const compiled = read();
  const chat = compiled.deployments.find((entry) => entry.providerApiId === 'openai-chat-completions'
    && compiled.deployments.some((other) => other.providerApiId === 'openai-responses' && other.upstreamModelId === entry.upstreamModelId))!;
  assert.ok(chat, 'the fixture needs one model served on both APIs');
  chat.providerApiId = 'openai-responses';
  const candidate = closed(compiled, chat);
  assert.throws(() => validateCompiledProviderConfiguration(candidate, createUpstreamCapabilityAuthority(registry())), /does not own adapterManifestRef/);
  assert.throws(admission(candidate).load, /does not own adapterManifestRef/);
  assert.throws(admission(candidate, true).load, /does not own adapterManifestRef/);
});

it('refuses a Responses-only contract transplanted onto a Chat deployment', () => {
  const compiled = read();
  const chat = compiled.deployments.find((entry) => entry.providerApiId === 'openai-chat-completions')!;
  const response = compiled.deployments.find((entry) => entry.providerApiId === 'openai-responses')!;
  const donor = response.operations[0]!.effectiveBehaviorBindings.find((entry) => entry.behaviorContractId === 'behavior.openai.responses.reasoning-context.v1')!;
  assert.ok(donor, 'the fixture needs Responses reasoning-context authority');
  chat.operations[0]!.effectiveBehaviorBindings.push(structuredClone(donor));
  const trusted = registry();
  compiled.behaviorContractDefinitions = trusted.behaviorContracts;
  compiled.parameterDomainDefinitions = trusted.parameterDomains;
  const candidate = closed(compiled, chat);
  assert.throws(() => validateCompiledProviderConfiguration(candidate, createUpstreamCapabilityAuthority(trusted)), /does not own contract/);
  assert.throws(admission(candidate).load, /does not own contract/);
  assert.throws(admission(candidate, true).load, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(`${error.message} ${String(error.cause)}`, /does not match its installed contract|does not own contract/);
    return true;
  });
});

it('refuses a changed upstream identity until model and Endpoint ids also name its reviewed owner', () => {
  const compiled = read();
  const target = deployment(compiled, MANUAL);
  const owner = deployment(compiled, ADAPTIVE_OWNER);
  Object.assign(target, { upstreamModelId: owner.upstreamModelId, native: structuredClone(owner.native), operations: structuredClone(owner.operations), limits: structuredClone(owner.limits) });
  const inconsistent = closed(compiled, target);
  assert.throws(() => validateCompiledProviderConfiguration(inconsistent, createUpstreamCapabilityAuthority(registry())), /does not own modelId/);
  assert.throws(admission(inconsistent, true).load, /does not own modelId/);
  Object.assign(target, { modelId: owner.modelId, endpointId: owner.endpointId });
  const candidate = closed(compiled, target);
  const bindings = admission(candidate).load();
  assert.equal(bindings.length, 1);
  let credentials = 0;
  const route = createCompiledRoute(bindings[0]!, { operationId: owner.operations[0]!.operationId,
    authentication: testStaticAuthentication(() => { credentials += 1; return () => 'fixture-key'; }),
    fetchImpl: async () => { throw new Error('unexpected transport'); },
  });
  assert.equal(route.model, owner.upstreamModelId);
  assert.equal(credentials, 0);
});

it('every shipped Endpoint has its upstream declaration and the reviewed Haiku to Sonnet domain transplant is refused', () => {
  const shipped = productionCatalogue();
  const snapshot = shipped.registries.behaviorContract;
  const pairs = new Set(shipped.catalogue.endpoints.map((endpoint) => JSON.stringify([endpoint.providerApiId, endpoint.upstreamModelId])));
  assert.equal(snapshot.upstreamCapabilities.length, pairs.size);
  for (const endpoint of shipped.catalogue.endpoints) {
    const declaration = snapshot.upstreamCapabilities.find((entry) => entry.providerApiId === endpoint.providerApiId && entry.upstreamModelId === endpoint.upstreamModelId);
    assert.ok(declaration, `missing declaration for ${endpoint.endpointId}`);
    assert.equal(declaration.modelId, endpoint.modelId);
    assert.equal(declaration.endpointId, endpoint.endpointId);
    assert.deepEqual(declaration.native, endpoint.native ?? null);
    assert.deepEqual(declaration.routes, endpoint.routes);
  }
  const compiled = structuredClone(shipped.compiled);
  const target = deployment(compiled, 'claude-haiku-4-5-20251001');
  const donor = deployment(compiled, 'claude-sonnet-5');
  assert.ok(target && donor, 'this declaration regression names the reviewed real Endpoints');
  const parameter = (entry: CompiledDeployment) => entry.operations[0]!.effectiveBehaviorBindings.find((binding) => binding.behaviorContractId === ADAPTIVE)!.parameterBindings.find((binding) => binding.parameterId === 'reasoning.effort')!;
  parameter(target).parameterDomainId = parameter(donor).parameterDomainId;
  const candidate = closed(compiled, target);
  const authority = createUpstreamCapabilityAuthority(snapshot);
  assert.throws(() => validateCompiledProviderConfiguration(candidate, authority), /does not own domain/);
  assert.throws(() => compileCatalogueAdapterBindings(candidate, testCatalogueRegistries(shipped).adapters,
    { validate: (input) => validateCompiledProviderConfiguration(input, authority) }, authority), /does not own domain/);
});


for (const field of ['modelId', 'endpointId'] as const) {
  it(`refuses a resealed deployment relabelled by ${field} in both admission bodies`, () => {
    const compiled = read();
    const target = deployment(compiled, ADAPTIVE_OWNER);
    target[field] = 'fixture-forged-identity';
    const candidate = closed(compiled, target);
    const expected = new RegExp(`does not own ${field}`);
    assert.throws(() => validateCompiledProviderConfiguration(candidate, createUpstreamCapabilityAuthority(registry())), expected);
    const independent = admission(candidate, true);
    assert.throws(independent.load, expected);
    assert.deepEqual(independent.calls, { factories: 0, credentials: 0, transports: 0 });
  });
}

it('refuses a model relabel that would widen named fallback membership while retaining honest target refusal', async () => {
  const honest = read();
  const adaptive = deployment(honest, ADAPTIVE_OWNER);
  const fallback = honest.deploymentGroups.find((group) => group.clientDialectId === 'anthropic.messages'
    && singleWireOperation(group).effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.anthropic.messages.named-fallback.v1'))!;
  assert.ok(fallback);
  let credentials = 0, transports = 0;
  const engine = new CompiledGroupEngine(honest, {
    ...testCatalogueRegistries(testCatalogue()),
    validator: { validate: (candidate) => validateCompiledProviderConfiguration(candidate, createUpstreamCapabilityAuthority(registry(), { adapterRegistry: testCatalogue().registries.adapter })) },
  }, {
    authentication: testStaticAuthentication(() => { credentials += 1; return () => 'fixture-key'; }),
    continuationStore: createInMemoryContinuationLeaseStore(),
    fetchImpl: async () => { transports += 1; throw new Error('out-of-domain target reached transport'); },
  });
  const request = decodeCompiledAnthropicRequest({ model: fallback.publicModelId, max_tokens: 32, messages: [{ role: 'user', content: 'hello' }],
    fallbacks: [{ model: adaptive.upstreamModelId }] }, { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' });
  await assert.rejects(engine.respond({ tenantId: honest.tenantId, clientDialectId: fallback.clientDialectId, publicModelId: fallback.publicModelId }, request,
    { ownerKey: 'fixture', exposureScope: { kind: 'unrestricted' } }), /native fallback target is outside admitted authority or capability/);
  assert.equal(credentials, 0); assert.equal(transports, 0);

  const forged = structuredClone(honest);
  const relabelled = deployment(forged, ADAPTIVE_OWNER);
  relabelled.modelId = deployment(honest, 'fixture-anthropic-fallback-target').modelId;
  for (const group of forged.deploymentGroups) if (group.deploymentIds.includes(relabelled.deploymentId)) group.canonicalModelId = relabelled.modelId;
  const candidate = reseal(forged);
  assert.throws(() => validateCompiledProviderConfiguration(candidate, createUpstreamCapabilityAuthority(registry())), /does not own modelId/);
  const independent = admission(candidate, true);
  assert.throws(independent.load, /does not own modelId/);
  assert.deepEqual(independent.calls, { factories: 0, credentials: 0, transports: 0 });
});
