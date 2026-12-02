// A call's `timeoutMs`. An AbortSignal says only that it fired, never when it
// will, so the engine could not tell how long a call has left from the
// caller's signal. The SDK starts the timeout itself, ends the call with it,
// and keeps the deadline on the call's options, where an embedded Router reads
// how long the call has left before it waits to retry a provider in place.

/** Where a started call's deadline rides on its options; it survives spreads and stays off the public type. */
const DEADLINE: unique symbol = Symbol('tokedex.call-deadline');

/** The longest timeout a timer can hold. A longer one would fire at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;

interface Deadline {
  readonly [DEADLINE]?: number;
}

/** A `timeoutMs`, refused unless it is a whole number of milliseconds from 0 to 2147483647. */
export function checkedTimeoutMs(timeoutMs: unknown): number {
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError(`timeoutMs must be a whole number of milliseconds from 0 to ${MAX_TIMEOUT_MS}`);
  }
  return timeoutMs;
}

/**
 * Starts the call's `timeoutMs`, if it set one: its signal then also aborts
 * when the timeout runs out, as `AbortSignal.timeout` does, and the options
 * carry the deadline in place of `timeoutMs`. Options already started, or
 * without `timeoutMs`, are returned as they are. A timeout that is not a whole
 * number of milliseconds from 0 to 2147483647 is refused before anything is
 * sent.
 */
export function startCallTimeout<T extends { readonly signal?: AbortSignal; readonly timeoutMs?: number }>(options: T | undefined): T | undefined {
  if (options?.timeoutMs === undefined) return options;
  const { timeoutMs: requested, ...rest } = options;
  const timeoutMs = checkedTimeoutMs(requested);
  const deadline = performance.now() + timeoutMs;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = rest.signal === undefined ? timeout : AbortSignal.any([rest.signal, timeout]);
  return { ...rest, signal, [DEADLINE]: deadline } as unknown as T;
}

/**
 * A started call's deadline, to spread onto options rebuilt from some of its
 * fields, so each model call of a tool run reads the run's one deadline; empty
 * for a call without `timeoutMs`.
 */
export function keptCallDeadline(options: object | undefined): object {
  const deadline = (options as Deadline | undefined)?.[DEADLINE];
  return deadline === undefined ? {} : { [DEADLINE]: deadline };
}

/** How long a started call has left, for the engine's retry rule; undefined for a call without `timeoutMs`. */
export function callRemainingMs(options: object | undefined): (() => number) | undefined {
  const deadline = (options as Deadline | undefined)?.[DEADLINE];
  return deadline === undefined ? undefined : () => deadline - performance.now();
}

/**
 * Throws, before a call is sent, when it has ended: its signal fired, or its
 * `timeoutMs` has run out. A timer can fire after the moment it names when
 * the event loop is busy, so the deadline is read here as well, and a call
 * past it ends as its timeout would have ended it, without being sent.
 */
export function throwIfPastDeadline(signal: AbortSignal | undefined, options: object | undefined): void {
  signal?.throwIfAborted();
  const remaining = callRemainingMs(options);
  if (remaining !== undefined && remaining() <= 0) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
}
