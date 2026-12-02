// The local filesystem blob store: the embedded default for the blob port.
// Blobs live under one directory as content-addressed-by-key files with
// owner-only permissions, so a payload written by one process is readable by
// its successor and by nothing else on the box.

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assertBlobKey, type BlobMetadata, type BlobStore, type StoredBlob } from '@tokedex/ports';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const META_SUFFIX = '.meta.json';

interface MetaFile {
  readonly key: string;
  readonly contentType?: string;
  readonly size: number;
  readonly storedAt: number;
}

// Keys are validated paths, but the on-disk name is a digest so a key with a
// hundred segments and a key differing only by case land on any filesystem.
function fileName(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export function createLocalBlobStore(root: string, now: () => number = Date.now): BlobStore {
  async function ensureRoot(): Promise<void> {
    await mkdir(root, { recursive: true, mode: DIR_MODE });
  }

  async function readMeta(key: string): Promise<MetaFile | undefined> {
    try {
      const parsed = JSON.parse(await readFile(join(root, `${fileName(key)}${META_SUFFIX}`), 'utf8')) as MetaFile;
      return parsed.key === key ? parsed : undefined;
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  function metadata(meta: MetaFile): BlobMetadata {
    return { size: meta.size, storedAt: meta.storedAt, ...(meta.contentType === undefined ? {} : { contentType: meta.contentType }) };
  }

  return {
    async put(key, bytes, options) {
      assertBlobKey(key);
      await ensureRoot();
      const name = fileName(key);
      const meta: MetaFile = {
        key,
        size: bytes.byteLength,
        storedAt: now(),
        ...(options?.contentType === undefined ? {} : { contentType: options.contentType }),
      };
      await writeFile(join(root, name), bytes, { mode: FILE_MODE });
      await writeFile(join(root, `${name}${META_SUFFIX}`), JSON.stringify(meta), { mode: FILE_MODE });
      return metadata(meta);
    },
    async get(key) {
      assertBlobKey(key);
      const meta = await readMeta(key);
      if (meta === undefined) return undefined;
      const bytes = new Uint8Array(await readFile(join(root, fileName(key))));
      const stored: StoredBlob = { ...metadata(meta), bytes };
      return stored;
    },
    async head(key) {
      assertBlobKey(key);
      const meta = await readMeta(key);
      return meta === undefined ? undefined : metadata(meta);
    },
    async delete(key) {
      assertBlobKey(key);
      const meta = await readMeta(key);
      if (meta === undefined) return false;
      await rm(join(root, fileName(key)), { force: true });
      await rm(join(root, `${fileName(key)}${META_SUFFIX}`), { force: true });
      return true;
    },
    async list(prefix = '') {
      let names: string[];
      try {
        names = await readdir(root);
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') return [];
        throw error;
      }
      const keys: string[] = [];
      for (const name of names) {
        if (!name.endsWith(META_SUFFIX)) continue;
        const meta = JSON.parse(await readFile(join(root, name), 'utf8')) as MetaFile;
        if (meta.key.startsWith(prefix)) keys.push(meta.key);
      }
      return keys.sort();
    },
  };
}
