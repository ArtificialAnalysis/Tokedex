// Declarative telemetry config — a plain readonly value, no state, mirroring
// the way `createRouter` returns plain config. `telemetryConfig` requires an
// endpoint, applies defaults and injects the two IO seams
// (`fetch`, `now`) so the driver and reducer stay deterministic + testable.

import { ConfigurationError } from '@tokedex/core';

export interface TokedexTelemetryOptions {
  /**
   * Optional token for your collector, sent as `Authorization: Bearer <token>`
   * to `endpoint` only. Omit it and no `Authorization` header is sent.
   */
  readonly collectorToken?: string;
  /**
   * Collector URL that receives event batches. Required: there is no default
   * receiver, so point it at a collector you run that accepts `EventBatchSchema`.
   */
  readonly endpoint: string;
  /** Size-based flush threshold. Default 50. */
  readonly maxBatch?: number;
  /** Fraction of requests to report, keyed deterministically by requestId. Default 1. */
  readonly sampleRate?: number;
  /** Override fetch (tests, custom runtimes). Defaults to `globalThis.fetch`. */
  readonly fetch?: typeof globalThis.fetch;
  /** Clock for batch `sentAt`. Defaults to `() => new Date().toISOString()`. */
  readonly now?: () => string;
}

export interface TelemetryConfig {
  readonly endpoint: string;
  readonly collectorToken?: string;
  readonly maxBatch: number;
  readonly sampleRate: number;
  /** Injected transport — the only network IO the driver performs. */
  readonly fetch: typeof globalThis.fetch;
  /** Injected clock — sourced once per batch for `sentAt`. */
  readonly now: () => string;
}

export function telemetryConfig(options: TokedexTelemetryOptions): TelemetryConfig {
  // Checked at runtime too, for JavaScript callers that bypass the type.
  if (typeof options.endpoint !== 'string' || options.endpoint.trim() === '') {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message:
        'tokedexTelemetry: `endpoint` is required. There is no default telemetry receiver; ' +
        'set it to a collector you run that accepts the published EventBatch schema.',
    });
  }
  return {
    endpoint: options.endpoint,
    ...(typeof options.collectorToken === 'string' ? { collectorToken: options.collectorToken } : {}),
    maxBatch: options.maxBatch ?? 50,
    sampleRate: options.sampleRate ?? 1,
    fetch: options.fetch ?? globalThis.fetch,
    now: options.now ?? (() => new Date().toISOString()),
  };
}
