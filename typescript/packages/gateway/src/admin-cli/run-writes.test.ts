// `tokedex-gateway <verb>` as a real process against synthetic embedded
// stores in throwaway homes: the writes that need an approved preview or a
// protected secret.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { BUILT_CLI_CHILD_TIMEOUT_MS, BUILT_CLI_ENTRY, runLocal } from '../compiled/built-cli.fixtures.js';
import { PROVIDER_VALUE, home, storeEnv, seeded, gateway, errorCode, files, retire } from './run.fixtures.js';

function dropStoredPlan(catalogue: string): string {
  const { detachedPlanDigest, ...document } = JSON.parse(readFileSync(catalogue, 'utf8'));
  assert.ok(detachedPlanDigest);
  writeFileSync(catalogue, JSON.stringify(document));
  return detachedPlanDigest;
}

function installGatewayPackage(target: string): void {
  const installed = dirname(dirname(BUILT_CLI_ENTRY));
  mkdirSync(target, { recursive: true });
  cpSync(join(installed, 'dist'), join(target, 'dist'), { recursive: true });
  copyFileSync(join(installed, 'package.json'), join(target, 'package.json'));
  symlinkSync(join(installed, 'node_modules'), join(target, 'node_modules'), 'dir');
}

function startupGuidance(entry: string, cwd: string, env: Record<string, string>, timeout = BUILT_CLI_CHILD_TIMEOUT_MS): Promise<string> {
  const startup = spawn(process.execPath, [entry, '--quickstart'], {
    cwd, env, stdio: ['ignore', 'ignore', 'pipe'], timeout,
  });
  return new Promise<string>((resolve, reject) => {
    let output = '';
    startup.stderr.on('data', (chunk: Buffer) => {
      output += String(chunk);
      if (output.includes('upgrade this gateway or restore a backup instead.')) startup.kill();
    });
    startup.once('error', reject);
    startup.once('close', () => resolve(output));
  });
}

test('the startup recovery commands run in order from the public repository root and use its .env store', async () => {
  const root = home();
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const store = await seeded(root);
  const catalogue = join(dirname(store), 'catalogue.json');
  const detachedPlanDigest = dropStoredPlan(catalogue);
  const operatorBytes = readFileSync(store);
  const catalogueBytes = readFileSync(catalogue);

  const cwd = join(root, 'checkout');
  const packagePath = 'typescript/packages/gateway';
  const entry = `${packagePath}/dist/cli.js`;
  installGatewayPackage(join(cwd, packagePath));
  writeFileSync(join(cwd, '.env'), `TOKEDEX_STATE_DIR=${JSON.stringify(dirname(store))}\n`);
  const emptyHome = join(root, 'empty-home');
  mkdirSync(emptyHome);
  const env = storeEnv(emptyHome);
  const log = await startupGuidance(entry, cwd, env);
  const commands = [...log.matchAll(/^ {3}(node .* catalogue .+)$/gmu)].map((match) => match[1]);
  const node = `node --env-file-if-exists=.env ${entry} catalogue`;
  assert.deepEqual(commands, [
    `${node} status --json`, `${node} preview`, `${node} apply --acknowledge '<reviewDigest>'`,
  ], log);
  const run = (command: string) => JSON.parse(execFileSync('sh', ['-ec', command], {
    cwd, env, encoding: 'utf8', timeout: BUILT_CLI_CHILD_TIMEOUT_MS,
  })).data;
  const { status } = run(commands[0]!);
  assert.equal(status.recoveryRequired, true);
  assert.ok(status.message.includes(catalogue));
  const { review } = run(commands[1]!);
  assert.equal(review.store, store);
  assert.match(review.reviewDigest, /^sha256:[a-f0-9]{64}$/u);
  assert.deepEqual(readFileSync(store), operatorBytes);
  assert.deepEqual(readFileSync(catalogue), catalogueBytes);
  run(commands[2]!.replace('<reviewDigest>', review.reviewDigest));
  assert.deepEqual(readFileSync(store), operatorBytes);
  assert.equal(JSON.parse(readFileSync(catalogue, 'utf8')).detachedPlanDigest, detachedPlanDigest);
});

