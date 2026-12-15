import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'vitest';
import { promisify } from 'node:util';

import * as constants from './compiled-runtime-authority.js';
import { COMPILED_GATEWAY_AUTHORING } from './compiled-authoring.js';
import { getInstalledAuthoring } from './installed-authoring.js';
import { getInstalledModelGroupStrategies, getInstalledRuntime } from './installed-runtime.js';
import { installedAsBuilt } from './build-validated.fixtures.js';

const execFileAsync = promisify(execFile);
const runtimeUrl = new URL('../generated/runtime.v1.json', import.meta.url).href;
const installedUrl = new URL('../dist/installed-runtime.js', import.meta.url).href;
const factoriesUrl = new URL('../dist/trusted-composition.js', import.meta.url).href;
const constantsUrl = new URL('../dist/compiled-runtime-authority.js', import.meta.url).href;
const digestsUrl = new URL('../../provider-configuration/dist/artifact-digests.js', import.meta.url).href;
const proofsUrl = new URL('../../provider-configuration/dist/proof-cache.js', import.meta.url).href;
const authoringUrl = new URL('../dist/installed-authoring.js', import.meta.url).href;
const recordModuleUrl = new URL('../dist/build-validated-authority.js', import.meta.url).href;
const engineUrl = new URL('../../engine/dist/index.js', import.meta.url).href;
const coreIrUrl = new URL('../../core/dist/ir/index.js', import.meta.url).href;

async function withChangedRuntime(change: string, assertions: string): Promise<void> {
  await execFileAsync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    import { sealArtifact } from ${JSON.stringify(digestsUrl)};
    let runtimeBytes;
    registerHooks({ load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== ${JSON.stringify(runtimeUrl)}) return loaded;
      const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source);
      runtimeBytes = JSON.parse(source);
      ${change}
      return { ...loaded, source: JSON.stringify(runtimeBytes) };
    } });
    const installed = await import(${JSON.stringify(installedUrl)});
    ${assertions}
  `], { timeout: 30_000 });
}

test('lazy accessors and eager facades share the same immutable installed snapshots', () => {
  const strategies = getInstalledModelGroupStrategies();
  const runtime = getInstalledRuntime();
  assert.equal(getInstalledRuntime(), runtime);
  assert.equal(strategies, runtime.registries.modelGroupStrategy);
  assert.equal(runtime.compiled, constants.getCompiledProviderConfiguration());
  assert.equal(runtime.modelMetadata, constants.getModelMetadataSnapshot());
  assert.equal(getInstalledAuthoring(), COMPILED_GATEWAY_AUTHORING);
  assert.equal(COMPILED_GATEWAY_AUTHORING.modelMetadata, runtime.modelMetadata);
  assert.equal(COMPILED_GATEWAY_AUTHORING.adapterRegistry, runtime.registries.adapter);
  const assertFrozen = (value: unknown): void => {
    if (value !== null && typeof value === 'object') {
      assert.ok(Object.isFrozen(value));
      for (const child of Object.values(value)) assertFrozen(child);
    }
  };
  assertFrozen(runtime);
  assertFrozen(COMPILED_GATEWAY_AUTHORING);
});

test('strategy facts import without serving admission, while every production factory and lazy accessor validates the complete runtime', async () => {
  await withChangedRuntime("runtimeBytes.compiled.contentDigest = 'sha256:' + '0'.repeat(64);", `
    const strategies = installed.getInstalledModelGroupStrategies();
    assert.ok(strategies.strategies.length > 0);
    assert.ok(Object.isFrozen(strategies));
    const factories = await import(${JSON.stringify(factoriesUrl)});
    const invalid = /content digest does not match/;
    assert.throws(() => installed.getInstalledRuntime(), invalid);
    assert.throws(() => factories.createTrustedDirectAdapterRegistry(runtimeBytes.registries.adapter), invalid);
    assert.throws(() => factories.createTrustedGatewayBehaviorRegistry(runtimeBytes.registries.behaviorContract), invalid);
    assert.throws(() => factories.createTrustedGatewayProjectionRegistry(runtimeBytes.registries.projectionContract), invalid);
    assert.throws(() => factories.createTrustedGatewayRoutingStrategyRegistry(runtimeBytes.registries.routingStrategy), invalid);
    assert.throws(() => factories.createTrustedGatewayModelGroupStrategyRegistry(runtimeBytes.registries.modelGroupStrategy), invalid);
    assert.throws(() => factories.createTrustedModelMetadata(runtimeBytes.modelMetadata), invalid);
    assert.throws(() => factories.validateCompiledAuthority(runtimeBytes.compiled), invalid);
    const accessors = await import(${JSON.stringify(constantsUrl)});
    assert.throws(() => accessors.getCompiledProviderConfiguration(), invalid);
    assert.throws(() => accessors.getModelMetadataSnapshot(), invalid);
  `);
});

/** Runs `assertions` in a child that loads the installed authority as `record`'s build left it, after `change`. */
async function withBuildRecord(record: 'built' | 'placeholder', assertions: string, change = ''): Promise<void> {
  await execFileAsync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { provenInFull as proofs } from ${JSON.stringify(proofsUrl)};
    ${await installedAsBuilt(record, change)}
    const installed = await import(${JSON.stringify(installedUrl)});
    const factories = await import(${JSON.stringify(factoriesUrl)});
    const authoring = await import(${JSON.stringify(authoringUrl)});
    ${assertions}
  `], { timeout: 60_000 });
}

