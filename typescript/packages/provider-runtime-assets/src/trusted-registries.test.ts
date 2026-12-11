import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'vitest';
import { fileURLToPath } from 'node:url';

import { productionCatalogue, testCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import {
  createTrustedDirectAdapterRegistry,
  createTrustedGatewayBehaviorRegistry,
  createTrustedGatewayModelGroupStrategyRegistry,
  createTrustedGatewayProjectionRegistry,
  createTrustedGatewayRoutingStrategyRegistry,
} from './trusted-composition.js';
import { testCatalogueRegistries } from './trusted-registries.fixtures.js';
import { buildRoutingStrategyRegistry } from './trusted-registries.js';
import { sealArtifact } from '@tokedex/provider-configuration';

const catalogue = testCatalogue();
const TYPESCRIPT = fileURLToPath(new URL('../../../', import.meta.url));

test('installed Chat projections admit only their exact reviewed identity and contract', () => {
  const production = productionCatalogue();
  const registry = createTrustedGatewayProjectionRegistry(production.registries.projectionContract);
  const contracts = ['gateway.openai-chat.v5', 'gateway.openai-chat.strict.v5', 'gateway.openai-chat.custom.v5']
    .map((id) => production.registries.projectionContract.contracts.find((contract) => contract.projectionContractId === id)!);
  // A registered projection need not serve a shipped Group, so each is checked on a shipped Chat Group projected through it.
  const chat = production.compiled.deploymentGroups.find((group) => group.clientDialectId === 'openai.chat-completions');
  assert.ok(chat);
  for (const projection of contracts) {
    const implementation = registry.get(projection.trustedImplementationId, projection.trustedImplementationVersion);
    assert.ok(implementation);
    const group = { ...chat, projectionContract: projection };
    assert.doesNotThrow(() => implementation.assertProjection({ tenantId: 'production', group, projection }));
    for (const other of contracts.filter((other) => other !== projection)) {
      assert.throws(() => implementation.assertProjection({ tenantId: 'production', group, projection: other }), /outside this trusted gateway projection registration/u);
    }
    assert.throws(() => implementation.assertProjection({ tenantId: 'production', group, projection: { ...projection, behaviorCeiling: [] } }), /outside this trusted gateway projection registration/u);
  }
  assert.equal(registry.get('projection.gateway.openai-chat.unreviewed.v4', '4.0.0'), undefined);
});

test('the test catalogue registries build without the installed pin and resolve the catalogue\'s own fixture domains', () => {
  const registries = testCatalogueRegistries(catalogue);
  const fixtureDomain = catalogue.registries.behaviorContract.parameterDomains
    .find((domain) => domain.parameterDomainId.includes('.fixture-'));
  assert.ok(fixtureDomain);
  assert.deepEqual(registries.behaviors.getParameterDomain(fixtureDomain.parameterDomainId), fixtureDomain);
  assert.equal(registries.behaviors.behaviorRegistryContentDigest, catalogue.registries.behaviorContract.contentDigest);
});

// Every registry seals the catalogue's authority revision, and the adapter and
// projection ceilings name the catalogue's own adaptive thinking domains, so
// the installed pins refuse every registry a test catalogue carries.
test('the installed pins refuse each of the test catalogue\'s registries, which is why tests build them pin-free', () => {
  const { registries } = catalogue;
  assert.throws(() => createTrustedDirectAdapterRegistry(registries.adapter), /not the reviewed direct registry/u);
  assert.throws(() => createTrustedGatewayProjectionRegistry(registries.projectionContract), /not the reviewed gateway projection registry/u);
  assert.throws(() => createTrustedGatewayRoutingStrategyRegistry(registries.routingStrategy), /not the reviewed gateway routing registry/u);
  assert.throws(() => createTrustedGatewayModelGroupStrategyRegistry(registries.modelGroupStrategy!), /not the reviewed gateway ModelGroup strategy registry/u);
  assert.throws(() => createTrustedGatewayBehaviorRegistry(registries.behaviorContract), /not the reviewed gateway behavior registry/u);
});

// The engine implements the ordered strategy whose follow-up turns retry in
// place; an earlier version of it is not trusted, even when a registry seals it.
test('only routing.ordered.v1@2.0.0 is a trusted ordered strategy', () => {
  const { revision: _revision, contentDigest: _digest, ...body } = catalogue.registries.routingStrategy;
  const ordered = body.strategies.find((strategy) => strategy.routingStrategyId === 'routing.ordered.v1')!;
  assert.equal(ordered.routingStrategyVersion, '2.0.0');
  assert.ok(ordered.followUpRetry !== undefined);
  const { followUpRetry: _retry, ...earlier } = { ...ordered, routingStrategyVersion: '1.0.0', maximumNativeAttempts: 2 };
  const registry = buildRoutingStrategyRegistry(sealArtifact('routing-strategy-registry-snapshot.v1', { ...body, strategies: [...body.strategies, earlier] }), () => undefined);
  assert.deepEqual(registry.get('routing.ordered.v1', '2.0.0'), ordered);
  assert.equal(registry.get('routing.ordered.v1', '1.0.0'), undefined);
});

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    // Concurrent release checks extract generated bundles beside the package.
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.release-scan-')) return [];
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(?:ts|mts|js|mjs)$/u.test(entry.name) ? [path] : [];
  });
}

test('runtime source scanning excludes temporary release bundles while retaining authored files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'trusted-registry-source-'));
  try {
    for (const folder of ['src', '.release-scan-fixture', 'dist', 'node_modules']) {
      mkdirSync(join(directory, folder));
      writeFileSync(join(directory, folder, 'composition.js'), 'export {};');
    }
    assert.deepEqual(sourceFiles(directory), [join(directory, 'src/composition.js')]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('runtime source reaches trusted registries only through explicit pinned or build-validated composition roots', () => {
  const runtime = ['packages', 'apps']
    .filter((root) => root !== 'apps' || existsSync(join(TYPESCRIPT, root)))
    .flatMap((root) => sourceFiles(join(TYPESCRIPT, root)))
    .filter((path) => !/\.(?:test|fixtures)\.[mc]?[tj]s$/u.test(path) && !/\/(?:test|integration)\//u.test(path));
  const importers = runtime
    .filter((path) => /trusted-registries(?:\.fixtures)?(?:\.js)?['"]/u.test(readFileSync(path, 'utf8')))
    .map((path) => relative(TYPESCRIPT, path));
  assert.deepEqual(importers, ['packages/provider-runtime-assets/src/runtime-composition.ts', 'packages/provider-runtime-assets/src/trusted-composition.ts']);
  const workerCompositionImporters = runtime
    .filter((path) => /runtime-composition(?:\.js)?['"]/u.test(readFileSync(path, 'utf8')))
    .map((path) => relative(TYPESCRIPT, path));
  assert.deepEqual(workerCompositionImporters, ['packages/provider-runtime-assets/src/build-worker-artifact.ts', 'packages/provider-runtime-assets/src/worker-runtime.ts']);
  const exported = Object.keys((JSON.parse(readFileSync(join(TYPESCRIPT, 'packages/provider-runtime-assets/package.json'), 'utf8')) as { exports: Record<string, unknown> }).exports);
  assert.ok(!exported.some((path) => path.includes('trusted-registries')), exported.join(', '));
  assert.ok(!exported.some((path) => path.includes('runtime-composition')), exported.join(', '));
});
