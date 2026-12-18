// The package boundary is a release contract, not a TypeScript import contract.
// This test runs the dedicated isolated release-pack path, then installs the
// tarball into a new consumer. It must never pass by resolving workspace source
// or pnpm links.

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, it } from 'vitest';
import { promisify } from 'node:util';
import { packSdkDependencies } from '../../../scripts/pack-sdk-dependencies.mjs';
import { packExecutable } from '../scripts/pack-executable.mjs';
import { assertPackedGatewayRuns } from './packed-gateway.fixtures.js';
import { runPnpm } from '../scripts/run-pnpm.mjs';

const run = promisify(execFile);
const PACKAGE_ROOT = dirname(fileURLToPath(new URL('./', import.meta.url)));
const WORKSPACE_ROOT = dirname(dirname(PACKAGE_ROOT));

let temporaryDirectory: string | undefined;

afterAll(async () => {
  if (temporaryDirectory !== undefined) await rm(temporaryDirectory, { recursive: true, force: true });
});

async function pnpm(args: readonly string[], cwd: string): Promise<string> {
  try {
    return await runPnpm(args, cwd);
  } catch (error) {
    const output = error as { readonly stderr?: string; readonly stdout?: string };
    throw new Error(`pnpm ${args.join(' ')} failed:\n${output.stdout ?? ''}${output.stderr ?? ''}`);
  }
}

async function pnpmFailure(args: readonly string[], cwd: string): Promise<string> {
  try {
    await pnpm(args, cwd);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  assert.fail(`pnpm ${args.join(' ')} unexpectedly succeeded`);
}

/** Every file under a directory, as paths relative to it. */
async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => relative(root, join(entry.parentPath, entry.name)));
}

async function unpack(tarball: string, destination: string): Promise<string> {
  await run('tar', ['-xzf', tarball, '-C', destination], { timeout: 30_000 });
  return join(destination, 'package');
}

function containsWorkspaceProtocol(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith('workspace:');
}

// The packed bin, not workspace source, boots a compiled declarative file and
// serves its reviewed catalogue with no provider call.
async function assertPackedCompiledConfigBoots(consumer: string, scratch: string): Promise<void> {
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: join(scratch, 'compiled-config-home'),
    TOKEDEX_VERIFIER_ROOT: 'b'.repeat(64),
    TOKEDEX_OBSERVABILITY: '0',
    OPENAI_API_KEY: 'packed-compiled-config-placeholder',
  };
  await mkdir(env.HOME);
  const verifier = (await run(process.execPath, [
    '--input-type=module',
    '--eval',
    "import { computeMasterKeyVerifier } from '@tokedex/gateway'; process.stdout.write(computeMasterKeyVerifier('packed-master', process.env));",
  ], { cwd: consumer, env, timeout: 30_000 })).stdout;
  const configPath = join(consumer, 'gateway.yaml');
  await writeFile(configPath, `schemaVersion: compiled-gateway-config.v2\nserver:\n  port: 0\n  masterKeyVerifier: "${verifier}"\n`);
  const child = spawn(process.execPath, [join(consumer, 'node_modules', '@tokedex', 'gateway', 'dist', 'cli.js'), '--config', configPath], {
    cwd: consumer, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  try {
    const deadline = Date.now() + 30_000;
    let port: number | undefined;
    while (port === undefined) {
      const match = /listening on http:\/\/\S+:(\d+) \(reviewed catalogue, declarative config, read-only\)/.exec(output);
      if (match !== null) port = Number(match[1]);
      else if (child.exitCode !== null || Date.now() > deadline) assert.fail(`packed CLI did not boot the compiled config:\n${output}`);
      else await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const models = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: 'Bearer packed-master' } });
    assert.equal(models.status, 200);
    const ids = ((await models.json()) as { data: Array<{ id: string }> }).data.map((model) => model.id);
    assert.ok(ids.includes('openai/gpt-5.6-sol'), ids.join(', '));
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
  }
}

