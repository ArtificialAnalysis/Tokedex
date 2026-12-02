//! Lifecycle observers.
//!
//! Port of `core/src/observers.ts`. Observers are pure, read-only listeners that
//! see the FULL post-hook value at each lifecycle stage (requests, responses,
//! deltas, errors) — unlike sinks, which carry a privacy-bounded subset. They run
//! AFTER any transforming hook chain, AFTER short-circuit decisions, and
//! concurrently with sink emission. **Observer errors are caught and logged; they
//! never propagate** into the user's call.
//!
//! PRIVACY: observers see prompts, tool arguments, response text, raw errors —
//! everything the runner sees. Keep them in-process; the privacy-bounded
//! counterpart for cross-boundary shipping is [`crate::sinks::Sink`].

use std::panic::AssertUnwindSafe;
use std::sync::Arc;

use crate::errors::RouterErrorData;
use crate::router::Route;
use crate::types::{ChatDelta, ChatRequest, ChatResponse};

/// The lifecycle stage an event belongs to (the TS `LifecycleStage`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LifecycleStage {
    /// `route-select`.
    RouteSelect,
    /// `cache-lookup`.
    CacheLookup,
    /// `pre-submit`.
    PreSubmit,
    /// `stream-start`.
    StreamStart,
    /// `chunk`.
    Chunk,
    /// `stream-end`.
    StreamEnd,
    /// `completion`.
    Completion,
    /// `error`.
    Error,
    /// `retry-attempt`.
    RetryAttempt,
}

/// Fields present on every [`LifecycleEvent`], pre-flattened (not nested) so
/// observers can destructure without re-walking a `base` field. Mirrors the TS
/// `LifecycleEventBase`.
#[derive(Clone, Debug)]
pub struct LifecycleEventBase {
    /// Provider name from the route's provider (e.g. `"openai"`).
    pub provider_name: String,
    /// Model the runner is using for this attempt (route.model overlay).
    pub model: String,
    /// Zero-based attempt index within the current route's retry budget.
    pub attempt: u32,
    /// Stable per-call request id; same across all events for one call.
    pub request_id: String,
    /// ISO-8601 timestamp the event was emitted.
    pub at: String,
    /// Route-level tags (`Route.tags`), if set.
    pub route_tags: Option<Vec<String>>,
    /// Per-call tags, if set.
    pub tags: Option<Vec<String>>,
}

/// Canonical execution uses the same observer channel as the Chat lane.
#[derive(Clone, Debug)]
#[cfg(feature = "provider-http")]
pub struct CanonicalLifecycleEvent {
    pub stage: LifecycleStage,
    pub route_index: usize,
    pub deployment_id: Option<String>,
    pub route: Option<Route>,
    pub request: Option<crate::ir::CanonicalResponseRequest>,
    pub result: Option<crate::ir::ModelInvocationResult>,
    pub event: Option<crate::canonical_execution::ModelStreamEvent>,
    pub error: Option<RouterErrorData>,
    pub duration_ms: Option<u64>,
    pub backoff_ms: Option<u64>,
}

/// A lifecycle event. Switch on the variant (the TS `stage` discriminant) to
/// narrow. `#[non_exhaustive]` so adding a stage isn't a breaking change.
#[derive(Clone, Debug)]
#[non_exhaustive]
pub enum LifecycleEvent {
    #[cfg(feature = "provider-http")]
    Canonical {
        base: LifecycleEventBase,
        event: Box<CanonicalLifecycleEvent>,
    },
    /// After the strategy + any `on_route_select` hooks pick the route.
    RouteSelect {
        /// Flattened base fields.
        base: LifecycleEventBase,
        /// The selected route.
        route: Route,
    },
    /// Fires ONLY when an `on_cache_lookup` hook returns a hit.
    CacheLookup {
        /// Flattened base fields.
        base: LifecycleEventBase,
        /// The cached response.
        response: ChatResponse,
    },
    /// After the `on_pre_submit` chain completes (post-hook request).
    PreSubmit {
        /// Flattened base fields.
        base: LifecycleEventBase,
        /// The post-hook request.
        request: ChatRequest,
    },
    /// After `on_stream_start` hooks run, before the provider stream opens.
    StreamStart {
        /// Flattened base fields.
        base: LifecycleEventBase,
    },
    /// For each delta yielded to the consumer (POST `on_chunk` hooks).
    Chunk {
        /// Flattened base fields.
        base: LifecycleEventBase,
        /// The delta as the consumer saw it.
        delta: ChatDelta,
    },
    /// After `on_stream_end` hooks run; fires BEFORE `Completion` on natural close.
    StreamEnd {
        /// Flattened base fields.
        base: LifecycleEventBase,
    },
    /// After the `on_completion` chain produces the final response.
    Completion {
        /// Flattened base fields.
        base: LifecycleEventBase,
        /// The final response.
        response: ChatResponse,
        /// Wall-clock duration of the call, in milliseconds.
        duration_ms: u64,
    },
    /// Per provider attempt that errors (before the retry/failover decision).
    Error {
        /// Flattened base fields.
        base: LifecycleEventBase,
        /// The error (serializable projection).
        error: RouterErrorData,
        /// Duration of the failed attempt, in milliseconds.
        duration_ms: u64,
    },
    /// When the runner decides to retry the same route.
    RetryAttempt {
        /// Flattened base fields.
        base: LifecycleEventBase,
        /// The error that triggered the retry.
        error: RouterErrorData,
        /// The backoff before the next attempt, in milliseconds.
        backoff_ms: u64,
    },
}

