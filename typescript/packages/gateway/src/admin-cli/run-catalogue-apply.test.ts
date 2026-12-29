// `tokedex-gateway <verb>` as a real process against synthetic embedded
// stores in throwaway homes: the catalogue apply that needs the exact
// approval its preview printed.
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { BUILT_CLI_ENTRY, runLocal, startUntil } from '../compiled/built-cli.fixtures.js';
import { home, storeEnv, seeded, gateway, dropStoredPlan } from './run.fixtures.js';

// Each of the five fresh processes opens the installed catalogue.
test('public catalogue apply requires the exact preview approval before the gateway can start', async () => {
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
  const { match } = await startUntil([BUILT_CLI_ENTRY], { env }, /dashboard:\s+(http:\/\/127\.0\.0\.1:\d+)\//u);
  assert.equal((await fetch(`${match[1]}/readyz`)).status, 200);
});
