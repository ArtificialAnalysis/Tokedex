import { ConfigurationError } from '../errors.js';

/** A snapshot of caller-supplied headers taken at client construction. */
export interface StaticHeaders {
  /** Lowercased names and fetch-normalized values, without the reserved names. */
  readonly headers: Readonly<Record<string, string>>;
  /** Every header value sent, for scrubbing from upstream error bodies. */
  readonly secrets: readonly string[];
}

/**
 * Copy caller-supplied static headers once, at client construction, as fetch
 * will send them, so the headers a client sends and the values it scrubs from
 * upstream error bodies come from the same snapshot even if the caller later
 * mutates its object. `reserved` names (lowercase) are the adapter's own and
 * are dropped. Invalid headers are a configuration error.
 */
export function snapshotHeaders(
  provider: string,
  headers: Readonly<Record<string, string>> | undefined,
  reserved: readonly string[] = [],
): StaticHeaders {
  const snapshot: Record<string, string> = {};
  try {
    new Headers(headers).forEach((value, name) => {
      if (!reserved.includes(name)) snapshot[name] = value;
    });
  } catch {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: `${provider}(): headers must be valid HTTP headers`,
    });
  }
  Object.freeze(snapshot);
  return Object.freeze({ headers: snapshot, secrets: Object.freeze(Object.values(snapshot)) });
}
