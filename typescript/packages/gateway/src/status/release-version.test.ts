import { describe, it, onTestFinished } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RELEASE_STAMP, resolveReleaseVersion } from './release-version.js';

function checkout(layout: string): { top: string; packageDir: string; git: (...args: string[]) => void } {
  const top = mkdtempSync(join(tmpdir(), 'tokedex-release-'));
  onTestFinished(() => rmSync(top, { recursive: true, force: true }));
  const packageDir = join(top, layout);
  mkdirSync(join(packageDir, 'dist'), { recursive: true });
  writeFileSync(join(packageDir, 'package.json'), '{"name":"@tokedex/gateway"}\n');
  const git = (...args: string[]) => { execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: top, stdio: 'ignore' }); };
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'release');
  return { top, packageDir, git };
}

describe('the release a gateway reports', () => {
  it('is the image stamp, else a clean exact release tag of a Tokedex checkout, else source', () => {
    const tagged = checkout('typescript/packages/gateway');
    tagged.git('tag', 'v0.4.1-rc.2');
    assert.equal(resolveReleaseVersion({ packageDir: tagged.packageDir }), '0.4.1-rc.2');

    // A modified checkout of the tag is not that release.
    writeFileSync(join(tagged.packageDir, 'package.json'), '{"name":"@tokedex/gateway","private":true}\n');
    assert.equal(resolveReleaseVersion({ packageDir: tagged.packageDir }), 'source');

    // The image build's stamp wins over git, and a malformed one counts for nothing.
    writeFileSync(join(tagged.packageDir, RELEASE_STAMP), '{"version":"0.5.0"}\n');
    assert.equal(resolveReleaseVersion({ packageDir: tagged.packageDir }), '0.5.0');
    writeFileSync(join(tagged.packageDir, RELEASE_STAMP), '{"version":"latest"}\n');
    assert.equal(resolveReleaseVersion({ packageDir: tagged.packageDir }), 'source');

    // Another repository's tag never names a Tokedex release.
    const foreign = checkout('vendor/gateway');
    foreign.git('tag', 'v2.0.0');
    assert.equal(resolveReleaseVersion({ packageDir: foreign.packageDir }), 'source');

    const untagged = checkout('typescript/packages/gateway');
    assert.equal(resolveReleaseVersion({ packageDir: untagged.packageDir }), 'source');
  });
});
