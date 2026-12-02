//! Pure buffer reducer — port of
//! `typescript/packages/telemetry/internal/reducer.ts`.
//!
//! No IO, no time, no timers: every function is a deterministic transform over an
//! immutable [`BufferState`], so the batching/sampling/drain logic (the parts
//! most likely to harbour bugs) is unit-testable in isolation with zero mocks.
//! The single mutable cell that holds the live state lives in the driver
//! ([`crate::sink`]), not here.

use crate::config::TelemetryConfig;
use crate::schema::TelemetryEvent;

/// The buffered, not-yet-shipped events.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct BufferState {
    /// Events awaiting the next flush, in arrival order.
    pub events: Vec<TelemetryEvent>,
}

/// A fresh, empty buffer.
#[must_use]
pub fn empty_buffer() -> BufferState {
    BufferState::default()
}

/// Append an event to the buffer, applying per-request sampling. Returns the new
/// state; drops the event (returns the state unchanged) when it samples out.
/// Port of TS `enqueue`.
#[must_use]
pub fn enqueue(
    config: &TelemetryConfig,
    mut state: BufferState,
    event: TelemetryEvent,
) -> BufferState {
    if !sampled_in(event.request_id(), config.sample_rate) {
        return state;
    }
    state.events.push(event);
    state
}

/// True once the buffer has reached the size threshold and should ship. Port of
/// TS `shouldFlush`.
#[must_use]
pub fn should_flush(config: &TelemetryConfig, state: &BufferState) -> bool {
    state.events.len() >= config.max_batch
}

/// Split the buffer into a batch to ship + the remaining (empty) state. Port of
/// TS `drain`.
#[must_use]
pub fn drain(state: BufferState) -> (Vec<TelemetryEvent>, BufferState) {
    (state.events, BufferState::default())
}

// FNV-1a 32-bit constants (offset basis + prime). Named for clarity; the same
// numeric values appear as `0x811c_9dc5` / `0x0100_0193` in
// `observability::fnv1a`, which hashes **UTF-8 bytes** for OTEL id derivation.
// This sampler hashes **UTF-16 code units** to match the TS `charCodeAt` loop —
// do not share one helper across the two sites or sampling will diverge from TS.
const FNV1A_OFFSET_BASIS: u32 = 2_166_136_261; // 0x811c_9dc5
const FNV1A_PRIME: u32 = 16_777_619; // 0x0100_0193

/// Deterministic per-requestId sampling (FNV-1a over UTF-16 code units, matching
/// the TS `charCodeAt` loop) so all events for one request are kept or dropped
/// together, without per-request state. Direct port of TS `sampledIn`.
fn sampled_in(request_id: &str, rate: f64) -> bool {
    if rate >= 1.0 {
        return true;
    }
    if rate <= 0.0 {
        return false;
    }
    let mut h: u32 = FNV1A_OFFSET_BASIS;
    for unit in request_id.encode_utf16() {
        h ^= u32::from(unit);
        h = h.wrapping_mul(FNV1A_PRIME); // Math.imul: 32-bit wrapping multiply
    }
    // `h >>> 0` is identity for u32; `(h % 10000) / 10000 < rate`.
    f64::from(h % 10_000) / 10_000.0 < rate
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{TelemetryConfig, TokedexTelemetryOptions, telemetry_config};
    use tokedex_core::sinks::RequestSummary;

    fn event(request_id: &str) -> TelemetryEvent {
        TelemetryEvent::RequestStart {
            request_id: request_id.into(),
            provider: "openai".into(),
            model: "gpt-4o-mini".into(),
            started_at: "2026-01-01T00:00:00.000Z".into(),
            route_tags: None,
            request_summary: RequestSummary {
                message_count: 1,
                has_tools: false,
                has_images: false,
                has_reasoning: false,
                tool_count: None,
            },
        }
    }

    fn cfg(sample_rate: f64, max_batch: usize) -> TelemetryConfig {
        telemetry_config(
            TokedexTelemetryOptions::new()
                .endpoint("http://x")
                .sample_rate(sample_rate)
                .max_batch(max_batch),
        )
        .unwrap()
    }

    #[test]
    fn enqueue_accumulates_in_order() {
        let c = cfg(1.0, 50);
        let mut s = empty_buffer();
        s = enqueue(&c, s, event("a"));
        s = enqueue(&c, s, event("b"));
        let ids: Vec<&str> = s.events.iter().map(TelemetryEvent::request_id).collect();
        assert_eq!(ids, vec!["a", "b"]);
    }

    #[test]
    fn sampling_is_deterministic_per_request_id() {
        let c = cfg(0.5, 50);
        let first = enqueue(&c, empty_buffer(), event("stable-id")).events.len();
        let second = enqueue(&c, empty_buffer(), event("stable-id")).events.len();
        assert_eq!(first, second, "same requestId → same sampling decision");
    }

    #[test]
    fn should_flush_at_threshold() {
        let c = cfg(1.0, 2);
        let mut s = empty_buffer();
        assert!(!should_flush(&c, &s));
        s = enqueue(&c, s, event("a"));
        assert!(!should_flush(&c, &s));
        s = enqueue(&c, s, event("b"));
        assert!(should_flush(&c, &s));
    }

    #[test]
    fn drain_returns_batch_and_resets() {
        let c = cfg(1.0, 50);
        let mut s = empty_buffer();
        s = enqueue(&c, s, event("a"));
        s = enqueue(&c, s, event("b"));
        let (batch, next) = drain(s);
        assert_eq!(batch.len(), 2);
        assert_eq!(next.events.len(), 0);
    }

    #[test]
    fn drain_empty_yields_empty() {
        let (batch, next) = drain(empty_buffer());
        assert_eq!(batch.len(), 0);
        assert_eq!(next.events.len(), 0);
    }
}
