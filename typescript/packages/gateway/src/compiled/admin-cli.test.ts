import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { onTestFinished, test } from 'vitest';
import { runBuiltCli } from './built-cli.fixtures.js';


test('built administration help precedes store, environment and shared-backend initialization', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aa-admin-help-'));
  const invalidHome = join(dir, 'not-a-directory');
  await writeFile(invalidHome, 'unchanged');
  const importGuard = join(dir, 'guard-authority-import.mjs');
  await writeFile(importGuard, `import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, nextResolve) {
  const result = nextResolve(specifier, context);
  if (/provider-runtime-assets\\/dist\\/(compiled-(?:runtime-)?authority|compiled-authoring)\\.js$/.test(result.url))
    throw new Error('help must not load the serving catalogue');
  return result;
} });`);
  let connections = 0;
  const trap = createServer((socket) => { connections++; socket.destroy(); });
  trap.listen(0, '127.0.0.1');
  await once(trap, 'listening');
  onTestFinished(async () => {
    await new Promise<void>((resolve) => trap.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const address = trap.address();
  assert.ok(address && typeof address === 'object');
  const profiles = [
    { HOME: invalidHome, USERPROFILE: invalidHome, NODE_OPTIONS: `--import=${importGuard}` },
    { HOME: dir, USERPROFILE: dir, TOKEDEX_DATABASE_URL: `postgres://synthetic:synthetic@127.0.0.1:${address.port}/synthetic`,
      TOKEDEX_DATABASE_MIGRATE: 'auto', TOKEDEX_VERIFIER_ROOT: 'e'.repeat(64), TOKEDEX_FINGERPRINT_KEY: 'f'.repeat(64), TOKEDEX_KEK_DIR: join(dir, 'kek'), NODE_OPTIONS: `--import=${importGuard}` },
  ];
  for (const env of profiles) {
    for (const args of [['--help'], ['catalogue', '--help'], ['catalogue', '--store', join(dir, 'unopened.json')], ['catalogue', 'rebuild', '--store', 'invalid-relative-path', '--help'],
      ['master-key', 'rotate', '--help'], ['migrate', '--help'], ['keys', 'set', '--help', '--json']]) {
      const help = await runBuiltCli(args, env);
      assert.match(help.stdout, args[0] === '--help' ? /tokedex-gateway catalogue rebuild  / : /Usage:|"schemaVersion": "tokedex-gateway\.admin-help\.v1"/, args.join(' '));
      assert.equal(help.stderr, '');
    }
  }
  await assert.rejects(runBuiltCli(['unknown-command'], profiles[0]!), /unknown command "unknown-command"/);
  await assert.rejects(runBuiltCli(['master-key', 'rotate', 'unexpected'], profiles[0]!), (error: { code?: number; stderr?: string }) =>
    error.code === 2 && /"code":"USAGE"/.test(error.stderr ?? '') && !(error.stderr ?? '').includes('unexpected'));
  assert.equal(connections, 0, 'help must never connect to the configured database or attempt migrations');
  assert.deepEqual((await readdir(dir)).sort(), ['guard-authority-import.mjs', 'not-a-directory'], 'help creates no state, custody or audit files');
  assert.equal(await readFile(invalidHome, 'utf8'), 'unchanged');
});
