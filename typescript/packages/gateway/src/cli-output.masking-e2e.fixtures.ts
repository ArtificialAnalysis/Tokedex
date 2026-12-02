// Shared by the startup output masking files, cli-output.masking-e2e.test.ts and
// cli-output.key-adoption-e2e.test.ts: sentinel credentials, a seeded store, and
// a real CLI boot whose whole startup output is captured. Each file calls
// assertBuiltCliIsCurrent() itself before it boots anything.

import { computeMasterKeyVerifier } from './auth/master-key.js';
import { mintVirtualKey } from './auth/virtual-key-verifier.js';
import { afterAll, beforeAll } from 'vitest';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileDocumentPairStore } from './config/file-document-pair.js';
import { createSplitConfigStore } from './config/split-store.js';
import { BUILT_CLI } from './built-cli.fixtures.js';
import { initializeAdminState } from './compiled/admin-lifecycle.js';
import { createInstalledCompiledGatewayAuthority } from './compiled/installed-authority.js';
import { ROOT_ENV, VERIFIER_ROOT_DIR_ENV } from './test-env.fixtures.js';

const CLI_ENTRY = BUILT_CLI;

// Distinctive, unmistakable values: a false negative here would be a test that
// silently stopped scanning for anything.
export const MASTER_KEY = 'SENTINEL-MASTER-3f9a2c7e';
export const PROVIDER_SECRET = 'SENTINEL-PROVIDER-7b1e4d05';
// A virtual key is server-minted, so the sentinel is the MINTED
// TOKEN — the value that must never appear anywhere — and the store gets the
// verifier. A hardcoded plaintext would no longer even load.
// The CLI child inherits `process.env`, whose verifier root is the suite pin, so
// these credentials are keyed under the root it will check them with.
const VIRTUAL_KEY_MINTED = mintVirtualKey(undefined, ROOT_ENV);
const VIRTUAL_KEY = VIRTUAL_KEY_MINTED.token;
export const VIRTUAL_KEY_ENTRY = VIRTUAL_KEY_MINTED.entry;
export const SENTINELS: ReadonlyArray<readonly [string, string]> = [
  ['master key', MASTER_KEY],
  ['provider key value', PROVIDER_SECRET],
  ['virtual key', VIRTUAL_KEY],
];

const BOOT_TIMEOUT_MS = 30_000;
// Keep listening briefly after the banner so anything the runtime prints
// immediately AFTER it (a warning, a second banner, a journal line) is captured
// too — the point is the whole startup surface, not one formatter's return.
const POST_BANNER_DRAIN_MS = 750;

export interface CliRun {
  readonly stdout: string;
  readonly stderr: string;
}

/** Everything the process wrote, on both streams, as one scannable string. */
export function combined(run: CliRun): string {
  return `${run.stdout}\n${run.stderr}`;
}

/**
 * Boot the CLI in `home` and resolve once it has printed its listening banner
 * (plus a short drain window), then terminate it. Rejects if it exits early or
 * never gets there — a test that silently scanned empty output would "pass".
 */
