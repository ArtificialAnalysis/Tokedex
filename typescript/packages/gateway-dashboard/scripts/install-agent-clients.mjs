// Installs every coding-agent client the agent-client check runs, at its pinned
// version: Codex and Claude Code from the endpoint suite's pins, the
// rest from test/agent-clients.pins.json. npm packages install globally,
// Python ones as uv tools, and a released binary is downloaded and checked
// against its pinned SHA-256. The uv tools and binaries land in --bin-dir,
// which must be on PATH.
//
//   node scripts/install-agent-clients.mjs --bin-dir <dir>
//
// CI runs it on a throwaway runner. Run it locally only inside a container:
// it installs global npm packages and changes nothing else on the machine.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { arch } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENDPOINT_PINS = resolve(PACKAGE_ROOT, '../../integration/endpoint/clients/pins.json');
const PINS = join(PACKAGE_ROOT, 'test/agent-clients.pins.json');
const ARCHITECTURES = { x64: 'x86_64', arm64: 'aarch64' };

const binIndex = process.argv.indexOf('--bin-dir');
if (binIndex < 0 || process.argv[binIndex + 1] === undefined) throw new Error('usage: install-agent-clients.mjs --bin-dir <dir>');
const binDir = resolve(process.argv[binIndex + 1]);
await mkdir(binDir, { recursive: true });

const endpointPins = JSON.parse(await readFile(ENDPOINT_PINS, 'utf8')).clients;
const pins = JSON.parse(await readFile(PINS, 'utf8')).clients;
const run = (command, args, env = {}) => execFileSync(command, args, { stdio: 'inherit', env: { ...process.env, ...env } });

const npm = [endpointPins.codex, endpointPins.claude, ...Object.values(pins).filter((pin) => pin.source === 'npm')];
run('npm', ['install', '--global', '--prefer-offline', '--no-audit', '--no-fund', ...npm.map((pin) => `${pin.package}@${pin.version}`)]);

for (const pin of Object.values(pins).filter((entry) => entry.source === 'pypi')) {
  run('uv', ['tool', 'install', '--force', '--python', '3.12', `${pin.package}==${pin.version}`], { UV_TOOL_BIN_DIR: binDir });
}

for (const pin of Object.values(pins).filter((entry) => entry.source === 'binary')) {
  const platform = ARCHITECTURES[arch()];
  const expected = pin.sha256[platform];
  if (process.platform !== 'linux' || expected === undefined) throw new Error(`${pin.bin} ${pin.version} has no pinned Linux build for ${arch()}`);
  const url = pin.url.replaceAll('{version}', pin.version).replaceAll('{arch}', platform);
  const response = await fetch(url);
  if (!response.ok || response.body === null) throw new Error(`${url}: HTTP ${response.status}`);
  const target = join(binDir, pin.bin);
  const partial = `${target}.partial`;
  const hash = createHash('sha256');
  const body = Readable.fromWeb(response.body);
  body.on('data', (chunk) => hash.update(chunk));
  await pipeline(body, createWriteStream(partial));
  const actual = hash.digest('hex');
  if (actual !== expected) {
    await rm(partial, { force: true });
    throw new Error(`${url}: SHA-256 ${actual}, pinned ${expected}`);
  }
  await chmod(partial, 0o755);
  await rename(partial, target);
}
