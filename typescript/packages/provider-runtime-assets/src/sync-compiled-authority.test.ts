import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { fileURLToPath } from 'node:url';

import { canonicalJson, type JsonValue } from '@tokedex/provider-configuration';
import { contentDigest, sealArtifact } from '@tokedex/provider-configuration/artifact-digests';
import {
  encodeCompiledSection,
  hydrateCompiledSection,
  readCatalogueAuthoring,
  readCatalogueRuntime,
  splitCatalogueFile,
  validateCatalogueFile,
} from '@tokedex/provider-configuration/catalogue-file';

const GENERATED = fileURLToPath(new URL('../generated/', import.meta.url));
const SYNC = fileURLToPath(new URL('../scripts/sync-compiled-authority.mjs', import.meta.url));
const CATALOGUE = fileURLToPath(new URL('../../../catalogue/production/expected/compiled.v1.json', import.meta.url));
const ROUTER_AUTHORITY = fileURLToPath(new URL('../../../catalogue/production/router-authority.v1.json', import.meta.url));
const SHIPPED = ['authoring.v1.json', 'predecessors.v1.json', 'runtime.v1.json', 'worker.v1.d.json.ts', 'worker.v1.json'];

interface Paths { readonly catalogue: string; readonly generated: string; readonly predecessors: string }

