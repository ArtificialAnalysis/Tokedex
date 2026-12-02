import { CliError } from './errors.js';
import { maskOutput, maskedValue } from './output-mask.js';

/** Everything one command result was derived from, masked together so every alias protects every output leaf. */
export interface MaskContext<Output> {
  /** The request as sent or previewed; its secret-named strings become aliases with no minimum length. */
  readonly request: Record<string, unknown>;
  /** The whole raw reply, including fields the projection drops; omitted for previews. */
  readonly response?: unknown;
  /**
   * Validated untrusted values only, under neutral field names: the masker
   * erases anything under a secret-like name such as key or credential, so
   * CLI-owned wrappers and constants are added back by the caller afterwards.
   */
  readonly output: Output;
  /** Exact link texts the caller built or validated under a public link contract (see `publicFields`). */
  readonly publicLinks?: MaskOptions['publicLinks'];
  /** Token body positions shared with the caller's other outputs (see `createMasker`). */
  readonly exposure?: MaskOptions['exposure'];
}

type MaskOptions = NonNullable<Parameters<typeof maskOutput>[2]>;

/** Read-path refusal when the full policy cannot finish within its fixed limits. */
export function outputMaskLimit(): CliError {
  return new CliError(7, 'OUTPUT_MASK_LIMIT', 'The response could not be masked within the fixed output-mask limits; no values are displayed.',
    'Inspect gateway state another way. Masking cannot be disabled, no values are displayed and no automatic retry was made.');
}

/** Write refusal when the request itself cannot be masked; raised before anything is sent. */
export function requestMaskLimit(): CliError {
  return new CliError(7, 'OUTPUT_MASK_LIMIT', 'The request could not be masked within the fixed output-mask limits; nothing was sent.',
    'Nothing was applied. Change the request input or the bearer, or inspect gateway state another way. Masking cannot be disabled and no values are displayed.');
}

/** Mask the request alone before dispatch, so a limit the request already causes refuses before any write is applied. */
export function preflightRequest(request: Record<string, unknown>, known: readonly (string | undefined)[]): void {
  maskedOutput({ request, output: null }, known, requestMaskLimit);
}

class ShapeChanged extends Error {}

// Field names come from the caller's own structure, in order, and a name the
// masker changed refuses the result, so a masked name never renames public
// output or prints in clear; values come only from the masked result.
function rebuild(expected: unknown, actual: unknown): unknown {
  // A container under a secret name is masked whole.
  if (expected !== null && typeof expected === 'object' && actual === maskedValue) return maskedValue;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) throw new ShapeChanged();
    return expected.map((entry, index) => rebuild(entry, actual[index]));
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) throw new ShapeChanged();
    const names = Object.keys(expected); const values = Object.values(actual);
    if (values.length !== names.length || Object.keys(actual).some((name, index) => name !== names[index])) throw new ShapeChanged();
    return Object.fromEntries(names.map((name, index) => [name, rebuild((expected as Record<string, unknown>)[name], values[index])]));
  }
  if (typeof expected === 'string') {
    if (typeof actual !== 'string') throw new ShapeChanged();
    return actual;
  }
  if (actual !== expected && actual !== maskedValue) throw new ShapeChanged();
  return actual;
}

/**
 * The CLI's one masking pass for a command result: a single full-policy call
 * over request, whole raw reply and output, with the request as alias root.
 * Known secrets are the caller bearer and every credential the command handled.
 * A container masked whole under a secret name prints as █; any limit,
 * masked field name or other unexpected shape throws `failure` and returns nothing.
 */
export function maskedOutput<Output>(context: MaskContext<Output>, known: readonly (string | undefined)[],
  failure: () => CliError = outputMaskLimit): Output {
  const request = context.request;
  let limited = false;
  const masked = maskOutput({ request, response: context.response ?? null, output: context.output },
    known.filter((secret): secret is string => typeof secret === 'string' && secret.length > 0),
    { requestRoot: request, onLimit: () => { limited = true; }, ...context.publicLinks === undefined ? {} : { publicLinks: context.publicLinks },
      ...context.exposure === undefined ? {} : { exposure: context.exposure } });
  if (limited || masked === null || typeof masked !== 'object' || !Object.hasOwn(masked, 'output')) throw failure();
  try { return rebuild(context.output, (masked as { output: unknown }).output) as Output; }
  catch (error: unknown) {
    if (error instanceof ShapeChanged) throw failure();
    throw error;
  }
}
