import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { admitCompiledGroups, CompiledGroupConfiguration, compileCatalogueAdapterBindings, createEngine, createHealthTracker, type CompiledEnginePorts } from '@tokedex/engine';
import { createInMemoryContinuationLeaseStore, type ProviderContinuationLease } from '@tokedex/core/ir';
import { testStaticAuthentication } from '../../../engine/src/catalogue/compiled-authentication.fixtures.js';
import { sealArtifact} from '@tokedex/provider-configuration';
import { productionArtifact, testArtifact } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import {
  COMPILED_GATEWAY_TEST_INPUT,
  compiledGatewayTestValidator,
  createCompiledGatewayTestComposition,
  productionGatewayTestAuthority,
  testCatalogueGatewayAuthority,
} from './app.fixtures.js';

function assertDeepFrozen(value: unknown): void {
  if (value !== null && typeof value === 'object') {
    assert.equal(Object.isFrozen(value), true);
    for (const child of Object.values(value)) assertDeepFrozen(child);
  }
}

test('shared gateway authority retains the entire test catalogue and freezes input and validation output', () => {
  const validated = compiledGatewayTestValidator.validate(COMPILED_GATEWAY_TEST_INPUT);
  assert.deepEqual(validated, validateCompiledProviderConfiguration(testArtifact('compiled.v1.json')));
  assert.notEqual(validated, COMPILED_GATEWAY_TEST_INPUT);
  assertDeepFrozen(COMPILED_GATEWAY_TEST_INPUT);
  assertDeepFrozen(validated);
  const deployment = COMPILED_GATEWAY_TEST_INPUT.deployments[0];
  const group = validated.deploymentGroups[0];
  assert.ok(deployment);
  assert.ok(group);
  assert.equal(Reflect.set(deployment, 'upstreamModelId', 'changed'), false);
  assert.throws(() => group.deploymentIds.push('changed'), TypeError);
  assert.equal(compiledGatewayTestValidator.validate(validated), validated);
});

test('caller-owned gateway inputs remain uncached and tampering after validation is rejected', () => {
  const mutable = structuredClone(COMPILED_GATEWAY_TEST_INPUT);
  const first = compiledGatewayTestValidator.validate(mutable);
  const second = compiledGatewayTestValidator.validate(mutable);
  assert.notEqual(first, second);
  assert.notEqual(first, mutable);
  assert.deepEqual(first, second);
  const deployment = mutable.deployments[0];
  assert.ok(deployment);
  deployment.upstreamModelId = 'tampered-after-validation';
  assert.throws(() => compiledGatewayTestValidator.validate(mutable), /content digest/);
  const unrelatedFrozen = Object.freeze(structuredClone(COMPILED_GATEWAY_TEST_INPUT));
  assert.notEqual(
    compiledGatewayTestValidator.validate(unrelatedFrozen),
    compiledGatewayTestValidator.validate(unrelatedFrozen),
  );
});

test('custom sealed gateway authority uses real digest and semantic validation', () => {
  const { revision: _revision, contentDigest: _digest, ...body } = structuredClone(COMPILED_GATEWAY_TEST_INPUT);
  const custom = sealArtifact('compiled-provider-configuration.v1', { ...body, tenantId: 'custom-test-tenant' });
  const validated = compiledGatewayTestValidator.validate(custom);
  assert.equal(validated.tenantId, 'custom-test-tenant');
  assert.deepEqual(validated, validateCompiledProviderConfiguration(custom));
  assert.notEqual(validated, compiledGatewayTestValidator.validate(custom));
  const firstGroup = body.deploymentGroups[0];
  assert.ok(firstGroup);
  firstGroup.deploymentIds = ['missing-deployment'];
  const invalid = sealArtifact('compiled-provider-configuration.v1', body);
  assert.throws(() => compiledGatewayTestValidator.validate(invalid), /unknown deployment/);
});

