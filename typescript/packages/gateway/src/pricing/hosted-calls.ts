import type { CanonicalResponse } from '@tokedex/core/ir';
import { createGeminiQueryTally } from '@tokedex/codecs/google';
import type { HostedTool, PricedUsage } from '@tokedex/provider-configuration/pricing';

/** The output items that record a billed hosted tool call. */
const HOSTED_CALL_ITEMS: Readonly<Record<string, HostedTool>> = {
  web_search_call: 'web_search',
  file_search_call: 'file_search',
  code_interpreter_call: 'code_interpreter',
  image_generation_call: 'image_generation',
};

/**
 * The hosted tool calls one attempt made. Prefer the provider's search total
 * to counts inferred from output items. The ledger and the span both count
 * calls here, so they charge the same amount even on a repeated stream event.
 */
export interface HostedCallTally {
  note(item: unknown): void;
  /**
   * Reconcile calls against the terminal response, including failed
   * Messages searches and the queries listed only in Gemini grounding.
   * A stream's terminal response counts once however often it is seen.
   */
  noteResponse(response: CanonicalResponse): void;
  /** Per-tool counts, each tool in `atLeastOnce` raised to one; undefined when there are none. */
  counts(atLeastOnce?: readonly HostedTool[]): PricedUsage['toolCalls'];
}

export function createHostedCallTally(): HostedCallTally {
  const calls = new Map<string, HostedTool>();
  let reportedSearches: number | undefined;
  const gemini = createGeminiQueryTally();
  return {
    noteResponse(response) {
      // A provider can group multiple searches into a single output item.
      // Each candidate and repeated terminal carries the same invocation total.
      const count = response.extensions?.['tokedex.usage']?.['web_search'];
      if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) reportedSearches = count;
      // The Messages server can return a search error inside a successful
      // response. Failed searches are free, even if their item was already
      // seen in progress. Keep the charge for any successful retry.
      if (response.extensions?.['anthropic.messages'] !== undefined) {
        for (const item of response.output) {
          if (item.type === 'web_search_call' && item.status === 'failed') calls.delete(item.id);
        }
      }
      gemini.noteResponse(response);
    },
    note(item) {
      if (typeof item !== 'object' || item === null) return;
      const { type, id } = item as { readonly type?: unknown; readonly id?: unknown };
      if (gemini.note(item)) return;
      const tool = typeof type === 'string' ? HOSTED_CALL_ITEMS[type] : undefined;
      if (tool === undefined) return;
      calls.set(typeof id === 'string' && id !== '' ? id : `#${calls.size}`, tool);
    },
    counts(atLeastOnce = []) {
      const counted: Partial<Record<HostedTool, number>> = {};
      for (const tool of calls.values()) counted[tool] = (counted[tool] ?? 0) + 1;
      const queries = gemini.count();
      if (queries > 0) counted.web_search = (counted.web_search ?? 0) + queries;
      if (reportedSearches === 0) delete counted.web_search;
      else if (reportedSearches !== undefined) counted.web_search = reportedSearches;
      for (const tool of atLeastOnce) counted[tool] = Math.max(counted[tool] ?? 0, 1);
      return Object.keys(counted).length === 0 ? undefined : counted;
    },
  };
}

/** The hosted calls a finished response records, and those the request makes on every call without recording them. */
export function responseHostedCalls(response: CanonicalResponse | undefined, everyCall: readonly HostedTool[]): PricedUsage['toolCalls'] {
  const tally = createHostedCallTally();
  for (const item of response?.output ?? []) tally.note(item);
  if (response !== undefined) tally.noteResponse(response);
  return tally.counts(everyCall);
}
