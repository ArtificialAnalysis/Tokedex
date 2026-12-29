import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { EnvSource } from '@tokedex/engine';
import { onTestFinished } from 'vitest';
import { adminCommandTarget, runCatalogueCommand } from './admin-command.js';
import { adminOperations, type AdminInput } from '../admin-cli/operations.js';
import type { AdminInstalledAuthority } from './admin-lifecycle.js';

export const BUILT_CLI_ENTRY = new URL('../../dist/cli.js', import.meta.url).pathname;

const run = promisify(execFile);

interface ChildOptions { readonly cwd?: string; readonly env: NodeJS.ProcessEnv }

/**
 * Ends a process with the test that started it. A gateway start has no time
 * limit of its own: it reads the whole installed catalogue, so it takes as long
 * as the catalogue's size and the machine's load make it. One that hangs fails
 * its test at the suite's hang ceiling (vitest.shared.ts), and what it had
 * printed by then is logged here.
 */
export function endWithTest(child: ChildProcess, output: () => string = () => ''): void {
  onTestFinished(async ({ task }) => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    if (task.result?.state === 'fail') console.error(`still running when its test failed: ${child.spawnargs.join(' ')}\n${output()}`);
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  });
}

function spawnForTest(file: string, args: readonly string[], options: ChildOptions) {
  const child = spawn(file, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  const printed = { stdout: '', stderr: '', both: '' };
  for (const stream of ['stdout', 'stderr'] as const) {
    child[stream].on('data', (chunk: Buffer) => { printed[stream] += chunk.toString('utf8'); printed.both += chunk.toString('utf8'); });
  }
  endWithTest(child, () => printed.both);
  return { child, printed };
}

/** Runs a process to its exit, whatever its code, with nothing on stdin. */
export function runToExit(file: string, args: readonly string[], options: ChildOptions): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const { child, printed } = spawnForTest(file, args, options);
    child.once('error', reject);
    child.once('close', (code) => { resolve({ code, stdout: printed.stdout, stderr: printed.stderr }); });
  });
}

/** Starts a gateway and resolves once it prints `ready`, with the match; rejects if it exits first. */
export function startUntil(args: readonly string[], options: ChildOptions, ready: RegExp): Promise<{ child: ChildProcess; match: RegExpExecArray; output: () => string }> {
  return new Promise((resolve, reject) => {
    const { child, printed } = spawnForTest(process.execPath, args, options);
    const check = () => {
      const match = ready.exec(printed.both);
      if (match !== null) resolve({ child, match, output: () => printed.both });
    };
    child.stdout.on('data', check);
    child.stderr.on('data', check);
    child.once('error', reject);
    child.once('close', () => { reject(new Error(`the gateway exited before it printed ${String(ready)}:\n${printed.both}`)); });
  });
}

/** Starts the built CLI as its own process. Use only where a real process is what the test is about. */
export function runBuiltCli(args: readonly string[], env: Record<string, string>) {
  const running = run(process.execPath, [BUILT_CLI_ENTRY, ...args], { env });
  endWithTest(running.child);
  return running;
}

/**
 * Runs a catalogue command through the function `tokedex-gateway catalogue`
 * reaches, without starting a process, against a test authority when given.
 * Code running here would use the real home directory, so the store must be
 * named with `--store`, and the usage reader's observability store is pinned
 * beside it.
 */
export async function runCatalogueInProcess(args: readonly string[], env: EnvSource, installed?: AdminInstalledAuthority): Promise<string> {
  const { storePath } = adminCommandTarget(args, env);
  // Without a target the store would be the real home directory's.
  if (storePath === undefined) throw new Error('runCatalogueInProcess needs --store <path>');
  const isolated = { TOKEDEX_OBSERVABILITY_STORE_PATH: join(dirname(storePath), 'observability.sqlite'), ...env };
  return runCatalogueCommand(args, isolated, () => undefined, installed);
}

/**
 * Runs one administration operation in process against an explicit store, as
 * `tokedex-gateway <verb>` does on the shipped authority, or on a test
 * authority when given. Resolves the result data or rejects with the
 * boundary's plain error, so assertions read the message the verb turns into
 * its hint.
 */
export async function runLocal(id: string, input: AdminInput & { readonly store: string }, env: EnvSource,
  warn: (message: string) => void = () => undefined, installed?: AdminInstalledAuthority): Promise<Record<string, any>> {
  const operation = adminOperations[id];
  if (operation === undefined) throw new Error(`no administration operation ${id}`);
  const isolated = { TOKEDEX_OBSERVABILITY_STORE_PATH: join(dirname(input.store), 'observability.sqlite'), ...env };
  const result = await operation(input, { env: isolated, warn, ...(installed === undefined ? {} : { installed }) });
  if (result.ok) return result.data as Record<string, any>;
  throw Object.assign(new Error(result.error.message), { kind: result.error.kind, problems: result.error.problems });
}
