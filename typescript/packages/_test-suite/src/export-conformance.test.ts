// The committed conformance vectors match what export-conformance.ts generates
// from the TypeScript sources of truth. Each file is a file snapshot, so a
// change that moves a vector fails here and `pnpm export:conformance`
// (`vitest -u`) rewrites it. A committed vector the export no longer writes
// fails too, outside the hand-authored sets it does not own; an update run
// deletes it, as the export once did.
import { readdirSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

import { conformanceVectorFiles, NOT_EXPORTER_OWNED, VECTORS_DIR } from './export-conformance.js';

const REPOSITORY_ROOT = join(VECTORS_DIR, '..', '..');
const files = await conformanceVectorFiles();

/** Committed vector files the export owns: everything under conformance/vectors but the hand-authored sets. */
function ownedVectorFiles(directory = VECTORS_DIR): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (directory === VECTORS_DIR && NOT_EXPORTER_OWNED.includes(entry.name)) return [];
    return entry.isDirectory() ? ownedVectorFiles(path) : [path];
  });
}

/** Whether this run rewrites snapshots (`vitest -u`). */
function updating(): boolean {
  const state = expect.getState().snapshotState as unknown as { _updateSnapshot?: string };
  return state._updateSnapshot === 'all';
}

describe('conformance vectors', () => {
  it('leaves no committed vector the export no longer writes', () => {
    const stale = ownedVectorFiles().filter((path) => !files.has(path));
    if (updating()) {
      for (const path of stale) rmSync(path);
      return;
    }
    expect(stale.map((path) => relative(REPOSITORY_ROOT, path))).toEqual([]);
  });

  for (const [path, content] of files) {
    it(relative(REPOSITORY_ROOT, path), async () => {
      await expect(content).toMatchFileSnapshot(path);
    });
  }
});
