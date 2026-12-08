import assert from 'node:assert/strict';
import { test } from 'vitest';

import { createInMemoryContinuationLeaseStore } from '@tokedex/core/ir';
import { createEngine } from '@tokedex/engine';
import { assertArtifactDigest, sealArtifact } from '@tokedex/provider-configuration/artifact-digests';

import {
  getAdapterRegistrySnapshot,
  getBehaviorContractRegistrySnapshot,
  getCompiledProviderConfiguration,
  getModelGroupStrategyRegistrySnapshot,
  getModelMetadataSnapshot,
  getProjectionContractRegistrySnapshot,
  getRoutingStrategyRegistrySnapshot,
} from './compiled-runtime-authority.js';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
const ADAPTER_REGISTRY_SNAPSHOT = getAdapterRegistrySnapshot();
const BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT = getBehaviorContractRegistrySnapshot();
const PROJECTION_CONTRACT_REGISTRY_SNAPSHOT = getProjectionContractRegistrySnapshot();
const ROUTING_STRATEGY_REGISTRY_SNAPSHOT = getRoutingStrategyRegistrySnapshot();
const MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT = getModelGroupStrategyRegistrySnapshot();
const MODEL_METADATA_SNAPSHOT = getModelMetadataSnapshot();
import { createTrustedModelMetadata } from './model-metadata.js';
import { getInstalledRuntime } from './installed-runtime.js';
import { createBuildValidatedRuntimeComposition, createRuntimeComposition } from './runtime-composition.js';
import {
  getInstalledComposition,
  createTrustedDirectAdapterRegistry,
  createTrustedGatewayBehaviorRegistry,
  createTrustedGatewayModelGroupStrategyRegistry,
  createTrustedGatewayProjectionRegistry,
  createTrustedGatewayRoutingStrategyRegistry,
  getInstalledRouterPlan,
  installedRouterDefinitions,
  installedRouterStrategies,
} from './trusted-composition.js';

type Domain = Parameters<typeof sealArtifact>[0];

/** The installed snapshot with one edit, honestly resealed under its own domain. */
function reseal<Snapshot extends { revision: string; contentDigest: string }>(
  domain: Domain,
  installed: Snapshot,
  edit: (body: any) => void,
): Snapshot {
  const { revision: _revision, contentDigest: _contentDigest, ...body } = structuredClone(installed) as any;
  edit(body);
  const foreign = sealArtifact(domain, body) as unknown as Snapshot;
  assertArtifactDigest(domain, foreign as never);
  assert.notEqual(foreign.contentDigest, installed.contentDigest);
  return foreign;
}

const CASES = [
  {
    name: 'direct adapter registry',
    create: createTrustedDirectAdapterRegistry,
    installed: ADAPTER_REGISTRY_SNAPSHOT,
    foreign: () => reseal('adapter-registry-snapshot.v1', ADAPTER_REGISTRY_SNAPSHOT, (body) => { body.manifests.pop(); }),
    refusal: /not the reviewed direct registry/u,
  },
  {
    name: 'behavior registry',
    create: createTrustedGatewayBehaviorRegistry,
    installed: BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT,
    foreign: () => reseal('behavior-contract-registry-snapshot.v1', BEHAVIOR_CONTRACT_REGISTRY_SNAPSHOT, (body) => { body.behaviorContracts.pop(); }),
    refusal: /not the reviewed gateway behavior registry/u,
  },
  {
    name: 'projection registry',
    create: createTrustedGatewayProjectionRegistry,
    installed: PROJECTION_CONTRACT_REGISTRY_SNAPSHOT,
    foreign: () => reseal('projection-contract-registry-snapshot.v1', PROJECTION_CONTRACT_REGISTRY_SNAPSHOT, (body) => { body.contracts.pop(); }),
    refusal: /not the reviewed gateway projection registry/u,
  },
  {
    name: 'routing strategy registry',
    create: createTrustedGatewayRoutingStrategyRegistry,
    installed: ROUTING_STRATEGY_REGISTRY_SNAPSHOT,
    foreign: () => reseal('routing-strategy-registry-snapshot.v1', ROUTING_STRATEGY_REGISTRY_SNAPSHOT, (body) => { body.strategies[1].maximumNativeAttempts += 1; }),
    refusal: /not the reviewed gateway routing registry/u,
  },
  {
    name: 'ModelGroup strategy registry',
    create: createTrustedGatewayModelGroupStrategyRegistry,
    installed: MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT,
    foreign: () => reseal('model-group-strategy-registry-snapshot.v1', MODEL_GROUP_STRATEGY_REGISTRY_SNAPSHOT, (body) => { body.strategies.pop(); }),
    refusal: /not the reviewed gateway ModelGroup strategy registry/u,
  },
  {
    name: 'model metadata',
    create: createTrustedModelMetadata,
    installed: MODEL_METADATA_SNAPSHOT,
    // A whole, valid artifact with another price: the Endpoint's card and the schedule entry it is read from move together.
    foreign: () => reseal('model-metadata.v3', MODEL_METADATA_SNAPSHOT, (body) => {
      const endpoint = body.endpoints[0];
      endpoint.prices.input = String(Number(endpoint.prices.input) + 1);
      endpoint.schedule.at(-1).prices.input = endpoint.prices.input;
    }),
    refusal: /not the reviewed model metadata/u,
  },
] as const;

