import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'vitest';

test('gateway manifest leaves HTTP contracts to workspace compiler paths and preserves JS-only exports', async () => {
  const source = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(source.exports['./http-types'], undefined);
  assert.deepEqual(source.exports['.'], { import: './dist/index.js' });
  assert.deepEqual(source.exports['./compiled/node'], { import: './dist/compiled/node.js' });
  assert.doesNotMatch(JSON.stringify(source.exports), /http-types|tokedex-workspace/u);
});