test('gateway compositions have independent override wrappers and immutable shared registry values', () => {
  const first = createCompiledGatewayTestComposition();
  const second = createCompiledGatewayTestComposition();
  assert.notEqual(first, second);
  for (const registry of ['adapters', 'projections', 'routingStrategies', 'behaviors', 'modelGroupStrategies', 'validator'] as const) {
    assert.notEqual(first[registry], second[registry]);
  }
  const deployment = COMPILED_GATEWAY_TEST_INPUT.deployments[0];
  const group = COMPILED_GATEWAY_TEST_INPUT.deploymentGroups[0];
  assert.ok(deployment);
  assert.ok(group);
  const adapter = second.adapters.get(deployment.trustedImplementationId);
  const projection = second.projections.get(group.projectionContract.trustedImplementationId, group.projectionContract.trustedImplementationVersion);
  const routing = second.routingStrategies.get(group.routingStrategy.routingStrategyId, group.routingStrategy.routingStrategyVersion);
  assert.ok(adapter);
  assert.ok(projection);
  assert.ok(routing);
  assertDeepFrozen(adapter);
  assertDeepFrozen(projection);
  assertDeepFrozen(routing);
  assert.equal(Reflect.set(first, 'projections', { ...first.projections, get: () => undefined }), true);
  first.adapters.get = () => undefined;
  assert.equal(first.projections.get(group.projectionContract.trustedImplementationId, group.projectionContract.trustedImplementationVersion), undefined);
  assert.equal(second.projections.get(group.projectionContract.trustedImplementationId, group.projectionContract.trustedImplementationVersion), projection);
  assert.equal(second.adapters.get(deployment.trustedImplementationId), adapter);
  assert.equal(createCompiledGatewayTestComposition().adapters.get(deployment.trustedImplementationId), adapter);
});

test('cached gateway validation still requires real trusted adapter admission', () => {
  const composition = createCompiledGatewayTestComposition();
  const admitted = compileCatalogueAdapterBindings(
    COMPILED_GATEWAY_TEST_INPUT, composition.adapters, composition.validator, composition.behaviors,
  );
  assert.equal(admitted.length, COMPILED_GATEWAY_TEST_INPUT.deployments.length);
  assert.throws(() => compileCatalogueAdapterBindings(
    COMPILED_GATEWAY_TEST_INPUT,
    { ...composition.adapters, adapterRegistryContentDigest: `sha256:${'0'.repeat(64)}` },
    composition.validator, composition.behaviors,
  ), /adapter-registry digest/);
});

function freshPorts(ready = true): CompiledEnginePorts {
  return {
    authentication: testStaticAuthentication(undefined, () => ready),
    continuationStore: createInMemoryContinuationLeaseStore(),
  };
}

function fixtureEngine(composition = createCompiledGatewayTestComposition(), ports = freshPorts(), input: unknown = COMPILED_GATEWAY_TEST_INPUT) {
  return createEngine({ mode: 'compiled', compiled: { input, composition, ports } });
}

test('shared admission reuses immutable Group handles while credential readiness remains local to each runtime', () => {
  const first = fixtureEngine(undefined, freshPorts(false));
  const second = fixtureEngine(undefined, freshPorts(true));
  const group = COMPILED_GATEWAY_TEST_INPUT.deploymentGroups.find((entry) => entry.enabled && entry.addressable !== false)!;
  const address = { tenantId: COMPILED_GATEWAY_TEST_INPUT.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId };
  assert.equal(first.resolve(address), second.resolve(address), 'both runtimes use the same fully admitted immutable plan');
  assert.equal(first.all().find((entry) => entry.groupId === group.groupId)?.available, false);
  assert.equal(second.all().find((entry) => entry.groupId === group.groupId)?.available, true);
  first.replace(COMPILED_GATEWAY_TEST_INPUT);
  assert.equal(first.resolve(address), second.resolve(address));
  assert.equal(first.all().find((entry) => entry.groupId === group.groupId)?.available, false);
  const inventory = second.modelGroups();
  assert.ok(inventory.length > 0);
  assertDeepFrozen(first.modelGroups()[0]);
  assert.deepEqual(second.modelGroups(), inventory, 'shared planning facts stay immutable across runtimes');
});

