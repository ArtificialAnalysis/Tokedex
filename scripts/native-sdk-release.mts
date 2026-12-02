import { copyFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { releaseVersion } from '../typescript/scripts/npm-release.mjs';

function pypiVersion(version: string): string {
  const [base, prerelease] = version.split('-', 2);
  if (!prerelease) return base!;
  const match = /^(preview|alpha|beta|rc)\.(0|[1-9]\d*)$/u.exec(prerelease);
  if (!match || `${base}-${prerelease}` !== version) {
    throw new Error('PyPI prerelease tags must end in preview.N, alpha.N, beta.N or rc.N');
  }
  const suffix = { preview: '.dev', alpha: 'a', beta: 'b', rc: 'rc' }[match[1]!]!;
  return `${base}${suffix}${match[2]}`;
}

function versionCargoWorkspace(manifest: string, version: string): string {
  const workspaceVersion = /^version = "[^"]+"$/mu;
  const internalVersion = /^(tokedex[\w-]* = \{ path = "crates\/[\w-]+", version = ")[^"]+"/gmu;
  if (!workspaceVersion.test(manifest) || !manifest.match(internalVersion)) {
    throw new Error('Tokedex Cargo workspace release versions are missing');
  }
  return manifest.replace(workspaceVersion, `version = "${version}"`)
    .replace(internalVersion, (_, prefix: string) => `${prefix}=${version}"`);
}

const [language, tag, stage, ...extra] = process.argv.slice(2);
if ((language !== 'python' && language !== 'rust') || !tag || !stage || extra.length) {
  throw new Error('Usage: node scripts/native-sdk-release.mts <python|rust> <release-tag> <staged-source>');
}

const { version } = releaseVersion(tag);
const license = join(stage, 'LICENSE');
if (language === 'python') {
  const versionPath = join(stage, 'python/src/tokedex/_version.py');
  const source = readFileSync(versionPath, 'utf8');
  const assignment = /^__version__ = "[^"]+"$/mu;
  if (!assignment.test(source)) throw new Error('Tokedex Python release version is missing');
  writeFileSync(versionPath, source.replace(assignment, `__version__ = "${pypiVersion(version)}"`));
  copyFileSync(license, join(stage, 'python/LICENSE'));
} else {
  const workspace = join(stage, 'rust/Cargo.toml');
  writeFileSync(workspace, versionCargoWorkspace(readFileSync(workspace, 'utf8'), version));

  const crates = join(stage, 'rust/crates');
  for (const crate of readdirSync(crates, { withFileTypes: true })) {
    if (crate.isDirectory()) copyFileSync(license, join(crates, crate.name, 'LICENSE'));
  }

  const catalogue = join(crates, 'tokedex-catalogue/Cargo.toml');
  writeFileSync(catalogue, readFileSync(catalogue, 'utf8').replace(/^include = \[/mu, 'include = ["LICENSE", '));
}
