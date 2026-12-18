import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packExecutable, prepareExecutable } from './pack-executable.mjs';
import { runPnpm } from './run-pnpm.mjs';

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const workspaceRoot = dirname(dirname(packageRoot));
const NOTICE_DIRECTORY = 'THIRD-PARTY-LICENSES';
const META_FILE = 'metafile-esm.json';
const FALLBACK_NOTICE_DIRECTORY = join(packageRoot, 'third-party-notices');

function releasePath(...parts) {
  return join(...parts).replaceAll('\\', '/');
}

function packOptions(argv) {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  const version = args[3];
  if ((args.length !== 2 && (args.length !== 4 || args[2] !== '--version' ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version))) || args[0] !== '--pack-destination' || args[1] === undefined) {
    throw new Error('usage: pnpm run package:tarball -- --pack-destination <directory> [--version X.Y.Z]');
  }
  return { destination: resolve(process.cwd(), args[1]), version };
}

async function closestPackageManifest(file) {
  let directory = dirname(file);
  while (directory !== dirname(directory)) {
    const manifestPath = join(directory, 'package.json');
    try {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (typeof manifest.name === 'string' && typeof manifest.version === 'string') {
        return { directory, manifest };
      }
    } catch (error) {
      if (error === null || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error;
    }
    directory = dirname(directory);
  }
  throw new Error(`no package manifest found for bundled source ${file}`);
}

async function noticeFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && /^(?:licen[cs]e|notice)(?:[._-].*)?$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function noticeDirectoryName(name, version) {
  return `${name.replaceAll('/', '__').replace(/^@/, '')}@${version}`;
}

async function copyBundledThirdPartyNotices(staging) {
  const metafilePath = join(staging, 'dist', META_FILE);
  const metafile = JSON.parse(await readFile(metafilePath, 'utf8'));
  const manifests = new Map();
  for (const input of Object.keys(metafile.inputs ?? {})) {
    const absoluteInput = resolve(packageRoot, input);
    if (!absoluteInput.includes('/node_modules/')) continue;
    const { directory, manifest } = await closestPackageManifest(absoluteInput);
    if (manifest.name.startsWith('@tokedex/')) continue;
    manifests.set(`${manifest.name}@${manifest.version}`, { directory, manifest });
  }

  const notices = [];
  for (const { directory, manifest } of [...manifests.values()].sort((left, right) => left.manifest.name.localeCompare(right.manifest.name))) {
    let files = await noticeFiles(directory);
    let sourceDirectory = directory;
    if (files.length === 0) {
      const fallback = join(FALLBACK_NOTICE_DIRECTORY, `${noticeDirectoryName(manifest.name, manifest.version)}.txt`);
      try {
        await readFile(fallback, 'utf8');
        files = [fallback];
        sourceDirectory = '';
      } catch (error) {
        if (error === null || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error;
      }
    }
    if (files.length === 0) {
      throw new Error(`bundled dependency ${manifest.name}@${manifest.version} has no license or notice file`);
    }
    const destinationDirectory = join(staging, NOTICE_DIRECTORY, noticeDirectoryName(manifest.name, manifest.version));
    await mkdir(destinationDirectory, { recursive: true });
    const copied = [];
    for (const file of files) {
      const name = sourceDirectory === '' ? 'LICENSE.txt' : file;
      const destination = join(destinationDirectory, name);
      await copyFile(sourceDirectory === '' ? file : join(sourceDirectory, file), destination);
      copied.push(releasePath(NOTICE_DIRECTORY, noticeDirectoryName(manifest.name, manifest.version), name));
    }
    notices.push({ name: manifest.name, version: manifest.version, license: manifest.license ?? null, files: copied });
  }
  await writeFile(join(staging, 'THIRD-PARTY-NOTICES.json'), `${JSON.stringify({ packages: notices }, null, 2)}\n`);
  await rm(metafilePath);
}

async function main() {
  const { destination, version } = packOptions(process.argv.slice(2));
  const staging = await mkdtemp(join(tmpdir(), 'tokedex-gateway-release-'));
  try {
    await mkdir(destination, { recursive: true });
    const source = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
    if (version === undefined) {
      await runPnpm(['--filter', '@tokedex/gateway...', '--filter', '!@tokedex/cli', 'build'], workspaceRoot);
    } else {
      await prepareExecutable(packageRoot, source);
    }
    await runPnpm(['exec', 'tsup', '--out-dir', join(staging, 'dist'), '--metafile'], packageRoot);
    await copyFile(join(packageRoot, 'LICENSE'), join(staging, 'LICENSE'));
    await copyFile(join(packageRoot, 'README.md'), join(staging, 'README.md'));
    await copyBundledThirdPartyNotices(staging);

    const { devDependencies: _devDependencies, scripts: _scripts, ...releaseManifest } = source;
    if (version !== undefined) return await packExecutable(staging, releaseManifest, version, destination);
    await writeFile(join(staging, 'package.json'), `${JSON.stringify(releaseManifest, null, 2)}\n`);
    await runPnpm(['pack', '--pack-destination', destination], staging);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

void main();
