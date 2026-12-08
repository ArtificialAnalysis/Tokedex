import { AsyncLocalStorage } from 'node:async_hooks';
import { usageError } from './errors.js';
import type { ParsedCommand } from './parser.js';

/** Default whole-request deadlines: a write waits longer, because giving up on it leaves its outcome unknown. */
export const READ_DEADLINE_MS = 3000;
export const WRITE_DEADLINE_MS = 15_000;
const MAX_TIMEOUT_SECONDS = 600;

// One run's --timeout or TOKEDEX_TIMEOUT. Held per run, so in-process runs never share it.
const configured = new AsyncLocalStorage<{ ms: number | undefined }>();

export function withRequestDeadlines<T>(body: () => Promise<T>): Promise<T> {
  return configured.run({ ms: undefined }, body);
}

/** Read --timeout, then TOKEDEX_TIMEOUT, as whole seconds, and apply it to this run's requests. */
export function configureRequestDeadline(parsed: ParsedCommand, env: Readonly<Record<string, string | undefined>>): void {
  const flag = parsed.values.get('timeout');
  const raw = flag !== undefined ? String(flag) : env.TOKEDEX_TIMEOUT;
  if (raw === undefined) return;
  const source = flag !== undefined ? '--timeout' : 'TOKEDEX_TIMEOUT';
  if (!/^\d+$/u.test(raw) || Number(raw) < 1 || Number(raw) > MAX_TIMEOUT_SECONDS) {
    throw usageError(`${source} is a whole number of seconds from 1 to ${MAX_TIMEOUT_SECONDS}.`);
  }
  const store = configured.getStore();
  if (store !== undefined) store.ms = Number(raw) * 1000;
}

/**
 * A request's deadline. A configured timeout applies to every request, but never shortens a command that asks for
 * longer; without one, the command's own deadline or the read or write default applies.
 */
export function requestDeadline(mutating: boolean, commandMs?: number): number {
  const ms = configured.getStore()?.ms;
  if (ms !== undefined) return Math.max(ms, commandMs ?? 0);
  return commandMs ?? (mutating ? WRITE_DEADLINE_MS : READ_DEADLINE_MS);
}

/** The deadline for connecting a stream, which then has only its idle bound. */
export function connectDeadline(): number {
  return configured.getStore()?.ms ?? READ_DEADLINE_MS;
}