test('a Node process takes the package build\'s proof of the installed compiled document and of its Group admission, and repeats neither', async () => {
  await withBuildRecord('built', `
    const runtime = installed.getInstalledRuntime();
    assert.equal(runtime.compiled.contentDigest, built.compiledContentDigest);
    assert.equal(factories.validateCompiledAuthority(runtime.compiled), runtime.compiled);
    const plan = factories.getInstalledRouterPlan();
    assert.equal(plan.input, runtime.compiled, 'the plan is restored over the loaded document, not admitted from a copy');
    assert.equal(authoring.isInstalledAuthoringBuildValidated(), true);
    assert.equal(proofs(), 0, 'the first read, the validator and admission ran no complete validation');
  `);
});

test('a Node process whose build left no proof proves the installed compiled document in full once, on the first read of the installed runtime', async () => {
  await withBuildRecord('placeholder', `
    const runtime = installed.getInstalledRuntime();
    assert.equal(proofs(), 1, 'the first read runs the complete compiled validation');
    assert.equal(installed.getInstalledRuntime(), runtime);
    assert.equal(factories.validateCompiledAuthority(runtime.compiled), runtime.compiled);
    const plan = factories.getInstalledRouterPlan();
    assert.notEqual(plan.input, runtime.compiled, 'the plan is admitted here');
    assert.equal(authoring.isInstalledAuthoringBuildValidated(), false);
    assert.equal(proofs(), 1, 'later reads, the validator and admission take the proof made at load');
  `);
});

test('the plan restored from the build\'s Group index serves what admitting the installed document serves', async () => {
  await withBuildRecord('built', `
    const { admitCompiledGroups, CompiledGroupEngine } = await import(${JSON.stringify(engineUrl)});
    const { createInMemoryContinuationLeaseStore } = await import(${JSON.stringify(coreIrUrl)});
    const runtime = installed.getInstalledRuntime();
    const restored = factories.getInstalledRouterPlan();
    const admitted = factories.attachInstalledRouters(admitCompiledGroups(runtime.compiled, factories.getInstalledComposition()));
    const engine = (plan) => new CompiledGroupEngine(plan.input, plan.createComposition(), {
      authentication: { resolve: () => { throw new Error('no credential is resolved'); }, isReady: () => true },
      continuationStore: createInMemoryContinuationLeaseStore(),
    });
    const [fromIndex, fromAdmission] = [engine(restored), engine(admitted)];
    assert.ok(fromAdmission.listed().length > 0);
    assert.deepEqual(fromIndex.all(), fromAdmission.all());
    assert.deepEqual(fromIndex.modelGroups(), fromAdmission.modelGroups());
    assert.deepEqual(fromIndex.listed(), fromAdmission.listed());
    assert.deepEqual(restored.installedRouters, admitted.installedRouters);
    for (const group of fromAdmission.listed()) {
      const address = { tenantId: group.tenantId, publicModelId: group.group.publicModelId, clientDialectId: group.group.clientDialectId };
      const request = { model: address.publicModelId, input: 'hello' };
      assert.deepEqual(fromIndex.admittingDeploymentIds(address, request), fromAdmission.admittingDeploymentIds(address, request));
    }
  `);
});

