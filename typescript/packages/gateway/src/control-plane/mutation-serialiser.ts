// Per-process ordering for the full control-plane mutation transaction.
//
// The durable store's guards remain the cross-process protection. This small
// FIFO prevents two local HTTP mutations from deriving candidates from the
// same live controller snapshot and then completing persist/activate in the
// opposite order. Each caller supplies the whole transaction, so derivation,
// preparation, guarded persistence, activation, and post-commit custody work
// stay together.

export interface MutationSerialiser {
  run<Result>(operation: () => Promise<Result>): Promise<Result>;
}

export function createMutationSerialiser(): MutationSerialiser {
  let tail: Promise<void> = Promise.resolve();

  return {
    run<Result>(operation: () => Promise<Result>): Promise<Result> {
      const result = tail.then(operation, operation);
      // A failed request must not poison later control-plane operations.
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}
