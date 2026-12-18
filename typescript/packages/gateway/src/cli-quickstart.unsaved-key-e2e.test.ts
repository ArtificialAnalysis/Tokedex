// A quick-start gateway with TOKEDEX_MASTER_KEY_SAVE=off restarts on an existing
// store without TOKEDEX_MASTER_KEY: the store's verifier checks a master-key
// sign-in, and no master-key file appears. The verifier root is a file in the
// state directory, as an embedded installation keeps it, so a restore that
// lost it is refused rather than given a new root, by the Node CLI with and
// without --quickstart and by the container entrypoint.

import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertBuiltCliIsCurrent, BUILT_CLI } from './built-cli.fixtures.js';
import { BUILT_CLI_CHILD_TIMEOUT_MS } from './compiled/built-cli.fixtures.js';
import { scratchRoot, seedStore } from './cli-output.masking-e2e.fixtures.js';
import { TEST_VERIFIER_ROOT, VERIFIER_ROOT_DIR_ENV, VERIFIER_ROOT_ENV } from './test-env.fixtures.js';

assertBuiltCliIsCurrent();
const root = scratchRoot();
const MASTER_KEY = 'unsaved-master-key-sentinel-long-enough-for-startup';
const CONTAINER_ENTRYPOINT = fileURLToPath(new URL('../../../../docker/gateway-entrypoint.ts', import.meta.url));

/** A seeded store whose verifier root is the file `auth/verifier-root.key`, and the keyless start's environment. */
async function seededHome(name: string, withRoot: boolean): Promise<{ home: string; rootFile: string; env: Record<string, string | undefined> }> {
  const home = join(root(), name);
  await seedStore(home, { masterKey: MASTER_KEY, withProviderKey: false });
  const rootDirectory = join(home, '.tokedex', 'auth');
  const rootFile = join(rootDirectory, 'verifier-root.key');
  if (withRoot) {
    mkdirSync(rootDirectory, { recursive: true, mode: 0o700 });
    writeFileSync(rootFile, TEST_VERIFIER_ROOT, { mode: 0o600 });
  }
  const env: Record<string, string | undefined> = {
    ...process.env, HOME: home, USERPROFILE: home, [VERIFIER_ROOT_DIR_ENV]: rootDirectory, TOKEDEX_MASTER_KEY_SAVE: 'off',
  };
  delete env['TOKEDEX_MASTER_KEY'];
  delete env[VERIFIER_ROOT_ENV];
  return { home, rootFile, env };
}

it('the local Docker launcher refuses a restored ephemeral listener before advertising a dashboard', async () => {
  const { home, env } = await seededHome('local-docker-port', true);
  const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), CONTAINER_ENTRYPOINT], {
    cwd: home, env: { ...env, TOKEDEX_LOCAL_RUN: '1' }, encoding: 'utf8', timeout: BUILT_CLI_CHILD_TIMEOUT_MS,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /TOKEDEX_LOCAL_ENTRYPOINT_V1/u);
  assert.match(result.stderr, /saved gateway port.*Docker mapping/u);
  assert.doesNotMatch(result.stdout + result.stderr, /Gateway is up|127\.0\.0\.1:4000|docker exec/u);
});

describe('quick start with TOKEDEX_MASTER_KEY_SAVE=off', () => {
  it('starts on an existing store without TOKEDEX_MASTER_KEY and accepts a master-key sign-in', async () => {
    const { home, env } = await seededHome('unsaved-restart', true);
    const child = spawn(process.execPath, [BUILT_CLI, '--quickstart'], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    try {
      const base = await new Promise<string>((resolve, reject) => {
        const ready = (): void => {
          const match = /Gateway is up at (http:\/\/\S+?)\. /u.exec(output);
          if (match !== null) resolve(match[1]!);
        };
        child.stdout.on('data', ready);
        child.once('exit', (code) => reject(new Error(`gateway exited (code ${String(code)}) before it was ready:\n${output}`)));
      });
      const signIn = (credential: string) => fetch(`${base}/auth/v1/session`, {
        method: 'POST',
        headers: { origin: base, 'content-type': 'application/json' },
        body: JSON.stringify({ credential }),
      });
      const accepted = await signIn(MASTER_KEY);
      assert.equal(accepted.status, 200, await accepted.text());
      assert.match(accepted.headers.get('set-cookie') ?? '', /=/u);
      const refused = await signIn('another-master-key-sentinel-long-enough-for-startup');
      assert.equal(refused.status, 401, await refused.text());
      assert.ok(!output.includes(MASTER_KEY));
      assert.equal(existsSync(join(home, '.tokedex', 'master-key')), false);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await once(child, 'exit');
      }
    }
  });

  it.each([
    { command: 'tokedex-gateway --quickstart', name: 'quickstart', argv: [BUILT_CLI, '--quickstart'] },
    { command: 'tokedex-gateway', name: 'bare', argv: [BUILT_CLI] },
    { command: 'the container entrypoint', name: 'container', argv: ['--import', import.meta.resolve('tsx'), CONTAINER_ENTRYPOINT] },
  ])('reports a saved master-key file, then refuses a keyless start whose verifier root is missing and creates none ($command)', async ({ name, argv }) => {
    const { home, rootFile, env } = await seededHome(`unsaved-lost-root-${name}`, false);
    // Unreadable, so a read of its contents would fail the start differently.
    const saved = join(home, '.tokedex', 'master-key');
    writeFileSync(saved, MASTER_KEY, { mode: 0o000 });
    const run = spawnSync(process.execPath, argv, { cwd: home, env, encoding: 'utf8', timeout: BUILT_CLI_CHILD_TIMEOUT_MS });
    assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
    const warnings = run.stderr.split(`saved master key at ${saved}. You can delete that file.`).length - 1;
    assert.equal(warnings, 1, run.stderr);
    assert.ok(run.stderr.indexOf('You can delete that file.') < run.stderr.indexOf('the verifier root is missing'), run.stderr);
    assert.equal(existsSync(rootFile), false);
    assert.equal(statSync(saved).mode & 0o777, 0o000);
    assert.ok(!`${run.stdout}${run.stderr}`.includes(MASTER_KEY));
  });
});
