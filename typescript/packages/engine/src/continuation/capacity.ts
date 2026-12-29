// The capacity policy every response continuation backend shares: the default
// ceilings, how an override resolves against them, the checks a write must
// clear before any backend is touched, and which failures escape a store's
// error wrapper.
//
// The ceilings are policy, not mechanism. Each backend still enforces them
// inside its own atomicity primitive — an advisory-locked transaction, one Lua
// script, a D1 session, a synchronous block — because a shared implementation
// would have to read, decide and write outside that critical section, which is
// the race every backend is written to avoid. What is shared is the numbers and
// the preconditions, so a deployment keeps its limits when it changes backend
// instead of relying on four copies staying in step.

import {
  MAX_RESPONSE_CONTINUATION_RECORD_BYTES,
  ResponseContinuationBoundsError,
  ResponseContinuationCapacityError,
  ResponseContinuationConfigurationError,
  ResponseContinuationCorruptError,
  ResponseContinuationStoreUnavailableError,
  assertResponseContinuationKey,
} from './response-store-limits.js';
import type { ResponseContinuationWriteRequest } from './response-store.js';

export const DEFAULT_RESPONSE_CONTINUATION_MAX_RECORDS = 65_536;
export const DEFAULT_RESPONSE_CONTINUATION_MAX_RECORDS_PER_OWNER = 4_096;
export const DEFAULT_RESPONSE_CONTINUATION_MAX_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_RESPONSE_CONTINUATION_MAX_BYTES_PER_OWNER = 64 * 1024 * 1024;

/** The four ceilings, as a caller supplies them. */
export interface ResponseContinuationCapacityOptions {
  readonly maxRecords?: number;
  readonly maxRecordsPerOwner?: number;
  readonly maxBytes?: number;
  readonly maxBytesPerOwner?: number;
}

/** The four ceilings, resolved. */
export interface ResponseContinuationCapacity {
  readonly maxRecords: number;
  readonly maxRecordsPerOwner: number;
  readonly maxBytes: number;
  readonly maxBytesPerOwner: number;
}

const utf8 = new TextEncoder();

/** UTF-8 length, which is the unit every backend measures a record in. */
export function responseContinuationByteLength(value: string): number {
  return utf8.encode(value).byteLength;
}

/**
 * Resolve overrides against the defaults and reject nonsense once, at
 * construction. A per-owner byte ceiling defaults to a quarter of the store's,
 * so one credential cannot fill it alone.
 */
export function resolveResponseContinuationCapacity(
  options: ResponseContinuationCapacityOptions = {},
): ResponseContinuationCapacity {
  const maxBytes = options.maxBytes ?? DEFAULT_RESPONSE_CONTINUATION_MAX_BYTES;
  const resolved = {
    maxRecords: options.maxRecords ?? DEFAULT_RESPONSE_CONTINUATION_MAX_RECORDS,
    maxRecordsPerOwner: options.maxRecordsPerOwner ?? DEFAULT_RESPONSE_CONTINUATION_MAX_RECORDS_PER_OWNER,
    maxBytes,
    maxBytesPerOwner: options.maxBytesPerOwner
      ?? Math.min(DEFAULT_RESPONSE_CONTINUATION_MAX_BYTES_PER_OWNER, Math.floor(maxBytes / 4)),
  };
  for (const [name, value] of Object.entries(resolved)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new ResponseContinuationConfigurationError(`${name} must be a positive safe integer.`);
    }
  }
  return resolved;
}

/**
 * A write larger than a ceiling can never fit, whatever is evicted, so it is
 * refused before the backend is touched and without taking any record with it.
 */
export function assertResponseContinuationFits(bytes: number, capacity: ResponseContinuationCapacity): void {
  if (bytes > capacity.maxBytesPerOwner) throw new ResponseContinuationCapacityError('owner');
  if (bytes > capacity.maxBytes) throw new ResponseContinuationCapacityError('store');
}

/**
 * The preconditions a reservation request must clear. Kept here so a backend
 * added later inherits the rule rather than rediscovering it from a sibling.
 */
export function assertResponseContinuationWriteRequest(
  request: ResponseContinuationWriteRequest,
  now: () => number,
): void {
  assertResponseContinuationKey(request.ownerKey, 'Response continuation owner');
  if (
    !Number.isSafeInteger(request.maximumBytes)
    || request.maximumBytes <= 0
    || request.maximumBytes > MAX_RESPONSE_CONTINUATION_RECORD_BYTES
  ) throw new ResponseContinuationBoundsError();
  // An already-elapsed reservation could never be committed against.
  if (!Number.isSafeInteger(request.expiresAt) || request.expiresAt <= now()) {
    throw new ResponseContinuationCapacityError();
  }
}

/**
 * Which failures are the store's own answer and must reach the caller intact,
 * rather than being wrapped as "the backend is unavailable". A bounds or
 * capacity refusal is a decision; a dropped connection is not.
 */
export async function guardResponseContinuationStore<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (
      error instanceof ResponseContinuationBoundsError
      || error instanceof ResponseContinuationCapacityError
      || error instanceof ResponseContinuationConfigurationError
      || error instanceof ResponseContinuationCorruptError
    ) throw error;
    throw new ResponseContinuationStoreUnavailableError(error);
  }
}
