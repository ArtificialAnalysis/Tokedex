// DASH0 bounded-error contract — canonical server-side sanitizer for the
// structured `SpanError.code` / `SpanError.type` fields.
//
// These fields must be SAFE, BOUNDED tokens taken from the provider error's
// structured JSON — never freeform text. Even though they are read from
// structured fields, a provider can still stuff a paragraph (or secret-bearing
// text) into `error.code`, so the server sanitizes before serializing: the
// structured signal stays a short machine token and the "structured ≠ freeform"
// boundary is enforced, not merely assumed.
//
// This is the CROSS-LANGUAGE rule the conformance vectors pin
// (conformance/vectors/observability/read-dtos.json, `spanErrorSanitizer`):
// accept a string of 1..64 chars drawn from a printable, whitespace-free token
// charset; anything else (non-string, empty, overlong, or containing a
// disallowed character) → null. The Rust/Python ports must implement the same
// rule to stay byte-faithful.

// Inclusive maximum length of a sanitized error code/type token.
export const ERROR_FIELD_MAX_LENGTH = 64;

// Allowed characters: ASCII letters/digits and the token punctuation that shows
// up in real provider error codes (`rate_limit_exceeded`, `invalid_request_error`,
// `context_length.exceeded`, `billing:hard_limit`). No whitespace, quotes, or
// control characters — those signal freeform text, not a machine token.
const ERROR_FIELD_PATTERN = /^[A-Za-z0-9._:-]+$/;

// Returns the value unchanged when it is a valid bounded token, else null.
export function sanitizeErrorField(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > ERROR_FIELD_MAX_LENGTH) return null;
  return ERROR_FIELD_PATTERN.test(value) ? value : null;
}
