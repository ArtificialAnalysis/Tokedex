export class ResponseContinuationBoundsError extends Error {
  constructor() {
    super('Response continuation is too large.');
    this.name = 'ResponseContinuationBoundsError';
  }
}

/** A stored turn refused before any upstream work, because its input alone exceeds the record bound. */
export class ResponseContinuationInputTooLargeError extends ResponseContinuationBoundsError {
  constructor() {
    super();
    this.name = 'ResponseContinuationInputTooLargeError';
  }
}

/** A Chat or Messages tool-call turn too large for its replay record, which has no stateless switch. */
export class PublicToolTurnTooLargeError extends ResponseContinuationBoundsError {
  constructor() {
    super();
    this.name = 'PublicToolTurnTooLargeError';
  }
}

/**
 * Which ceiling is full: the caller's own retention, or the whole store.
 * A caller can act on the first and not on the second, so gateways word them
 * apart.  Uses that are not a ceiling at all (an immutable record already
 * holding the identity, a settled reservation) leave it at `store`, which
 * attributes nothing to the caller.
 */
export type ResponseContinuationCapacityScope = 'owner' | 'store';

/** Aggregate retention is full; unlike a record-size violation this is retryable. */
export class ResponseContinuationCapacityError extends Error {
  readonly scope: ResponseContinuationCapacityScope;

  constructor(scope: ResponseContinuationCapacityScope = 'store') {
    super('Response continuation store capacity is exhausted.');
    this.name = 'ResponseContinuationCapacityError';
    this.scope = scope;
  }
}

export class ResponseContinuationKeyError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'ResponseContinuationKeyError';
  }
}

export class ResponseContinuationCorruptError extends TypeError {
  constructor(cause: unknown) {
    super('Stored response continuation is invalid.', { cause });
    this.name = 'ResponseContinuationCorruptError';
  }
}

export class ResponseContinuationConfigurationError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'ResponseContinuationConfigurationError';
  }
}

export class ResponseContinuationStoreUnavailableError extends Error {
  constructor(cause: unknown) {
    super('The response continuation store is unavailable.', { cause });
    this.name = 'ResponseContinuationStoreUnavailableError';
  }
}

export const MAX_RESPONSE_CONTINUATION_RECORD_BYTES = 1_500_000;

/** The most canonical stream bytes a gateway or Engine holds in memory for one request. */
export const MAX_BUFFERED_STREAM_BYTES = 8 * MAX_RESPONSE_CONTINUATION_RECORD_BYTES;

const MAX_KEY_BYTES = 8 * 1024;

const utf8 = new TextEncoder();

export function byteLength(value: string): number {
  return utf8.encode(value).byteLength;
}

export function assertResponseContinuationKey(value: string, name: string): void {
  if (value.length === 0 || byteLength(value) > MAX_KEY_BYTES) {
    throw new ResponseContinuationKeyError(`${name} is invalid.`);
  }
}
