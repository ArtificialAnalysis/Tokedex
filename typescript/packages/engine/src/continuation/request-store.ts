import { FidelityError, type ContinuationLeaseStore } from '@tokedex/core/ir';

// Request-scoped wrapper over a provider continuation lease store. The first
// availability failure is sticky for the rest of the request, fidelity and
// programming errors pass through untouched, and lease bound violations are
// mapped to a typed error with the boundary (input or output) that tripped.

/** Thrown by a lease store implementation when a lease or lookup key exceeds its bounds. */
export class ContinuationLeaseBoundsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContinuationLeaseBoundsError';
  }
}

export interface RequestContinuationStore {
  readonly assertAvailable: () => void;
  readonly store: ContinuationLeaseStore;
}

export class ContinuationStoreUnavailableError extends Error {
  constructor(cause?: unknown) {
    super('The shared continuation lease store is unavailable.', { cause });
    this.name = 'ContinuationStoreUnavailableError';
  }
}

export class ContinuationStateBoundsError extends Error {
  readonly boundary: 'input' | 'output';

  constructor(boundary: 'input' | 'output', cause?: unknown) {
    super('Continuation state exceeds the supported bounds.', { cause });
    this.name = 'ContinuationStateBoundsError';
    this.boundary = boundary;
  }
}

/** Normalize and remember request-scoped continuation store failures. */
export function requestContinuationStore(backing: ContinuationLeaseStore): RequestContinuationStore {
  let unavailable: ContinuationStoreUnavailableError | undefined;
  const fail = (cause?: unknown): never => {
    unavailable ??= new ContinuationStoreUnavailableError(cause);
    throw unavailable;
  };
  const attempt = async <T>(boundary: 'input' | 'output', action: () => Promise<T>) => {
    if (unavailable !== undefined) throw unavailable;
    try {
      return await action();
    } catch (error) {
      if (error instanceof FidelityError) throw error;
      if (error instanceof ContinuationLeaseBoundsError) {
        throw new ContinuationStateBoundsError(boundary, error);
      }
      // Configuration errors, malformed rows, and schema drift are permanent
      // internal faults. Preserve them for the 500 path instead of laundering
      // them into a retryable store-availability response.
      if (error instanceof TypeError) throw error;
      return fail(error);
    }
  };
  return {
    assertAvailable: () => {
      if (unavailable !== undefined) throw unavailable;
    },
    store: {
      put: (lease) => attempt('output', () => backing.put(lease)),
      resolve: (lookup) => attempt('input', () => backing.resolve(lookup)),
      consume: (lookup) => attempt('input', () => backing.consume(lookup)),
    },
  };
}
