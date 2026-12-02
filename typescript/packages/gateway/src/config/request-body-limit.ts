// The self-host gateway's `/v1` request body cap. It bounds the memory one
// request can take: a body is held whole while it is parsed and re-encoded for
// the upstream, several copies at once. Like the Python and Rust gateways'
// `--max-request-bytes`, an operator can raise or lower it at startup but not
// remove it; the managed Worker's cap is fixed by its isolate's memory.

import { GatewayError, MAX_BUFFERED_STREAM_BYTES, type EnvSource } from '@tokedex/engine';

/**
 * 12,000,000 bytes: an 8 MiB file inline (11,184,812 bytes of base64) with
 * room for the rest of the request. It is the Engine's bound on what it holds
 * of one request, which an Anthropic fallback turn's proof hashes whole, so a
 * body this cap admits is one that proof can cover.
 */
export const DEFAULT_MAX_REQUEST_BYTES = MAX_BUFFERED_STREAM_BYTES;
export const MAX_REQUEST_BYTES_ENV = 'TOKEDEX_MAX_REQUEST_BYTES';

/** A `/v1` body over the cap. Its public refusal names the cap. */
export class RequestBodyTooLargeError extends GatewayError {
  readonly limitBytes: number;

  constructor(limitBytes: number) {
    super('PayloadTooLarge', `request body exceeds the ${limitBytes}-byte limit`);
    this.limitBytes = limitBytes;
  }
}

/** A positive safe integer. The app reads zero as no cap, so an operator setting never may be zero. */
export function isMaxRequestBytes(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * The cap a runtime serves with, resolved once at startup: the environment
 * when set (blank counts as unset, as an unexpanded compose `${VAR}` is), else
 * `server.maxRequestBytes`, else 12,000,000 bytes. An invalid value refuses
 * the boot.
 */
export function resolveMaxRequestBytes(env: EnvSource, configured: number | undefined): number {
  const raw = env[MAX_REQUEST_BYTES_ENV]?.trim();
  if (raw === undefined || raw === '') return configured ?? DEFAULT_MAX_REQUEST_BYTES;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!isMaxRequestBytes(value)) {
    throw new GatewayError('Configuration', `${MAX_REQUEST_BYTES_ENV} must be a positive whole number of bytes`);
  }
  return value;
}
