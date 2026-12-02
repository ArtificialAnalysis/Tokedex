// Imperative shell for the telemetry sink.
//
// Holds the one mutable cell (`buffer.current`) and the IO (fetch via
// `config.fetch`, clock via `config.now`), and adapts the pure reducer to the
// `Sink` interface the router fans out to. There is NO built-in timer: a batch
// ships when it reaches `maxBatch` (via `shouldFlush`) or on an explicit
// `flushTelemetry(t)`. A gateway or SDK caller that wants periodic flushing owns its own
// interval and calls `flushTelemetry` — also where an injected scheduler would
// plug in if we ever wanted one (we don't, by design).

import type {
  ErrorEvent,
  RequestStartEvent,
  ResponseEvent,
  RetryAttemptSinkEvent,
  RouterErrorData,
  Sink,
} from '@tokedex/core';

import type { EventBatch, TelemetryEvent, WireError } from './schema.js';
import { SCHEMA_VERSION } from './schema.js';
import type { TokedexTelemetryOptions, TelemetryConfig } from './config.js';
import { telemetryConfig } from './config.js';
import type { BufferState } from './reducer.js';
import { drain, emptyBuffer, enqueue, shouldFlush } from './reducer.js';
import { PACKAGE_VERSION } from './package-version.js';

const SDK = { name: '@tokedex/telemetry', version: PACKAGE_VERSION };

/**
 * Plain telemetry data — no methods. `config` is the declarative settings,
 * `buffer` is the single mutable state cell, and `sink` is the object the
 * router calls. Control lives in the free function `flushTelemetry`.
 */
export interface Telemetry {
  readonly config: TelemetryConfig;
  readonly buffer: { current: BufferState };
  readonly sink: Sink;
}

/**
 * Build an opt-in telemetry handle. Wire it via
 * `createRouter({ sinks: [t.sink] })`.
 *
 * It buffers the privacy-bounded lifecycle events the router emits, ships them
 * in batches (on reaching `maxBatch`, or on `flushTelemetry`), and POSTs each
 * batch to the configured endpoint with the collector token if one is set.
 * Throws `ConfigurationError` when `endpoint` is missing or blank, before
 * anything is sent. Delivery is fire-and-forget: a failed POST is dropped and
 * never surfaces to the caller, matching the core sink contract.
 */
export function tokedexTelemetry(options: TokedexTelemetryOptions): Telemetry {
  const config = telemetryConfig(options);
  const buffer: { current: BufferState } = { current: emptyBuffer };

  const record = (event: TelemetryEvent): void => {
    buffer.current = enqueue(config, buffer.current, event);
    if (shouldFlush(config, buffer.current)) void flushBuffer(config, buffer);
  };

  const sink: Sink = {
    onRequestStart(event: RequestStartEvent): void {
      record(toRequestStart(event));
    },
    onResponse(event: ResponseEvent): void {
      record(toResponse(event));
    },
    onError(event: ErrorEvent): void {
      record(toError(event));
    },
    onRetryAttempt(event: RetryAttemptSinkEvent): void {
      record(toRetryAttempt(event));
    },
  };

  return { config, buffer, sink };
}

/**
 * Ship whatever is buffered now. Free-function control surface, matching
 * `chat` / `structured`. Safe to call any time; a no-op when the buffer is
 * empty. Fire-and-forget — never rejects on transport failure.
 */
export function flushTelemetry(t: Telemetry): Promise<void> {
  return flushBuffer(t.config, t.buffer);
}

async function flushBuffer(config: TelemetryConfig, buffer: { current: BufferState }): Promise<void> {
  // Swap the buffer out before awaiting so events enqueued during the POST
  // land in the next batch rather than being lost or double-sent.
  const { batch, next } = drain(buffer.current);
  buffer.current = next;
  if (batch.length === 0) return;
  const envelope: EventBatch = {
    sdk: SDK,
    schemaVersion: SCHEMA_VERSION,
    sentAt: config.now(),
    events: [...batch],
  };
  try {
    await config.fetch(config.endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        ...(config.collectorToken !== undefined ? { Authorization: `Bearer ${config.collectorToken}` } : {}),
      },
      body: JSON.stringify(envelope),
    });
  } catch {
    // Fire-and-forget: telemetry must never affect the caller. Drop on failure.
  }
}

// ── Core Sink event → wire TelemetryEvent mappers (pure) ────────────────────

function toRequestStart(event: RequestStartEvent): TelemetryEvent {
  return {
    type: 'request_start',
    requestId: event.requestId,
    provider: event.provider,
    model: event.model,
    startedAt: event.startedAt,
    ...(event.routeTags !== undefined ? { routeTags: [...event.routeTags] } : {}),
    requestSummary: event.requestSummary,
  };
}

function toResponse(event: ResponseEvent): TelemetryEvent {
  return {
    type: 'response',
    requestId: event.requestId,
    provider: event.provider,
    model: event.model,
    durationMs: event.durationMs,
    finishReason: event.finishReason,
    ...(event.usage === undefined ? {} : { usage: event.usage }),
  };
}

function toError(event: ErrorEvent): TelemetryEvent {
  return {
    type: 'error',
    requestId: event.requestId,
    provider: event.provider,
    model: event.model,
    error: toWireError(event.data),
  };
}

function toRetryAttempt(event: RetryAttemptSinkEvent): TelemetryEvent {
  return {
    type: 'retry_attempt',
    requestId: event.requestId,
    provider: event.route.provider.name,
    model: event.route.model,
    attempt: event.attempt,
    backoffMs: event.backoffMs,
    error: toWireError(event.error),
  };
}

function toWireError(data: RouterErrorData): WireError {
  const out: WireError = { kind: data.kind };
  if ('subkind' in data && typeof data.subkind === 'string') out.subkind = data.subkind;
  if ('statusCode' in data && typeof data.statusCode === 'number') out.statusCode = data.statusCode;
  if ('retryAfterMs' in data && typeof data.retryAfterMs === 'number') out.retryAfterMs = data.retryAfterMs;
  return out;
}
