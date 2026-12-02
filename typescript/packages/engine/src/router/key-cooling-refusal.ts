import { extractRouterErrorData, ProviderError, type RouterErrorData } from '@tokedex/core';

// The router is the provider these errors name: no upstream was called, so they carry no status. An error that
// carries one is an upstream's, whatever it names.
const ROUTER = 'tokedex';
const KEY_COOLING_CODE = 'provider_keys_cooling';

/**
 * The error a request ends with when it is left no route and provider key
 * cooling holds back at least one: nothing was sent. It is unavailable, and
 * is told apart from an upstream's unavailability by `isKeyCoolingRefusal`,
 * never by its message. `retryAfterMs` is given only where running key
 * cooldowns alone hold the request's routes back, and is told only while it
 * is positive: a cooldown that ended while the others were read is no wait.
 */
export function keyCoolingRefusal(model: string, target: string, retryAfterMs?: number): ProviderError {
  return new ProviderError({
    kind: 'Provider', subkind: 'ServiceUnavailable', provider: ROUTER, model, providerCode: KEY_COOLING_CODE,
    message: `no key was attempted: every provider key this request may use for ${target} is cooling down`,
    ...(retryAfterMs !== undefined && retryAfterMs > 0 ? { retryAfterMs } : {}),
  });
}

/** Whether a failure's data is that of a `keyCoolingRefusal`. */
export function isKeyCoolingRefusalData(data: RouterErrorData): boolean {
  return data.kind === 'Provider' && data.provider === ROUTER && data.providerCode === KEY_COOLING_CODE && data.statusCode === undefined;
}

/** Whether a thrown error is a `keyCoolingRefusal`. */
export function isKeyCoolingRefusal(error: unknown): boolean {
  const data = extractRouterErrorData(error);
  return data !== undefined && isKeyCoolingRefusalData(data);
}

/**
 * What a request that has sent nothing is told once everything it could have
 * tried is held back by key cooling: the Groups of a fallback walk, or the
 * members of a ModelGroup. Several such refusals are told as one, naming the
 * request's keys. The shortest wait among them is told only where running key
 * cooldowns alone hold each of them back.
 */
export class CoolingRefusals {
  readonly #now: () => number;
  #count = 0;
  // When the first of them stops cooling. Undefined once anything but a running key cooldown holds one back.
  #until: number | undefined = Number.POSITIVE_INFINITY;

  constructor(now: () => number) {
    this.#now = now;
  }

  /** Adds a thrown error where it is a key cooling refusal; any other says nothing here. */
  note(error: unknown): void {
    const data = extractRouterErrorData(error);
    if (data === undefined || !isKeyCoolingRefusalData(data)) return;
    this.#count += 1;
    const retryAfterMs = data.kind === 'Provider' ? data.retryAfterMs : undefined;
    this.#until = this.#until === undefined || retryAfterMs === undefined ? undefined : Math.min(this.#until, this.#now() + retryAfterMs);
  }

  /**
   * The error the request ends with: `error`, or, where `error` is one of
   * several key cooling refusals, one refusal for them all. A refusal that
   * stands alone stays as it is.
   */
  surfaced(error: unknown, model: string, target: string): unknown {
    if (this.#count < 2 || !isKeyCoolingRefusal(error)) return error;
    return keyCoolingRefusal(model, target, this.#until === undefined ? undefined : this.#until - this.#now());
  }
}
