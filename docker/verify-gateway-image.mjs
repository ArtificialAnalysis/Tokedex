import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const gatewayDist = fileURLToPath(
  new URL('../typescript/packages/gateway/dist', import.meta.url)
);
const requiredAssets = JSON.parse(await readFile(`${gatewayDist}/assets/manifest.json`, 'utf8'));
if (!requiredAssets.includes('index.html')) throw new Error('dashboard manifest has no index');

for (const asset of requiredAssets) {
  const path = `${gatewayDist}/assets/${asset}`;
  const info = await stat(path);
  if (info.size === 0) throw new Error(`gateway dashboard asset is empty: ${path}`);
}

const requiredEntrypoints = [
  'index.js',
  'cli.js',
  'dashboard/client.js',
  'container-entrypoint.js',
  'healthcheck.js',
];
for (const name of requiredEntrypoints) {
  const path = `${gatewayDist}/${name}`;
  const source = await readFile(path, 'utf8');
  if (source.trim() === '') throw new Error(`gateway runtime entrypoint is empty: ${path}`);
  if (/(?:from\s*|import\()['"]@tokedex\//.test(source)) {
    throw new Error(`gateway runtime entrypoint retains a workspace import: ${path}`);
  }
}

const entrypoint = await readFile(`${gatewayDist}/container-entrypoint.js`, 'utf8');
// node:sqlite is a Node built-in and must remain external. If a bundler strips
// the protocol it becomes a nonexistent npm package that fails only at runtime.
if (!entrypoint.includes('node:sqlite')) {
  const sqliteFragments = entrypoint.match(/.{0,40}sqlite.{0,40}/g) ?? [];
  throw new Error(
    `container entrypoint does not preserve node:sqlite (${sqliteFragments.join(' | ') || 'no sqlite references'})`
  );
}
if (entrypoint.includes('import("sqlite")')) {
  throw new Error('container entrypoint contains an invalid bare import("sqlite")');
}

// With arguments the container entrypoint runs an administration verb in
// process: an absent store is refused and nothing is created, while anything
// that is not a verb is refused without being echoed.
const home = await mkdtemp(join(tmpdir(), 'aa-router-image-verb-'));
try {
  const entry = `${gatewayDist}/container-entrypoint.js`;
  const env = { PATH: process.env.PATH ?? '', HOME: home };
  const verb = spawnSync(process.execPath, [entry, 'keys', 'list', '--store', join(home, 'absent', 'config.json')], { encoding: 'utf8', env });
  const code = (() => { try { return JSON.parse(verb.stderr).error.code; } catch { return undefined; } })();
  if (verb.status !== 7 || code !== 'LOCAL_CONFIGURATION') {
    throw new Error(`container entrypoint did not dispatch keys list (exit ${verb.status}, code ${code})`);
  }
  const help = spawnSync(process.execPath, [entry, 'catalogue', '--help'], { encoding: 'utf8', env });
  if (help.status !== 0 || !help.stdout.includes('tokedex-gateway catalogue rebuild')) {
    throw new Error(`container entrypoint did not answer catalogue --help (exit ${help.status})`);
  }
  const refused = spawnSync(process.execPath, [entry, 'not-a-verb-sentinel'], { encoding: 'utf8', env });
  if (refused.status !== 1 || `${refused.stdout}${refused.stderr}`.includes('not-a-verb-sentinel')) {
    throw new Error(`container entrypoint did not refuse a non-verb argument cleanly (exit ${refused.status})`);
  }
  if ((await readdir(home)).length !== 0) throw new Error('an administration verb on an absent store created state');
} finally {
  await rm(home, { recursive: true, force: true });
}

console.log('verified gateway package entrypoints, container bootstrap, in-process administration verbs, and dashboard assets');