test('the npm bin with --quickstart prints package recovery commands for its .env store', async () => {
  const root = home();
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const store = await seeded(root);
  const catalogue = join(dirname(store), 'catalogue.json');
  dropStoredPlan(catalogue);
  const cwd = join(root, 'install');
  const pkg = join(cwd, 'node_modules', '@tokedex', 'gateway');
  installGatewayPackage(pkg);
  const bin = join(cwd, 'node_modules', '.bin', 'tokedex-gateway');
  mkdirSync(dirname(bin));
  const cli = join(pkg, 'dist', 'cli.js');
  chmodSync(cli, 0o755);
  symlinkSync(cli, bin);
  writeFileSync(join(cwd, '.env'), `TOKEDEX_STATE_DIR=${JSON.stringify(dirname(store))}\n`);
  const emptyHome = join(root, 'empty-home');
  mkdirSync(emptyHome);
  const env = storeEnv(emptyHome, { PATH: [dirname(bin), process.env.PATH ?? ''].join(delimiter) });

  const log = await startupGuidance(bin, cwd, env);
  assert.match(log, /1\. Check catalogue status \(read-only, Node package\)\./u);
  assert.doesNotMatch(log, /Node source|node_modules/u);
  const commands = [...log.matchAll(/^ {3}(.+ catalogue status --json)$/gmu)].map((match) => match[1]);
  assert.equal(commands.length, 1, log);
  const output = execFileSync('sh', ['-ec', commands[0]!], { cwd, env, encoding: 'utf8', timeout: BUILT_CLI_CHILD_TIMEOUT_MS });
  const { status } = JSON.parse(output).data;
  assert.equal(status.recoveryRequired, true);
  assert.ok(status.message.includes(catalogue));
});