function withScratch(run: (paths: Paths) => void, source: string | URL = CATALOGUE): void {
  const directory = mkdtempSync(join(tmpdir(), 'runtime-assets-sync-'));
  try {
    const catalogue = join(directory, 'compiled.v1.json');
    copyFileSync(source, catalogue);
    const file = JSON.parse(readFileSync(catalogue, 'utf8'));
    const target = contentDigest('admin-configuration.v1/authoring', {
      schemaVersion: 'compiled-gateway-authoring.v1', ...file.authoring,
      adapterRegistry: file.registries.adapter, behaviorContractRegistry: file.registries.behaviorContract,
      projectionContractRegistry: file.registries.projectionContract, routingStrategyRegistry: file.registries.routingStrategy,
      ...(file.registries.modelGroupStrategy === undefined ? {} : { modelGroupStrategyRegistry: file.registries.modelGroupStrategy }),
      ...(file.modelMetadata === undefined ? {} : { modelMetadata: file.modelMetadata }),
    });
    const predecessors = join(directory, 'predecessors.v1.json');
    writeFileSync(predecessors, JSON.stringify({ schemaVersion: 'catalogue-predecessors.v1', target, predecessors: [] }));
    run({ catalogue, predecessors, generated: join(directory, 'generated') });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const sync = (paths: Paths, validate = false, extra: readonly string[] = []) =>
  spawnSync(process.execPath, [SYNC, '--catalogue', paths.catalogue, '--generated', paths.generated, '--predecessors', paths.predecessors, ...(validate ? ['--validate'] : []), ...extra], { encoding: 'utf8' });

const snapshot = (directory: string) =>
  Object.fromEntries(readdirSync(directory).sort().map((name) => [name, readFileSync(join(directory, name), 'utf8')]));

function rewrite(paths: Paths, edit: (file: any) => void): void {
  const file = JSON.parse(readFileSync(paths.catalogue, 'utf8'));
  edit(file);
  writeFileSync(paths.catalogue, JSON.stringify(file));
}

test('the committed catalogue passes the full-file boundary', () => {
  assert.doesNotThrow(() => validateCatalogueFile(JSON.parse(readFileSync(CATALOGUE, 'utf8'))));
});

test('syncing writes the runtime and authoring halves and a non-admitted Worker placeholder', () => {
  withScratch((paths) => {
    mkdirSync(paths.generated);
    writeFileSync(join(paths.generated, 'compiled.v1.json'), '{}');
    writeFileSync(join(paths.generated, 'runtime.v1.json'), '{}');
    const first = sync(paths);
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(readdirSync(paths.generated).sort(), SHIPPED);
    const expected = splitCatalogueFile(JSON.parse(readFileSync(paths.catalogue, 'utf8')));
    const runtime = JSON.parse(readFileSync(join(paths.generated, 'runtime.v1.json'), 'utf8'));
    const authoring = JSON.parse(readFileSync(join(paths.generated, 'authoring.v1.json'), 'utf8'));
    assert.equal(canonicalJson(runtime as JsonValue), canonicalJson(expected.runtime));
    assert.equal(canonicalJson(authoring as JsonValue), canonicalJson(expected.authoring));
    assert.deepEqual(JSON.parse(readFileSync(join(paths.generated, 'worker.v1.json'), 'utf8')), {});
    assert.doesNotThrow(() => readCatalogueRuntime(runtime));
    assert.doesNotThrow(() => readCatalogueAuthoring(authoring));
  });
});

test('syncing refreshes a half when the catalogue changes', () => {
  withScratch((paths) => {
    assert.equal(sync(paths).status, 0);
    rewrite(paths, (file) => { file.registries.routingStrategy.strategies[0].maximumNativeAttempts += 1; });
    const refreshed = sync(paths);
    assert.equal(refreshed.status, 0, refreshed.stderr);
    const runtime = JSON.parse(readFileSync(join(paths.generated, 'runtime.v1.json'), 'utf8'));
    const edited = JSON.parse(readFileSync(paths.catalogue, 'utf8'));
    assert.equal(runtime.registries.routingStrategy.strategies[0].maximumNativeAttempts, edited.registries.routingStrategy.strategies[0].maximumNativeAttempts);
    // The split does not recompute digests; the edited half fails its own boundary on import.
    assert.throws(() => readCatalogueRuntime(runtime), /routing-strategy-registry-snapshot\.v1 content digest/u);
  });
});

test('build validation refuses resealed semantic corruption and deterministic compilation drift before writing runtime halves', () => {
  for (const corruption of ['semantic', 'deterministic']) {
    withScratch((paths) => {
      assert.equal(sync(paths, true).status, 0);
      const shipped = snapshot(paths.generated);
      rewrite(paths, (file) => {
        const contents = validateCatalogueFile(file);
        const hydrated = hydrateCompiledSection(file.compiled, contents.registries) as typeof contents.compiled;
        if (corruption === 'semantic') hydrated.deploymentGroups[0]!.canonicalModelId = 'fixture-forged-model';
        else hydrated.deploymentGroups[0]!.discovery.listed = false;
        const { revision: _revision, contentDigest: _digest, ...body } = hydrated;
        const forged = sealArtifact('compiled-provider-configuration.v1', body);
        file.compiled = encodeCompiledSection(forged, contents.registries);
      });
      // Postinstall is only a split and works before dist exists. The build's
      // explicit validation is stricter even though all digests are honest.
      const result = sync(paths, true);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, corruption === 'semantic'
        ? /inconsistent canonical model identity/
        : /does not match deterministic compilation/);
      assert.deepEqual(snapshot(paths.generated), shipped);
    }, new URL('../../../catalogue/test/expected/compiled.v1.json', import.meta.url));
  }
});

test('syncing leaves unchanged halves untouched so incremental builds stay up to date', () => {
  withScratch((paths) => {
    assert.equal(sync(paths).status, 0);
    const past = new Date('2020-01-01T00:00:00Z');
    for (const filename of SHIPPED) utimesSync(join(paths.generated, filename), past, past);
    const second = sync(paths);
    assert.equal(second.status, 0, second.stderr);
    for (const filename of SHIPPED) assert.equal(statSync(join(paths.generated, filename)).mtimeMs, past.getTime(), filename);
  });
});

test('syncing refuses a catalogue whose sections do not name each other', () => {
  const cases: readonly [string, (file: any) => void, RegExp][] = [
    ['tenant', (file) => { file.authoring.tenantConfiguration.contentDigest = `sha256:${'9'.repeat(64)}`; }, /different tenant configuration/u],
    ['catalogue', (file) => { file.authoring.catalogue.contentDigest = `sha256:${'9'.repeat(64)}`; }, /different catalogue than/u],
    ['adapter', (file) => { file.registries.adapter.contentDigest = `sha256:${'9'.repeat(64)}`; }, /different adapter registry/u],
    ['behavior', (file) => { file.registries.behaviorContract.contentDigest = `sha256:${'9'.repeat(64)}`; }, /different behavior contract registry/u],
    ['projection registry', (file) => { file.registries.projectionContract.contentDigest = `sha256:${'9'.repeat(64)}`; }, /different projection contract registry/u],
    ['routing', (file) => { file.registries.routingStrategy.contentDigest = `sha256:${'9'.repeat(64)}`; }, /different routing strategy registry/u],
    ['ModelGroup digest', (file) => { file.registries.modelGroupStrategy.contentDigest = `sha256:${'9'.repeat(64)}`; }, /different ModelGroup strategy registry/u],
    ['resealed ModelGroup registry', (file) => {
      const { revision: _revision, contentDigest: _digest, ...body } = file.registries.modelGroupStrategy;
      file.registries.modelGroupStrategy = sealArtifact('model-group-strategy-registry-snapshot.v1', { ...body, revisionInputs: { authorityRevision: 'fixture-resealed-strategies' } });
    }, /different ModelGroup strategy registry/u],
    ['ledger', (file) => { file.generation = {}; }, /carries a generation ledger/u],
    ['ModelGroup', (file) => { delete file.registries.modelGroupStrategy; }, /lacks the registries\.modelGroupStrategy section/u],
    ['projection', (file) => { file.modelMetadata.revisionInputs.projectionDigest = `sha256:${'9'.repeat(64)}`; }, /different projection contract than the catalogue/u],
    ['authoring', (file) => { delete file.authoring; }, /lacks the authoring section/u],
    ['schema', (file) => { file.schemaVersion = 'compiled-provider-configuration.v1'; }, /not a compiled-catalogue\.v1 file/u],
  ];
  for (const [name, edit, message] of cases) {
    withScratch((paths) => {
      rewrite(paths, edit);
      const result = sync(paths);
      assert.notEqual(result.status, 0, name);
      assert.match(result.stderr, message, name);
      assert.throws(() => readdirSync(paths.generated), name);

      copyFileSync(CATALOGUE, paths.catalogue);
      assert.equal(sync(paths).status, 0, name);
      const shipped = snapshot(paths.generated);
      rewrite(paths, edit);
      assert.match(sync(paths).stderr, message, name);
      assert.deepEqual(snapshot(paths.generated), shipped, `${name}: a refusal leaves the last good halves`);
    });
  }
});

test('syncing refuses a missing catalogue', () => {
  withScratch((paths) => {
    rmSync(paths.catalogue);
    const result = sync(paths);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /missing reviewed catalogue/u);
  });
});

