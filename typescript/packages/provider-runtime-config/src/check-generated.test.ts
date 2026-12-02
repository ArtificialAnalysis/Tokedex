import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { serializeDirectProviderAPIs } from './compiler.js';

test('public projection check rejects canonical configuration that differs from reviewed authority', () => {
  const directory = mkdtempSync(join(tmpdir(), 'runtime-projection-check-'));
  try {
    const original = readFileSync(new URL('../generated/provider-runtime.v1.json', import.meta.url), 'utf8');
    const source = JSON.parse(original);
    source.deployments[0].limits.maxOutputTokens = 42;
    const canonical = serializeDirectProviderAPIs(source);
    assert.notEqual(canonical, original);
    const path = join(directory, 'runtime.json');
    const check = () => spawnSync(process.execPath, [
      '--import', 'tsx', fileURLToPath(new URL('./check-generated.ts', import.meta.url)), path,
    ], { encoding: 'utf8' });
    writeFileSync(path, canonical);
    const stale = check();
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /configuration is stale/u);
    writeFileSync(path, original);
    const valid = check();
    assert.equal(valid.status, 0, valid.stderr);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
