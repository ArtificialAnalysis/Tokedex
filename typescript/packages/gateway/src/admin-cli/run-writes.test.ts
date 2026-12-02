// `tokedex-gateway <verb>` as a real process against synthetic embedded
// stores in throwaway homes: the writes that need an approved preview or a
// protected secret.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { BUILT_CLI_CHILD_TIMEOUT_MS, BUILT_CLI_ENTRY, runLocal } from '../compiled/built-cli.fixtures.js';
import { PROVIDER_VALUE, home, storeEnv, seeded, gateway, errorCode, files } from './run.fixtures.js';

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
  const document = JSON.parse(readFileSync(catalogue, 'utf8'));
  const expectedPlan = document.detachedPlanDigest;
  assert.ok(expectedPlan);
  delete document.detachedPlanDigest;
  writeFileSync(catalogue, JSON.stringify(document));
  const operatorBytes = readFileSync(store);
  const catalogueBytes = readFileSync(catalogue);
  const preview = await gateway(['catalogue', 'preview', '--json=review'], env);
  assert.equal(preview.code, 0, preview.stderr);
  const exact = JSON.parse(preview.stdout).data.review.reviewDigest;
  assert.match(exact, /^sha256:[a-f0-9]{64}$/u);
  assert.notEqual(exact, stale);
  for (const [args, message] of [
    [[], /requires --acknowledge <reviewDigest>/u],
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

test('a provider credential is read from a protected file or stdin, sealed, and audited as control_cli', async (t) => {
  const root = home();
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const store = await seeded(root);
  const env = storeEnv(root);
  const credential = join(root, 'credential');
  writeFileSync(credential, `${PROVIDER_VALUE}\n`, { mode: 0o644 });
  const exposed = await gateway(['keys', 'set', '--name', 'OPENAI_API_KEY', '--value-file', credential], env);
  assert.equal(exposed.code, 2, 'a group-readable credential file was accepted');
  assert.equal(errorCode(exposed), 'INPUT_UNSAFE');
  chmodSync(credential, 0o600);
  const fromFile = await gateway(['keys', 'set', '--name', 'OPENAI_API_KEY', '--value-file', credential, '--json'], env);
  assert.equal(fromFile.code, 0, fromFile.stderr);
  assert.deepEqual(JSON.parse(fromFile.stdout).data, { binding: { name: 'OPENAI_API_KEY', set: true }, preview: null });
  const fromStdin = await gateway(['keys', 'set', '--name', 'ANTHROPIC_API_KEY', '--value-stdin', '--json'], env, { input: 'synthetic-stdin-value-91be' });
  assert.equal(fromStdin.code, 0, fromStdin.stderr);
  const invalid = await gateway(['keys', 'set', '--name', 'OTHER_KEY', '--value-stdin'], env, { input: 'two words' });
  assert.equal(invalid.code, 2);
  const reserved = await gateway(['keys', 'set', '--name', 'TOKEDEX_VERIFIER_ROOT', '--value-stdin'], env, { input: 'f'.repeat(64) });
  assert.equal(reserved.code, 2, reserved.stderr);
  assert.equal(errorCode(reserved), 'LOCAL_REQUEST_INVALID');
  for (const result of [fromFile, fromStdin, invalid, reserved]) {
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /synthetic-provider-value|synthetic-stdin-value|two words/u);
  }
  const listed = await gateway(['keys', 'list', '--json=bindings'], env);
  assert.deepEqual(JSON.parse(listed.stdout).data, { bindings: [{ name: 'ANTHROPIC_API_KEY' }, { name: 'OPENAI_API_KEY' }] });
  // No plaintext anywhere the gateway writes; the credential file is the operator's own.
  for (const file of files(root).filter((name) => name !== credential)) {
    assert.ok(!readFileSync(file, 'utf8').includes('synthetic-provider-value'), `plaintext in ${file}`);
    assert.ok(!readFileSync(file, 'utf8').includes('synthetic-stdin-value'), `plaintext in ${file}`);
  }
  const saved = JSON.parse(readFileSync(store, 'utf8')) as { sealedKeys: Record<string, unknown> };
  assert.deepEqual(Object.keys(saved.sealedKeys).sort(), ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);
  assert.equal('keys' in saved, false);
  const events = readFileSync(join(dirname(store), 'events', 'control-active.jsonl'), 'utf8').trim().split('\n')
    .map((line) => JSON.parse(line) as { eventType: string; source: string; data: { action?: string }; resource?: { id: string } });
  const requested = events.filter((event) => event.eventType === 'control.change.requested');
  assert.deepEqual(requested.map((event) => [event.source, event.data.action, event.resource?.id]),
    [['control_cli', 'credential.set', 'OPENAI_API_KEY'], ['control_cli', 'credential.set', 'ANTHROPIC_API_KEY']]);
});
