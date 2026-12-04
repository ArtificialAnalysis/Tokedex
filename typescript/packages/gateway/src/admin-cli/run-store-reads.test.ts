// `tokedex-gateway <verb>` reads as a real process against synthetic embedded
// stores in throwaway homes: which backends a read opens, and that it refuses
// when its store is absent. run-stores.test.ts covers --json and writes.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { walkAdminCommands } from './commands.js';
import { home, environment, storeEnv, seeded, gateway, errorCode, requiredArgs } from './run.fixtures.js';

test('reads on an absent store refuse and create nothing', async (t) => {
  const root = home();
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const absent = join(root, 'elsewhere', 'config.json');
  const reads = [...walkAdminCommands()].filter((command) => command.effect === 'read');
  for (const command of reads) {
    for (const target of [[], ['--store', absent]]) {
      const result = await gateway([...command.path, ...requiredArgs(command.path, root), ...target, '--json'], environment(root));
      assert.equal(result.code, 7, `${command.path.join(' ')}\n${result.stderr}`);
      assert.equal(errorCode(result), 'LOCAL_CONFIGURATION');
    }
  }
  assert.deepEqual(readdirSync(root), [], 'an absent-store read created state');
  const relative = await gateway(['keys', 'list', '--store', 'relative/config.json'], environment(root));
  assert.equal(relative.code, 2);
  const database = await gateway(['keys', 'list', '--store', absent], environment(root, { TOKEDEX_DATABASE_URL: 'postgres://synthetic:synthetic@127.0.0.1:1/synthetic' }));
  assert.equal(database.code, 7, database.stderr);
  assert.doesNotMatch(database.stderr, /synthetic:synthetic/u);
  const migrate = await gateway(['migrate', '--json'], environment(root));
  assert.equal(migrate.code, 7);
  assert.equal(errorCode(migrate), 'LOCAL_CONFIGURATION');
  assert.deepEqual(readdirSync(root), []);
});

test('reads open the backends without migrating, whatever the environment sets for writes', async (t) => {
  const root = home();
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const store = await seeded(root);
  // An invalid mode refuses any open that takes its migration mode from the environment.
  const env = storeEnv(root, { TOKEDEX_DATABASE_MIGRATE: 'synthetic-mode' });
  for (const args of [['keys', 'list'], ['admin', 'capabilities'], ['addresses', 'list'], ['model-groups', 'list'],
    ['model-group-strategies', 'list'], ['catalogue', 'status'], ['catalogue', 'preview']]) {
    const result = await gateway([...args, '--json'], env);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stderr}`);
  }
  const before = readFileSync(store, 'utf8');
  for (const args of [['model-groups', 'remove', '--id', 'synthetic-absent-group'], ['catalogue', 'apply', '--acknowledge', `sha256:${'0'.repeat(64)}`]]) {
    const write = await gateway([...args, '--json'], env);
    assert.equal(write.code, 7, `${args.join(' ')}\n${write.stderr}`);
    assert.equal(errorCode(write), 'LOCAL_CONFIGURATION');
  }
  assert.equal(readFileSync(store, 'utf8'), before);
});