test('the committed projections exactly match materialization of the reviewed catalogue', () => {
  withScratch((paths) => {
    copyFileSync(new URL('../../../catalogue/production/supported-predecessors.v1.json', import.meta.url), paths.predecessors);
    const manifest = JSON.parse(readFileSync(paths.predecessors, 'utf8'));
    assert.deepEqual(Object.keys(manifest).sort(), ['predecessors', 'schemaVersion', 'target']);
    assert.equal(manifest.schemaVersion, 'catalogue-predecessors.v1');
    assert.match(manifest.target, /^sha256:[0-9a-f]{64}$/u);
    for (const predecessor of manifest.predecessors) {
      assert.deepEqual(Object.keys(predecessor), ['digest']);
      assert.match(predecessor.digest, /^sha256:[0-9a-f]{64}$/u);
    }
    const reviewed = JSON.parse(readFileSync(CATALOGUE, 'utf8'));
    // Routers ship outside the compiled document, which still pins the operator strategy registry.
    assert.equal(reviewed.compiled.modelGroups, undefined);
    assert.equal(reviewed.compiled.revisionInputs.modelGroupStrategyRegistryDigest, reviewed.registries.modelGroupStrategy.contentDigest);
    const result = sync(paths, true, ['--router-authority', ROUTER_AUTHORITY]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(Object.keys(snapshot(GENERATED)), ['router-authority.v1.json', ...SHIPPED].sort());
    assert.deepEqual(snapshot(GENERATED), snapshot(paths.generated));
  });
});

test('syncing refuses a missing predecessor manifest before writing generated bytes', () => {
  withScratch((paths) => {
    rmSync(paths.predecessors);
    const result = sync(paths);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ENOENT.*predecessors\.v1\.json/u);
    assert.throws(() => readdirSync(paths.generated));
  }, new URL('../../../catalogue/test/expected/compiled.v1.json', import.meta.url));
});

test('release projection rejects a predecessor manifest bound to a different installed target without changing generated bytes', () => {
  withScratch((paths) => {
    assert.equal(sync(paths, true).status, 0);
    const shipped = snapshot(paths.generated);
    const manifest = JSON.parse(readFileSync(paths.predecessors, 'utf8'));
    writeFileSync(paths.predecessors, JSON.stringify({ ...manifest, target: `sha256:${'0'.repeat(64)}` }));
    const result = sync(paths, true);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /supported predecessor target does not match installed authoring/);
    assert.deepEqual(snapshot(paths.generated), shipped);
  }, new URL('../../../catalogue/test/expected/compiled.v1.json', import.meta.url));
});

test('syncing names an unreadable catalogue and how to repair it', () => {
  withScratch((paths) => {
    writeFileSync(paths.catalogue, `<<<<<<< HEAD\n${readFileSync(paths.catalogue, 'utf8')}`);
    const result = sync(paths);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /cannot read reviewed catalogue .*compiled\.v1\.json: .*resolve the conflict or regenerate the reviewed catalogue/u);
  });
});