test('the build\'s Group admission is restored only under the installed registries and a validator that approves the installed document', async () => {
  await withBuildRecord('built', `
    const runtime = installed.getInstalledRuntime();
    const composition = factories.getInstalledComposition();
    assert.equal(factories.restoreInstalledGroupPlan(composition)?.input, runtime.compiled);
    const host = (change) => Object.freeze({ ...composition, ...change });
    assert.throws(() => factories.restoreInstalledGroupPlan(host({ validator: Object.freeze({ validate() { throw new Error('host policy refuses'); } }) })), /host policy refuses/);
    assert.equal(factories.restoreInstalledGroupPlan(host({ validator: Object.freeze({ validate: (input) => structuredClone(input) }) })), undefined);
    assert.equal(factories.restoreInstalledGroupPlan(host({ behaviors: factories.createTrustedGatewayBehaviorRegistry(runtime.registries.behaviorContract) })), undefined);
    assert.equal(factories.restoreInstalledGroupPlan(host({ adapters: factories.createTrustedDirectAdapterRegistry(runtime.registries.adapter) })), undefined);
    assert.equal(factories.restoreInstalledGroupPlan(host({ projections: factories.createTrustedGatewayProjectionRegistry(runtime.registries.projectionContract) })), undefined);
    assert.equal(factories.restoreInstalledGroupPlan(host({ routingStrategies: factories.createTrustedGatewayRoutingStrategyRegistry(runtime.registries.routingStrategy) })), undefined);
    assert.equal(factories.restoreInstalledGroupPlan(host({ modelGroupStrategies: factories.createTrustedGatewayModelGroupStrategyRegistry(runtime.registries.modelGroupStrategy) })), undefined);
    assert.equal(factories.restoreInstalledGroupPlan(host({ validator: { validate: (input) => input } })), undefined, 'a mutable validator, which ordinary admission refuses');
    assert.equal(factories.restoreInstalledGroupPlan(host({ modelMetadata: Object.freeze({ ...composition.modelMetadata }) })), undefined, 'metadata the package did not build, though it names the installed digest');
    assert.equal(factories.restoreInstalledGroupPlan(host({ modelMetadata: factories.frozenModelMetadata(composition.modelMetadata) }))?.input, runtime.compiled);
    // Each registration is read once, and the restore runs on what was read.
    const reads = {};
    const shifting = Object.freeze(Object.defineProperties({}, Object.fromEntries(Object.keys(composition).map((key) => [key, { enumerable: true,
      get() { reads[key] = (reads[key] ?? 0) + 1; return reads[key] === 1 ? composition[key] : factories.createTrustedGatewayBehaviorRegistry(runtime.registries.behaviorContract); } }]))));
    assert.equal(factories.restoreInstalledGroupPlan(shifting)?.input, runtime.compiled);
    assert.deepEqual(Object.values(reads), Object.keys(composition).map(() => 1));
  `);
});

test('a bundled runtime that differs from the bytes the build proved is refused on a stale seal, and proved in full when honestly resealed', async () => {
  const listed = 'runtimeBytes.compiled.deploymentGroups[0].discovery.listed';
  // Edited with the seal left stale: the seal check, which every read runs, refuses it.
  await withBuildRecord('built', `
    assert.throws(() => installed.getInstalledRuntime(), /compiled-provider-configuration\\.v1 content digest does not match/);
    assert.throws(() => factories.getInstalledRouterPlan(), /content digest does not match/);
    assert.equal(proofs(), 0, 'no proof is attempted on a document whose seal is stale');
  `, `${listed} = !${listed};`);
  // Edited and resealed: the record names other bytes, so this document gets the complete validation, which refuses it.
  await withBuildRecord('built', `
    assert.throws(() => installed.getInstalledRuntime(), /inconsistent canonical model identity/);
    assert.equal(proofs(), 1);
  `, `reseal((compiled) => { compiled.deploymentGroups[0].canonicalModelId = 'fixture-forged-model'; });`);
  // A resealed edit that is valid on its own is read as it is from a build with no proof: proved here, with nothing
  // restored. The installed routers, which name the document they were resolved for, then refuse to serve beside it.
  await withBuildRecord('built', `
    const runtime = installed.getInstalledRuntime();
    assert.notEqual(runtime.compiled.contentDigest, built.compiledContentDigest);
    assert.equal(proofs(), 1, 'the first read runs the complete compiled validation');
    assert.equal(authoring.isInstalledAuthoringBuildValidated(), false, 'so a host compiles the authoring, which no longer reproduces this document');
    assert.throws(() => factories.getInstalledRouterPlan(), /Installed routers do not match admitted authority/);
  `, `reseal((compiled) => { compiled.deploymentGroups[0].discovery.listed = !compiled.deploymentGroups[0].discovery.listed; });`);
});

