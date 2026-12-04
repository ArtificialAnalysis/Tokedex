import { mkdir } from 'node:fs/promises';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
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
    async readCatalogueBackup(id) {
      const backup = `${cataloguePath}.${backupId(id)}`;
      // A backup is a file the gateway wrote here: never follow a link to, or read, anything else.
      let entry;
      try { entry = lstatSync(backup); } catch (error) { if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined; throw error; }
      if (!entry.isFile()) throw new Error(`the catalogue backup at ${backup} is not a regular file; nothing was changed`);
      return readMaybe(backup);
    },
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
    async transaction(operation, options) {
      if (!existsSync(dirname(path))) {
        const mutation = operation({});
        if (mutation.operator === undefined && mutation.catalogue === undefined && mutation.catalogueBackup === undefined) return mutation.result;
        await mkdir(dirname(path), { recursive: true });
        return store.transaction(operation, options);
      }
      const lock = await acquireExclusiveFileLock(`${path}.lock`);
      try {
        // No lock spans these files and the embedded access store, a separate SQLite file, so a key write can still
        // land between this re-read and the rename. File mode is one host, where the operator who runs catalogue apply
        // is the one who edits keys; the re-read narrows the window to this transaction.
        await options?.underAccessLock?.(undefined);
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
  if (!/^(?:unreadable|replaced)-[0-9a-f]{16,64}$/u.test(id)) throw new Error('invalid catalogue backup identity');
  return id;
}

function readMaybe(path: string): string | undefined {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}
