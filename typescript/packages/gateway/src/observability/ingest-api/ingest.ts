// POST /observability/v1/traces — the OTLP ingest for direct-SDK callers whose
// traffic is NOT routed through the gateway. It stores traces in the SAME
// embedded store the in-process drain writes to, mapping the OTLP payload back
// through the EXISTING allowlist so the capture gate and sentinel guarantees are
// identical to the in-process path.
//
// AUTH is a DEDICATED, LOWER-PRIVILEGE write-only credential
// (`TOKEDEX_OBSERVABILITY_INGEST_TOKEN`), separate from the master key:
//   - the master key must NOT be accepted for ingest (a leaked ingest token can
//     only WRITE spans, never read traces or touch the control plane); and
//   - the ingest token must NOT unlock the read/control routes (those stay
//     master-key gated). The route wiring enforces this by registering the
//     ingest route with THIS gate before the read app's master-key gate.

import { timingSafeEqual } from 'node:crypto';
import { GatewayError } from '@tokedex/engine';
import { parseGatewayBearerAuthorization } from '@tokedex/ports/gateway-credentials';
import { toStoredRecord } from '../store/ingest.js';
import type { StoredCall } from '../store/records.js';
import { otelCallExportsFromPayload } from './otlp-to-call.js';

export interface OtlpIngestResult {
  readonly calls: ReadonlyArray<StoredCall>;
  readonly spans: number;
}

export interface OtlpIngestOptions {
  // The store's server-side text-capture master switch.
  readonly masterCapture: boolean;
  // User management is on: reports then group a key by its id, falling back
  // to a span's label or fingerprint (see `withoutKeyIdentity`).
  readonly userManagement?: boolean;
}

// Parse an OTLP payload into store-ready calls. `masterCapture` is the store's
// server-side text switch; `toStoredRecord` ANDs it with each span's per-call
// opt-in, so text is persisted only when BOTH are true — the inbound payload
// alone can never force capture.
export function storedCallsFromOtlp(payload: unknown, options: OtlpIngestOptions): OtlpIngestResult {
  const parsed = otelCallExportsFromPayload(payload);
  const calls = parsed.calls.map((call) => {
    // Unattributed: the parser never reads a payload's principal attribution.
    const stored = toStoredRecord(call, { masterCapture: options.masterCapture });
    return options.userManagement === true ? withoutKeyIdentity(stored) : stored;
  });
  return { calls, spans: parsed.spans };
}

// With user management on, the key report groups a span by its key id, and
// by its label or fingerprint when it has none, which an ingested span never
// does. A payload's label or fingerprint equal to a real key's id would land
// in that key's row and be named as that key, so both are key-identity
// claims the ingest token cannot make either. Without user management, no
// span has a key id to collide with, and both are kept as they always were.
function withoutKeyIdentity(call: StoredCall): StoredCall {
  return { ...call, keyHash: null, keyLabel: null };
}

// Write-only bearer gate. Timing-safe, and DISTINCT from the master-key gate:
// it compares ONLY against the ingest token, so the master key is rejected here
// and this token is never consulted by the read routes.
export function requireIngestToken(authHeader: string | undefined, ingestToken: string): void {
  if (authHeader === undefined) {
    throw new GatewayError('Unauthorized', 'missing Authorization header');
  }
  const token = parseGatewayBearerAuthorization(authHeader);
  if (token === undefined || token === '') {
    throw new GatewayError('Unauthorized', 'Authorization header must be of the form "Bearer <ingest-token>"');
  }
  if (!timingSafeEqualStrings(token, ingestToken)) {
    throw new GatewayError('Unauthorized', 'observability ingest requires the ingest token');
  }
}

// Constant-time string comparison that doesn't early-return on a length
// mismatch (hashing both sides to a fixed width keeps the timing flat).
function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, 'utf8');
  const bufferB = Buffer.from(b, 'utf8');
  if (bufferA.length !== bufferB.length) {
    // Compare against self so the work is still done, then fail.
    timingSafeEqual(bufferA, bufferA);
    return false;
  }
  return timingSafeEqual(bufferA, bufferB);
}
