// What one send came to, as the Slack and email senders report it.
//
// A code and a status, nothing else: a reply's body, an SMTP server's text,
// an address and a URL never reach the result, so nothing the far end says
// can reach the store, a log line or an API reply. A sender only classifies;
// whether a failure is tried again, handed back or given up is its caller's
// to decide. A fault of this replica's own (`local`: the mail library would
// not load) is said so, so the caller can hand the work to another replica
// rather than spend an attempt on it.

import type { SpendAlertDeliveryError } from '@tokedex/ports';

export type TransportResult =
  /** The far end took it: a 2xx, or an SMTP server that queued the message. */
  | { readonly kind: 'sent'; readonly status: number | null }
  /** Worth another attempt; `retryAfterMs` when the far end asked for a wait, `local` when nothing reached it. */
  | { readonly kind: 'retry'; readonly error: SpendAlertDeliveryError; readonly status: number | null; readonly retryAfterMs?: number; readonly local?: true }
  /** Another attempt would be answered the same way. */
  | { readonly kind: 'failed'; readonly error: SpendAlertDeliveryError; readonly status: number | null };

export function retryResult(error: SpendAlertDeliveryError, status: number | null = null, retryAfterMs?: number): TransportResult {
  return { kind: 'retry', error, status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
}

export function failedResult(error: SpendAlertDeliveryError, status: number | null = null): TransportResult {
  return { kind: 'failed', error, status };
}

/** A send cut short by its signal: by its own time limit, or by a shutdown. */
export function abortedResult(signal: AbortSignal): TransportResult {
  const reason: unknown = signal.reason;
  return retryResult(reason instanceof Error && reason.name === 'TimeoutError' ? 'timeout' : 'aborted');
}