test('runtimes sharing admitted Groups dispatch through their own fetch and credential ports', async () => {
  // One provider whose native operation speaks Chat Completions, so the stub's reply shape fits every member.
  const members = (ids: readonly string[]) => ids.map((id) => COMPILED_GATEWAY_TEST_INPUT.deployments.find((deployment) => deployment.deploymentId === id)!);
  const group = COMPILED_GATEWAY_TEST_INPUT.deploymentGroups.find((entry) => entry.clientDialectId === 'openai.chat-completions'
    && new Set(members(entry.deploymentIds).map((deployment) => deployment.providerId)).size === 1
    && members(entry.deploymentIds).every((deployment) => deployment.operations.every((operation) => operation.providerDialectId === 'openai.chat-completions')))!;
  assert.ok(group);
  const address = { tenantId: COMPILED_GATEWAY_TEST_INPUT.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId };
  const calls: string[] = [];
  const engine = (label: string) => fixtureEngine(undefined, {
    ...freshPorts(), authentication: testStaticAuthentication(() => () => `${label}-fixture-key`),
    fetchImpl: async (_input, init) => {
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${label}-fixture-key`);
      calls.push(label);
      const body = JSON.parse(String(init?.body)) as { model: string };
      return Response.json({ id: label, object: 'chat.completion', created: 1, model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: label }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    },
  });
  const first = engine('first');
  const second = engine('second');
  assert.equal(first.resolve(address), second.resolve(address));
  const context = { ownerKey: 'same-owner', exposureScope: { kind: 'unrestricted' as const } };
  const [one, two] = await Promise.all([
    first.respond(address, { model: group.publicModelId, input: 'hello' }, context),
    second.respond(address, { model: group.publicModelId, input: 'hello' }, context),
  ]);
  assert.match(JSON.stringify(one), /first/);
  assert.match(JSON.stringify(two), /second/);
  assert.deepEqual(calls.sort(), ['first', 'second']);
});

test('shared admission keeps health and issued continuation leases local to each runtime', async () => {
  const group = COMPILED_GATEWAY_TEST_INPUT.deploymentGroups.find((entry) => entry.clientDialectId === 'anthropic.messages'
    && entry.publicModelId === 'fixture/fixture-anthropic-adaptive')!;
  assert.ok(group);
  const address = { tenantId: COMPILED_GATEWAY_TEST_INPUT.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId };
  const firstStore = createInMemoryContinuationLeaseStore();
  const secondStore = createInMemoryContinuationLeaseStore();
  const firstHealth = createHealthTracker();
  const secondHealth = createHealthTracker();
  const leases: ProviderContinuationLease[] = [];
  const calls = [0, 0];
  const engine = (index: number, continuationStore: CompiledEnginePorts['continuationStore'], health: CompiledEnginePorts['health']) => fixtureEngine(undefined, {
    ...freshPorts(), continuationStore, ...(health === undefined ? {} : { health }),
    fetchImpl: async (_input, init) => {
      calls[index] = (calls[index] ?? 0) + 1;
      const body = JSON.parse(String(init?.body)) as { model: string };
      return Response.json({ id: 'msg-fixture-plan-pause', type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'text', text: 'fixture response' }], stop_reason: calls[index] === 1 ? 'pause_turn' : 'end_turn', stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    },
  });
  const first = engine(0, { ...firstStore, async put(lease) { leases.push(structuredClone(lease)); await firstStore.put(lease); } }, firstHealth);
  const second = engine(1, secondStore, secondHealth);
  assert.equal(first.resolve(address), second.resolve(address));
  const context = { ownerKey: 'same-owner', exposureScope: { kind: 'unrestricted' as const } };
  try {
    await first.respond(address, { model: group.publicModelId, input: 'hello' }, context);
    const lease = leases.find((entry) => entry.reason === 'provider_pause');
    assert.ok(lease);
    const reference = lease.keys.find((key) => key.type === 'provider_handle');
    assert.ok(reference);
    const followup = { ...context, lookupReferences: [{ key: reference, path: '$.previous' }] };
    await assert.rejects(() => second.respond(address, { model: group.publicModelId, input: 'continue' }, followup), /continuation lease|No continuation lease/);
    assert.equal(calls[1], 0, 'another runtime cannot borrow the issued lease or reach its provider');
    await first.respond(address, { model: group.publicModelId, input: 'continue' }, followup);
    assert.equal(calls[0], 2);
  } finally {
    firstHealth.close();
    secondHealth.close();
  }
});

test('registration mutation or replacement cannot reuse shared admission, even with the same method function', () => {
  const composition = createCompiledGatewayTestComposition();
  const baseline = fixtureEngine();
  const group = COMPILED_GATEWAY_TEST_INPUT.deploymentGroups.find((entry) => entry.enabled && entry.addressable !== false)!;
  const address = { tenantId: COMPILED_GATEWAY_TEST_INPUT.tenantId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId };
  const adapters = { ...composition.adapters };
  const rebuilt = fixtureEngine({ ...composition, adapters });
  assert.notEqual(rebuilt.resolve(address), baseline.resolve(address), 'a new registry receiver requires real admission');
  adapters.get = () => undefined;
  assert.throws(() => fixtureEngine({ ...composition, adapters }), /compiled deployment bindings are not admitted/);

  composition.validator.validate = () => { throw new Error('replacement admission validator'); };
  assert.throws(() => fixtureEngine(composition), (error: unknown) => {
    assert.ok(error instanceof Error && error.cause instanceof Error);
    assert.match(error.cause.message, /replacement admission validator/);
    return true;
  });
});

test('changed input or missing ModelGroup authority takes full admission instead of the shared plan', () => {
  const composition = createCompiledGatewayTestComposition();
  const mutable = structuredClone(COMPILED_GATEWAY_TEST_INPUT);
  mutable.deployments[0]!.upstreamModelId = 'tampered-after-plan';
  assert.throws(() => fixtureEngine(composition, freshPorts(), mutable), /compiled provider configuration is invalid/);
  const { modelGroupStrategies: _modelGroupStrategies, ...incomplete } = composition;
  assert.throws(() => fixtureEngine(incomplete), /compiled ModelGroup strategy registry digest/);
  const plan = composition.admittedPlan;
  assert.ok(plan);
  assert.throws(() => CompiledGroupConfiguration.fromAdmittedPlan({ ...plan }, freshPorts()), /not built by this engine/);
});

test('reusable admission refuses mutable registration receivers', () => {
  const composition = createCompiledGatewayTestComposition();
  assert.throws(() => admitCompiledGroups(COMPILED_GATEWAY_TEST_INPUT, composition), /requires an immutable adapters registry/);
});

test('a test catalogue gateway authority serves the shared input through the caller bindings', () => {
  const bindings = Object.freeze([]);
  const authority = testCatalogueGatewayAuthority(bindings);
  assert.equal(authority.input, COMPILED_GATEWAY_TEST_INPUT);
  assert.equal(authority.tenantId, COMPILED_GATEWAY_TEST_INPUT.tenantId);
  assert.equal(authority.bindings, bindings);
  assert.notEqual(authority.composition, testCatalogueGatewayAuthority(bindings).composition);
});

test('the named production gateway authority is the shipped catalogue, built once', () => {
  const production = productionGatewayTestAuthority();
  assert.equal(productionGatewayTestAuthority(), production);
  assert.deepEqual(production.validator.validate(production.input), validateCompiledProviderConfiguration(productionArtifact('compiled.v1.json')));
  assertDeepFrozen(production.input);
  assert.notEqual(production.input.contentDigest, COMPILED_GATEWAY_TEST_INPUT.contentDigest);
});
