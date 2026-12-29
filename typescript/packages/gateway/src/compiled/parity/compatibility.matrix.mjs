// The gateway and selected SDKs replay the same committed scenarios. A focused
// run may use earlier gateway probes for ranking but checks just one SDK case.
import { test, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { seededTemplate } from '../../config/seeded-store.fixtures.js';
import { embedded } from './catalogue-sdk.fixtures.mjs';
import { inventory, reference, credentials, issuers, token } from './catalogue-reference.fixtures.mjs';
import { batches, partitions, focusedCase, languages } from '../../../../../../conformance/parity/compatibility/inventory.mjs';
import { verifier } from './catalogue-results.fixtures.mjs';

const root = process.env.TOKEDEX_PARITY_MATRIX;
assert.ok(root, 'Run the compatibility driver from the parity guide');
const filter = process.env.TOKEDEX_PARITY_CASE;
const drivers = process.env.TOKEDEX_PARITY_LANGUAGES?.split(',') ?? languages;
if (!filter) assert.deepEqual(drivers, languages, 'full parity requires every language');
else {
  assert.ok(!process.env.CI || process.env.GITHUB_EVENT_NAME === 'workflow_dispatch', 'Automatic CI requires full parity');
  assert.ok(drivers.length && drivers.every((d) => languages.includes(d)), 'invalid SDK language');
}
// CI gives each half of the batches a runner. Without a half, compare them all.
const half = process.env.TOKEDEX_PARITY_HALF || undefined;
assert.ok(!half || (!filter && ['1', '2'].includes(half)), 'invalid half');
function* work(data) {
  let index = 0;
  for (const rows of batches(data)) {
    if (!filter) {
      if (!half || index % 2 === half - 1) yield [index, rows];
    }
    else {
      const row = focusedCase(rows, filter);
      if (row) {
        yield [index, [row]];
        return;
      }
    }
    index++;
  }
  assert.ok(!filter, 'Unknown SDK case ID');
}

if (process.env.TOKEDEX_PARITY_PHASE === 'verify') {
  // Independently enumerate the expected checks even if a worker lost a batch.
  const data = inventory();
  const check = verifier(root, data, process.env.TOKEDEX_PARITY_REPORT, filter, drivers);
  test.each([...work(data)])('Compare SDK observations in batch %i', (index, rows) => check.batch(index, rows));
  afterAll(() => check.finish(process.env.TOKEDEX_PARITY_DRIVERS === 'complete'));
} else {
  const shards = Number(process.env.MATRIX_SHARDS ?? 1);
  const shard = Number(process.env.MATRIX_INDEX ?? 0);
  assert.ok(Number.isInteger(shards) && Number.isInteger(shard) && shard >= 0 && shard < shards, 'invalid worker');
  const run = drivers.includes('typescript') && embedded(credentials, issuers, token);
  let live;
  beforeAll(async () => {
    if (!shard)
      writeFileSync(root + '/settings.json', JSON.stringify({ credentials, issuers: [...issuers] }), {
        mode: 0o600,
        flag: 'wx',
      });
    live = await reference();
  });
  afterAll(async () => live?.close());
  function write(file, rows) {
    writeFileSync(root + '/' + file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600, flag: 'wx' });
  }
  // Publish one private input per worker, preserving Map keys and object
  // references within each fallback cohort. No recorded results are shared.
  const inputs = await seededTemplate('reference-inputs', async (directory) => {
    for (const [i, entries] of partitions(work(inventory()), shards).entries())
      writeFileSync(join(directory, String(i)), serialize(entries), { mode: 0o600, flag: 'wx' });
  }, root);
  const partition = deserialize(readFileSync(join(inputs, String(shard))));
  test.each(partition)('Replay gateway requests in batch %i', async (index, rows) => {
    const result = await live.batch(rows);
    write(index + '.jsonl', result);
    if (!run) return;
    const actual = [];
    for (const row of result) actual.push(await run(row));
    write(index + '.typescript.jsonl', actual);
  });
}
