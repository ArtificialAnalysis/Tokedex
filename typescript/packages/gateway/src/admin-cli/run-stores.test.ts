// `tokedex-gateway <verb>` as a real process against synthetic embedded
// stores in throwaway homes: `--json` field selection, and writes refusing
// while a running gateway owns the store. run-store-reads.test.ts covers reads.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { BUILT_CLI_ENTRY } from '../compiled/built-cli.fixtures.js';
import { NEW_KEY, PROVIDER_VALUE, home, storeEnv, seeded, gateway, errorCode } from './run.fixtures.js';

test('--json selects declared fields only, validated before anything runs', async (t) => {
  const root = home();
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  await seeded(root);
  const env = storeEnv(root);
  const all = await gateway(['keys', 'list', '--json'], env);
  const listed = JSON.parse(all.stdout) as { schemaVersion: string; command: string; data: Record<string, unknown> };
  assert.equal(listed.schemaVersion, 'tokedex-gateway.admin.v1');
  assert.equal(listed.command, 'keys list');
  assert.ok('bindings' in listed.data, all.stdout);
  const selected = await gateway(['keys', 'list', '--json=bindings'], env);
  assert.deepEqual(Object.keys(JSON.parse(selected.stdout).data), ['bindings']);
  const bad = await gateway(['keys', 'list', '--json=bindings,synthetic-undeclared', '--store', join(root, 'absent', 'config.json')], env);
  assert.equal(bad.code, 2);
  assert.equal(errorCode(bad), 'USAGE');
  assert.match(bad.stderr, /Permitted data fields: bindings/);
  const again = await gateway(['model-groups', 'remove', '--id', 'synthetic-absent-group'], env);
  assert.equal(again.code, 5);
  assert.equal(errorCode(again), 'LOCAL_NOT_FOUND');
});

// Without TOKEDEX_MASTER_KEY the rotate would otherwise stop at the missing
// variable: reporting the writer conflict proves the preflight ran before any
// key was resolved, generated or shown.
test('writes refuse while a running gateway owns the store', async (t) => {
  const root = home();
  const store = await seeded(root);
  const env = storeEnv(root, { TOKEDEX_VERIFIER_ROOT_DIR: join(root, '.tokedex', 'auth') });
  const server = spawn(process.execPath, [BUILT_CLI_ENTRY], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  onTestFinished(() => { server.kill('SIGKILL'); rmSync(root, { recursive: true, force: true }); });
  await new Promise<void>((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => { reject(new Error(`the gateway did not listen:\n${output}`)); }, 60_000);
    const read = (chunk: Buffer) => { output += chunk.toString('utf8'); if (output.includes('listening on')) { clearTimeout(timer); resolve(); } };
    server.stdout.on('data', read);
    server.stderr.on('data', read);
    server.once('exit', () => { clearTimeout(timer); reject(new Error(`the gateway exited:\n${output}`)); });
  });
  const before = readFileSync(store, 'utf8');
  for (const mode of ['local-required', 'local-best-effort']) {
    for (const key of [{}, { TOKEDEX_MASTER_KEY: NEW_KEY }]) {
      const label = `${mode}, ${Object.keys(key).length === 0 ? 'no' : 'with'} TOKEDEX_MASTER_KEY`;
      const rotate = await gateway(['master-key', 'rotate'], { ...env, TOKEDEX_CONTROL_JOURNAL_MODE: mode, ...key });
      assert.equal(rotate.code, 7, `${label}\n${rotate.stderr}`);
      assert.match(rotate.stderr, /a running gateway owns this store/u, label);
      assert.match(rotate.stderr, /start it again/u, label);
      assert.match(rotate.stderr, /Nothing was changed/u, label);
      assert.doesNotMatch(rotate.stderr, /Non-interactive `master-key rotate` requires/u, label);
      assert.equal(rotate.stdout, '', label);
      assert.doesNotMatch(rotate.stderr, new RegExp(NEW_KEY, 'u'), label);
    }
  }
  const set = await gateway(['keys', 'set', '--name', 'OPENAI_API_KEY', '--value-stdin'], env, { input: PROVIDER_VALUE });
  assert.equal(set.code, 7, set.stderr);
  assert.doesNotMatch(`${set.stdout}${set.stderr}`, new RegExp(PROVIDER_VALUE, 'u'));
  assert.equal(readFileSync(store, 'utf8'), before, 'a refused write published');
});
