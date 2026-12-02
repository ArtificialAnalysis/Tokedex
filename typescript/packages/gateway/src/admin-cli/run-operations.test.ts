// `tokedex-gateway <verb>` as a real process against synthetic embedded
// stores in throwaway homes: authoring and master-key rotation.
// run-masking.test.ts covers the masking of what they print.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { verifyMasterKey } from '../auth/master-key.js';
import { BUILT_CLI_CHILD_TIMEOUT_MS, BUILT_CLI_ENTRY } from '../compiled/built-cli.fixtures.js';
import { ROOT, OLD_KEY, NEW_KEY, home, storeEnv, seeded, gateway, errorCode } from './run.fixtures.js';

// Seeding and three cold subprocesses compile the installed catalogue under CI load.
test('model groups are authored from a body file and listed through public projections', async (t) => {
  const root = home();
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const store = await seeded(root);
  const env = storeEnv(root);
  const listed = await gateway(['model-groups', 'list', '--json'], env);
  assert.equal(listed.code, 0, listed.stderr);
  const reviewed = (JSON.parse(listed.stdout) as { data: { modelGroups: Array<{ id: string; origin: string }> } }).data.modelGroups;
  assert.ok(reviewed.length > 0 && reviewed.every((group) => group.origin === 'reviewed'));
  const body = join(root, 'group.json');
  writeFileSync(body, '{');
  const before = readFileSync(store, 'utf8');
  const malformed = await gateway(['model-groups', 'put', '--id', 'team', '--body-file', body], env);
  assert.equal(malformed.code, 2, malformed.stderr);
  assert.equal(readFileSync(store, 'utf8'), before, 'a refused write published');
  const edited = await gateway(['model-groups', 'edit', '--id', reviewed[0]!.id, '--listed', 'false', '--json'], env);
  assert.notEqual(edited.code, 0);
  assert.match(edited.stderr, /no reviewed ModelGroup/);
  assert.equal(readFileSync(store, 'utf8'), before, 'editing a detached built-in did not publish');
});

test('master-key rotate takes TOKEDEX_MASTER_KEY without a terminal and never reports it', async (t) => {
  const root = home();
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const store = await seeded(root);
  const before = readFileSync(store, 'utf8');
  const help = await gateway(['master-key', 'rotate', '--help'], storeEnv(root, { TOKEDEX_MASTER_KEY: NEW_KEY }));
  assert.equal(help.code, 0, help.stderr);
  for (const argv of [['--value', NEW_KEY], ['--value-file', NEW_KEY], [NEW_KEY]]) {
    const invalid = await gateway(['master-key', 'rotate', ...argv], storeEnv(root));
    assert.equal(invalid.code, 2, invalid.stderr);
    assert.ok(!`${invalid.stdout}${invalid.stderr}`.includes(NEW_KEY), 'argv was echoed');
  }
  assert.equal(readFileSync(store, 'utf8'), before, 'help or invalid argv rotated');
  const refused = await gateway(['master-key', 'rotate', '--json'], storeEnv(root));
  assert.equal(refused.code, 7, refused.stderr);
  assert.equal(errorCode(refused), 'LOCAL_CONFIGURATION');
  assert.equal(readFileSync(store, 'utf8'), before);
  const same = await gateway(['master-key', 'rotate'], storeEnv(root, { TOKEDEX_MASTER_KEY: OLD_KEY }));
  assert.equal(same.code, 7);
  assert.doesNotMatch(`${same.stdout}${same.stderr}`, new RegExp(OLD_KEY, 'u'));
  const rotated = await gateway(['master-key', 'rotate', '--json'], storeEnv(root, { TOKEDEX_MASTER_KEY: NEW_KEY }));
  assert.equal(rotated.code, 0, rotated.stderr);
  assert.doesNotMatch(`${rotated.stdout}${rotated.stderr}`, new RegExp(NEW_KEY, 'u'));
  assert.deepEqual(JSON.parse(rotated.stdout).data.rotation, { rotated: true, displayed: false, restartRequired: true });
  assert.ok(!`${rotated.stdout}${rotated.stderr}`.includes('█'), rotated.stdout);
  const verifier = (JSON.parse(readFileSync(store, 'utf8')) as { config: { server: { masterKeyVerifier: string } } }).config.server.masterKeyVerifier;
  assert.equal(verifyMasterKey(NEW_KEY, verifier, { TOKEDEX_VERIFIER_ROOT: ROOT }), true);
  assert.equal(verifyMasterKey(OLD_KEY, verifier, { TOKEDEX_VERIFIER_ROOT: ROOT }), false);
  // A known secret in a result is masked in place, never printed.
  const masked = await gateway(['catalogue', 'status', '--json'], storeEnv(root, { TOKEDEX_MASTER_KEY: store }));
  assert.equal(masked.code, 0, masked.stderr);
  assert.ok(masked.stdout.includes('█'));
  assert.ok(!`${masked.stdout}${masked.stderr}`.includes(store));
});

/**
 * Runs argv with a terminal on both stdin and stdout. util-linux `script`
 * takes one shell command after -c; BSD `script` (macOS) has no -c and takes
 * argv after the transcript file, and fails on a socket stdin, so stdin is
 * /dev/null.
 */
function onTerminal(argv: readonly string[], env: NodeJS.ProcessEnv) {
  const shell = argv.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(' ');
  const args = process.platform === 'darwin' ? ['-q', '/dev/null', ...argv] : ['-qec', shell, '/dev/null'];
  const result = spawnSync('/usr/bin/script', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: BUILT_CLI_CHILD_TIMEOUT_MS });
  if (result.error !== undefined) throw new Error(`the terminal run did not finish: ${result.error.message}\n${result.stdout}${result.stderr}`);
  return result;
}

test.skipIf(!existsSync('/usr/bin/script'))('on a terminal, master-key rotate refuses JSON before generating or showing a key', async (t) => {
  const root = home();
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const store = await seeded(root);
  const before = readFileSync(store, 'utf8');
  const result = onTerminal([process.execPath, BUILT_CLI_ENTRY, 'master-key', 'rotate', '--json'], storeEnv(root));
  assert.equal(result.status, 2, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /MASTER_KEY_JSON_REFUSED/u, `${result.stdout}${result.stderr}`);
  assert.doesNotMatch(result.stdout, /record this|Re-enter the master key/u);
  assert.equal(readFileSync(store, 'utf8'), before);
  assert.equal(existsSync(join(dirname(store), 'events')), false, 'the refusal opened the coordinator');
});
