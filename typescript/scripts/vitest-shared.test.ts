import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { test } from 'vitest';

import { testConcurrency } from '../vitest.concurrency.mjs';

test('a TypeScript program a test starts stays out of the tsx cache every checkout shares', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tsx-cache-'));
  try {
    const program = join(directory, 'program.ts');
    writeFileSync(program, "const answer: string = 'ran'; process.stdout.write(answer);\n");
    const run = (env: NodeJS.ProcessEnv) => execFileSync(process.execPath, ['--import', 'tsx', program], { encoding: 'utf8', env: { ...process.env, TMPDIR: directory, ...env } });
    const caches = () => readdirSync(directory).filter((name) => name.startsWith('tsx-'));

    assert.equal(run({}), 'ran');
    assert.deepEqual(caches(), []);
    assert.equal(run({ TSX_DISABLE_CACHE: '' }), 'ran');
    assert.equal(caches().length, 1, 'the cache is where this test looks for it');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a local run takes a quarter of the cores unless told otherwise, and CI keeps its own default', () => {
  assert.equal(testConcurrency({ env: {}, cores: 16 }), 4);
  assert.equal(testConcurrency({ env: {}, cores: 4 }), 2, 'one worker would run a whole suite in series');
  assert.equal(testConcurrency({ env: { AA_TEST_CONCURRENCY: '12' }, cores: 16 }), 12);
  assert.equal(testConcurrency({ env: { CI: 'true', AA_TEST_CONCURRENCY: '12' }, cores: 16 }), 12);
  assert.equal(testConcurrency({ env: { CI: 'true' }, cores: 16 }), undefined);
  for (const AA_TEST_CONCURRENCY of ['', '0', '1.5', 'all']) {
    assert.throws(() => testConcurrency({ env: { AA_TEST_CONCURRENCY } }), /must be a positive integer/);
  }
});
