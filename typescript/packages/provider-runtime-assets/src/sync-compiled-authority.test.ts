import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { restoreWorkerArtifact } from './worker-artifact-data.js';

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
import { readBuildValidatedAuthority } from './build-validated-authority.js';

const GENERATED = fileURLToPath(new URL('../generated/', import.meta.url));
const SYNC = fileURLToPath(new URL('../scripts/sync-compiled-authority.mjs', import.meta.url));
const CATALOGUE = fileURLToPath(new URL('../../../catalogue/production/expected/compiled.v1.json', import.meta.url));
const ROUTER_AUTHORITY = fileURLToPath(new URL('../../../catalogue/production/router-authority.v1.json', import.meta.url));
const SHIPPED = ['authoring.v1.json', 'build-validated.v1.d.json.ts', 'build-validated.v1.json', 'predecessors.v1.json', 'runtime.v1.json', 'worker.v1.d.json.ts', 'worker.v1.json'];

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

const sync = (paths: Paths, validate = false, extra: readonly string[] = [], validation?: string) => {
  const env = { ...process.env };
  delete env.TOKEDEX_AUTHORITY_VALIDATION;
  if (validation !== undefined) env.TOKEDEX_AUTHORITY_VALIDATION = validation;
  return spawnSync(process.execPath, [SYNC, '--catalogue', paths.catalogue, '--generated', paths.generated, '--predecessors', paths.predecessors, ...(validate ? ['--validate'] : []), ...extra], { encoding: 'utf8', env });
};

/** Reseals a compiled section that no longer matches deterministic compilation. */
const forgeCompilationDrift = (file: any) => {
  const contents = validateCatalogueFile(file);
  const hydrated = hydrateCompiledSection(file.compiled, contents.registries) as typeof contents.compiled;
  hydrated.deploymentGroups[0]!.discovery.listed = false;
  const { revision: _revision, contentDigest: _digest, ...body } = hydrated;
  file.compiled = encodeCompiledSection(sealArtifact('compiled-provider-configuration.v1', body), contents.registries);
};
const TEST_CATALOGUE = new URL('../../../catalogue/test/expected/compiled.v1.json', import.meta.url);

const snapshot = (directory: string) =>
  Object.fromEntries(readdirSync(directory).sort().map((name) => [name, readFileSync(join(directory, name), 'utf8')]));

const buildValidated = (paths: Paths) => readBuildValidatedAuthority(JSON.parse(readFileSync(join(paths.generated, 'build-validated.v1.json'), 'utf8')));

/** What a refused run leaves of `shipped`: every half as it was, and no record of the earlier build's proof. */
const withoutRecord = (shipped: Record<string, string>) => ({ ...shipped, 'build-validated.v1.json': '{}\n' });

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
    assert.equal(buildValidated(paths), undefined, 'a split proves nothing');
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
      assert.notEqual(buildValidated(paths), undefined);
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
      assert.deepEqual(snapshot(paths.generated), withoutRecord(shipped));
    }, new URL('../../../catalogue/test/expected/compiled.v1.json', import.meta.url));
  }
});

test('validation in full mode, named or by default, refuses compilation drift', () => {
  for (const validation of [undefined, 'full']) {
    withScratch((paths) => {
      rewrite(paths, forgeCompilationDrift);
      const result = sync(paths, true, [], validation);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /does not match deterministic compilation/u);
    }, TEST_CATALOGUE);
  }
});

test('only validation in full mode writes the build-validated record, which names the compiled document and model metadata it proved', () => {
  for (const validation of [undefined, 'full']) {
    withScratch((paths) => {
      const result = sync(paths, true, [], validation);
      assert.equal(result.status, 0, result.stderr);
      const file = JSON.parse(readFileSync(paths.catalogue, 'utf8'));
      const record = buildValidated(paths);
      assert.equal(record?.compiledContentDigest, file.compiled.contentDigest);
      assert.equal(record?.modelMetadataContentDigest, file.modelMetadata.contentDigest);
      const worker = JSON.parse(readFileSync(join(paths.generated, 'worker.v1.json'), 'utf8'));
      assert.deepEqual(record?.groups, restoreWorkerArtifact(worker).groups, 'the Group index the Worker artifact carries');
      // A later run that proves less does not vouch for it: neither a split alone nor a lighter validation.
      assert.equal(sync(paths).status, 0);
      assert.equal(buildValidated(paths), undefined, 'split');
      for (const lighter of ['worker', 'none']) {
        assert.equal(sync(paths, true, [], validation).status, 0);
        assert.notEqual(buildValidated(paths), undefined);
        assert.equal(sync(paths, true, [], lighter).status, 0);
        assert.equal(buildValidated(paths), undefined, lighter);
      }
    }, TEST_CATALOGUE);
  }
});

