import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, it } from 'vitest';

import { latestStableTag, readSiteVersion } from './site-version.mjs';

describe('latestStableTag', () => {
  it('picks a stable release over a newer release candidate', () => {
    assert.equal(latestStableTag(['v0.1.0', 'v0.1.1-rc.3']), 'v0.1.0');
  });

  it('picks the highest version by number, not by string order', () => {
    assert.equal(latestStableTag(['v0.9.0', 'v0.10.0', 'v0.2.11', 'v0.10.0-rc.1']), 'v0.10.0');
    assert.equal(latestStableTag(['v1.0.0', 'v0.99.99']), 'v1.0.0');
  });

  it('compares parts beyond the safe integer range exactly', () => {
    assert.equal(latestStableTag(['v9007199254740992.0.0', 'v9007199254740993.0.0']), 'v9007199254740993.0.0');
  });

  it('returns null, so no badge, when no tag is a stable release', () => {
    assert.equal(latestStableTag([]), null);
    assert.equal(latestStableTag(['v0.1.1-rc.3', 'v0.0.1-preview.11', 'small4-pre-rebuild', 'v1.2', 'v01.2.3', '1.2.3', 'v1.2.3.4', '']), null);
  });
});

describe('readSiteVersion', () => {
  it('reads only stable tags reachable from HEAD', () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-version-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });
    try {
      git('init', '-q', '-b', 'main');
      git('commit', '-q', '--allow-empty', '-m', 'one');
      git('tag', 'v0.1.0');
      git('commit', '-q', '--allow-empty', '-m', 'two');
      git('tag', 'v0.1.1-rc.3');
      git('switch', '-q', '-c', 'other');
      git('commit', '-q', '--allow-empty', '-m', 'elsewhere');
      git('tag', 'v9.0.0');
      git('switch', '-q', 'main');
      assert.equal(readSiteVersion(dir), 'v0.1.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a shallow clone recovers an older release tag from a reachable origin, and gives null without failing when origin is unreachable', () => {
    const root = mkdtempSync(join(tmpdir(), 'site-version-shallow-'));
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
    try {
      const origin = join(root, 'origin');
      git(root, 'init', '-q', '-b', 'main', origin);
      git(origin, 'commit', '-q', '--allow-empty', '-m', 'release');
      git(origin, 'tag', 'v0.10.0');
      for (let i = 0; i < 12; i++) git(origin, 'commit', '-q', '--allow-empty', '-m', `after ${i}`);
      git(origin, 'tag', 'v0.11.0-rc.1');
      for (const name of ['reachable', 'unreachable']) git(root, 'clone', '-q', '--depth=10', `file://${origin}`, name);
      assert.equal(execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: join(root, 'reachable'), encoding: 'utf8' }).trim(), 'true');
      assert.equal(execFileSync('git', ['tag', '--list', 'v0.10.0'], { cwd: join(root, 'reachable'), encoding: 'utf8' }).trim(), '', 'the depth-10 clone lacks the release tag');
      assert.equal(readSiteVersion(join(root, 'reachable')), 'v0.10.0');
      git(join(root, 'unreachable'), 'remote', 'set-url', 'origin', `file://${join(root, 'missing')}`);
      assert.equal(readSiteVersion(join(root, 'unreachable')), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a shallow clone that cannot fetch its full history shows no badge, not an older visible release', () => {
    const root = mkdtempSync(join(tmpdir(), 'site-version-stale-'));
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
    try {
      const origin = join(root, 'origin');
      git(root, 'init', '-q', '-b', 'main', origin);
      git(origin, 'commit', '-q', '--allow-empty', '-m', 'release');
      git(origin, 'tag', 'v0.10.0');
      for (let i = 0; i < 10; i++) git(origin, 'commit', '-q', '--allow-empty', '-m', `after ${i}`);
      git(origin, 'tag', 'v0.9.0');
      for (let i = 0; i < 3; i++) git(origin, 'commit', '-q', '--allow-empty', '-m', `later ${i}`);
      git(root, 'clone', '-q', '--depth=10', `file://${origin}`, 'clone');
      const clone = join(root, 'clone');
      const tags = execFileSync('git', ['tag', '--list', 'v*'], { cwd: clone, encoding: 'utf8' }).trim().split('\n');
      assert.deepEqual(tags, ['v0.9.0'], 'only the older release is inside the shallow history');
      git(clone, 'remote', 'set-url', 'origin', `file://${join(root, 'missing')}`);
      assert.equal(readSiteVersion(clone), null);
      git(clone, 'remote', 'set-url', 'origin', `file://${origin}`);
      assert.equal(readSiteVersion(clone), 'v0.10.0');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns null instead of failing when git is unavailable', () => {
    assert.equal(readSiteVersion(tmpdir(), () => { throw new Error('spawn git ENOENT'); }), null);
  });
});
