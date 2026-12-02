// Pure buffer reducer — the functional core of the telemetry sink.
//
// No IO, no time, no timers: every function is a deterministic transform over
// an immutable `BufferState`, so the batching/sampling/drain logic (the parts
// most likely to harbour bugs) is unit-testable in isolation with zero mocks.
// The single mutable cell that holds the live state lives in the driver
// (`sink.ts`), not here.

import type { TelemetryConfig } from './config.js';
import type { TelemetryEvent } from './schema.js';

export interface BufferState {
  readonly events: readonly TelemetryEvent[];
}

export const emptyBuffer: BufferState = { events: [] };

/**
 * Append an event to the buffer, applying per-request sampling. Returns a new
 * state; drops the event (returns the state unchanged) when it samples out.
 */
export function enqueue(config: TelemetryConfig, state: BufferState, event: TelemetryEvent): BufferState {
  if (!sampledIn(event.requestId, config.sampleRate)) return state;
  return { events: [...state.events, event] };
}

/** True once the buffer has reached the size threshold and should ship. */
export function shouldFlush(config: TelemetryConfig, state: BufferState): boolean {
  return state.events.length >= config.maxBatch;
}

/** Split the buffer into a batch to ship + the remaining (empty) state. */
export function drain(state: BufferState): { batch: readonly TelemetryEvent[]; next: BufferState } {
  return { batch: state.events, next: emptyBuffer };
}

// Deterministic per-requestId sampling (FNV-1a) so all events for one
// request are kept or dropped together, without tracking per-request state.
function sampledIn(requestId: string, rate: number): boolean {
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  let h = 2166136261;
  for (let i = 0; i < requestId.length; i += 1) {
    h ^= requestId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000 < rate;
}
