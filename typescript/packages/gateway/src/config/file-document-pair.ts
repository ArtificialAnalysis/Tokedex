import { mkdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { acquireExclusiveFileLock, durablePublishSync } from '@tokedex/credential-envelope-file';
import type { ConfigDocumentPair, ConfigDocumentPairStore } from '@tokedex/ports';

export function createFileDocumentPairStore(path: string): ConfigDocumentPairStore {
  const file = basename(path);
  const cataloguePath = join(dirname(path), file === 'config.json' ? 'catalogue.json' : `${file.replace(/\.json$/u, '')}.catalogue.json`);
  if (path === cataloguePath) throw new Error('operator and catalogue paths must differ');
  const store: ConfigDocumentPairStore = {
    location: path,
    catalogueLocation: cataloguePath,
    catalogueBackupLocation: (id) => `${cataloguePath}.${backupId(id)}`,
    async read() {
      const readPair = (): ConfigDocumentPair => {
        const operator = readMaybe(path);
        const catalogue = readMaybe(cataloguePath);
        return { ...(operator === undefined ? {} : { operator }), ...(catalogue === undefined ? {} : { catalogue }) };
      };
      let previous = readPair();
      while (true) {
        const current = readPair();
        if (current.operator === previous.operator && current.catalogue === previous.catalogue) return current;
        previous = current;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    },
    async transaction(operation) {
      if (!existsSync(dirname(path))) {
        const mutation = operation({});
        if (mutation.operator === undefined && mutation.catalogue === undefined && mutation.catalogueBackup === undefined) return mutation.result;
        await mkdir(dirname(path), { recursive: true });
        return store.transaction(operation);
      }
      const lock = await acquireExclusiveFileLock(`${path}.lock`);
      try {
        const operator = readMaybe(path);
        const catalogue = readMaybe(cataloguePath);
        const mutation = operation({ ...(operator === undefined ? {} : { operator }), ...(catalogue === undefined ? {} : { catalogue }) });
        if (mutation.catalogueBackup !== undefined) {
          const backup = store.catalogueBackupLocation(mutation.catalogueBackup.id);
          const existing = readMaybe(backup);
          if (existing !== undefined && existing !== mutation.catalogueBackup.document) throw new Error('catalogue backup collision');
          if (existing === undefined) durablePublishSync(backup, mutation.catalogueBackup.document, { mode: 'no-clobber', fileMode: 0o600 });
        }
        // Catalogue first: an interrupted first setup leaves no operator document.
        if (mutation.catalogue !== undefined && mutation.catalogue !== catalogue) {
          durablePublishSync(cataloguePath, mutation.catalogue, { mode: 'replace', fileMode: 0o600 });
        }
        if (mutation.operator !== undefined && mutation.operator !== operator) {
          durablePublishSync(path, mutation.operator, { mode: 'replace', fileMode: 0o600 });
        }
        return mutation.result;
      } finally {
        await lock.release();
      }
    },
  };
  return store;
}

function backupId(id: string): string {
  if (!/^unreadable-[0-9a-f]{16,64}$/u.test(id)) throw new Error('invalid catalogue backup identity');
  return id;
}

function readMaybe(path: string): string | undefined {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}
