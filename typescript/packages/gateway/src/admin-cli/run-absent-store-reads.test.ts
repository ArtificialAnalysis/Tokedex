// `tokedex-gateway <verb>` reads as a real process in a throwaway home with
// no store: every read refuses and creates nothing. run-store-reads.test.ts
// covers reads of a seeded store.
import assert from 'node:assert/strict';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { walkAdminCommands } from './commands.js';
import { home, environment, gateway, errorCode, requiredArgs } from './run.fixtures.js';

test('reads on an absent store refuse and create nothing', async (t) => {
  const root = home();
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const absent = join(root, 'elsewhere', 'config.json');
  // catalogue check answers what startup would do, and startup creates an absent store: it is checked below.
  const reads = [...walkAdminCommands()].filter((command) => command.effect === 'read' && command.path.join(' ') !== 'catalogue check');
  for (const command of reads) {
    for (const target of [[], ['--store', absent]]) {
      const result = await gateway([...command.path, ...requiredArgs(command.path, root), ...target, '--json'], environment(root));
      assert.equal(result.code, 7, `${command.path.join(' ')}\n${result.stderr}`);
      assert.equal(errorCode(result), 'LOCAL_CONFIGURATION');
    }
  }
  for (const target of [[], ['--store', absent]]) {
    const check = await gateway(['catalogue', 'check', ...target, '--json'], environment(root));
    assert.equal(check.code, 0, check.stderr);
    assert.equal(JSON.parse(check.stdout).data.check.outcome, 'first-start');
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