describe('gateway package artifact', () => {
  it('runs a native package manager launcher directly outside the workspace', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'tokedex-gateway-pnpm-'));
    try {
      const launcher = join(scratch, 'pnpm');
      const staging = join(scratch, 'staging directory');
      await mkdir(staging);
      await writeFile(launcher, [
        '#!/bin/sh',
        'printf "cwd=%s\\n" "$(pwd -P)"',
        'printf "arg=%s\\n" "$@"',
        '',
      ].join('\n'), { mode: 0o700 });

      const output = await runPnpm(['pack', '--pack-destination', 'output directory'], staging, launcher);
      assert.equal(output, `cwd=${await realpath(staging)}\narg=pack\narg=--pack-destination\narg=output directory\n`);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('packs cleanly and a clean consumer imports the root and compiled Node entries', async () => {
    const workspaceManifest = JSON.parse(
      await readFile(join(WORKSPACE_ROOT, 'package.json'), 'utf8'),
    ) as { readonly packageManager?: string };
    assert.equal(workspaceManifest.packageManager, 'pnpm@10.34.9');
    assert.equal((await pnpm(['--version'], PACKAGE_ROOT)).trim(), '10.34.9');

    temporaryDirectory = await mkdtemp(join(tmpdir(), 'tokedex-gateway-package-'));
    const packed = join(temporaryDirectory, 'packed');
    const extracted = join(temporaryDirectory, 'extracted');
    const consumer = join(temporaryDirectory, 'consumer');

    await pnpm(['run', 'package:tarball', '--', '--pack-destination', packed], PACKAGE_ROOT);
    const archives = (await readdir(packed)).filter((entry) => entry.endsWith('.tgz'));
    assert.deepEqual(archives.length, 1, 'pack should produce exactly one archive');
    const tarball = join(packed, archives[0] ?? '');
    await mkdir(extracted);
    const packageDirectory = await unpack(tarball, extracted);
    const manifest = JSON.parse(await readFile(join(packageDirectory, 'package.json'), 'utf8')) as {
      readonly dependencies?: Readonly<Record<string, string>>;
      readonly exports?: Readonly<Record<string, { readonly import?: string }>>;
      readonly bin?: Readonly<Record<string, string>>;
      readonly repository?: { readonly directory?: string };
    };

    for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
      assert.ok(!name.startsWith('@tokedex/'), `packed runtime dependency must not be private: ${name}`);
      assert.ok(!containsWorkspaceProtocol(version), `packed runtime dependency must not use workspace protocol: ${name}`);
    }
    assert.equal(manifest.exports?.['.']?.import, './dist/index.js');
    assert.equal(manifest.exports?.['./compiled/node']?.import, './dist/compiled/node.js');
    assert.deepEqual(Object.keys(manifest.exports ?? {}).sort(), ['.', './compiled/node']);
    assert.equal(manifest.exports?.['./http-types'], undefined, 'HTTP contracts are workspace compiler inputs, not a release subpath');
    assert.equal(manifest.repository?.directory, 'typescript/packages/gateway');
    await readFile(join(packageDirectory, 'dist', 'index.js'), 'utf8');
    await readFile(join(packageDirectory, 'dist', 'compiled', 'node.js'), 'utf8');
    const cli = await readFile(join(packageDirectory, 'dist', 'cli.js'), 'utf8');
    // The output mask comes from @tokedex/cli at build time only: inlined, never imported.
    assert.match(cli, /maskOutput/);
    assert.doesNotMatch(cli, /["']@tokedex\/cli(?:\/[^"']*)?["']/);
    assert.equal(manifest.bin?.['tokedex-gateway'], './dist/cli.js');
    const assets = JSON.parse(await readFile(join(packageDirectory, 'dist', 'assets', 'manifest.json'), 'utf8')) as string[];
    assert.ok(assets.includes('index.html'));
    for (const asset of assets) {
      assert.ok((await readFile(join(packageDirectory, 'dist', 'assets', asset))).length > 0);
    }
    await readFile(join(packageDirectory, 'LICENSE'), 'utf8');
    const readme = await readFile(join(packageDirectory, 'README.md'), 'utf8');
    assert.match(readme, /staged release artifact is installable by a standalone consumer/);
    assert.doesNotMatch(readme, /Google-native surfaces are not installed|existing versionless private dependency prevents/);
    const notices = JSON.parse(await readFile(join(packageDirectory, 'THIRD-PARTY-NOTICES.json'), 'utf8')) as {
      readonly packages?: ReadonlyArray<{ readonly name: string; readonly files: readonly string[] }>;
    };
    assert.ok((notices.packages?.length ?? 0) > 0, 'the tarball must inventory bundled third-party notices');
    for (const required of ['@anthropic-ai/sdk', 'openai', 'oauth4webapi']) {
      assert.ok(notices.packages?.some((entry) => entry.name === required), `missing bundled notice inventory for ${required}`);
    }
    for (const entry of notices.packages ?? []) {
      assert.ok(entry.files.length > 0, `notice inventory is empty for ${entry.name}`);
      for (const file of entry.files) {
        assert.ok(file.startsWith('THIRD-PARTY-LICENSES/'), `notice path escaped the release inventory: ${file}`);
        assert.ok((await readFile(join(packageDirectory, file), 'utf8')).length > 0, `notice file is empty: ${file}`);
      }
    }

    const directPack = await pnpmFailure(['pack'], PACKAGE_ROOT);
    assert.match(directPack, /Direct gateway pack\/publish is unsupported/);

    await mkdir(consumer);
    await writeFile(
      join(consumer, 'package.json'),
      JSON.stringify({ name: 'gateway-artifact-consumer', private: true, type: 'module' }),
    );
    await pnpm(['add', '--ignore-scripts', tarball], consumer);
    await run(process.execPath, [
      '--input-type=module',
      '--eval',
      `import assert from 'node:assert/strict';
      import { randomBytes } from 'node:crypto';
      import { computeMasterKeyVerifier, createCompiledGatewayApp, mintVirtualKey } from '@tokedex/gateway';
      import { createCompiledConfigGateway, startCompiledNodeGateway } from '@tokedex/gateway/compiled/node';
      assert.equal(typeof createCompiledGatewayApp, 'function');
      assert.equal(typeof startCompiledNodeGateway, 'function');
      const baseEnv = { TOKEDEX_VERIFIER_ROOT: randomBytes(32).toString('hex'), TOKEDEX_OBSERVABILITY: '0' };
      const { token, entry } = mintVirtualKey(undefined, baseEnv);
      const { gateway, close } = await createCompiledConfigGateway({
        schemaVersion: 'compiled-gateway-config.v2',
        server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(randomBytes(32).toString('hex'), baseEnv) },
        virtualKeys: [entry],
      }, { baseEnv });
      try {
        const response = await gateway.app.request('/v1/models', { headers: { authorization: 'Bearer ' + token } });
        assert.equal(response.status, 200, await response.text());
      } finally {
        await close();
      }`,
    ], { cwd: consumer, timeout: 30_000 });

    // The fixtures' way to brand an installed authority over other registries is not part of the package: no
    // packed file names it, a fixture or admitAny, and its module is not an exported subpath.
    const packedFiles = await listFiles(packageDirectory);
    assert.equal(packedFiles.includes('dist/http-types.d.ts'), false, 'workspace HTTP declarations must not enter the JS-only release');
    assert.deepEqual(packedFiles.filter((file) => /\.fixtures\./.test(file)), []);
    for (const file of packedFiles.filter((path) => path.endsWith('.js'))) {
      const text = await readFile(join(packageDirectory, file), 'utf8');
      for (const name of ['composeFixtureInstalledAuthority', 'admitAny']) assert.equal(text.includes(name), false, `${file} names ${name}`);
    }
    for (const subpath of ['@tokedex/gateway/http-types', '@tokedex/gateway/compiled/installed-authority', '@tokedex/gateway/dist/compiled/installed-authority.js']) {
      const refused = await run(process.execPath, ['--input-type=module', '--eval', `await import('${subpath}')`], { cwd: consumer, timeout: 30_000 })
        .then(() => '', (error: { stderr?: string }) => error.stderr ?? '');
      assert.match(refused, /ERR_PACKAGE_PATH_NOT_EXPORTED/, subpath);
    }

    const installed = await realpath(join(consumer, 'node_modules', '@tokedex', 'gateway'));
    assert.ok(!installed.startsWith(PACKAGE_ROOT), 'consumer resolved the workspace package instead of the packed artifact');
    await assertPackedCompiledConfigBoots(consumer, temporaryDirectory);

    // Reuse this bundle for the executable-only npm release, after proving the
    // complete local artifact. Pack the matching CLI through its release path.
    const version = '2.3.4-rc.1';
    const release = join(temporaryDirectory, 'release');
    packSdkDependencies({ rootPackages: ['@tokedex/cli'], reuseBuilt: true, artifactRoot: release, releaseVersion: version });
    await packExecutable(packageDirectory, manifest, version, release);
    const gatewayArchive = join(release, `tokedex-gateway-${version}.tgz`);
    const members = (await run('tar', ['-tzf', gatewayArchive])).stdout.split('\n');
    assert.ok(members.includes('package/dist/cli.js'));
    assert.ok(members.includes('package/dist/assets/index.html'));
    assert.ok(members.includes('package/THIRD-PARTY-NOTICES.json'));
    assert.deepEqual(members.filter((name) => name.startsWith('package/dist/') &&
      !name.startsWith('package/dist/assets/')).sort(), ['package/dist/cli.js', 'package/dist/release.json']);
    const home = join(temporaryDirectory, 'npx-home');
    await mkdir(home, { mode: 0o700 });
    await assertPackedGatewayRuns(WORKSPACE_ROOT, home, [
      join(release, `tokedex-cli-${version}.tgz`), gatewayArchive,
    ], version);
  });
});
