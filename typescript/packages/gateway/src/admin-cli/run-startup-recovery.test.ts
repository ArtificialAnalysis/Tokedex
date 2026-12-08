// `tokedex-gateway <verb>` as a real process against synthetic embedded
// stores in throwaway homes: the recovery commands startup prints for a
// catalogue that needs review, run as printed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { BUILT_CLI_CHILD_TIMEOUT_MS } from '../compiled/built-cli.fixtures.js';
import { home, storeEnv, seeded, dropStoredPlan, installGatewayPackage, startupGuidance } from './run.fixtures.js';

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
