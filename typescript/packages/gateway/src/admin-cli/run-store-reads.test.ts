// `tokedex-gateway <verb>` reads as a real process against a synthetic embedded
// store in a throwaway home: which backends a read opens.
// run-absent-store-reads.test.ts covers reads with no store, and
// run-stores.test.ts --json and writes.
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { onTestFinished, test } from 'vitest';
import { home, storeEnv, seeded, gateway, errorCode } from './run.fixtures.js';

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
