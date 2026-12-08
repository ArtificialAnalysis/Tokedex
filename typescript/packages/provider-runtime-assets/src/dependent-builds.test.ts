import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { promisify } from 'node:util';

const run = promisify(execFile);
const workspace = fileURLToPath(new URL('../../../', import.meta.url));

test('public install, dependent builds and exports leave committed authority untouched without private tools', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'runtime-assets-public-'));
  const copied = join(temporary, 'typescript');
  try {
    // Retain installed dependencies and incremental outputs, but never source
    // them through symlinks back into the original workspace.
    await cp(workspace, copied, {
      recursive: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE,
      filter: (source) => {
        const path = relative(workspace, source);
        return path !== 'apps' && path !== 'scripts/catalogue' &&
          !basename(source).startsWith('.env') && basename(source) !== '.local';
      },
    });
    await assert.rejects(stat(join(temporary, 'catalogue-generation')), { code: 'ENOENT' });
    await assert.rejects(stat(join(copied, 'scripts/catalogue')), { code: 'ENOENT' });
    const projections = ['authoring', 'runtime', 'predecessors'].map((name) =>
      join(copied, 'packages/provider-runtime-assets/generated', `${name}.v1.json`));
    const before = await Promise.all(projections.map(async (path) => ({
      bytes: await readFile(path),
      mtime: (await stat(path, { bigint: true })).mtimeNs,
    })));
    const pnpm = async (...args: string[]) => {
      try {
        // The full validation, whatever mode the CI job around this test uses:
        // this test is what proves the full build converges.
        await run('pnpm', args, { cwd: copied, timeout: 120_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, TOKEDEX_AUTHORITY_VALIDATION: 'full' } });
      } catch (error) {
        const failure = error as Error & { stdout?: string; stderr?: string };
        throw new Error(`${failure.message}\n${failure.stdout ?? ''}\n${failure.stderr ?? ''}`, { cause: error });
      }
    };
    // A fresh public install splits the reviewed file before the validator
    // or runtime-assets outputs exist. Full admission follows compilation.
    for (const name of ['provider-configuration', 'provider-runtime-assets']) {
      await rm(join(copied, 'packages', name, 'dist'), { recursive: true, force: true });
      await rm(join(copied, 'packages', name, 'tsconfig.tsbuildinfo'), { force: true });
    }
    await rm(join(copied, 'packages/provider-runtime-assets/generated/worker.v1.json'), { force: true });
    await pnpm('install', '--offline', '--frozen-lockfile');
    // Gateway's dashboard DTO declarations are built separately from its
    // project-reference graph; no frontend bundle is needed for this check.
    await pnpm('exec', 'tsc', '-b', 'packages/gateway-dashboard', '--force');
    await pnpm('build:refs');
    const freshness = await run('pnpm', ['exec', 'tsc', '-b', '--dry'], { cwd: copied });
    assert.doesNotMatch(freshness.stdout, /A non-dry build would/u,
      'one reference build must converge even when postbuild replaces the Worker placeholder');
    await rm(join(copied, 'packages/provider-runtime-assets/dist'), { recursive: true, force: true });
    await rm(join(copied, 'packages/provider-runtime-assets/tsconfig.tsbuildinfo'), { force: true });
    for (const name of ['provider-runtime-assets', 'provider-runtime-config', 'gateway']) {
      await pnpm('--filter', `@tokedex/${name}`, 'build');
    }
    await run(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { realpathSync } from 'node:fs';
      import { fileURLToPath } from 'node:url';
      import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
      const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
      import { COMPILED_GATEWAY_AUTHORING } from '@tokedex/provider-runtime-assets/compiled-authority';
      import { createTrustedModelMetadata, getModelMetadataSnapshot } from '@tokedex/provider-runtime-assets/model-metadata';
      const MODEL_METADATA_SNAPSHOT = getModelMetadataSnapshot();
      import { createTrustedDirectAdapterRegistry } from '@tokedex/provider-runtime-assets/trusted-composition';
      assert.ok(COMPILED_PROVIDER_CONFIGURATION.deployments.length > 0);
      assert.ok(COMPILED_GATEWAY_AUTHORING);
      assert.ok(createTrustedModelMetadata(MODEL_METADATA_SNAPSHOT));
      assert.equal(typeof createTrustedDirectAdapterRegistry, 'function');
      for (const entry of ['compiled-runtime-authority', 'compiled-authority', 'model-metadata', 'trusted-composition']) {
        assert.ok(realpathSync(fileURLToPath(import.meta.resolve('@tokedex/provider-runtime-assets/' + entry))).startsWith(process.cwd() + '/dist/'));
      }
    `], { cwd: join(copied, 'packages/provider-runtime-assets') });
    for (const [index, path] of projections.entries()) {
      assert.deepEqual(await readFile(path), before[index]!.bytes, `${path} bytes changed`);
      assert.equal((await stat(path, { bigint: true })).mtimeNs, before[index]!.mtime, `${path} was rewritten`);
    }
    // A public install must materialize absent halves before direct tsc users
    // enter the graph, not merely preserve artifacts copied from this checkout.
    for (const path of projections) await rm(path);
    await pnpm('install', '--offline', '--frozen-lockfile');
    await pnpm('exec', 'tsc', '-b', 'packages/provider-runtime-assets', '--force');
    for (const [index, path] of projections.entries()) {
      assert.deepEqual(await readFile(path), before[index]!.bytes, `${path} was not restored`);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
