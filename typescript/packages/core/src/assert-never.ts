/** Thrown for a value its type says cannot exist: a new case nobody handled, or input that was never checked. */
export class UnreachableError extends Error {
  // The value can hold a credential, so it is private: neither the message nor a logged error shows any of it.
  readonly #value: unknown;

  constructor(value: unknown, message = 'Unhandled value') {
    super(`${message} (${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value})`);
    this.name = 'UnreachableError';
    this.#value = value;
  }

  /** The value nothing handled. Do not log it. */
  get value(): unknown {
    return this.#value;
  }
}

/** Ends a switch or a chain of checks that handles every case, so that a new case stops it compiling. */
export function assertNever(value: never, message?: string): never {
  throw new UnreachableError(value, message);
}
