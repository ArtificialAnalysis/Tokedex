// Public surface for @tokedex/telemetry — a client SDK that SENDS events to
// the collector at the configured `endpoint`. It does not receive: there is no
// default receiver, and ingestion is not part of this package.
//
// The public surface is the sink entry (`tokedexTelemetry`), the control function
// (`flushTelemetry`), and the wire-schema contract — the shape a collector
// validates incoming batches against. The buffer reducer and the config
// builder are internal implementation details — not re-exported here.
//
// Wire the sink via `createRouter({ sinks: [tokedexTelemetry(...).sink] })`, and
// drain on demand with `flushTelemetry(t)`.

export { tokedexTelemetry, flushTelemetry } from './internal/sink.js';
export type { Telemetry } from './internal/sink.js';

// Config builder (`telemetryConfig`) is internal; the resolved config TYPE is
// public because it's reachable through the handle (`Telemetry.config`).
export type { TokedexTelemetryOptions, TelemetryConfig } from './internal/config.js';

// The reducer (`enqueue`/`shouldFlush`/`drain`/`emptyBuffer`) is internal; the
// state TYPE is public because it's reachable through the handle
// (`Telemetry.buffer.current`).
export type { BufferState } from './internal/reducer.js';

export { SCHEMA_VERSION, EventBatchSchema, TelemetryEventSchema } from './internal/schema.js';
export type { EventBatch, TelemetryEvent, WireError } from './internal/schema.js';
