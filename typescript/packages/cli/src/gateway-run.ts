import { spawn, spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { cliVersion, commandName, gatewayPackage } from './command-name.js';
import type { Environment } from './connection.js';
import { CliError, usageError } from './errors.js';
import type { ParsedCommand } from './parser.js';
import { directories } from './profiles.js';

const volume = 'tokedex-gateway-data';
const container = 'tokedex-gateway';

function dockerUnavailable(): CliError {
  return new CliError(1, 'DOCKER_UNAVAILABLE', 'Docker could not start the local gateway.',
    `Install and start Docker, select a local Unix socket, then check docker info, port 4000, the container name tokedex-gateway and availability of tokedex/gateway:${cliVersion}. Or run ${commandName} gateway run without --docker for Node.`);
}

function localDockerEnvironment(environment: Environment, env: { HOME: string; PATH: string }): Environment {
  // Docker normally resolves a relative config directory from the caller's cwd.
  const config = environment.DOCKER_CONFIG ? { DOCKER_CONFIG: resolve(environment.DOCKER_CONFIG) } : {};
  const { DOCKER_HOST, DOCKER_CONTEXT } = environment;
  let host = DOCKER_HOST;
  if (DOCKER_CONTEXT || !host) {
    // Context inspection reads local metadata, without probing the daemon.
    // Let Docker resolve named contexts, including overrides of DOCKER_HOST.
    const selected = spawnSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
      cwd: env.HOME, env: { ...env, ...config, DOCKER_CONTEXT, DOCKER_HOST },
      encoding: 'utf8', timeout: 5000, maxBuffer: 8192, stdio: ['ignore', 'pipe', 'pipe'],
    });
    // A config warning can mean Docker fell back to a different context.
    if (selected.error || selected.status !== 0 || selected.stderr) throw dockerUnavailable();
    host = selected.stdout.replace(/\r?\n$/u, '');
  }
  if (!host.startsWith('unix:///') || host === 'unix:///' || host.trim() !== host || /[\p{Cc}?#]/u.test(host)) {
    throw new CliError(1, 'DOCKER_ENDPOINT_UNSUPPORTED', 'The gateway requires a local Docker Unix socket with an absolute path.',
      `Select a local Docker context and check DOCKER_HOST and DOCKER_CONTEXT, or run ${commandName} gateway run without --docker for Node.`);
  }
  // Pin the inspected host. A named context would override it on the next call.
  return { ...env, ...config, DOCKER_HOST: host };
}

function runChild(command: string, args: string[], cwd: string, env: Environment, options: {
  installing?: boolean; dockerLog?: (text: string) => void;
} = {}): Promise<number | 'stopped'> {
  return new Promise((resolveExit, reject) => {
    // A terminal already signals its whole process group. Isolate the child so
    // it receives a single signal even when the wrapper forwards Ctrl+C.
    const child = spawn(command, args, {
      cwd, env, detached: process.platform !== 'win32',
      stdio: options.installing ? 'ignore' : ['ignore', 'inherit', options.dockerLog ? 'pipe' : 'inherit'],
      ...(options.installing ? { timeout: 180_000 } : {}),
    });
    if (child.stderr && options.dockerLog) {
      // Docker diagnostics can name private sockets or configuration files.
      // Forward gateway logs, including recovery instructions, from entrypoint start.
      let started = false;
      createInterface({ input: child.stderr }).on('line', (line) => {
        if (line === 'TOKEDEX_LOCAL_ENTRYPOINT_V1') { started = true; return; }
        if (started) options.dockerLog?.(line + '\n');
      });
    }
    let forwarded: NodeJS.Signals | undefined;
    const forward = (signal: NodeJS.Signals) => {
      const stop = signal === 'SIGHUP' ? 'SIGTERM' : signal;
      if (child.kill(stop)) forwarded = stop;
    };
    if (process.platform !== 'win32') process.on('SIGHUP', forward);
    process.on('SIGINT', forward);
    process.on('SIGTERM', forward);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      process.off('SIGHUP', forward);
      process.off('SIGINT', forward);
      process.off('SIGTERM', forward);
      // Docker may report the container's signal as 128 + its number.
      const stopped = forwarded && (signal === forwarded || code === 0 || code === (forwarded === 'SIGINT' ? 130 : 143));
      resolveExit(stopped ? 'stopped' : code ?? 1);
    });
  });
}

function checkFile(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o022) || !(stat.mode & 0o400) || !stat.size) {
    throw new Error('Unsafe or incomplete gateway runtime');
  }
}

function metadata(path: string): unknown {
  checkFile(path);
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid runtime metadata');
    return JSON.parse(readFileSync(file, 'utf8'));
  } finally { closeSync(file); }
}

