// The structured fields of an error, which every observability destination may
// carry whatever the capture setting: HTTP status, bounded code and type tokens,
// and whether it is retryable. The freeform message is upstream prose and goes
// only where text capture is on. The embedded store and the OTLP export both
// project errors through here, so neither can carry more than the other.

export interface StructuredErrorFields {
  readonly httpStatus: number | null;
  readonly code: string | null;
  readonly type: string | null;
  readonly retryable: boolean | null;
}

export function structuredErrorFields(error: unknown): StructuredErrorFields {
  const httpStatus = extractHttpStatus(error);
  return {
    httpStatus,
    code: sanitizeErrorToken(extractCode(error)),
    type: sanitizeErrorToken(extractType(error)),
    retryable: extractRetryable(error, httpStatus),
  };
}

function extractHttpStatus(error: unknown): number | null {
  if (!isRecord(error)) return null;
  const nested = isRecord(error['data']) ? (error['data'] as Record<string, unknown>) : undefined;
  for (const value of [error['httpStatus'], error['status'], error['statusCode'], nested?.['statusCode'], nested?.['status']]) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) return value;
  }
  return null;
}

// The real gateway error at ingest is a core `ProviderErrorData`
// (`{ kind:'Provider', subkind, statusCode, providerCode, providerType, message }`).
// Read the upstream STRUCTURED fields it carries (`providerCode`/`providerType`),
// falling back to foreign OpenAI-envelope shapes (`error.code` / `error.error.code`)
// for third-party error objects. NEVER scraped from the freeform message.
function extractCode(error: unknown): string | null {
  if (!isRecord(error)) return null;
  const nested = isRecord(error['error']) ? (error['error'] as Record<string, unknown>) : undefined;
  const data = isRecord(error['data']) ? (error['data'] as Record<string, unknown>) : undefined;
  return firstString([error['providerCode'], data?.['providerCode'], error['code'], nested?.['code']]);
}

function extractType(error: unknown): string | null {
  if (!isRecord(error)) return null;
  const nested = isRecord(error['error']) ? (error['error'] as Record<string, unknown>) : undefined;
  const data = isRecord(error['data']) ? (error['data'] as Record<string, unknown>) : undefined;
  const structured = firstString([error['providerType'], data?.['providerType'], error['type'], nested?.['type']]);
  if (structured !== null) return structured;
  // Last-resort: our OWN bounded classification (a safe enum), so the dashboard
  // still gets a category when the upstream provided no structured type.
  return firstString([error['subkind'], data?.['subkind'], error['name'], data?.['name']]);
}

function extractRetryable(error: unknown, httpStatus: number | null): boolean | null {
  if (isRecord(error)) {
    if (typeof error['retryable'] === 'boolean') return error['retryable'];
    // A structured retry-after signal (core sets `retryAfterMs` on rate limits).
    const data = isRecord(error['data']) ? (error['data'] as Record<string, unknown>) : undefined;
    if (typeof error['retryAfterMs'] === 'number' || typeof data?.['retryAfterMs'] === 'number') return true;
  }
  if (httpStatus === null) return null;
  if (httpStatus === 429 || httpStatus >= 500) return true; // rate limit / server error
  if (httpStatus >= 400) return false; // other client errors are not retryable
  return null;
}

// Bounded-contract guard for the structured `code`/`type` tokens.
//
// This MUST stay byte-identical to the CANONICAL cross-language rule,
// `sanitizeErrorField` in `@tokedex/gateway-dashboard/observability-serialize`
// (the DASH0 source of truth; the conformance golden's `spanErrorSanitizer` cases
// are computed from it). We keep a LOCAL copy rather than importing it because
// the store/ingest layer must not take a runtime dependency on the dashboard
// package — but `ingest-allowlist.test.ts` runs the golden vectors against this
// function so any drift (charset, the 64 boundary, no-trim, non-string→null)
// fails CI. Accept a 1..64-char string of `[A-Za-z0-9._:-]`; anything else
// (non-string, empty, overlong, whitespace/quote/control) → null. NOTE: no trim
// and non-string→null are load-bearing — a leading-space or numeric value is
// freeform/untyped, not a token.
const ERROR_FIELD_MAX_LENGTH = 64;
const ERROR_FIELD_PATTERN = /^[A-Za-z0-9._:-]+$/;

export function sanitizeErrorToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > ERROR_FIELD_MAX_LENGTH) return null;
  return ERROR_FIELD_PATTERN.test(value) ? value : null;
}

// First non-empty STRING among the candidates. Numbers/other types are skipped
// (a numeric provider code is not a token — the sanitizer would reject it anyway,
// matching the canonical `non-string → null` rule).
function firstString(values: ReadonlyArray<unknown>): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value;
  }
  return null;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (isRecord(error)) {
    const message = error['message'];
    if (typeof message === 'string') return message;
    const nested = error['error'];
    if (isRecord(nested) && typeof nested['message'] === 'string') return nested['message'];
  }
  return 'call ended with an error';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