for (const { name, create, installed, foreign, refusal } of CASES) {
  test(`the trusted ${name} admits a copy of the installed snapshot and refuses an honestly resealed foreign one`, () => {
    assert.doesNotThrow(() => (create as (snapshot: unknown) => unknown)(structuredClone(installed)));
    assert.throws(() => (create as (snapshot: unknown) => unknown)(foreign()), refusal);
  });
}

test('every composition a host builds from the installed runtime answers each model\'s sealed variants', () => {
  const runtime = getInstalledRuntime();
  const models = runtime.modelMetadata!.models;
  assert.ok(models.length > 0 && models.every((model) => model.variants.every((variant) => 'effort' in variant && 'reasoning' in variant)));
  for (const [name, composition] of [
    ['ordinary', createRuntimeComposition(runtime)],
    ['build-validated', createBuildValidatedRuntimeComposition(runtime)],
    ['installed', getInstalledComposition()],
  ] as const) {
    for (const model of models) assert.deepEqual(composition.modelMetadata!.variants(model.modelId), model.variants, `${name} ${model.modelId}`);
    assert.equal(composition.modelMetadata!.variants('unknown-model'), undefined, name);
  }
});

function assertDeepFrozen(value: unknown, path: string): void {
  if (value !== null && typeof value === 'object') {
    assert.ok(Object.isFrozen(value), `${path} is not frozen`);
    for (const [key, child] of Object.entries(value)) assertDeepFrozen(child, `${path}.${key}`);
  }
}

test('the installed composition is one object per process, frozen down to every adapter, projection and routing strategy it hands out', () => {
  const composition = getInstalledComposition();
  assert.equal(getInstalledComposition(), composition);
  assertDeepFrozen(composition, 'composition');
  // What serving looks up: the implementation of each shipped Deployment and Group.
  const { deployments, deploymentGroups } = getInstalledRuntime().compiled;
  const adapters = new Set(deployments.map((deployment) => composition.adapters.get(deployment.trustedImplementationId)));
  const projections = new Set(deploymentGroups.map(({ projectionContract }) =>
    composition.projections.get(projectionContract.trustedImplementationId, projectionContract.trustedImplementationVersion)));
  const routingStrategies = new Set(deploymentGroups.map(({ routingStrategy }) =>
    composition.routingStrategies.get(routingStrategy.routingStrategyId, routingStrategy.routingStrategyVersion)));
  for (const [name, handedOut] of Object.entries({ adapters, projections, routingStrategies })) {
    assert.ok(handedOut.size > 0 && !handedOut.has(undefined), `${name}: every shipped lookup is answered`);
    for (const implementation of handedOut) assertDeepFrozen(implementation, name);
  }
  const [adapter] = adapters;
  assert.throws(() => { adapter!.createProvider = () => { throw new Error('replaced'); }; }, TypeError);
  const [projection] = projections;
  assert.throws(() => { projection!.assertProjection = () => undefined; }, TypeError);
});