export function runGatewayUntilBanner(home: string, args: ReadonlyArray<string> = [], extraEnv: Readonly<Record<string, string>> = {}): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      // HOME is the whole isolation story: `defaultStorePath()` is
      // `homedir()/.tokedex`, so the store, the control-event journal and the
      // embedded observability sqlite all land inside the temp dir. A test must
      // never touch the real `~/.tokedex`. The verifier-root directory is
      // pointed back at its default place in that HOME (the suite poisons it),
      // so the password pepper a store-mode boot creates is one more artifact
      // in the tree the scan below walks.
      env: { ...process.env, HOME: home, USERPROFILE: home, [VERIFIER_ROOT_DIR_ENV]: join(home, '.tokedex', 'auth'), ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    liveChildren.add(child);

    let stdout = '';
    let stderr = '';
    let settled = false;
    let drain: NodeJS.Timeout | undefined;

    const stop = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (drain !== undefined) clearTimeout(drain);
      // SETTLE ONLY ONCE THE CHILD IS ACTUALLY DEAD. This used to fire SIGTERM
      // and resolve immediately, leaving a live gateway flushing its journal
      // into the temp HOME while the suite moved on — and `after()` then raced
      // it to `rm(root)`, intermittently failing with
      // `ENOTEMPTY: rmdir '.../.tokedex/events'`. That surfaces as a
      // FILE-LEVEL `hookFailed`: a failure with a count but no test name, which
      // is exactly the shape that made this flake hard to attribute.
      void terminate(child, 'gateway').then(
        () => (err !== undefined ? reject(err) : resolve({ stdout, stderr })),
        (terminateError: unknown) =>
          reject(err ?? (terminateError instanceof Error ? terminateError : new Error(String(terminateError))))
      );
    };

    const deadline = setTimeout(() => {
      stop(new Error(`gateway printed no startup banner within ${BOOT_TIMEOUT_MS}ms.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, BOOT_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (drain === undefined && /listening on/.test(stdout)) {
        clearTimeout(deadline);
        drain = setTimeout(() => stop(), POST_BANNER_DRAIN_MS);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => stop(err instanceof Error ? err : new Error(String(err))));
    child.on('exit', (code, signal) => {
      if (settled) return;
      stop(new Error(`gateway exited early (code=${String(code)} signal=${String(signal)}).\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
  });
}

/** A store with a sentinel master key and, by default, a sealed provider key. */
export async function seedStore(home: string, { masterKey = MASTER_KEY, withProviderKey = true } = {}): Promise<string> {
  const dir = join(home, '.tokedex');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'config.json');
  const state = {
    config: {
      // Port 0 → an ephemeral port, so concurrent tests never collide.
      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(masterKey, ROOT_ENV)},
    },
  };
  const installed = createInstalledCompiledGatewayAuthority();
  await createSplitConfigStore(createFileDocumentPairStore(path), ROOT_ENV, installed).write(initializeAdminState(state, installed));
  if (!withProviderKey) return path;
  // The provider key arrives the way an operator sets one: on stdin, sealed by the gateway.
  const set = spawnSync(process.execPath, [CLI_ENTRY, 'keys', 'set', '--name', 'OPENAI_API_KEY', '--value-stdin'], {
    env: { ...process.env, HOME: home, USERPROFILE: home, [VERIFIER_ROOT_DIR_ENV]: join(home, '.tokedex', 'auth') },
    input: PROVIDER_SECRET,
    encoding: 'utf8',
  });
  assert.equal(set.status, 0, `keys set failed: ${set.stderr}`);
  assertNoSentinels(`${set.stdout}\n${set.stderr}`, 'keys set');
  return path;
}

export function assertNoSentinels(output: string, surface: string): void {
  for (const [label, value] of SENTINELS) {
    assert.ok(!output.includes(value), `${surface} disclosed the ${label}:\n${output}`);
  }
}

// Every child this file spawns, so teardown can prove they are gone rather than
// assume it.
const liveChildren = new Set<ChildProcess>();
const TERMINATE_GRACE_MS = 5_000;

/**
 * Kill a child and WAIT for it to be gone: SIGTERM, bounded wait, SIGKILL,
 * bounded wait, then a loud warning if it somehow outlived both.
 *
 * Bounded and loud rather than unbounded or silent: an unbounded wait turns a
 * wedged child into a hung suite, and a silent give-up turns it back into the
 * mystery failure this replaced.
 */
async function terminate(child: ChildProcess, label: string): Promise<void> {
  try {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    if (await raceExit(exited)) return;
    child.kill('SIGKILL');
    if (await raceExit(exited)) return;
    console.warn(`[masking-e2e] ${label} (pid ${String(child.pid)}) survived SIGKILL for ${TERMINATE_GRACE_MS}ms; continuing teardown.`);
  } finally {
    liveChildren.delete(child);
  }
}

async function raceExit(exited: Promise<unknown>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), TERMINATE_GRACE_MS);
  });
  try {
    return await Promise.race([exited.then(() => true), expiry]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Register the calling file's scratch directory: made before its cases, and
 * removed after them once every gateway they started is gone.
 */
export function scratchRoot(): () => string {
  let root: string | undefined;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'aa-gw-masking-e2e-'));
  });
  afterAll(async () => {
    // Order matters: nothing may still be writing into the tree we are deleting.
    await Promise.all([...liveChildren].map((child) => terminate(child, 'leftover gateway')));
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  });
  return () => {
    assert.ok(root !== undefined, 'the scratch root exists only while the file runs');
    return root;
  };
}