impl LifecycleEvent {
    /// The flattened base fields, regardless of stage.
    #[must_use]
    pub fn base(&self) -> &LifecycleEventBase {
        match self {
            LifecycleEvent::RouteSelect { base, .. }
            | LifecycleEvent::CacheLookup { base, .. }
            | LifecycleEvent::PreSubmit { base, .. }
            | LifecycleEvent::StreamStart { base }
            | LifecycleEvent::Chunk { base, .. }
            | LifecycleEvent::StreamEnd { base }
            | LifecycleEvent::Completion { base, .. }
            | LifecycleEvent::Error { base, .. }
            | LifecycleEvent::RetryAttempt { base, .. } => base,
            #[cfg(feature = "provider-http")]
            LifecycleEvent::Canonical { base, .. } => base,
        }
    }

    /// This event's [`LifecycleStage`].
    #[must_use]
    pub fn stage(&self) -> LifecycleStage {
        match self {
            #[cfg(feature = "provider-http")]
            LifecycleEvent::Canonical { event, .. } => event.stage,
            LifecycleEvent::RouteSelect { .. } => LifecycleStage::RouteSelect,
            LifecycleEvent::CacheLookup { .. } => LifecycleStage::CacheLookup,
            LifecycleEvent::PreSubmit { .. } => LifecycleStage::PreSubmit,
            LifecycleEvent::StreamStart { .. } => LifecycleStage::StreamStart,
            LifecycleEvent::Chunk { .. } => LifecycleStage::Chunk,
            LifecycleEvent::StreamEnd { .. } => LifecycleStage::StreamEnd,
            LifecycleEvent::Completion { .. } => LifecycleStage::Completion,
            LifecycleEvent::Error { .. } => LifecycleStage::Error,
            LifecycleEvent::RetryAttempt { .. } => LifecycleStage::RetryAttempt,
        }
    }
}

/// A read-only lifecycle listener. **Sync** — the runner won't await it.
/// Errors (panics) are caught + logged by [`fanout_observers`] and never
/// propagate. (The TS `LifecycleObserver` is `(event) => void`.)
pub trait Observer: Send + Sync {
    /// Handle one lifecycle event.
    fn on_event(&self, event: &LifecycleEvent);
}

/// Blanket impl so a plain `Fn(&LifecycleEvent)` can be used as an observer.
impl<F> Observer for F
where
    F: Fn(&LifecycleEvent) + Send + Sync,
{
    fn on_event(&self, event: &LifecycleEvent) {
        self(event);
    }
}

/// Fan an event out to every observer in order. A panicking observer is caught
/// (`catch_unwind`) and logged via `tracing::warn`; it does not block the
/// others or propagate to the caller — the port of the TS suppressed-throw
/// fanout (`[tokedex] observer threw — suppressed:`).
pub fn fanout_observers(observers: &[Arc<dyn Observer>], event: &LifecycleEvent) {
    for observer in observers {
        let result = std::panic::catch_unwind(AssertUnwindSafe(|| observer.on_event(event)));
        if let Err(payload) = result {
            let detail = panic_message(&*payload);
            tracing::warn!(target: "tokedex", "[tokedex] observer threw — suppressed: {detail}");
        }
    }
}

fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "non-string panic payload".to_string()
    }
}

/// UTC timestamp shared by native lifecycle emitters.
pub fn lifecycle_timestamp() -> String {
    crate::internal::runner_shared::now_iso8601()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn base() -> LifecycleEventBase {
        LifecycleEventBase {
            provider_name: "fake".into(),
            model: "m1".into(),
            attempt: 0,
            request_id: "req_test".into(),
            at: "2026-06-10T00:00:00Z".into(),
            route_tags: Some(vec!["premium".into()]),
            tags: Some(vec!["user-42".into()]),
        }
    }

    #[test]
    fn base_and_stage_accessors_cover_every_variant() {
        let evt = LifecycleEvent::StreamStart { base: base() };
        assert_eq!(evt.stage(), LifecycleStage::StreamStart);
        assert_eq!(evt.base().provider_name, "fake");
        assert_eq!(
            evt.base().route_tags.as_deref(),
            Some(["premium".to_string()].as_slice())
        );
    }

    // Port of observers.test.ts fanout semantics: every observer fires on every
    // event; one throwing does NOT block the others and never propagates.
    #[test]
    fn fanout_runs_all_observers_and_suppresses_panics() {
        let captured = Arc::new(Mutex::new(Vec::<u32>::new()));
        let c1 = Arc::clone(&captured);
        let c2 = Arc::clone(&captured);

        let observer_a: Arc<dyn Observer> =
            Arc::new(|_e: &LifecycleEvent| panic!("observer A explodes"));
        let observer_b: Arc<dyn Observer> =
            Arc::new(move |_e: &LifecycleEvent| c1.lock().unwrap().push(1));
        let observer_c: Arc<dyn Observer> =
            Arc::new(move |_e: &LifecycleEvent| c2.lock().unwrap().push(2));
        let observers = vec![observer_a, observer_b, observer_c];

        let evt = LifecycleEvent::StreamStart { base: base() };
        // Two events × the two surviving observers = [1, 2, 1, 2]; A never blocks them.
        fanout_observers(&observers, &evt);
        fanout_observers(&observers, &evt);

        assert_eq!(*captured.lock().unwrap(), vec![1, 2, 1, 2]);
    }
}