test('the installed composition admits the shipped authority, its ModelGroups included, without resolving a credential', () => {
  let credentialResolutions = 0;
  assert.ok(Object.isFrozen(getInstalledComposition()));
  // Built-in routers attach from the installed router authority, not from the compiled document.
  assert.equal(COMPILED_PROVIDER_CONFIGURATION.modelGroups, undefined);
  const plan = getInstalledRouterPlan();
  const engine = createEngine({
    mode: 'compiled',
    compiled: {
      input: plan.input,
      composition: plan.createComposition(),
      ports: {
        authentication: {
          resolve: () => {
            credentialResolutions += 1;
            throw new Error('admission must not resolve a credential');
          },
          isReady: () => false,
        },
        continuationStore: createInMemoryContinuationLeaseStore(),
      },
    },
  });
  assert.equal(engine.configurationIdentity().configurationContentDigest, COMPILED_PROVIDER_CONFIGURATION.contentDigest);
  const routers = installedRouterDefinitions();
  assert.ok(routers.length > 0, 'the shipped authority serves ModelGroups for the composition to admit');
  assert.deepEqual(
    new Set(engine.modelGroups().map((inventory) => inventory.modelGroupId)),
    new Set(routers.map((router) => router.modelGroupId)),
  );
  assert.equal(credentialResolutions, 0);
});

test('every shipped per-effort router that filters then sorts ranks only members whose served variant passes its filter, in its sort order, on every dialect', () => {
  const plan = getInstalledRouterPlan();
  const metadata = plan.createComposition().modelMetadata!;
  const engine = createEngine({ mode: 'compiled', compiled: { input: plan.input, composition: plan.createComposition(), ports: {
    authentication: { resolve: () => { throw new Error('ranking must not resolve a credential'); }, isReady: () => false },
    continuationStore: createInMemoryContinuationLeaseStore(),
  } } });
  type Fact = 'intelligence' | 'cost-per-task' | 'time-per-task';
  const value = (fact: Fact, variant: NonNullable<ReturnType<typeof metadata.variants>>[number]) =>
    fact === 'intelligence' ? variant.intelligenceIndex?.value : fact === 'cost-per-task' ? (variant.costPerTask === null ? undefined : Number(variant.costPerTask.usd)) : variant.timePerTask?.seconds;
  const strategies = new Map(installedRouterStrategies().map((program) => [`${program.id}@${program.version}`, program.strategy]));
  let checked = 0;
  for (const router of installedRouterDefinitions()) {
    const pipeline = strategies.get(`${router.strategyRef.modelGroupStrategyId}@${router.strategyRef.modelGroupStrategyVersion}`)?.pipeline as readonly Record<string, unknown>[] | undefined;
    const [filter, sort] = [pipeline?.[0]?.filter, pipeline?.[1]?.sort] as [Record<Fact, Record<'<=' | '>=', number>> | undefined, readonly Record<Fact, 'asc' | 'desc'>[] | undefined];
    if (pipeline?.length !== 2 || filter === undefined || sort?.length !== 1) continue;
    const [filterFact, bound] = Object.entries(filter)[0] as [Fact, Record<'<=' | '>=', number>];
    const [operator, limit] = Object.entries(bound)[0] as ['<=' | '>=', number];
    const [sortFact, direction] = Object.entries(sort[0]!)[0] as [Fact, 'asc' | 'desc'];
    for (const inventory of engine.modelGroups().filter((entry) => entry.modelGroupId === router.modelGroupId)) {
      const ranked = (inventory.strategyExplanation?.members ?? []).flatMap((member) => member.outcome === 'ranked' ? [member] : []).sort((a, b) => a.position - b.position);
      assert.ok(ranked.length > 0, `${router.publicModelId} ${inventory.clientDialectId} ranks no member`);
      const keys = ranked.map((member) => {
        const key = member.metrics[sortFact]!;
        // The ranked key names the variant it was measured at, which must pass the filter.
        const served = (metadata.variants(member.model) ?? []).filter((variant) => value(sortFact, variant) === key);
        assert.ok(served.some((variant) => { const actual = value(filterFact, variant); return actual !== undefined && (operator === '<=' ? actual <= limit : actual >= limit); }),
          `${router.publicModelId} ${inventory.clientDialectId} ranks ${member.model} at a variant outside its filter`);
        return key;
      });
      for (let index = 1; index < keys.length; index += 1) {
        assert.ok(direction === 'asc' ? keys[index - 1]! <= keys[index]! : keys[index - 1]! >= keys[index]!, `${router.publicModelId} ${inventory.clientDialectId} is out of ${sortFact} ${direction} order`);
      }
      checked += 1;
    }
  }
  assert.ok(checked > 0, 'some shipped router filters then sorts per effort');
});
