// Google termination never emits `cancelled`, so that arm is inert there.
import type { CanonicalResponse, Termination } from '@tokedex/core/ir';

export function responseStatus(term: Termination): CanonicalResponse['status'] {
  if (term.reason === 'error' || term.reason === 'cancelled') return 'failed';
  if (term.reason === 'length' || term.reason === 'content_filter') return 'incomplete';
  return 'completed';
}

/** Whether an incomplete response gives no reason the client can be told: it states none, or a failure beside one nobody has named. */
export function endedUnexplained(response: Pick<CanonicalResponse, 'termination' | 'error'>): boolean {
  const reason = response.termination?.reason;
  return reason === undefined || (reason === 'unknown' && response.error != null);
}

/**
 * The canonical reason a client is told. A reason nobody has named reads as the
 * ordinary end of the answer, or as a cut where the provider says that the
 * answer is incomplete. So does one that names a tool call the answer doesn't
 * hold: a client would wait for the call. The fidelity report names the raw reason.
 */
export function namedReason(response: Pick<CanonicalResponse, 'termination' | 'status' | 'output'>): Termination['reason'] | undefined {
  const reason = response.termination?.reason;
  if (reason !== 'unknown' && reason !== 'tool_calls') return reason;
  if (response.output.some((item) => item.type === 'function_call' || item.type === 'custom_tool_call')) return reason === 'unknown' && response.status === 'incomplete' ? 'length' : 'tool_calls';
  return response.status === 'incomplete' ? 'length' : 'stop';
}