test('a build-validated record that is corrupt or names other model metadata proves nothing', async () => {
  await withBuildRecord('built', `
    assert.throws(() => installed.getInstalledRuntime(), /build-validated authority content digest does not match its content/);
  `, `recordBytes.groups.groups.pop();`);
  await withBuildRecord('built', `
    assert.throws(() => installed.getInstalledRuntime(), /not a build-validated-authority\\.v1 record/);
  `, `recordBytes = { schemaVersion: 'worker-catalogue.v1' };`);
  // The compiled document's validation does not read the metadata, so it stands; the proofs that do are not taken.
  await withBuildRecord('built', `
    installed.getInstalledRuntime();
    assert.equal(proofs(), 0);
    assert.equal(authoring.isInstalledAuthoringBuildValidated(), false);
    assert.notEqual(factories.getInstalledRouterPlan().input, installed.getInstalledRuntime().compiled, 'the plan is admitted here');
  `, `
    const { sealBuildValidatedAuthority } = await import(${JSON.stringify(recordModuleUrl)});
    const { schemaVersion, contentDigest, ...body } = recordBytes;
    recordBytes = sealBuildValidatedAuthority({ ...body, modelMetadataContentDigest: 'sha256:' + '0'.repeat(64) });
  `);
});

test('a compiled authority a caller supplies is proved in full, whatever the build proved of the installed one', async () => {
  await withBuildRecord('built', `
    const runtime = installed.getInstalledRuntime();
    assert.equal(proofs(), 0);
    const supplied = structuredClone(runtime.compiled);
    assert.deepEqual(factories.validateCompiledAuthority(supplied), runtime.compiled);
    assert.equal(proofs(), 1, 'a copy of the installed document is a supplied document');
    supplied.deploymentGroups[0].canonicalModelId = 'fixture-forged-model';
    assert.throws(() => factories.validateCompiledAuthority(supplied), /content digest does not match/);
  `);
});

test('runtime authority import never loads the catalogue; the first accessor does', async () => {
  await execFileAsync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    let reads = 0;
    registerHooks({ load(url, context, nextLoad) {
      if (url === ${JSON.stringify(installedUrl)}) return {
        format: 'module', shortCircuit: true,
        source: 'export function getInstalledRuntime() { globalThis.catalogueReads++; throw new Error("catalogue read"); }',
      };
      return nextLoad(url, context);
    } });
    globalThis.catalogueReads = reads;
    const accessors = await import(${JSON.stringify(constantsUrl)});
    assert.equal(globalThis.catalogueReads, 0, 'import must not admit catalogue authority');
    assert.throws(() => accessors.getCompiledProviderConfiguration(), /catalogue read/);
    assert.equal(globalThis.catalogueReads, 1);
  `], { timeout: 30_000 });
});

test('the narrow strategy read checks its schema, canonical digest, and compiled sibling link', async () => {
  // The installed compiled document carries no inline ModelGroups, yet must still name this registry.
  await withChangedRuntime('delete runtimeBytes.compiled.revisionInputs.modelGroupStrategyRegistryDigest;', `
    assert.throws(() => installed.getInstalledModelGroupStrategies(), /does not match its sibling section/);
  `);
  await withChangedRuntime('runtimeBytes.registries.modelGroupStrategy.strategies = null;', `
    assert.throws(() => installed.getInstalledModelGroupStrategies(), { name: 'ZodError' });
  `);
  await withChangedRuntime("runtimeBytes.registries.modelGroupStrategy.revisionInputs.authorityRevision = 'fixture-stale-strategies';", `
    assert.throws(() => installed.getInstalledModelGroupStrategies(), /revision does not match/);
  `);
  await withChangedRuntime(`
    const { revision, contentDigest, ...body } = runtimeBytes.registries.modelGroupStrategy;
    runtimeBytes.registries.modelGroupStrategy = sealArtifact('model-group-strategy-registry-snapshot.v1', {
      ...body, revisionInputs: { authorityRevision: 'fixture-resealed-strategies' },
    });
  `, `assert.throws(() => installed.getInstalledModelGroupStrategies(), /does not match its sibling section/);`);
});