function checkedEntry(directory: string): string {
  const root = join(directory, 'node_modules', gatewayPackage);
  const assets = join(root, 'dist', 'assets');
  if (!directories(directory, true) || !directories(assets, false)) throw new Error('Unsafe runtime directory');
  const entry = join(root, 'dist', 'cli.js');
  checkFile(entry);
  const manifest = metadata(join(root, 'package.json')) as {
    name?: string; version?: string; bin?: Record<string, string>;
  };
  const stamp = metadata(join(root, 'dist', 'release.json')) as { version?: string };
  const files = metadata(join(assets, 'manifest.json'));
  if (manifest.name !== gatewayPackage || manifest.version !== cliVersion || stamp.version !== cliVersion ||
      manifest.bin?.['tokedex-gateway'] !== './dist/cli.js' || !Array.isArray(files) || !files.includes('index.html')) {
    throw new Error('Invalid gateway runtime');
  }
  // The dashboard loader falls back to a placeholder on any invalid asset.
  // Refuse that install before launching or publishing it to the cache.
  const verified = new Set([assets]);
  for (const file of files) {
    if (typeof file !== 'string' || /[^a-zA-Z0-9_./\[\]-]/u.test(file) ||
        file.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new Error('Invalid dashboard asset path');
    }
    const path = join(assets, file);
    const parent = dirname(path);
    if (!verified.has(parent)) {
      if (!directories(parent, false)) throw new Error('Missing dashboard asset directory');
      verified.add(parent);
    }
    checkFile(path);
  }
  return entry;
}

async function installedGateway(home: string, env: Environment, log: (message: string) => void): Promise<string | undefined> {
  const cache = join(home, '.tokedex-runtime');
  const destination = join(cache, cliVersion);
  try {
    if (!directories(home, false)) throw new Error('Missing home');
    if (!directories(cache, true)) {
      try { mkdirSync(cache, { mode: 0o700 }); }
      catch (error) { if (!directories(cache, true)) throw error; }
    }
    if (directories(destination, true)) return checkedEntry(destination);
    // An interruption can only leave an unpublished staging directory. Never
    // run npm in the caller's project, or let it mutate a working version.
    const staging = mkdtempSync(join(cache, '.install-'));
    try {
      writeFileSync(join(staging, 'package.json'), '{"private":true}');
      log(`Installing ${gatewayPackage}@${cliVersion} with npm…\n`);
      const status = await runChild('npm', ['install', '--prefix', staging, '--ignore-scripts', '--no-audit',
        '--no-fund', '--no-save', '--no-package-lock', '--no-workspaces', `${gatewayPackage}@${cliVersion}`], staging, env, { installing: true });
      if (status === 'stopped') return undefined;
      if (status !== 0) throw new Error('npm failed');
      checkedEntry(staging);
      try { renameSync(staging, destination); }
      catch (error) {
        // Another successful installer can win publication.
        if (!directories(destination, true)) throw error;
      }
      return checkedEntry(destination);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } catch {
    throw new CliError(1, 'GATEWAY_INSTALL_FAILED', `Could not install or verify ${gatewayPackage}@${cliVersion}.`,
      `Check npm and registry access. Your runtime cache must be private (mode 700) and owned by you. If the cached version is damaged, move ~/.tokedex-runtime/${cliVersion} aside and retry. Keep ~/.tokedex intact.`);
  }
}

export async function runGateway(parsed: ParsedCommand, environment: Environment, streams: { stderr: (text: string) => void }) {
  const docker = parsed.values.get('docker') === true;
  const preview = parsed.values.get('dry-run') === true;
  if (['host', 'profile', 'timeout'].some((flag) => parsed.explicitOptions.has(flag)) || (!preview && parsed.values.has('json'))) {
    throw usageError('Gateway startup is local and streams foreground logs.',
      'Omit --host, --profile and --timeout. Use --dry-run for JSON previews.');
  }
  if (!/^\d+\.\d+\.\d+(?:-(?:preview|alpha|beta|rc)\.\d+)?$/u.test(cliVersion) || cliVersion.trim() !== cliVersion) {
    throw new CliError(1, 'GATEWAY_VERSION_INVALID', 'The CLI has no exact release version.', 'Reinstall a published CLI release.');
  }
  if (preview) return { runtime: docker ? 'docker' : 'node', version: cliVersion, state: docker ? volume : '~/.tokedex' };

  const home = environment.HOME;
  if (!home || !isAbsolute(home)) throw usageError('Gateway startup requires an absolute HOME.');
  // npm exec prepends project binaries to PATH and exports project npm
  // settings. Never use those for the install or pass credentials to children.
  const paths = (environment.PATH ?? '').split(delimiter).filter((part) =>
    isAbsolute(part) && !resolve(part).endsWith('/node_modules/.bin'));
  const env = { HOME: resolve(home), PATH: [dirname(process.execPath), ...paths].join(delimiter) };
  if (docker) {
    const dockerEnv = localDockerEnvironment(environment, env);
    const result = await runChild('docker', ['run', '--rm', '--name', container, '-p', '127.0.0.1:4000:4000',
      '-v', `${volume}:/home/node/.tokedex`, '-e', 'PRODUCTION=1', '-e', 'TOKEDEX_UPDATE_CHECK=off', '-e', 'TOKEDEX_LOCAL_RUN=1',
      `tokedex/gateway:${cliVersion}`], env.HOME, dockerEnv, { dockerLog: streams.stderr }).catch(() => 125);
    if (result === 125) throw dockerUnavailable();
    if (result === 0 || result === 'stopped') return {};
  } else {
    const entry = await installedGateway(env.HOME, env, streams.stderr);
    if (entry === undefined) return {};
    const result = await runChild(process.execPath, [entry, '--local'], env.HOME,
      { ...env, TOKEDEX_UPDATE_CHECK: 'off' });
    if (result === 0 || result === 'stopped') return {};
  }
  throw new CliError(1, 'GATEWAY_EXITED', 'The gateway stopped with an error.',
    'Check the startup log. If the configured port (default 4000) is busy, free it before restarting. Do not sign in until startup succeeds.');
}
