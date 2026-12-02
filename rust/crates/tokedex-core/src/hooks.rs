//! Lifecycle hooks.
//!
//! Port of `core/src/internal/hooks.ts`. TypeScript models hooks as per-stage
//! arrays of closures (`{ onPreSubmit: [...], onCompletion: [...], … }`). Rust
//! uses a single dyn-compatible [`Hook`] trait with one default-no-op method per
//! stage, held by the router as `Vec<Arc<dyn Hook>>` and iterated **in order**
//! per stage — a superset that subsumes the array model (one `Hook` impl may
//! participate in several stages). See ARCHITECTURE §6.
//!
//! Transforming stages (`on_pre_submit`, `on_completion`) fold the value through
//! each hook via [`run_hook_chain`]. Short-circuiting stages (`on_cache_lookup`,
//! `on_route_select`, `on_error`) return `Option<…>` and the runner stops at the
//! first `Some`.

use std::future::Future;
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{Map, Value};
use tokio_util::sync::CancellationToken;

use crate::errors::{RouterError, RouterErrorData};
use crate::provider::Provider;
use crate::router::Route;
use crate::types::{ChatDelta, ChatRequest, ChatResponse};

/// Free-form, per-stream state bag threaded through the streaming hooks
/// (`Record<string, unknown>`).
pub type StreamState = Map<String, Value>;
/// A shallow patch merged into [`StreamState`].
pub type StreamStatePatch = Map<String, Value>;

/// Ambient context passed to every hook. Mirrors the TS `HookCtx`.
#[derive(Clone)]
pub struct HookCtx {
    /// The provider handling this attempt.
    pub provider: Arc<dyn Provider>,
    /// Cooperative cancellation token.
    pub cancel: CancellationToken,
    /// Zero-based attempt index within the current route's retry budget.
    pub attempt: u32,
    /// The selected route.
    pub route: Route,
    /// Positional index of [`route`](Self::route) within the router's `routes`
    /// list, or `None` when the route was **fabricated** by an `on_route_select`
    /// hook (i.e. it is not one of the configured routes). This tracks
    /// `ctx.route` exactly — after an `on_route_select` override it reflects the
    /// *selected* route, not the strategy slot — so a hook that overrides to
    /// route 1 sees index `Some(1)`, and a made-up route sees `None`. Identity is
    /// by position (provider instance + model + deployment id + tags), which the SDK facade's
    /// route-select re-wrapping relies on even when two routes share a
    /// provider + model (see `tokedex` §6.4).
    pub route_index: Option<usize>,
    /// Route-level tags (`Route.tags`), if set.
    pub route_tags: Option<Vec<String>>,
    /// Per-call tags, if set.
    pub tags: Option<Vec<String>>,
    /// Stable per-call request id.
    pub request_id: String,
}

/// The decision an `on_error` hook may return to override the runner.
#[derive(Debug)]
pub enum OnErrorDecision {
    /// Resolve the call with this response (the TS `{ action: 'respond' }`).
    Respond(Box<ChatResponse>),
    /// Retry, optionally with a replaced request (the TS `{ action: 'retry' }`).
    Retry {
        /// A replacement request, or `None` to retry the same one.
        request: Option<Box<ChatRequest>>,
    },
}

/// Payload for the `on_retry_attempt` hook (and the sink mirror). Borrows the
/// error so the runner needn't clone the non-`Clone` [`RouterError`].
#[derive(Debug)]
pub struct RetryAttemptEvent<'a> {
    /// Stable per-call request id.
    pub request_id: &'a str,
    /// The route being retried.
    pub route: &'a Route,
    /// The attempt index that just failed.
    pub attempt: u32,
    /// The error that triggered the retry.
    pub error: &'a RouterError,
    /// The backoff before the next attempt, in milliseconds.
    pub backoff_ms: u64,
}

/// The result of an `on_chunk` hook. Models the TS union
/// `ChatDelta | ChatDelta[] | undefined | { delta?, state? }`, collapsed onto
/// two orthogonal fields so all of the TS shapes are representable:
///
/// - `deltas: None` → KEEP the original input delta unchanged. This is the port
///   of the TS `{ state }`-only wrapper (a state-only patch passes the delta
///   through, it does NOT drop it) and the no-op case.
/// - `deltas: Some(v)` → REPLACE the input with `v` (1→N). An empty `v` DROPS
///   the input delta (1→0).
///
/// `state` is orthogonal to `deltas`: an optional shallow patch merged into the
/// stream state regardless of which `deltas` variant is used.
#[derive(Clone, Debug, Default)]
pub struct ChunkOutcome {
    /// `None` keeps the original delta; `Some(v)` replaces it with `v` (empty
    /// `v` drops it).
    pub deltas: Option<Vec<ChatDelta>>,
    /// An optional shallow patch to merge into the stream state.
    pub state: Option<StreamStatePatch>,
}

