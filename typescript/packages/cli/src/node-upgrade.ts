import { execFile, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { cliVersion, gatewayPackage } from './command-name.js';
import { lockNodeStore } from './node-backup.js';
import { directories } from './profiles.js';

// The gateway requests a check over its private pipe. Only this parent can choose
// a package, discover its version, run npm, stop a child or copy local storage.
const execute = promisify(execFile);
const channel = 'tokedex.node-upgrade.v1';
const restartExit = 76;
const reviewMs = 10 * 60_000;

// Run managed requests in a fresh private npm project, outside the caller's
// configuration. A scoped registry in a user npmrc overrides --registry alone.
function managedNpmOptions(directory: string) {
  return ['--registry=https://registry.npmjs.org/', '--replace-registry-host=always',
    '--cache=' + join(directory, '.npm'), '--userconfig=' + join(directory, 'user.npmrc'),
    '--globalconfig=' + join(directory, 'global.npmrc')];
}

interface Launcher {
  readonly env: { HOME: string; PATH: string };
  readonly version: string;
  readonly previous: 'upgraded' | undefined;
  readonly checkedEntry: (directory: string, version: string) => string;
  readonly log: (text: string) => void;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Only a stable, strictly newer release from npm's own latest tag can be staged.
// Reading the CLI tag also avoids a gateway awaiting its matching CLI publication.
export function newerNodeRelease(value: unknown, current: string): string | undefined {
  if (typeof value !== 'string' || value.trim() !== value || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(value)) throw new Error('Invalid release');
  const next = value.split('.').map(Number);
  const installed = current.split('-')[0]!.split('.').map(Number);
  if (![...next, ...installed].every(Number.isSafeInteger) || installed.length !== 3) throw new Error('Invalid release');
  const index = next.findIndex((part, i) => part !== installed[i]);
  if (index === -1) return current.includes('-') ? value : undefined;
  if (next[index]! < installed[index]!) throw new Error('Earlier release');
  return value;
}

interface Review {
  readonly target: string;
  readonly ticket: string;
  readonly expires: number;
  readonly verdict: string;
  readonly directory: string;
  readonly digest: string;
}

function inspectCheck(raw: string, status: number) {
  const envelope: unknown = JSON.parse(raw);
  if (!object(envelope) || envelope['schemaVersion'] !== 'tokedex-gateway.admin.v1' || envelope['command'] !== 'catalogue check') {
    throw new Error('Invalid check envelope');
  }
  const check = object(envelope['data']) && envelope['data']['check'];
  if (!object(check)) throw new Error('Invalid check');
  const outcome = check['outcome'];
  const digest = check['reviewDigest'];
  const impact = check['impact'];
  const validCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const counts = object(impact) && validCount(impact['added']) && validCount(impact['changed']) && validCount(impact['removed']) && validCount(impact['conflicts'])
    ? { added: impact['added'], changed: impact['changed'], removed: impact['removed'], conflicts: impact['conflicts'] } : null;
  if (status === 0 && outcome === 'unchanged' && check['changes'] === false && counts &&
      Object.values(counts).every((count) => count === 0)) return { state: 'unchanged', counts };
  if (status === 0 && outcome === 'adopts' && check['changes'] === true && counts?.conflicts === 0 &&
      typeof digest === 'string' && /^(?:sha256:)?[a-f0-9]{64}$/u.test(digest)) return { state: 'adopts', counts, digest };
  // Never forward untrusted console output, paths, local identifiers or credentials.
  return { state: status === 10 && outcome === 'needs-approval' ? 'review' : 'blocked', counts };
}

async function compare(entry: string, env: Launcher['env'], signal: AbortSignal) {
  if (!directories(join(env.HOME, '.tokedex'), false)) throw new Error('Missing store');
  const args = [entry, 'catalogue', 'check', '--json'];
  try {
    const { stdout } = await execute(process.execPath, args, { env, signal, cwd: env.HOME, timeout: 120_000, maxBuffer: 1024 * 1024 });
    return inspectCheck(stdout, 0);
  } catch (error) {
    if (object(error) && (error['code'] === 10 || error['code'] === 11 || error['code'] === 12) && typeof error['stdout'] === 'string') {
      return inspectCheck(error['stdout'], error['code']);
    }
    throw error;
  }
}

// Bind the entire private install, including hoisted dependencies. npm's
// relative bin links may only name regular files inside this same tree.
function fingerprint(root: string) {
  if (!directories(root, true)) throw new Error('Unsafe candidate');
  const hash = createHash('sha256');
  function visit(path: string) {
    const stat = lstatSync(path);
    const name = relative(root, path);
    if (stat.uid !== process.getuid?.()) throw new Error('Unsafe candidate owner');
    hash.update(JSON.stringify([name, stat.mode]));
    if (stat.isSymbolicLink()) {
      const link = readlinkSync(path);
      const target = realpathSync(path);
      if (basename(dirname(path)) !== '.bin' || basename(dirname(dirname(path))) !== 'node_modules' ||
          !target.startsWith(root + sep) || link !== relative(dirname(path), target) || !lstatSync(target).isFile()) {
        throw new Error('Unsafe candidate link');
      }
      hash.update(JSON.stringify(link));
    } else if (stat.mode & 0o022) {
      throw new Error('Writable candidate');
    } else if (stat.isDirectory()) {
      for (const child of readdirSync(path).sort()) visit(join(path, child));
    } else if (stat.isFile() && stat.nlink === 1) {
      hash.update(createHash('sha256').update(readFileSync(path)).digest());
    } else throw new Error('Unsafe candidate file');
  }
  visit(root);
  return hash.digest('hex');
}

export interface ManagedRuntime {
  readonly target: string;
  entry(): string;
  dispose(): void;
}

function discard(directory: string) {
  rmSync(directory, { recursive: true, force: true });
}

export function nodeUpgrade({ version, previous, env, checkedEntry, log }: Launcher) {
  const controller = new AbortController();
  const { signal } = controller;
  let connected = false;
  let busy = false;
  let review: Review | undefined;
  let requested: Review | undefined;

  async function check() {
    const cwd = join(env.HOME, '.tokedex-runtime');
    if (!directories(cwd, true)) throw new Error('Unsafe cache');
    const project = mkdtempSync(join(cwd, '.managed-'));
    try {
      writeFileSync(join(project, 'package.json'), '{"private":true}', { flag: 'wx', mode: 0o600 });
      const options = ['--prefix', project, '--ignore-scripts', '--no-workspaces', '--fetch-retries=0', ...managedNpmOptions(project)];
      const { stdout } = await execute('npm', ['view', '@tokedex/cli@latest', 'version', '--json', ...options],
        { env, signal, cwd: project, timeout: 20_000, maxBuffer: 16_384 });
      const target = newerNodeRelease(JSON.parse(stdout), version);
      if (!target) return { state: 'current' };
      signal.throwIfAborted();
      // The normal offline cache may have come from a different registry.
      await execute('npm', ['install', ...options, '--no-audit', '--no-fund', '--no-save', '--no-package-lock',
        `${gatewayPackage}@${target}`], { env, signal, cwd: project, timeout: 180_000 });
      discard(join(project, '.npm'));
      const digest = fingerprint(project);
      const result = await compare(checkedEntry(project, target), env, signal);
      signal.throwIfAborted();
      if (result.state === 'unchanged' || result.state === 'adopts') {
        if (fingerprint(project) !== digest) throw new Error('Candidate changed');
        review = { target, ticket: randomUUID(), expires: Date.now() + reviewMs, verdict: JSON.stringify(result), directory: project, digest };
        expiry = setTimeout(clearReview, reviewMs).unref();
      }
      return { state: result.state, target, counts: result.counts, ticket: review?.ticket };
    } finally {
      if (review?.directory !== project) discard(project);
    }
  }

  let expiry: NodeJS.Timeout | undefined;
  function clearReview() {
    clearTimeout(expiry);
    if (review) discard(review.directory);
    review = undefined;
  }

  function validate(proposal: Review) {
    signal.throwIfAborted();
    if (Date.now() >= proposal.expires || fingerprint(proposal.directory) !== proposal.digest) throw new Error('Stale candidate');
    return checkedEntry(proposal.directory, proposal.target);
  }

  async function recheck(proposal: Review) {
    const result = await compare(validate(proposal), env, signal);
    if (JSON.stringify(result) !== proposal.verdict) throw new Error('Review changed');
    validate(proposal);
  }

  function cancel() {
    controller.abort();
    clearReview();
    if (requested) discard(requested.directory);
    requested = undefined;
  }

  function attach(child: ChildProcess) {
    function reply(id: string, data: unknown) {
      if (!child.connected || signal.aborted) return;
      child.send({ channel, id, data }, (error) => { if (error) cancel(); });
    }
    async function receive(message: unknown) {
      if (!object(message) || message['channel'] !== channel || typeof message['id'] !== 'string' || !message['id'] || signal.aborted) return;
      const id = message['id'];
      if (message['action'] === 'connect') {
        connected = true;
        reply(id, { version, cliVersion, previous });
        return;
      }
      if (!connected || busy || requested) return reply(id, { state: 'stale' });
      const proposal = review;
      clearTimeout(expiry);
      review = undefined;
      busy = true;
      try {
        if (message['action'] === 'check') return reply(id, await check());
        if (message['action'] === 'upgrade' && proposal && message['ticket'] === proposal.ticket) {
          await recheck(proposal);
          requested = proposal;
          return reply(id, { state: 'accepted' });
        }
        reply(id, { state: 'stale' });
      } catch {
        reply(id, { state: message['action'] === 'check' ? 'failed' : 'stale' });
      } finally {
        busy = false;
        if (proposal && requested !== proposal) discard(proposal.directory);
      }
    }
    const listen = (message: unknown) => { void receive(message); };
    child.on('message', listen);
    function detach() {
      child.off('exit', detach);
      child.off('disconnect', detach);
      child.off('message', listen);
      if (!requested) cancel();
    }
    child.once('disconnect', detach);
    child.once('exit', detach);
  }

  async function afterExit(code: number): Promise<ManagedRuntime | undefined> {
    const proposal = requested;
    requested = undefined;
    if (code !== restartExit || !proposal || signal.aborted) {
      if (proposal) discard(proposal.directory);
      return undefined;
    }
    if (process.platform !== 'win32') process.on('SIGHUP', cancel);
    process.on('SIGINT', cancel);
    process.on('SIGTERM', cancel);
    let store: Awaited<ReturnType<typeof lockNodeStore>> | undefined;
    try {
      store = await lockNodeStore(env.HOME);
      await recheck(proposal);
      const { backup, verify } = store.snapshot();
      const release = store.release;
      // Allow a signal received during the synchronous snapshot to cancel.
      await new Promise<void>((resolve) => setImmediate(resolve));
      validate(proposal);
      log(`Saved your local gateway backup to ~/${relative(env.HOME, backup)}.\nStarting gateway ${proposal.target}. For future starts use npx @tokedex/cli@${proposal.target} gateway run.\n`);
      return {
        target: proposal.target,
        entry() {
          const entry = validate(proposal);
          verify();
          release();
          return entry;
        },
        dispose() {
          try { release(); } finally { discard(proposal.directory); }
        },
      };
    } catch {
      try { store?.release(); } finally { discard(proposal.directory); }
      log('Upgrade stopped before switching versions. Check the store and review the upgrade again.\n');
      return undefined;
    } finally {
      process.off('SIGHUP', cancel);
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
    }
  }
  return { attach, afterExit, cancel };
}
