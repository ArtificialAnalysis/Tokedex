import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { EnvSource } from '@tokedex/engine';
import { adminCommandTarget, runCatalogueCommand } from './admin-command.js';
import { adminOperations, type AdminInput } from '../admin-cli/operations.js';
import type { AdminInstalledAuthority } from './admin-lifecycle.js';

export const BUILT_CLI_ENTRY = new URL('../../dist/cli.js', import.meta.url).pathname;

// One start of the built CLI takes 0.3 to 0.5 s on an idle machine. On a
// heavily oversubscribed one, nine starts took 30 s, about 3.3 s each on
// average, and one start under a load average near 40 took over 15 s. The
// child limit is about nine times that average and also bounds the wait for a
// started server to listen. A test's limit covers its starts at that average
// three times over: 10 s per start. It is below the child limit, so under load
// a test can time out before any one child does; either way it fails.
export const BUILT_CLI_CHILD_TIMEOUT_MS = 30_000;

const run = promisify(execFile);

/** Starts the built CLI as its own process. Use only where a real process is what the test is about. */
export function runBuiltCli(args: readonly string[], env: Record<string, string>) {
  return run(process.execPath, [BUILT_CLI_ENTRY, ...args], { env, timeout: BUILT_CLI_CHILD_TIMEOUT_MS });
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
