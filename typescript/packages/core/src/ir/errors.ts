import type { FidelityDecision, FidelityIssue } from './fidelity-types.js';

/** Thrown when a canonical value fails validation; the message is prefixed with the failing path. */
export class CanonicalValidationError extends TypeError {
  /** JSON path of the value that failed validation. */
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'CanonicalValidationError';
    this.path = path;
  }
}

/**
 * The part of a canonical response that failed validation, from a fixed set. A provider
 * controls the deeper path, its keys and the message, so a raised error names only this.
 */
export type CanonicalResponseFault = 'usage' | 'termination' | 'output' | 'identity' | 'shape';

const RESPONSE_FAULTS: Readonly<Record<string, CanonicalResponseFault>> = Object.freeze({
  usage: 'usage', inputTokens: 'usage', outputTokens: 'usage', totalTokens: 'usage', inputTokensDetails: 'usage', outputTokensDetails: 'usage',
  termination: 'termination',
  output: 'output', content: 'output', choices: 'output', message: 'output',
  id: 'identity', model: 'identity', created: 'identity', createdAt: 'identity', object: 'identity',
});

/** Classify a decode failure by the first two segments of its canonical path; anything else is `shape`. */
export function canonicalResponseFault(error: unknown): CanonicalResponseFault {
  if (!(error instanceof CanonicalValidationError)) return 'shape';
  for (const segment of error.path.split(/[.[\]]/u).filter((part) => part !== '' && part !== '$').slice(0, 2)) {
    const fault = Object.hasOwn(RESPONSE_FAULTS, segment) ? RESPONSE_FAULTS[segment] : undefined;
    if (fault !== undefined) return fault;
  }
  return 'shape';
}

/** Which request admission limit was exceeded: nesting depth, item or key counts, number, token id, or total. */
export type RequestBoundsReason = 'depth' | 'items' | 'keys' | 'number' | 'token' | 'total';

/** The refusal text names only the path and the limit, never a request value. */
export function requestBoundsMessage(reason: RequestBoundsReason, maximum: number): string {
  switch (reason) {
    case 'depth': return `nesting is deeper than ${maximum} levels`;
    case 'keys': return `has more than ${maximum} keys`;
    case 'number': return 'number must be finite';
    case 'token': return 'token id must be a non-negative safe integer';
    case 'items': return `has more than ${maximum} items`;
    case 'total': return `brings the request past ${maximum} list items in all, including any conversation history restored for this request`;
  }
}

/** Request admission only: provider output validation must not become a client error. */
export class RequestBoundsError extends CanonicalValidationError {
  /** Which limit the request exceeded. */
  readonly reason: RequestBoundsReason;
  /** The limit value that was exceeded; meaningful for the depth, keys, items and total reasons. */
  readonly maximum: number;

  constructor(path: string, reason: RequestBoundsReason, maximum: number) {
    super(path, requestBoundsMessage(reason, maximum));
    this.name = 'RequestBoundsError';
    this.reason = reason;
    this.maximum = maximum;
  }
}

/** Which leg of the exchange could not be carried: what the caller sent, or what the provider returned. */
export type FidelityPhase = 'request' | 'response';

const candidateLocalRefusals = new WeakSet<object>();

/** Tags an error as a candidate refusing the request before calling its provider, and returns it. */
export function markCandidateLocalRefusal<T extends Error>(error: T): T {
  candidateLocalRefusals.add(error);
  return error;
}

/** True when the error was tagged by `markCandidateLocalRefusal`. */
export function isCandidateLocalRefusal(error: unknown): boolean {
  return error instanceof Error && candidateLocalRefusals.has(error);
}

/** Thrown when a request or response cannot be carried between dialects without loss. */
export class FidelityError extends Error {
  /** Output losses already observed when a public stream failed. */
  declare readonly responseProjectionReport?: FidelityDecision;
  /** Each unsupported feature, with the path where it was found. */
  readonly issues: readonly FidelityIssue[];
  /** Whether the caller's request or the provider's response could not be carried. */
  readonly phase: FidelityPhase;

  constructor(issues: readonly FidelityIssue[], phase: FidelityPhase = 'response', options?: ErrorOptions) {
    const summary = issues.map((issue) => `${issue.path}: ${issue.feature}`).join(', ');
    super(`Canonical mapping is unsupported${summary.length > 0 ? ` (${summary})` : ''}`, options);
    this.name = 'FidelityError';
    this.issues = issues;
    this.phase = phase;
  }
}

/**
 * Provider request encoders raise the same FidelityError type the egress side uses,
 * so the ingress leg is marked where it is entered rather than at every throw site.
 */
export function encodingProviderRequest<T>(encode: () => T): T {
  try {
    return encode();
  } catch (error) {
    if (error instanceof FidelityError && error.phase !== 'request') throw new FidelityError(error.issues, 'request', { cause: error });
    throw error;
  }
}

/** Thrown when sensitive values are misused: serializing a sensitive reference, or using one through a missing, disposed or foreign registry. The message never contains the secret value. */
export class SensitiveValueError extends Error {
  /** JSON path of the sensitive value. */
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'SensitiveValueError';
    this.path = path;
  }
}