test.each(['schema-unreadable', 'readable predecessor'] as const)(
  'the printed recovery for a %s works from the repository root', async (mode) => {
    // Readable recovery may compile both the installed and stored catalogues.
    const timeout = 90_000;
    const root = home();
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
    const store = await seeded(root);
    const catalogue = join(dirname(store), 'catalogue.json');
    const document = JSON.parse(readFileSync(catalogue, 'utf8'));
    const cwd = join(root, 'checkout');
    const packagePath = 'typescript/packages/gateway';
    const entry = `${packagePath}/dist/cli.js`;
    installGatewayPackage(join(cwd, packagePath));
    if (mode === 'schema-unreadable') {
      writeFileSync(catalogue, JSON.stringify({ ...document, schemaVersion: 'synthetic-obsolete' }));
    } else {
      retire(store, 'synthetic-retired-model');
      const predecessor = JSON.parse(readFileSync(catalogue, 'utf8')).digest;
      const directory = join(cwd, packagePath, 'dist', 'compiled');
      const module = join(directory, 'installed-authority.js');
      const original = readFileSync(module, 'utf8');
      // Only the predecessor list is varied in this disposable package. Its
      // actual compiler and installed authority still admit both catalogues.
      const installed = '@tokedex/provider-runtime-assets/installed-authoring';
      assert.ok(original.includes(installed));
      writeFileSync(module, original.replace(installed, './rebuild-fixture-authoring.js'));
      writeFileSync(join(directory, 'rebuild-fixture-authoring.js'), [
        `export { getInstalledAuthoring } from '${installed}';`,
        `export const getSupportedCataloguePredecessors = () => (${JSON.stringify({ target: document.digest, predecessors: [{ digest: predecessor }] })});`,
      ].join('\n'));
    }
    if (mode === 'readable predecessor') writeFileSync(join(cwd, '.env'), `TOKEDEX_STATE_DIR=${JSON.stringify(dirname(store))}\n`);
    const emptyHome = join(root, 'empty-home');
    mkdirSync(emptyHome);
    const env = storeEnv(emptyHome, mode === 'schema-unreadable' ? { TOKEDEX_STATE_DIR: dirname(store) } : {});
    const before = { operator: readFileSync(store), catalogue: readFileSync(catalogue) };
    const log = await startupGuidance(entry, cwd, env, timeout);
    assert.match(log, mode === 'readable predecessor' ? /recognized predecessor\. This upgrade needs review/u : /unrecognized or incompatible/u);
    const statusCommand = log.match(/^ {3}(node .* catalogue status --json)$/mu)?.[1];
    const rebuildCommand = log.match(/^ {3}(node .* catalogue rebuild --acknowledge [a-f0-9]{64})$/mu)?.[1];
    const prefix = `node --env-file-if-exists=.env ${entry} catalogue`;
    const digest = createHash('sha256').update(before.catalogue).digest('hex');
    assert.equal(statusCommand, `${prefix} status --json`, log);
    if (mode === 'readable predecessor') {
      // A readable catalogue is replaced only through preview and apply: no rebuild is offered, and one is refused.
      assert.equal(rebuildCommand, undefined, log);
      assert.ok(log.includes(`${prefix} apply --acknowledge '<reviewDigest>'`), log);
      const refused = spawnSync('sh', ['-ec', `${prefix} rebuild --acknowledge ${digest} --json`], { cwd, env, encoding: 'utf8', timeout });
      assert.equal(refused.status, 7, refused.stderr);
      assert.match(refused.stderr, /the stored catalogue is readable; use catalogue preview and catalogue apply --acknowledge <reviewDigest>/u);
      assert.deepEqual({ operator: readFileSync(store), catalogue: readFileSync(catalogue) }, before);
      return;
    }
    assert.equal(rebuildCommand, `${prefix} rebuild --acknowledge ${digest}`, log);
    assert.ok(log.includes(`File digest for rebuild: ${digest}`));
    assert.match(log, /Stored catalogue revision: (?:sha256:|unknown)/u);
    assert.ok(log.includes('.env is optional'));
    const run = (command: string) => JSON.parse(execFileSync('sh', ['-ec', command], {
      cwd, env, encoding: 'utf8', timeout,
    })).data;
    const { status } = run(statusCommand);
    assert.equal(status.recoveryRequired, true);
    assert.ok(status.message.includes(rebuildCommand));
    assert.deepEqual(readFileSync(catalogue), before.catalogue);
    if (mode === 'schema-unreadable') {
      const failed = spawnSync('sh', ['-ec', `${prefix} apply --acknowledge sha256:${'0'.repeat(64)} --json`], {
        cwd, env, encoding: 'utf8', timeout,
      });
      assert.equal(failed.status, 7, failed.stderr);
      const { error } = JSON.parse(failed.stderr.trim().split('\n').at(-1)!);
      assert.equal(error.code, 'LOCAL_CONFIGURATION');
      assert.ok(error.hint.includes(statusCommand));
      assert.match(error.hint, /copy the exact catalogue rebuild --acknowledge command/u);
      assert.deepEqual(readFileSync(catalogue), before.catalogue);
    }
    const { outcome } = run(rebuildCommand);
    assert.equal(outcome.recovery.reason, 'schema');
    assert.equal(outcome.recovery.hash, digest);
    assert.equal(outcome.recovery.backup, `${catalogue}.unreadable-${digest.slice(0, 16)}`);
    assert.deepEqual(readFileSync(outcome.recovery.backup), before.catalogue);
    const repaired = run(statusCommand).status;
    assert.equal(repaired.recoveryRequired, undefined);
    assert.equal(repaired.recovery.hash, digest);
    assert.deepEqual(readFileSync(store), before.operator);
  },
);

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
