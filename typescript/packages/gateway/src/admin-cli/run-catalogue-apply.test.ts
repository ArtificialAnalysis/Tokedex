// `tokedex-gateway <verb>` as a real process against synthetic embedded
// stores in throwaway homes: the catalogue apply that needs the exact
// approval its preview printed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { BUILT_CLI_CHILD_TIMEOUT_MS, BUILT_CLI_ENTRY, runLocal } from '../compiled/built-cli.fixtures.js';
import { home, storeEnv, seeded, gateway, dropStoredPlan } from './run.fixtures.js';

// Each of the five fresh processes opens the installed catalogue.
test('public catalogue apply requires the exact preview approval before the gateway can start', async (t) => {
  const root = home();
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const store = await seeded(root);
  const catalogue = join(dirname(store), 'catalogue.json');
  const env = storeEnv(root, { TOKEDEX_VERIFIER_ROOT_DIR: join(root, '.tokedex', 'auth') });
  // This review only seeds the stale approval. Exercise the built CLI on the
  // actual preview, both rejected applies and the successful apply.
  const stale = (await runLocal('catalogue.preview', { store }, env)).review.reviewDigest;
  assert.match(stale, /^sha256:[a-f0-9]{64}$/u);
  const expectedPlan = dropStoredPlan(catalogue);
  const operatorBytes = readFileSync(store);
  const catalogueBytes = readFileSync(catalogue);
  const preview = await gateway(['catalogue', 'preview', '--json=review'], env);
  assert.equal(preview.code, 0, preview.stderr);
  const exact = JSON.parse(preview.stdout).data.review.reviewDigest;
  assert.match(exact, /^sha256:[a-f0-9]{64}$/u);
  assert.notEqual(exact, stale);
  for (const [args, message] of [
    [[], /--acknowledge is required/u],
    [['--acknowledge', stale], /approval does not match the current store revision and candidate plan/u],
  ] as const) {
    const result = await gateway(['catalogue', 'apply', ...args, '--json'], env);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, message);
    assert.deepEqual(readFileSync(store), operatorBytes);
    assert.deepEqual(readFileSync(catalogue), catalogueBytes);
  }
  const applied = await gateway(['catalogue', 'apply', '--acknowledge', exact, '--json'], env);
  assert.equal(applied.code, 0, applied.stderr);
  assert.deepEqual(readFileSync(store), operatorBytes);
  assert.equal(JSON.parse(readFileSync(catalogue, 'utf8')).detachedPlanDigest, expectedPlan);
  const server = spawn(process.execPath, [BUILT_CLI_ENTRY], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  // Hooks run in reverse, so this runs before the home is removed: wait for the exit, or the
  // gateway is still writing its events there when rmSync walks the directory.
  onTestFinished(async () => {
    if (server.exitCode !== null || server.signalCode !== null) return;
    const exited = new Promise((resolve) => { server.once('exit', resolve); });
    server.kill();
    await exited;
  });
  const url = await new Promise<string>((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`gateway did not start:\n${output}`)), BUILT_CLI_CHILD_TIMEOUT_MS);
    const read = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      const match = /dashboard:\s+(http:\/\/127\.0\.0\.1:\d+)\//u.exec(output);
      if (match !== null) { clearTimeout(timer); resolve(match[1]!); }
    };
    server.stdout.on('data', read);
    server.stderr.on('data', read);
    server.once('exit', () => { clearTimeout(timer); reject(new Error(`gateway exited:\n${output}`)); });
  });
  assert.equal((await fetch(`${url}/readyz`)).status, 200);
});