impl ChunkOutcome {
    /// Emit exactly this single delta in place of the input (1→1). Also the way
    /// to pass a delta through after mutating it (replace it with itself).
    #[must_use]
    pub fn passthrough(delta: ChatDelta) -> Self {
        Self {
            deltas: Some(vec![delta]),
            state: None,
        }
    }

    /// Keep the ORIGINAL delta unchanged while patching stream state — the port
    /// of the TS `{ state }`-only wrapper (state-only patch ⇒ passthrough).
    #[must_use]
    pub fn keep_with_state(patch: StreamStatePatch) -> Self {
        Self {
            deltas: None,
            state: Some(patch),
        }
    }

    /// Drop the input delta (1→0). Distinct from `deltas: None` (which KEEPS the
    /// original): this is an explicit empty replacement.
    #[must_use]
    pub fn dropped() -> Self {
        Self {
            deltas: Some(Vec::new()),
            state: None,
        }
    }
}

/// A lifecycle hook. Every method defaults to a no-op / pass-through, so an impl
/// only overrides the stages it participates in.
#[async_trait]
pub trait Hook: Send + Sync {
    /// Transform the request before submission (`onPreSubmit`).
    async fn on_pre_submit(
        &self,
        req: ChatRequest,
        _ctx: &HookCtx,
    ) -> Result<ChatRequest, RouterError> {
        Ok(req)
    }

    /// Transform the response after completion (`onCompletion`).
    async fn on_completion(
        &self,
        res: ChatResponse,
        _ctx: &HookCtx,
    ) -> Result<ChatResponse, RouterError> {
        Ok(res)
    }

    /// React to an error; the first `Some` short-circuits the chain (`onError`).
    async fn on_error(
        &self,
        _err: &RouterError,
        _req: &ChatRequest,
        _ctx: &HookCtx,
    ) -> Result<Option<OnErrorDecision>, RouterError> {
        Ok(None)
    }

    /// Look up a cached response; the first `Some` short-circuits (`onCacheLookup`).
    async fn on_cache_lookup(
        &self,
        _req: &ChatRequest,
        _ctx: &HookCtx,
    ) -> Result<Option<ChatResponse>, RouterError> {
        Ok(None)
    }

    /// Override route selection; the first `Some` wins (`onRouteSelect`).
    async fn on_route_select(
        &self,
        _routes: &[Route],
        _req: &ChatRequest,
        _ctx: &HookCtx,
    ) -> Result<Option<Route>, RouterError> {
        Ok(None)
    }

    /// Seed stream state before the provider stream opens (`onStreamStart`).
    async fn on_stream_start(
        &self,
        _req: &ChatRequest,
        _ctx: &HookCtx,
    ) -> Result<Option<StreamStatePatch>, RouterError> {
        Ok(None)
    }

    /// Wrap/replace the delta stream (`onStreamTransform`). Default: identity.
    fn on_stream_transform(
        &self,
        src: crate::provider::ChatStream,
        _state: &StreamState,
        _ctx: &HookCtx,
    ) -> crate::provider::ChatStream {
        src
    }

    /// Transform a single delta (`onChunk`). Default: pass it through.
    async fn on_chunk(
        &self,
        delta: ChatDelta,
        _state: &StreamState,
        _ctx: &HookCtx,
    ) -> Result<ChunkOutcome, RouterError> {
        Ok(ChunkOutcome::passthrough(delta))
    }

    /// Observe stream close (`onStreamEnd`).
    async fn on_stream_end(&self, _state: &StreamState, _ctx: &HookCtx) -> Result<(), RouterError> {
        Ok(())
    }

