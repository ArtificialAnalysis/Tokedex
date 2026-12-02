import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'vitest';
import { promisify } from 'node:util';

import * as constants from './compiled-runtime-authority.js';
import { COMPILED_GATEWAY_AUTHORING } from './compiled-authoring.js';
import { getInstalledAuthoring } from './installed-authoring.js';
import { getInstalledModelGroupStrategies, getInstalledRuntime } from './installed-runtime.js';

const execFileAsync = promisify(execFile);
const runtimeUrl = new URL('../generated/runtime.v1.json', import.meta.url).href;
const installedUrl = new URL('../dist/installed-runtime.js', import.meta.url).href;
const factoriesUrl = new URL('../dist/trusted-composition.js', import.meta.url).href;
const constantsUrl = new URL('../dist/compiled-runtime-authority.js', import.meta.url).href;
const digestsUrl = new URL('../../provider-configuration/dist/artifact-digests.js', import.meta.url).href;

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
