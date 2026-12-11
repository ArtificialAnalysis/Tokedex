// Offline administration of a gateway's own store is the gateway's
// `tokedex-gateway` verbs: this CLI has no `local` command, and its old
// spelling is a usage error that names nothing it was given.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));

test('the old local commands are an unknown command and never echo their arguments', () => {
  const home = mkdtempSync(join(tmpdir(), 'cli-no-local-'));
  onTestFinished(() => { rmSync(home, { recursive: true, force: true }); });
  for (const args of [['local', 'migrate', '--check'], ['local', 'providers', 'keys', 'set', '--name', 'SYNTHETIC_UNECHOED', '--value-file', join(home, 'synthetic-unechoed')],
    ['local', 'master-key', 'rotate', '--json']]) {
    const result = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: home } });
    assert.equal(result.status, 2, `${args.join(' ')}\n${result.stderr}`);
    assert.equal(result.stdout, '');
    assert.equal((JSON.parse(result.stderr) as { error: { code: string } }).error.code, 'USAGE');
    assert.doesNotMatch(result.stderr, /synthetic-unechoed|SYNTHETIC_UNECHOED/iu);
  }
  assert.deepEqual(readdirSync(home), []);
});

test('the schema has no local commands and the root help names the gateway verbs', () => {
  const schema = JSON.parse(spawnSync(process.execPath, [bin, 'schema', '--json'], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }).stdout) as { data: { schema: { root: { children: Array<{ name: string }> } } } };
  assert.ok(!schema.data.schema.root.children.some((child) => child.name === 'local'));
  const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' }).stdout;
  assert.match(help, /`tokedex-gateway --help`/u);
});