    /// Observe a retry decision (`onRetryAttempt`). Sync, fire-and-forget.
    fn on_retry_attempt(&self, _event: &RetryAttemptEvent<'_>, _ctx: &HookCtx) {}
}

/// Generic reduce-over helper — the port of TS `runHookChain`. Threads `initial`
/// through each async `transform` in order, returning the final value. Short-
/// circuiting stages drive their own iteration (their semantics differ); this is
/// only for the transforming stages (`on_pre_submit`, `on_completion`).
///
/// The transforms capture their own `HookCtx`, so the runner adapts each hook's
/// stage method into a `FnOnce(T) -> Future` before calling this.
pub async fn run_hook_chain<T, I, F, Fut>(transforms: I, initial: T) -> Result<T, RouterError>
where
    I: IntoIterator<Item = F>,
    F: FnOnce(T) -> Fut,
    Fut: Future<Output = Result<T, RouterError>>,
{
    let mut acc = initial;
    for transform in transforms {
        acc = transform(acc).await?;
    }
    Ok(acc)
}

/// Convenience: run the `on_pre_submit` chain across a hook list in order.
///
/// Written as an explicit `for` loop (rather than [`run_hook_chain`] over a
/// `.map(|h| move |r| …)` adapter) so the resulting future is `Send`: the nested
/// higher-ranked closure form trips the compiler's "implementation of `FnOnce`
/// is not general enough" HRTB limitation once a `Send` bound is demanded of the
/// future (as the gateway's axum handlers do). A plain loop sidesteps it while
/// preserving the exact in-order fold semantics.
pub async fn run_pre_submit_chain(
    hooks: &[Arc<dyn Hook>],
    mut req: ChatRequest,
    ctx: &HookCtx,
) -> Result<ChatRequest, RouterError> {
    for hook in hooks {
        req = hook.on_pre_submit(req, ctx).await?;
    }
    Ok(req)
}

/// Convenience: run the `on_completion` chain across a hook list in order.
///
/// Explicit `for` loop for the same `Send`-future reason as
/// [`run_pre_submit_chain`].
pub async fn run_completion_chain(
    hooks: &[Arc<dyn Hook>],
    mut res: ChatResponse,
    ctx: &HookCtx,
) -> Result<ChatResponse, RouterError> {
    for hook in hooks {
        res = hook.on_completion(res, ctx).await?;
    }
    Ok(res)
}

/// Helper bridging a borrowed [`RouterError`] into the owned [`RouterErrorData`]
/// the retry-attempt sink/observer events carry.
#[must_use]
pub fn retry_attempt_error_data(event: &RetryAttemptEvent<'_>) -> RouterErrorData {
    event.error.to_data()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::pin::Pin;
    use std::sync::atomic::{AtomicU32, Ordering};

    type BoxFut = Pin<Box<dyn Future<Output = Result<i64, RouterError>>>>;

    // Port of internal/hooks.test.ts `runHookChain` — threads each transform's
    // output into the next, in order, across a multi-hook chain.
    #[tokio::test]
    async fn run_hook_chain_threads_each_output() {
        let transforms: Vec<Box<dyn Fn(i64) -> BoxFut>> = vec![
            Box::new(|n| Box::pin(async move { Ok(n + 1) })),
            Box::new(|n| Box::pin(async move { Ok(n * 2) })),
            Box::new(|n| Box::pin(async move { Ok(n - 3) })),
        ];
        let result = run_hook_chain(transforms.iter().map(|t| move |n: i64| t(n)), 10)
            .await
            .unwrap();
        assert_eq!(result, (10 + 1) * 2 - 3);
    }

    // A transform returning Err aborts the chain; later transforms don't run.
    #[tokio::test]
    async fn run_hook_chain_propagates_errors_and_stops() {
        let calls = AtomicU32::new(0);
        let transforms: Vec<Box<dyn Fn(i64) -> BoxFut>> = vec![
            Box::new(|n| Box::pin(async move { Ok(n + 1) })),
            Box::new(|_n| {
                Box::pin(async move {
                    Err(RouterError::Configuration {
                        subkind: crate::errors::ConfigurationErrorSubkind::Other,
                        message: "boom".into(),
                        source: None,
                    })
                })
            }),
            Box::new(|n| Box::pin(async move { Ok(n) })),
        ];
        let calls_ref = &calls;
        let result = run_hook_chain(
            transforms.iter().map(|t| {
                move |n: i64| {
                    calls_ref.fetch_add(1, Ordering::SeqCst);
                    t(n)
                }
            }),
            0,
        )
        .await;
        assert!(result.is_err());
        // First two transforms ran; the third did not.
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn chunk_outcome_keep_with_state_keeps_original_and_patches() {
        let mut patch = StreamStatePatch::new();
        patch.insert("k".into(), serde_json::json!(1));
        let outcome = ChunkOutcome::keep_with_state(patch);
        // `deltas: None` ⇒ keep the original delta (no replacement).
        assert!(outcome.deltas.is_none());
        assert_eq!(outcome.state.unwrap().get("k"), Some(&serde_json::json!(1)));
    }
}
