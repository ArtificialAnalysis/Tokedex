// How the user-management planes (the gate, `/control/v1` and `/auth/v1`)
// answer an error in the control error shape. A refusal says what it means; a
// fault says nothing about itself. A store's message can name its file or its
// database, and the gate reaches the store for a stranger's cookie before
// anyone is authenticated, so a fault's detail goes to the operator log, never
// the reply. A store outage is logged too, at most once a minute for each
// store, however many requests it refuses.

import { isGatewayError } from '@tokedex/engine';
import { AccessStoreUnavailableError, SpendStoreUnavailableError } from '@tokedex/ports';
import { AuditUnavailableError } from '../control-plane/mutation-coordinator.js';
import { INTERNAL_ERROR_MESSAGE } from '../http-errors.js';
import { AccessApiError, describeError } from './contract/index.js';

export interface ErrorReply {
  readonly status: number;
  readonly body: { readonly error: Readonly<Record<string, unknown>> };
}

/** How often one store's outage is logged while it lasts. */
export const STORE_OUTAGE_WARN_INTERVAL_MS = 60_000;

// When each warn sink last logged each store's outage. Keyed by the sink, so
// the surfaces of one plane, which share its `warn`, speak once between them.
const outageWarnedAt = new WeakMap<(message: string) => void, Map<string, number>>();

/** The store fault behind a 503: the error itself, or the cause a translated `access_store_unavailable` refusal kept. */
function storeOutage(error: unknown): AccessStoreUnavailableError | SpendStoreUnavailableError | undefined {
  const fault = error instanceof AccessApiError && error.code === 'access_store_unavailable' ? error.cause : error;
  return fault instanceof AccessStoreUnavailableError || fault instanceof SpendStoreUnavailableError ? fault : undefined;
}

function warnOutage(fault: AccessStoreUnavailableError | SpendStoreUnavailableError, warn: (message: string) => void, now: number): void {
  let warned = outageWarnedAt.get(warn);
  if (warned === undefined) outageWarnedAt.set(warn, (warned = new Map()));
  const last = warned.get(fault.name);
  if (last !== undefined && now - last < STORE_OUTAGE_WARN_INTERVAL_MS) return;
  warned.set(fault.name, now);
  const store = fault instanceof SpendStoreUnavailableError ? 'spend ledger' : 'access store';
  warn(`[tokedex] user-management requests are refused with 503 while the ${store} cannot be read or written (logged at most once a minute): ${describeError(fault)}`);
}

export function accessErrorReply(error: unknown, warn: (message: string) => void, now: () => number = Date.now): ErrorReply {
  const outage = storeOutage(error);
  if (outage !== undefined) warnOutage(outage, warn, now());
  if (error instanceof AccessApiError) return { status: error.status, body: error.toBody() };
  if (outage !== undefined) {
    return { status: 503, body: new AccessApiError('access_store_unavailable', 'the access store could not be read or written').toBody() };
  }
  // The journal's own refusal, as the legacy control routes answer it.
  if (error instanceof AuditUnavailableError) return { status: 503, body: { error: { message: error.message, type: 'api_error', code: 'AuditUnavailable' } } };
  if (isGatewayError(error)) return { status: error.status, body: { error: { message: error.message, type: error.openAiType, code: error.code } } };
  warn(`[tokedex] a user-management request failed: ${describeError(error)}`);
  return { status: 500, body: { error: { message: INTERNAL_ERROR_MESSAGE, type: 'server_error', code: 'Internal' } } };
}
