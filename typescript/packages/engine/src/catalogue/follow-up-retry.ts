// Follow-up turns retry the deployment they are on before they move on, so a
// provider's prompt cache for the conversation is not lost (spec/failover.md,
// "Follow-up turns: retrying in place"). Both decisions here are pure and are
// pinned for every engine by `conformance/vectors/provider-routing/`.

import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import type { RouterErrorData } from '@tokedex/core';

/** No request makes more native calls than this, counting first calls, in-place retries and key moves. */
export const MAX_NATIVE_CALLS_PER_REQUEST = 16;

/** The canonical request fields the follow-up predicate reads. */
export type FollowUpTurnRequest = Pick<CanonicalResponseRequest, 'input'>
  & Partial<Pick<CanonicalResponseRequest, 'previousResponseId' | 'conversation'>>;

/** Input items a first turn may hold: what a caller writes before any model has answered. */
function firstTurnItem(item: unknown): boolean {
  if (item === null || typeof item !== 'object') return false;
  const { type, role } = item as { readonly type?: unknown; readonly role?: unknown };
  if (type === 'compaction_trigger') return true;
  return (type === 'message' || type === 'additional_tools') && role !== 'assistant';
}

/**
 * Whether a request is a follow-up turn: it carries state from an earlier
 * turn. Evaluated on the canonical request as decoded from the public request,
 * before stored history is loaded. `continuation` is true when the call
 * resumes engine-held state: a serving receipt, a continuation lease or tool
 * custody restored from signed history. A string, token-id or prompt-batch
 * input, or a list of user, system and developer messages, is a first turn;
 * instructions are not history. A trailing assistant message (a prefill)
 * counts: it changes only the retry policy.
 */
export function isFollowUpTurn(request: FollowUpTurnRequest, continuation = false): boolean {
  if (continuation) return true;
  if (request.previousResponseId !== undefined && request.previousResponseId !== null) return true;
  if (request.conversation !== undefined && request.conversation !== null) return true;
  return Array.isArray(request.input) && request.input.some((item: unknown) => !firstTurnItem(item));
}

/** A routing strategy's `followUpRetry`. */
export interface FollowUpRetryPolicy {
  readonly attemptsPerDeployment: number;
  readonly backoffMs: readonly number[];
  readonly maxRetryAfterMs: number;
}

/** The failure classes a follow-up retries in place. */
export type FollowUpFailureClass = 'provider-unavailable' | 'rate-limited' | 'timeout' | 'transport-error';
const RETRIED_CLASSES: ReadonlySet<string> = new Set<FollowUpFailureClass>(['provider-unavailable', 'rate-limited', 'timeout', 'transport-error']);

/** One failed native call, as the retry decision reads it. */
export interface FollowUpRetryFailure {
  /** The engine's failure class, or null for any failure outside the four retried ones. */
  readonly class: FollowUpFailureClass | null;
  readonly statusCode?: number;
  readonly subkind?: string;
  /** The provider client marked the failure as a fault of the credential it signed with. */
  readonly credentialFault?: true;
  /** The provider refused state another host signed. */
  readonly signedStateRejected?: true;
  /** The provider's Retry-After, in milliseconds. */
  readonly retryAfterMs?: number;
}

/** Everything the decision after one failed native call reads. */
export interface FollowUpRetryInput {
  readonly operation: 'create' | 'stream' | 'count-tokens' | 'batch-create';
  readonly followUp: boolean;
  /** The serving Group's strategy's `followUpRetry`, or null when it declares none. */
  readonly policy: FollowUpRetryPolicy | null;
  /** Native calls this visit has made on the deployment, the failed one included. */
  readonly triesOnDeployment: number;
  /** Native calls the request has made in all, the failed one included. */
  readonly nativeCalls: number;
  /** A stream had already sent public output when it failed. */
  readonly committed: boolean;
  /** Milliseconds left before the request deadline, or null when it has none. */
  readonly remainingMs: number | null;
  readonly failure: FollowUpRetryFailure;
}

export type FollowUpRetryDecision = { readonly action: 'retry'; readonly waitMs: number } | { readonly action: 'move-on' };

const MOVE_ON: FollowUpRetryDecision = Object.freeze({ action: 'move-on' });
const ACCOUNT_STATUSES: ReadonlySet<number> = new Set([401, 402, 403, 412]);

/**
 * After a native call fails, whether to call the same deployment again and how
 * long to wait first, or move on to the failover rules that apply without
 * retries. The first rule that applies decides, in the order the spec lists.
 */
export function followUpRetryDecision(input: FollowUpRetryInput): FollowUpRetryDecision {
  const { policy, failure } = input;
  if (input.operation !== 'create' && input.operation !== 'stream') return MOVE_ON;
  if (!input.followUp || policy === null) return MOVE_ON;
  if (input.committed) return MOVE_ON;
  // Another try signs the same way; a marked fault wins over a retryable class.
  if (failure.credentialFault === true || (failure.statusCode !== undefined && ACCOUNT_STATUSES.has(failure.statusCode))
    || failure.subkind === 'Authentication' || failure.subkind === 'PermissionDenied') return MOVE_ON;
  if (failure.signedStateRejected === true) return MOVE_ON;
  if (failure.class === null || !RETRIED_CLASSES.has(failure.class)) return MOVE_ON;
  if (input.triesOnDeployment >= policy.attemptsPerDeployment) return MOVE_ON;
  if (input.nativeCalls >= MAX_NATIVE_CALLS_PER_REQUEST) return MOVE_ON;
  // A provider's Retry-After replaces the backoff, up to the cap; zero retries at once.
  if (failure.retryAfterMs !== undefined && failure.retryAfterMs > policy.maxRetryAfterMs) return MOVE_ON;
  const waitMs = failure.retryAfterMs ?? policy.backoffMs[input.triesOnDeployment - 1];
  if (waitMs === undefined) return MOVE_ON;
  if (input.remainingMs !== null && waitMs > input.remainingMs) return MOVE_ON;
  return Object.freeze({ action: 'retry', waitMs });
}

/** The decision's view of a router error the engine classified as `failureClass`. */
export function followUpRetryFailure(data: RouterErrorData, failureClass: string | undefined): FollowUpRetryFailure {
  const retried = failureClass !== undefined && RETRIED_CLASSES.has(failureClass) ? failureClass as FollowUpFailureClass : null;
  if (data.kind !== 'Provider') return { class: retried };
  return {
    class: retried,
    ...(data.statusCode === undefined ? {} : { statusCode: data.statusCode }),
    subkind: data.subkind,
    ...(data.credentialFault === true ? { credentialFault: true as const } : {}),
    ...(data.signedStateRejected === true ? { signedStateRejected: true as const } : {}),
    ...(data.retryAfterMs === undefined ? {} : { retryAfterMs: data.retryAfterMs }),
  };
}
