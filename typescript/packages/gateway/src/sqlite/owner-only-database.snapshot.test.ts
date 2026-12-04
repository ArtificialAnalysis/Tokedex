import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test, vi } from 'vitest';

afterEach(() => { vi.doUnmock('./load-database-sync.js'); vi.resetModules(); });

test('a read-only open that fails to open its private copy removes the copy', async () => {
  vi.doMock('./load-database-sync.js', () => ({ loadDatabaseSync: async () => class { constructor() { throw new Error('synthetic open failure'); } } }));
  const { openOwnerOnlyDatabase } = await import('./owner-only-database.js');
  const dir = await mkdtemp(join(tmpdir(), 'owner-only-snapshot-'));
  const copies = async () => (await readdir(tmpdir())).filter((name) => name.startsWith('tokedex-sqlite-read-')).sort();
  try {
    await writeFile(join(dir, 'store.sqlite'), 'synthetic');
    await writeFile(join(dir, 'store.sqlite-wal'), 'synthetic');
    const before = await copies();
    await assert.rejects(openOwnerOnlyDatabase({ path: join(dir, 'store.sqlite'), synchronous: 'FULL', readOnly: true, initialize: () => {} }), /synthetic open failure/u);
    assert.deepEqual(await copies(), before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
