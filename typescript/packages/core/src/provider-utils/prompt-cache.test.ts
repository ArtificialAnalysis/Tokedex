import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'vitest';
import { promptCacheAffinity } from './prompt-cache.js';

test('prompt-cache affinity preserves framed UTF-16, including unpaired surrogates', async () => {
  const cases = [
    ['fixture-provider', 'fixture-model', 'fixture-owner', 'fixture-key'],
    ['fixture-provider', 'fixture-model', 'a:b', 'c'],
    ['fixture-provider', 'fixture-model', 'a', 'b:c'],
    ['fixture-provider', 'fixture-model', 'fixture-owner', '\ud800'],
    ['fixture-provider', 'fixture-model', 'fixture-owner', '\ud801'],
    ['fixture-provider', 'fixture-model', 'fixture-owner', '🔑'],
    ['fixture-provider', 'fixture-model', '', ''],
  ] as const;
  const values = [];
  for (const parts of cases) {
    const hash = createHash('sha256');
    for (const part of ['prompt-cache-affinity.v1', ...parts]) {
      const bytes = Buffer.alloc(4 + 2 * part.length);
      bytes.writeUInt32BE(part.length);
      for (let index = 0; index < part.length; index++) bytes.writeUInt16BE(part.charCodeAt(index), 4 + 2 * index);
      hash.update(bytes);
    }
    const affinity = await promptCacheAffinity(parts[0], parts[1], parts[2], parts[3]);
    assert.equal(affinity, hash.digest('hex'));
    values.push(affinity);
  }
  assert.equal(new Set(values).size, cases.length);
});
