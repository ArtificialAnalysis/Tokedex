// `tokedex-gateway <verb>` as a real process against synthetic embedded
// stores in throwaway homes: the writes that take a protected secret.
// run-catalogue-apply.test.ts covers the write that needs an approved preview.
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { PROVIDER_VALUE, home, storeEnv, seeded, gateway, errorCode, files } from './run.fixtures.js';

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

// An invented service-account-shaped JSON credential. Its private key holds spaces even when the JSON is compacted; no key material.
const SERVICE_ACCOUNT = JSON.stringify({ type: 'service_account', project_id: 'synthetic-project', private_key_id: 'synthetic-key-id',
  private_key: 'synthetic private key material with spaces', client_email: 'synthetic-account@synthetic.invalid' });

test('a JSON credential binding takes one JSON object with whitespace inside it, and nothing else', async () => {
  const root = home();
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const store = await seeded(root);
  const env = storeEnv(root);
  const set = (input: string) => gateway(['keys', 'set', '--name', 'VERTEX_SERVICE_ACCOUNT_JSON', '--value-stdin', '--json'], env, { input });
  const accepted = await set(`${SERVICE_ACCOUNT}\n`);
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.deepEqual(JSON.parse(accepted.stdout).data, { binding: { name: 'VERTEX_SERVICE_ACCOUNT_JSON', set: true }, preview: null });
  // Whitespace outside one JSON object is refused as input; a value without whitespace that is not JSON is refused by the binding.
  const spaced = await set('synthetic plain words');
  assert.equal(spaced.code, 2);
  assert.equal(errorCode(spaced), 'USAGE');
  const notJson = await set('synthetic-not-json');
  assert.equal(notJson.code, 2, notJson.stderr);
  assert.equal(errorCode(notJson), 'LOCAL_REQUEST_INVALID');
  // An ordinary bearer refuses the same JSON object, as it refused any whitespace before, and nothing is sealed for it.
  const ordinary = await gateway(['keys', 'set', '--name', 'OPENAI_API_KEY', '--value-stdin', '--json'], env, { input: SERVICE_ACCOUNT });
  assert.equal(ordinary.code, 2, ordinary.stderr);
  assert.equal(errorCode(ordinary), 'LOCAL_REQUEST_INVALID');
  for (const result of [accepted, spaced, notJson, ordinary]) assert.doesNotMatch(`${result.stdout}${result.stderr}`, /synthetic private key|synthetic plain words|synthetic-not-json/u);
  const saved = JSON.parse(readFileSync(store, 'utf8')) as { sealedKeys: Record<string, unknown> };
  assert.deepEqual(Object.keys(saved.sealedKeys), ['VERTEX_SERVICE_ACCOUNT_JSON']);
});
