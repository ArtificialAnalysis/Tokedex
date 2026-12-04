import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { createInMemoryAuditJournal } from '@tokedex/ports';
import { readCatalogueKeyScopes } from './catalogue-key-scopes.js';
import { predecessorStore } from './predecessor-store.fixtures.js';
import { runAdminCommand } from '../compiled/admin-command.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { createBackendsFromEnv } from '../runtime/backends.js';

async function withFileBackends(run: (open: () => ReturnType<typeof createBackendsFromEnv>, dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'catalogue-key-scopes-'));
  try {
    await run(() => createBackendsFromEnv({}, { installed: defaultTestAuthority(), warn: () => undefined, storePath: join(dir, 'config.json') }), dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Each file's name, mode and bytes, the -shm lock index included: a reader that opened the store would change its read marks. */
async function contents(dir: string) {
  const names = (await readdir(dir)).sort();
  return Promise.all(names.map(async (name) => [name, (await stat(join(dir, name))).mode, (await readFile(join(dir, name))).toString('base64')] as const));
}

test('catalogue preview over a missing embedded access store creates nothing and stops for review', async () => {
  await withFileBackends(async (open, dir) => {
    const backends = await open();
    try {
      const before = await contents(dir);
      const f = await predecessorStore(defaultTestAuthority().authoring);
      const preview = JSON.parse(await runAdminCommand(['preview'], { ...backends, configStore: f.open(), auditJournal: createInMemoryAuditJournal() }, f.env, f.current)) as { verdict: string; reasons: string[] };
      assert.equal(preview.verdict, 'review');
      assert.deepEqual(preview.reasons, ['This gateway could not read API key scopes from the access store, so it cannot check whether a key would lose a model.']);
      assert.deepEqual(await contents(dir), before, 'no access store file or sidecar is created');
    } finally {
      await backends.close();
    }
  });
});

for (const live of [false, true]) {
  test(`the review reads an embedded access store ${live ? 'a gateway holds open' : 'no gateway holds open'} without changing it`, async () => {
    await withFileBackends(async (open, dir) => {
      const writer = await open();
      await writer.openAccess();
      if (!live) await writer.close();
      try {
        const before = await contents(dir);
        const reader = await open();
        try {
          assert.deepEqual(await readCatalogueKeyScopes(() => reader.openAccessForReview()), []);
        } finally {
          await reader.close();
        }
        assert.deepEqual(await contents(dir), before);
      } finally {
        if (live) await writer.close();
      }
    });
  });
}

test('an embedded access store whose schema is not the current one is refused, so the review stops', async () => {
  await withFileBackends(async (open, dir) => {
    const { DatabaseSync } = await import('node:sqlite');
    const older = new DatabaseSync(join(dir, 'access.sqlite'));
    older.exec("CREATE TABLE aa_migrations (namespace TEXT NOT NULL, name TEXT NOT NULL, applied_at TEXT NOT NULL, PRIMARY KEY (namespace, name)) STRICT");
    older.close();
    const before = await contents(dir);
    const reader = await open();
    try {
      assert.equal(await readCatalogueKeyScopes(() => reader.openAccessForReview()), 'unavailable');
    } finally {
      await reader.close();
    }
    assert.deepEqual(await contents(dir), before);
  });
});

test('an embedded access store with a write-ahead log but no shared-memory file is read from a private copy, creating nothing beside it', async () => {
  await withFileBackends(async (open, dir) => {
    const writer = await open();
    await writer.openAccess();
    try {
      // A copied or crashed volume: the database and its -wal, without the -shm.
      await withFileBackends(async (openCopy, copy) => {
        for (const name of ['access.sqlite', 'access.sqlite-wal']) await copyFile(join(dir, name), join(copy, name));
        const before = await contents(copy);
        assert.deepEqual(before.map(([name]) => name), ['access.sqlite', 'access.sqlite-wal']);
        const reader = await openCopy();
        try {
          assert.deepEqual(await readCatalogueKeyScopes(() => reader.openAccessForReview()), []);
        } finally {
          await reader.close();
        }
        assert.deepEqual(await contents(copy), before, 'no -shm or other file is created');
      });
    } finally {
      await writer.close();
    }
  });
});
