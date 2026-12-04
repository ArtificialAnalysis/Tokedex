import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createPostgresConfigDocumentPairStore } from '@tokedex/adapter-postgres';
import { createFileDocumentPairStore } from './file-document-pair.js';

const digest = '0123456789abcdef';
// The identity is checked before any storage is touched, so neither store needs a backend here.
const stores = {
  file: createFileDocumentPairStore('/synthetic/config.json'),
  postgres: createPostgresConfigDocumentPairStore({} as never, { location: 'synthetic' }),
};

for (const [name, store] of Object.entries(stores)) {
  test(`the ${name} document store names rebuild and replacement backups and refuses any other identity`, () => {
    assert.match(store.catalogueBackupLocation(`unreadable-${digest}`), /unreadable-0123456789abcdef$/u);
    assert.match(store.catalogueBackupLocation(`replaced-${digest}`), /replaced-0123456789abcdef$/u);
    for (const id of [`restored-${digest}`, `replaced-${digest.slice(1)}`, `replaced-${digest}/../x`]) {
      assert.throws(() => store.catalogueBackupLocation(id), /invalid catalogue backup identity/);
    }
  });
}
