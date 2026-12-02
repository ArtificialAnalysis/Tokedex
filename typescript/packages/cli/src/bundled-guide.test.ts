// The bundled public guide (generated/guide.json, shipped in the package) is
// what scripts/bundle-guide.mjs builds from the docs site, byte for byte.
// `vitest run -u` (or `pnpm --filter @tokedex/cli guide:generate`) rewrites it.
//
// The generator writes next to itself, so it runs from a temporary copy whose
// `docs-website` is a link to the real one: its inputs and their hashes are the
// committed ones, and the committed file changes only through the snapshot.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from 'vitest';

test('the bundled public guide is what the generator builds from the docs site', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'cli-bundled-guide-'));
  try {
    const scripts = join(fixture, 'typescript/packages/cli/scripts');
    mkdirSync(scripts, { recursive: true });
    cpSync(new URL('../scripts/bundle-guide.mjs', import.meta.url), join(scripts, 'bundle-guide.mjs'));
    symlinkSync(fileURLToPath(new URL('../../../../docs-website', import.meta.url)), join(fixture, 'docs-website'), 'dir');
    const built = spawnSync(process.execPath, [join(scripts, 'bundle-guide.mjs')], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    assert.equal(built.status, 0, built.stderr);
    await expect(readFileSync(join(fixture, 'typescript/packages/cli/generated/guide.json'), 'utf8'))
      .toMatchFileSnapshot(fileURLToPath(new URL('../generated/guide.json', import.meta.url)));
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
