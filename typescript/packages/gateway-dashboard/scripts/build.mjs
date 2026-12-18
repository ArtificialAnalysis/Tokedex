import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isInvokedAsMain } from '../../../scripts/invoked-as-main.mjs';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STATE_FILE = 'dist/.dashboard-build.json';
const GENERATED_INPUTS = new Set([
  'frontend/generated', 'frontend/public/docs-search.json',
  'frontend/out', 'frontend/.next', 'frontend/next-env.d.ts',
]);

function files(root, path, omit = () => false) {
  const key = relative(root, path).replaceAll('\\', '/');
  if (omit(key)) return [];
  const stat = lstatSync(path);
  if (stat.isFile()) return [key];
  if (!stat.isDirectory()) throw new Error(`Dashboard build input/output is not a regular file: ${path}`);
  return readdirSync(path).sort().flatMap((name) => files(root, join(path, name), omit));
}

function fingerprint(root, paths, omit) {
  const hash = createHash('sha256');
  for (const key of [...new Set(paths.flatMap((path) => files(root, join(root, path), omit)))].sort()) {
    hash.update(key).update('\0').update(readFileSync(join(root, key))).update('\0');
  }
  return hash.digest('hex');
}

function inputFingerprint(root, documentationSources) {
  const repository = resolve(root, '../../..');
  const inputs = [
    'src', 'frontend', 'scripts', 'package.json', 'tsconfig.json',
    '../../package.json', '../../pnpm-lock.yaml', '../../tsconfig.base.json',
    relative(root, join(repository, 'docs-website/src/lib/views.mjs')),
    relative(root, join(repository, 'docs-website/src/lib/example-models.mjs')),
    relative(root, join(repository, 'docs-website/src/data/example-models.json')),
    ...documentationSources.map((path) => relative(root, join(repository, path))),
  ];
  const omit = (key) => GENERATED_INPUTS.has(key) ||
    key.split('/').some((part) => part === 'node_modules' || part.endsWith('.tsbuildinfo')) ||
    /\.(?:test|fixtures)\.[cm]?[jt]sx?$/.test(key);
  const hash = createHash('sha256').update(fingerprint(root, inputs, omit));
  // The lockfile pins dependencies, while Node's runtime and public build-time
  // environment can change the emitted export without changing a source file.
  hash.update(JSON.stringify({ versions: process.versions, platform: process.platform, arch: process.arch,
    nodeEnvironment: process.env.NODE_ENV ?? null,
    babelEnvironment: process.env.BABEL_ENV ?? null,
    browserslist: process.env.BROWSERSLIST ?? null,
    browserslistEnvironment: process.env.BROWSERSLIST_ENV ?? null,
    publicEnvironment: Object.entries(process.env).filter(([name]) => name.startsWith('NEXT_PUBLIC_')).sort(),
  }));
  return hash.digest('hex');
}

function outputFingerprint(root) {
  try {
    const assets = join(root, 'dist/assets');
    const manifest = JSON.parse(readFileSync(join(assets, 'manifest.json'), 'utf8'));
    if (!Array.isArray(manifest) || !manifest.includes('index.html') || new Set(manifest).size !== manifest.length) return undefined;
    for (const name of manifest) {
      if (typeof name !== 'string' || name.split('/').some((part) => part === '' || part === '..')) return undefined;
      const member = lstatSync(join(assets, name));
      if (!member.isFile() || member.size === 0) return undefined;
    }
    // Reading every output, including generated documentation and declarations,
    // detects missing, modified or unexpected bytes rather than trusting mtimes.
    return fingerprint(root, ['dist', 'frontend/generated/documentation.json', 'frontend/public/docs-search.json'],
      (key) => key === STATE_FILE);
  } catch {
    return undefined;
  }
}

function run(root, command, args, environment = {}) {
  const result = spawnSync(command, args, {
    cwd: root, stdio: 'inherit', env: { ...process.env, ...environment, NEXT_TELEMETRY_DISABLED: '1' },
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`Dashboard build failed: ${command} ${args.join(' ')}`, { cause: result.error });
  }
}

function readState(root) {
  try { return JSON.parse(readFileSync(join(root, STATE_FILE), 'utf8')); } catch { return undefined; }
}

export function compileDashboardReferences(root = PACKAGE_ROOT, compile = (args) => run(root, 'tsc', args)) {
  const output = outputFingerprint(root);
  // The manifest module is loaded below. A damaged dist cannot be trusted even
  // when tsc's incremental metadata says its source inputs are unchanged.
  const verified = output !== undefined && readState(root)?.output === output;
  compile(verified ? ['-b'] : ['-b', '--force']);
}

/** Reuse only an export whose complete inputs and output bytes still match. */
export function buildDashboard({ root = PACKAGE_ROOT, documentationSources, build = (fingerprint) => {
  rmSync(join(root, 'dist'), { recursive: true, force: true });
  run(root, 'tsc', ['-b', '--force']);
  run(root, process.execPath, ['scripts/build-documentation.mjs']);
  run(root, 'next', ['build', 'frontend', '--webpack'], { TOKEDEX_DASHBOARD_BUILD_ID: fingerprint });
  run(root, process.execPath, ['scripts/write-assets.mjs']);
} }) {
  const source = inputFingerprint(root, documentationSources);
  const statePath = join(root, STATE_FILE);
  const previous = readState(root);
  const output = outputFingerprint(root);
  if (previous?.source === source && output !== undefined && previous.output === output) {
    console.log('Dashboard export inputs and outputs are unchanged.');
    return false;
  }
  // A failed build or a source edit during it must never leave reusable proof.
  rmSync(statePath, { force: true });
  build(source);
  if (inputFingerprint(root, documentationSources) !== source) throw new Error('Dashboard inputs changed during the build; run it again');
  const built = outputFingerprint(root);
  if (built === undefined) throw new Error('Dashboard build did not produce a complete export and documentation');
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, `${JSON.stringify({ source, output: built })}\n`);
  return true;
}

if (isInvokedAsMain(import.meta.url)) {
  // DTOs compile independently of Next and supply the reviewed documentation
  // source list even when this is the first build in a clean checkout.
  compileDashboardReferences();
  const { DOCUMENTATION_MANIFEST } = await import('../dist/documentation.js');
  buildDashboard({ documentationSources: DOCUMENTATION_MANIFEST.map(({ source }) => source) });
}
