// Every file the manifest promises a consumer, each `exports` target and the
// bin, exists in the built package and in the packed tarball: a missing
// declaration fails no runtime check, so it is checked here.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

function targets(): string[] {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { exports: Record<string, unknown>; bin: string | Record<string, string> };
  const found: string[] = [];
  for (const [subpath, entry] of Object.entries(manifest.exports)) {
    const conditions = typeof entry === 'string' ? { import: entry } : entry as Record<string, unknown>;
    for (const condition of ['types', 'import']) {
      assert.equal(typeof conditions[condition], 'string', `exports ${subpath} declares ${condition}`);
      found.push(conditions[condition] as string);
    }
  }
  found.push(...(typeof manifest.bin === 'string' ? [manifest.bin] : Object.values(manifest.bin)));
  return found;
}

test('every exports target and the bin exist in the built package and the packed tarball', () => {
  const declared = targets();
  assert.ok(declared.length > 0);
  for (const target of declared) assert.ok(existsSync(join(root, target)), `built package is missing ${target}`);
  const fixture = mkdtempSync(join(tmpdir(), 'tokedex-cli-exports-'));
  try {
    const archives = join(fixture, 'archives');
    const unpacked = join(fixture, 'unpacked');
    mkdirSync(archives);
    mkdirSync(unpacked);
    const pack = spawnSync('pnpm', ['pack', '--pack-destination', archives], { cwd: root, encoding: 'utf8' });
    assert.equal(pack.status, 0, pack.stderr);
    const tarballs = readdirSync(archives).filter((file) => file.endsWith('.tgz'));
    assert.equal(tarballs.length, 1);
    const unpack = spawnSync('tar', ['-xzf', join(archives, tarballs[0]!), '-C', unpacked], { encoding: 'utf8' });
    assert.equal(unpack.status, 0, unpack.stderr);
    for (const target of declared) assert.ok(existsSync(join(unpacked, 'package', target)), `packed tarball is missing ${target}`);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});
