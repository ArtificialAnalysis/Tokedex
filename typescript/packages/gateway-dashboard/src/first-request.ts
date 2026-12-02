// Whether a key has served a request yet, for the request step of Home's
// quick start: the key's newest calls in the observability store say
// whether a request with it was served, refused or failed.
//
// A served call wins over a newer failure: Claude Code sends small
// background requests beside the main one (a session title, say), and one of
// those can be refused while the main request is served. A failure first seen
// while the page watches also waits `FIRST_REQUEST_SETTLE_MS` before it shows,
// since a call is recorded only when it ends: a background refusal, or an
// attempt the gateway retried on another deployment, lands seconds before the
// main request's served call. Calls recorded long before the page opened show
// at once. One read holds only the newest few calls, so failures still
// waiting are kept from read to read: failures that keep coming faster than
// that still show once their wait is over.

import { isRefusal, refusalReason } from './client.js';
import { providerFailureGuide, refusalGuide, type FailureGuide } from './failure-guide.js';
import type { CallSummary } from './observability-dto.js';

/** How often the step reads the key's calls again while the page is in view. */
export const FIRST_REQUEST_RECHECK_MS = 5_000;
/** Re-checks after the person last looked at the page before they stop: ten minutes of them. */
export const FIRST_REQUEST_MAX_RECHECKS = 120;
/** How long a failure first seen while the page watches waits before it shows. */
export const FIRST_REQUEST_SETTLE_MS = 20_000;
/** Newest calls read at once: enough to see past a cancelled stream or a refused background request. */
export const FIRST_REQUEST_CALLS = 5;
export type FirstRequestStatus =
  | { readonly kind: 'waiting' }
  | { readonly kind: 'served'; readonly call: CallSummary }
  /** The client disconnected, or the request ran out of time, before it finished. */
  | { readonly kind: 'cancelled'; readonly call: CallSummary }
  | {
      readonly kind: 'refused' | 'failed';
      readonly call: CallSummary;
      readonly reason: string | null;
      /** What to do; null where the stored error does not say. */
      readonly guide: FailureGuide | null;
      /** Up to two other reasons among the newest calls, for a background request's failure that hides the main one's. */
      readonly others: readonly string[];
    };

/** A stream that stopped with no status of its own: the client went away, or a deadline cut it short. */
export function isCancelled(call: CallSummary): boolean {
  return call.kind === 'provider_call' && call.error?.type === 'Abort' && call.error.httpStatus === null;
}

/** "404 not_found", or the error's type where no status came back ("Timeout"). */
export function requestReason(call: CallSummary): string | null {
  return refusalReason(call.error) ?? call.error?.type ?? null;
}

/** Whether the served call must be read on its own: there are calls, and none of the newest was served. */
export function needsServedRead(calls: readonly CallSummary[]): boolean {
  return calls.length > 0 && !calls.some((call) => call.status === 'ok');
}

/** The key's failures the page has seen, by id, each with when it first saw it. */
export type SeenFailures = ReadonlyMap<string, { readonly call: CallSummary; readonly at: number }>;

/**
 * Adds the failures among `calls` to those seen, and answers the ones that
 * may show at `now`, newest first. A key's first read finds calls made
 * before the page watched (`history`): each waits only what is left of its
 * time since the gateway recorded it, so an old failure shows at once and one
 * from moments before the page opened does not flash ahead of a served call.
 * A key the page itself just made has no history, since its calls came while
 * the dialog showing it was open.
 *
 * Failures still waiting are kept even once newer calls push them out of a
 * read. So are the newest that may show, as many as one read holds: a
 * failure still in the read must keep when it was first seen, or it would
 * wait all over again.
 */
export function settledFailures(seen: SeenFailures, calls: readonly CallSummary[], now: number, history: boolean): { readonly seen: SeenFailures; readonly failures: readonly CallSummary[] } {
  // This read's calls first, in its order, so calls that started together keep it.
  const next = new Map<string, { readonly call: CallSummary; readonly at: number }>();
  for (const call of calls) {
    // A row read again keeps when it was first seen.
    if (call.status === 'error') next.set(call.id, { call, at: seen.get(call.id)?.at ?? (history ? recordedAt(call, now) : now) });
  }
  for (const [id, entry] of seen) if (!next.has(id)) next.set(id, entry);
  const newestFirst = [...next.values()].sort((a, b) => (a.call.startedAt < b.call.startedAt ? 1 : a.call.startedAt > b.call.startedAt ? -1 : 0));
  const settled = newestFirst.filter((entry) => now - entry.at >= FIRST_REQUEST_SETTLE_MS).slice(0, FIRST_REQUEST_CALLS);
  return {
    seen: new Map(newestFirst.filter((entry) => settled.includes(entry) || now - entry.at < FIRST_REQUEST_SETTLE_MS).map((entry) => [entry.call.id, entry])),
    failures: settled.map((entry) => entry.call),
  };
}

/**
 * When the gateway recorded a call (when it ended), taken as a time on the
 * page's clock: never later than now, and long ago where it cannot be read.
 * The two clocks are assumed to agree; a gateway clock behind the page's
 * shortens the wait by the difference.
 */
function recordedAt(call: CallSummary, now: number): number {
  const at = Date.parse(call.endedAt ?? call.startedAt);
  return Number.isFinite(at) ? Math.min(at, now) : Number.NEGATIVE_INFINITY;
}

/**
 * Whether a failed read ends the step for the visit. A refused read (403, or
 * 404 with the store off) always does. Before any read landed, any failure
 * does where the checklist is not on screen yet, so it never appears with
 * nothing to say; once it is (the key was made here), a passing failure only
 * waits for the next check.
 */
export function readFailureEnds(httpStatus: number | null, landed: boolean, shown: boolean): boolean {
  return httpStatus === 403 || httpStatus === 404 || (!landed && !shown);
}

/**
 * The step's status from the key's newest calls (newest first), the newest
 * served call where it was read on its own, and the failures that may show
 * (`settledFailures`). Home exists only with user management on, so a
 * refusal reads in its words.
 */
export function firstRequestStatus(calls: readonly CallSummary[], served: CallSummary | undefined, failures: readonly CallSummary[]): FirstRequestStatus {
  const ok = calls.find((call) => call.status === 'ok') ?? served;
  if (ok !== undefined) return { kind: 'served', call: ok };
  const [headline, ...rest] = failures.filter((call) => !isCancelled(call));
  if (headline === undefined) return failures[0] === undefined ? { kind: 'waiting' } : { kind: 'cancelled', call: failures[0] };
  const reason = requestReason(headline);
  const others = [...new Set(rest.map(requestReason).filter((other): other is string => other !== null && other !== reason))].slice(0, 2);
  return isRefusal(headline)
    ? { kind: 'refused', call: headline, reason, guide: refusalGuide(headline.error, true), others }
    : { kind: 'failed', call: headline, reason, guide: providerFailureGuide(headline.error), others };
}
