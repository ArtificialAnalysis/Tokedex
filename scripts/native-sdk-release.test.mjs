// `node scripts/native-sdk-release.mts <python|rust> <tag> <stage>`, as the
// PyPI and crates.io publish workflows run it, against a staged copy of this
// tree's real version file and Cargo manifests.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(ROOT, 'scripts/native-sdk-release.mts');
const VERSION_FILE = 'python/src/tokedex/_version.py';
const CRATES = readdirSync(join(ROOT, 'rust/crates'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);
const INTERNAL_DEPENDENCY = /^tokedex[\w-]* = \{ path = "crates\/[\w-]+", version = "[^"]+"/gmu;

let stage;

beforeEach(() => {
  stage = mkdtempSync(join(tmpdir(), 'tokedex-native-sdk-release-'));
  const files = ['LICENSE', VERSION_FILE, 'rust/Cargo.toml', ...CRATES.map((crate) => `rust/crates/${crate}/Cargo.toml`)];
  for (const file of files) {
    mkdirSync(dirname(join(stage, file)), { recursive: true });
    copyFileSync(join(ROOT, file), join(stage, file));
  }
});

afterEach(() => {
  rmSync(stage, { recursive: true, force: true });
});

function release(...args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

function released(...args) {
  const result = release(...args);
  assert.equal(result.status, 0, result.stderr);
}

function refused(args, message) {
  const result = release(...args);
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(message), result.stderr);
}

const staged = (file) => readFileSync(join(stage, file), 'utf8');

describe('python', () => {
  for (const [tag, version] of [
    ['v1.2.3', '1.2.3'],
    ['v1.2.3-preview.0', '1.2.3.dev0'],
    ['v1.2.3-alpha.1', '1.2.3a1'],
    ['v1.2.3-beta.2', '1.2.3b2'],
    ['v1.2.3-rc.10', '1.2.3rc10'],
  ]) {
    it(`writes ${version} for ${tag}`, () => {
      released('python', tag, stage);
      assert.match(staged(VERSION_FILE), new RegExp(`^__version__ = "${version.replaceAll('.', '\\.')}"$`, 'mu'));
      assert.equal(staged('python/LICENSE'), staged('LICENSE'));
    });
  }

  for (const tag of ['v1.2.3-beta', 'v1.2.3-gamma.1', 'v1.2.3-rc.1.2', 'v1.2.3-rc.1-x']) {
    it(`refuses ${tag}, which has no PyPI version`, () => {
      const before = staged(VERSION_FILE);
      refused(['python', tag, stage], 'PyPI prerelease tags must end in preview.N, alpha.N, beta.N or rc.N');
      assert.equal(staged(VERSION_FILE), before);
    });
  }
});

describe('rust', () => {
  for (const [tag, version] of [
    ['v1.2.3', '1.2.3'],
    ['v1.2.3-beta.1', '1.2.3-beta.1'],
  ]) {
    it(`writes ${version} for ${tag}`, () => {
      const internal = staged('rust/Cargo.toml').match(INTERNAL_DEPENDENCY);
      released('rust', tag, stage);
      const manifest = staged('rust/Cargo.toml');

      assert.deepEqual(manifest.match(/^version = "[^"]+"$/gmu), [`version = "${version}"`]);
      // Every internal crate pins the exact release, so a published crate
      // never resolves a sibling from another release.
      assert.deepEqual(
        manifest.match(INTERNAL_DEPENDENCY),
        internal.map((line) => line.replace(/version = "[^"]+"$/u, `version = "=${version}"`)),
      );
      for (const crate of CRATES) {
        assert.equal(staged(`rust/crates/${crate}/LICENSE`), staged('LICENSE'), crate);
      }
      assert.match(staged('rust/crates/tokedex-catalogue/Cargo.toml'), /^include = \["LICENSE", /mu);
    });
  }

  it('refuses a workspace whose internal crates carry no version', () => {
    writeFileSync(join(stage, 'rust/Cargo.toml'), staged('rust/Cargo.toml').replace(INTERNAL_DEPENDENCY, ''));
    refused(['rust', 'v1.2.3', stage], 'Cargo workspace release versions are missing');
  });
});

describe('arguments', () => {
  for (const tag of ['1.2.3', 'v1.2', 'v01.2.3', 'v1.2.3-rc.01', 'v1.2.3+build.1', 'release']) {
    it(`refuses the tag ${tag}`, () => {
      refused(['python', tag, stage], 'Expected a release tag');
      refused(['rust', tag, stage], 'Expected a release tag');
      assert.equal(existsSync(join(stage, 'python/LICENSE')), false);
      assert.equal(existsSync(join(stage, 'rust/crates/tokedex/LICENSE')), false);
    });
  }

  for (const args of [[], ['python'], ['python', 'v1.2.3'], ['go', 'v1.2.3', '.'], ['rust', 'v1.2.3', '.', 'extra']]) {
    it(`refuses ${JSON.stringify(args)}`, () => {
      refused(args, 'Usage: node scripts/native-sdk-release.mts');
    });
  }
});
