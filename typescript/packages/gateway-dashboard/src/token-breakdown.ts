// How a call's or a trace's tokens divide: the input read from the provider's
// cache, the input written to it, the rest, and the input of calls that
// reported no cache use, then the output and the reasoning within it. The
// gateway counts cache reads and writes as parts of the input tokens, and
// reasoning as part of the output tokens. Providers report the two cache
// counts separately (Google reports reads only), and a count a
// provider left out is unknown, never zero.

import type { SpanDetail } from './observability-dto.js';

/** Which of the calls that reported a cache count reported this one. */
export type CountReporting = 'all' | 'some' | 'none';

export interface TokenBreakdown {
  /** Input the provider read from its cache. */
  readonly cacheRead: number;
  /** Input written to the cache, for later requests to read. */
  readonly cacheWrite: number;
  /** Input of calls that reported a cache count, not reported as read from the cache or as written to it. */
  readonly uncached: number;
  /** Input of calls that reported no cache count, whose cache use is not known. */
  readonly unreported: number;
  /** Every input token: the four parts above. */
  readonly input: number;
  readonly output: number;
  /** The output the model spent reasoning; each call's at most its own output. */
  readonly reasoning: number;
  readonly reads: CountReporting;
  readonly writes: CountReporting;
  /** Whether a call said it had no cache count; false where the read cannot say (a gateway whose calls carry no reported usage). */
  readonly saidUnreported: boolean;
}

type Call = Pick<SpanDetail, 'inputTokens' | 'outputTokens' | 'reasoningOutputTokens' | 'cachedInputTokens' | 'cacheCreationInputTokens' | 'reportedUsage'>;

const count = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);
/** A call's cache count: null where its provider did not report it. */
const known = (reported: number | null | undefined, flat: number): number | null =>
  // Without reported usage, only a count above zero is known to have been reported.
  reported === undefined ? (count(flat) > 0 ? flat : null) : reported;

/**
 * The breakdown of `calls`' tokens, call by call, so one provider's counts
 * never change another's part.
 */
export function tokenBreakdown(calls: readonly Call[]): TokenBreakdown {
  let output = 0;
  let reasoning = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let uncached = 0;
  let unreported = 0;
  let saidUnreported = false;
  let reporting = 0;
  let readsReported = 0;
  let writesReported = 0;
  for (const call of calls) {
    const callOutput = count(call.outputTokens);
    output += callOutput;
    // Held to its own call's output, so one provider's excess never shrinks another call's response.
    reasoning += Math.min(count(call.reasoningOutputTokens), callOutput);
    const input = count(call.inputTokens);
    const read = known(call.reportedUsage?.cachedInputTokens, call.cachedInputTokens);
    const write = known(call.reportedUsage?.cacheCreationInputTokens, call.cacheCreationInputTokens);
    if (read === null && write === null) {
      unreported += input;
      if (input > 0) saidUnreported ||= call.reportedUsage !== undefined;
      continue;
    }
    // A call with no tokens, such as one that failed before usage, has no cache use to report.
    if (input === 0 && count(read ?? 0) === 0 && count(write ?? 0) === 0) continue;
    reporting++;
    if (read !== null) readsReported++;
    if (write !== null) writesReported++;
    cacheRead += count(read ?? 0);
    cacheWrite += count(write ?? 0);
    // As the gateway derives the rest: a provider whose cache counts exceed its input has none.
    uncached += Math.max(input - count(read ?? 0) - count(write ?? 0), 0);
  }
  const reportingOf = (reported: number): CountReporting => (reported === 0 ? 'none' : reported === reporting ? 'all' : 'some');
  return {
    cacheRead,
    cacheWrite,
    uncached,
    unreported,
    input: cacheRead + cacheWrite + uncached + unreported,
    output,
    reasoning,
    reads: reportingOf(readsReported),
    writes: reportingOf(writesReported),
    saidUnreported,
  };
}

/** A share as a whole percent that never rounds a part away, or all of it into place. */
export function formatShare(share: number): string {
  if (!(share > 0)) return '0%';
  if (share >= 1) return '100%';
  const percent = Math.round(share * 100);
  if (percent === 0) return 'under 1%';
  if (percent === 100) return 'over 99%';
  return `${percent}%`;
}

/** What the cache did with the input, in a sentence; null with no input, or when the read cannot say. */
export function cacheSentence(breakdown: TokenBreakdown): string | null {
  const { cacheRead, cacheWrite, unreported, input, reads, writes } = breakdown;
  if (input === 0) return null;
  if (unreported === input) return breakdown.saidUnreported ? 'Cache use was not reported.' : null;
  const read = formatShare(cacheRead / input);
  const written = formatShare(cacheWrite / input);
  // "None" only of a count every call with input reported.
  const noneRead = reads === 'all' && unreported === 0;
  const noneWritten = writes === 'all' && unreported === 0;
  let said: string | null = null;
  if (cacheRead > 0 && cacheWrite > 0) said = `${read} of the input was read from the cache, and ${written} written to it.`;
  else if (cacheRead > 0) said = `${read} of the input was read from the cache.`;
  else if (cacheWrite > 0) said = noneRead ? `None of the input was read from the cache; ${written} was written to it for later requests.` : `${written} of the input was written to the cache for later requests.`;
  else if (noneRead) said = noneWritten ? 'None of the input was read from the cache or written to it.' : 'None of the input was read from the cache.';
  else if (noneWritten) said = 'None of the input was written to the cache.';
  if (unreported === 0) return said === null ? null : capitalized(said);
  // Some calls' cache use is not known: what the rest reported is the least the cache did.
  const some = breakdown.saidUnreported ? 'Some calls did not report cache use' : 'The cache use of some calls is not known';
  if (said !== null) return `${capitalized(said)} ${some}, so the cache may have done more.`;
  if (reads === 'all') return `${some}; the rest read none of their input from the cache${writes === 'all' ? ' and wrote none to it' : ''}.`;
  return `${some}.`;
}

const capitalized = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