test('a run that fails leaves no build-validated record from an earlier build', () => {
  const failures: readonly [string, (paths: Paths) => ReturnType<typeof sync>, RegExp][] = [
    ['validation', (paths) => { rewrite(paths, forgeCompilationDrift); return sync(paths, true); }, /does not match deterministic compilation/u],
    ['split', (paths) => { rewrite(paths, (file) => { file.generation = {}; }); return sync(paths); }, /carries a generation ledger/u],
    ['validation mode', (paths) => sync(paths, true, [], 'off'), /TOKEDEX_AUTHORITY_VALIDATION must be one of/u],
  ];
  for (const [name, fails, message] of failures) {
    withScratch((paths) => {
      assert.equal(sync(paths, true).status, 0);
      assert.notEqual(buildValidated(paths), undefined);
      const shipped = snapshot(paths.generated);
      const result = fails(paths);
      assert.notEqual(result.status, 0, name);
      assert.match(result.stderr, message, name);
      assert.deepEqual(snapshot(paths.generated), withoutRecord(shipped), name);
    }, TEST_CATALOGUE);
  }
});

test('validation in worker mode skips the recompile but still builds the Worker artifact and refuses an invalid catalogue', () => {
  withScratch((paths) => {
    rewrite(paths, forgeCompilationDrift);
    const result = sync(paths, true, [], 'worker');
    assert.equal(result.status, 0, result.stderr);
    assert.notDeepEqual(JSON.parse(readFileSync(join(paths.generated, 'worker.v1.json'), 'utf8')), {});
  }, TEST_CATALOGUE);
  withScratch((paths) => {
    rewrite(paths, (file) => { delete file.compiled.revision; });
    const result = sync(paths, true, [], 'worker');
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(paths.generated), false);
  }, TEST_CATALOGUE);
});

test('validation in none mode only splits, leaving the Worker placeholder', () => {
  withScratch((paths) => {
    rewrite(paths, forgeCompilationDrift);
    const result = sync(paths, true, [], 'none');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(paths.generated).sort(), SHIPPED);
    assert.deepEqual(JSON.parse(readFileSync(join(paths.generated, 'worker.v1.json'), 'utf8')), {});
  }, TEST_CATALOGUE);
});

test('an unknown validation mode is refused before anything is written', () => {
  for (const validation of ['', 'off', 'FULL']) {
    withScratch((paths) => {
      const result = sync(paths, true, [], validation);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /TOKEDEX_AUTHORITY_VALIDATION must be one of full, worker, none/u);
      assert.equal(existsSync(paths.generated), false);
    }, TEST_CATALOGUE);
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
  // The marked cases are one for each check the script makes: the eight digest cases share its link check, and the two
  // missing sections share another.
  const cases: readonly [string, (file: any) => void, RegExp, 'distinct check'?][] = [
    ['tenant', (file) => { file.authoring.tenantConfiguration.contentDigest = `sha256:${'9'.repeat(64)}`; }, /different tenant configuration/u, 'distinct check'],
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
    ['ledger', (file) => { file.generation = {}; }, /carries a generation ledger/u, 'distinct check'],
    ['ModelGroup', (file) => { delete file.registries.modelGroupStrategy; }, /lacks the registries\.modelGroupStrategy section/u, 'distinct check'],
    ['projection', (file) => { file.modelMetadata.revisionInputs.projectionDigest = `sha256:${'9'.repeat(64)}`; }, /different projection contract than the catalogue/u, 'distinct check'],
    ['authoring', (file) => { delete file.authoring; }, /lacks the authoring section/u],
    ['schema', (file) => { file.schemaVersion = 'compiled-provider-configuration.v1'; }, /not a compiled-catalogue\.v1 file/u, 'distinct check'],
  ];
  withScratch((paths) => {
    const refused = (name: string, edit: (file: any) => void, message: RegExp) => {
      copyFileSync(CATALOGUE, paths.catalogue);
      rewrite(paths, edit);
      const result = sync(paths);
      assert.notEqual(result.status, 0, name);
      assert.match(result.stderr, message, name);
    };
    for (const [name, edit, message] of cases) {
      refused(name, edit, message);
      assert.throws(() => readdirSync(paths.generated), name);
    }

    copyFileSync(CATALOGUE, paths.catalogue);
    assert.equal(sync(paths).status, 0);
    const shipped = snapshot(paths.generated);
    // Every check precedes the first write, so one refusal per check shows the order.
    for (const [name, edit, message, distinct] of cases) {
      if (distinct === undefined) continue;
      refused(name, edit, message);
      assert.deepEqual(snapshot(paths.generated), shipped, `${name}: a refusal leaves the last good halves`);
    }
  });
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
    const { 'build-validated.v1.json': installedRecord, ...installed } = snapshot(GENERATED);
    const { 'build-validated.v1.json': fullRecord, ...materialized } = snapshot(paths.generated);
    assert.deepEqual(installed, materialized);
    // A build around this test that validated in a lighter mode left the placeholder, never another record.
    assert.ok(installedRecord === fullRecord || installedRecord === '{}\n');
  });
});

test('syncing refuses a missing predecessor manifest before writing generated bytes', () => {
  withScratch((paths) => {
    rmSync(paths.predecessors);
    const result = sync(paths);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /missing reviewed catalogue: .*predecessors\.v1\.json/u);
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
    assert.deepEqual(snapshot(paths.generated), withoutRecord(shipped));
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
