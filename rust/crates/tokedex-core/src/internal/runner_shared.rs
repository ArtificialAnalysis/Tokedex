//! Shared helpers between the chat runner ([`super::run_call`]) and the stream
//! runner ([`super::run_stream_call`]). Port of `internal/runner-shared.ts` —
//! DRYs ctx construction, request-id minting, the lifecycle-base builder, the
//! observer/sink lifecycle emit, and the backoff sleep seam.

use std::sync::Arc;
use std::time::Duration;

use futures::future::BoxFuture;
use tokio_util::sync::CancellationToken;

use crate::errors::{ConfigurationErrorSubkind, RouteRef, RouterError, RouterErrorData};
use crate::hooks::HookCtx;
use crate::observers::{LifecycleEvent, LifecycleEventBase, fanout_observers};
use crate::router::{Route, TokedexRouter};
#[cfg(feature = "provider-http")]
use crate::sinks::RequestStartEvent;
use crate::sinks::{ErrorEvent, ResponseEvent, RetryAttemptSinkEvent, safe_sink_invoke};
use crate::types::{ChatCallInput, ChatRequest, Message, MessageContent};

/// Marker returned by a [`SleepFn`] when the backoff was cancelled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Aborted;

/// The injectable retry-backoff sleep seam — `(ms, cancel) -> future`. Mirrors
/// the TS `sleep(ms, signal)` test seam. Production uses [`default_sleep`]; tests
/// inject an immediate `Ok(())` closure.
pub type SleepFn =
    Arc<dyn Fn(u64, CancellationToken) -> BoxFuture<'static, Result<(), Aborted>> + Send + Sync>;

/// The default backoff sleep: `tokio::time::sleep` racing the cancellation
/// token. A cancelled token resolves to `Err(Aborted)` so the runner can
/// surface a typed `Network { Abort }`.
pub fn default_sleep(
    ms: u64,
    cancel: CancellationToken,
) -> BoxFuture<'static, Result<(), Aborted>> {
    Box::pin(async move {
        if ms == 0 {
            return Ok(());
        }
        tokio::select! {
            () = tokio::time::sleep(Duration::from_millis(ms)) => Ok(()),
            () = cancel.cancelled() => Err(Aborted),
        }
    })
}

/// The default [`SleepFn`].
#[must_use]
pub fn default_sleep_fn() -> SleepFn {
    Arc::new(default_sleep)
}

/// Mint a fresh request id (`req_<uuid-v4>`). Port of `generateRequestId`.
#[must_use]
pub fn generate_request_id() -> String {
    format!("req_{}", uuid::Uuid::new_v4())
}

/// Normalize a prompt-or-request into a [`ChatRequest`] with the first route's
/// model overlaid. Shared by [`crate::chat::chat`] and [`crate::stream::stream`].
///
/// `surface` is the call-surface name used in the empty-routes error message
/// (`"chat"` / `"stream"`). When `force_stream` is true (the stream surface), a
/// prompt shortcut also sets `stream: true` on the built request — matching the
/// historical stream-only behaviour.
pub fn normalize_call_request(
    router: &TokedexRouter,
    input: ChatCallInput,
    surface: &str,
    force_stream: bool,
) -> Result<ChatRequest, RouterError> {
    let route = router
        .routes
        .first()
        .ok_or_else(|| RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: format!("{surface}: router has no routes"),
            source: None,
        })?;
    match input {
        ChatCallInput::Prompt(prompt) => {
            // `bon` builders type-state each setter, so the `stream(true)` branch
            // can't reassign into the same local — keep the two builds separate.
            let messages = vec![Message::User {
                content: MessageContent::Text(prompt),
            }];
            if force_stream {
                Ok(ChatRequest::builder()
                    .model(route.model.clone())
                    .messages(messages)
                    .stream(true)
                    .build())
            } else {
                Ok(ChatRequest::builder()
                    .model(route.model.clone())
                    .messages(messages)
                    .build())
            }
        }
        ChatCallInput::Request(mut req) => {
            // route.model fills the required field; the runner re-overlays per
            // iteration anyway, so this is only load-bearing if no overlay runs.
            req.model = route.model.clone();
            Ok(*req)
        }
    }
}

/// Arguments shared by [`ctx_for`] and [`lifecycle_base`].
pub struct CtxArgs<'a> {
    /// The route this attempt targets.
    pub route: &'a Route,
    /// Positional index of `route` within `router.routes`, or `None` for a
    /// route fabricated by an `on_route_select` hook (see [`HookCtx::route_index`]).
    ///
    /// [`HookCtx::route_index`]: crate::hooks::HookCtx::route_index
    pub route_index: Option<usize>,
    /// The zero-based attempt index.
    pub attempt: u32,
    /// The call's cancellation token.
    pub cancel: &'a CancellationToken,
    /// The stable request id.
    pub request_id: &'a str,
    /// Per-call tags.
    pub tags: Option<&'a [String]>,
}

/// Position of `target` within `routes` by **identity** — same provider
/// instance (`Arc::ptr_eq`), model, deployment id, and tags — or `None` when `target` is not one
/// of them (a route fabricated by an `on_route_select` hook). Used to populate
/// [`CtxArgs::route_index`] for a route that a hook may have overridden. Two
/// configured routes that are identical (same provider + model + deployment id + tags) are
/// interchangeable, so returning the first match is correct.
#[must_use]
pub fn route_position(routes: &[Route], target: &Route) -> Option<usize> {
    routes.iter().position(|r| {
        Arc::ptr_eq(&r.provider, &target.provider)
            && r.model == target.model
            && r.deployment_id == target.deployment_id
            && r.tags == target.tags
    })
}

/// Build the [`HookCtx`] for a hook invocation. Port of `ctxFor`.
#[must_use]
pub fn ctx_for(args: &CtxArgs<'_>) -> HookCtx {
    HookCtx {
        provider: Arc::clone(&args.route.provider),
        cancel: args.cancel.clone(),
        attempt: args.attempt,
        route: args.route.clone(),
        route_index: args.route_index,
        route_tags: args.route.tags.clone(),
        tags: args.tags.map(<[String]>::to_vec),
        request_id: args.request_id.to_string(),
    }
}

/// Build the pre-flattened [`LifecycleEventBase`]. Port of `lifecycleBase`.
#[must_use]
pub fn lifecycle_base(args: &CtxArgs<'_>) -> LifecycleEventBase {
    LifecycleEventBase {
        provider_name: args.route.provider.name().to_string(),
        model: args.route.model.clone(),
        attempt: args.attempt,
        request_id: args.request_id.to_string(),
        at: now_iso8601(),
        route_tags: args.route.tags.clone(),
        tags: args.tags.map(<[String]>::to_vec),
    }
}

/// A one-line human description of an error. Port of `describeError`:
/// the subkind for `Provider`, else the kind name.
#[must_use]
pub fn describe_error(err: &RouterErrorData) -> String {
    match err {
        RouterErrorData::FidelityError { .. } => "FidelityError".into(),
        RouterErrorData::DocumentInput { .. } => "DocumentInput".into(),
        RouterErrorData::Provider { subkind, .. } => format!("{subkind:?}"),
        RouterErrorData::Network { .. } => "Network".to_string(),
        RouterErrorData::Configuration { .. } => "Configuration".to_string(),
        RouterErrorData::AllRoutesFailed { .. } => "AllRoutesFailed".to_string(),
        RouterErrorData::ToolExecution { .. } => "ToolExecution".to_string(),
        RouterErrorData::StructuredOutput { .. } => "StructuredOutput".to_string(),
    }
}

/// Build a [`RouteRef`] from a route + the post-`on_pre_submit` model actually
/// sent (the model lane can diverge from `route.model` if a hook mutates it).
#[must_use]
pub fn route_ref(route: &Route, request_model: &str) -> RouteRef {
    RouteRef {
        provider: route.provider.name().to_string(),
        model: request_model.to_string(),
    }
}

/// Extra context the privacy-bounded sink events need but the public
/// [`LifecycleEvent`] omits: the full [`Route`] (for `on_retry_attempt`) and the
/// post-hook `request_model` (for `on_error`). Mirrors the TS `SinkProjectionCtx`.
pub struct SinkProjectionCtx<'a> {
    /// The full route (carries the provider, needed by `on_retry_attempt`).
    pub route: &'a Route,
    /// The model actually sent to the provider (post-`on_pre_submit`).
    pub request_model: &'a str,
}

#[cfg(feature = "provider-http")]
async fn emit_canonical_sink(
    router: &TokedexRouter,
    base: &LifecycleEventBase,
    event: &crate::observers::CanonicalLifecycleEvent,
    ctx: SinkProjectionCtx<'_>,
) {
    use crate::observers::LifecycleStage;
    match event.stage {
        LifecycleStage::PreSubmit => {
            let Some(request) = &event.request else {
                return;
            };
            let value = serde_json::to_value(request).expect("canonical request");
            let input = value["input"].as_array();
            let tools = request.tools.as_ref().map_or(0, Vec::len);
            let summary = crate::sinks::RequestSummary {
                message_count: input.map_or(1, |items| {
                    items
                        .iter()
                        .filter(|item| item["type"] == "message")
                        .count()
                }) + usize::from(request.instructions.as_ref().is_some()),
                has_tools: tools > 0,
                has_images: input.is_some_and(|items| {
                    items.iter().any(|item| {
                        item["content"].as_array().is_some_and(|parts| {
                            parts.iter().any(|part| {
                                matches!(
                                    part["type"].as_str(),
                                    Some("input_image" | "output_image")
                                )
                            })
                        })
                    })
                }),
                has_reasoning: value
                    .get("reasoning")
                    .is_some_and(|reasoning| !reasoning.is_null()),
                tool_count: (tools > 0).then_some(tools),
            };
            let ev = RequestStartEvent {
                request_id: base.request_id.clone(),
                provider: base.provider_name.clone(),
                model: request.model.clone(),
                started_at: base.at.clone(),
                route_tags: base.route_tags.clone(),
                request_summary: summary,
            };
            let ev = &ev;
            safe_sink_invoke(&router.sinks, |sink| async move {
                sink.on_request_start(ev).await
            })
            .await;
        }
        LifecycleStage::Completion => {
            let Some(result) = &event.result else { return };
            // One request owns one terminal sink event. Multi-candidate usage
            // belongs to the invocation; candidate totals are never summed.
            let aggregate_usage = result
                .invocation
                .as_ref()
                .and_then(|invocation| invocation.get("usage"))
                .and_then(|usage| serde_json::from_value::<crate::ir::Usage>(usage.clone()).ok());
            let single_response = (result.responses.len() == 1).then(|| &result.responses[0]);
            let usage = aggregate_usage
                .as_ref()
                .or_else(|| single_response.and_then(|response| response.usage.as_ref()))
                .map(|usage| crate::sinks::ResponseUsage {
                    input_tokens: usage.input_tokens,
                    output_tokens: usage.output_tokens,
                    total_tokens: usage.total_tokens,
                    reasoning_output_tokens: usage
                        .output_tokens_details
                        .as_ref()
                        .and_then(|value| value.reasoning_tokens),
                    cached_input_tokens: usage
                        .input_tokens_details
                        .as_ref()
                        .and_then(|value| value.cached_tokens),
                    cache_creation_input_tokens: usage
                        .input_tokens_details
                        .as_ref()
                        .and_then(|value| value.cache_write_tokens),
                    image_input_tokens: None,
                    audio_input_tokens: None,
                });
            let mut reasons = result.responses.iter().map(|response| {
                response
                    .controls
                    .get("termination")
                    .and_then(|value| value.get("reason"))
                    .and_then(serde_json::Value::as_str)
            });
            let finish_reason = reasons
                .next()
                .flatten()
                .filter(|first| reasons.all(|reason| reason == Some(*first)))
                .unwrap_or("unknown")
                .to_owned();
            let model = result
                .invocation
                .as_ref()
                .and_then(|invocation| invocation.get("model"))
                .and_then(serde_json::Value::as_str)
                .or_else(|| single_response.map(|response| response.model.as_str()))
                .unwrap_or(ctx.request_model)
                .to_owned();
            let ev = ResponseEvent {
                request_id: base.request_id.clone(),
                provider: base.provider_name.clone(),
                model,
                duration_ms: event.duration_ms.unwrap_or(0),
                usage,
                finish_reason,
            };
            let ev = &ev;
            safe_sink_invoke(
                &router.sinks,
                |sink| async move { sink.on_response(ev).await },
            )
            .await;
        }
        LifecycleStage::Error => {
            if let Some(error) = &event.error {
                let ev = ErrorEvent {
                    request_id: base.request_id.clone(),
                    provider: base.provider_name.clone(),
                    model: ctx.request_model.into(),
                    data: error.clone(),
                    usage: None,
                };
                let ev = &ev;
                safe_sink_invoke(&router.sinks, |sink| async move { sink.on_error(ev).await })
                    .await;
            }
        }
        LifecycleStage::RetryAttempt => {
            if let Some(error) = &event.error {
                let ev = RetryAttemptSinkEvent {
                    request_id: base.request_id.clone(),
                    route: ctx.route.clone(),
                    attempt: base.attempt,
                    error: error.clone(),
                    backoff_ms: event.backoff_ms.unwrap_or(0),
                };
                let ev = &ev;
                safe_sink_invoke(&router.sinks, |sink| async move {
                    sink.on_retry_attempt(ev).await
                })
                .await;
            }
        }
        _ => {}
    }
}

/// Single lifecycle emit point. Fans the full event out to observers FIRST
/// (pure observation before any sink emission), then derives + invokes the
/// matching privacy-bounded sink call. Both sides are fire-and-forget with
/// third-party errors swallowed. Port of `emitLifecycle`.
pub async fn emit_lifecycle(
    router: &TokedexRouter,
    event: LifecycleEvent,
    ctx: SinkProjectionCtx<'_>,
) {
    fanout_observers(&router.observers, &event);
    emit_sink_for(router, &event, ctx).await;
}

/// The sink half of [`emit_lifecycle`] — derive + invoke the privacy-bounded
/// sink call for an event WITHOUT fanning out to observers. Used by the stream
/// cache-hit path, where the observer must fire BEFORE the cached deltas yield
/// but the sink `on_response` must fire AFTER they drain.
pub async fn emit_sink_for(
    router: &TokedexRouter,
    event: &LifecycleEvent,
    ctx: SinkProjectionCtx<'_>,
) {
    match event {
        #[cfg(feature = "provider-http")]
        LifecycleEvent::Canonical { base, event } => {
            emit_canonical_sink(router, base, event, ctx).await
        }
        LifecycleEvent::Completion {
            base,
            response,
            duration_ms,
        } => {
            let ev = ResponseEvent {
                request_id: base.request_id.clone(),
                provider: base.provider_name.clone(),
                model: response.model.clone(),
                duration_ms: *duration_ms,
                usage: Some(response.usage.into()),
                finish_reason: response.finish_reason.as_str().into(),
            };
            let ev = &ev;
            safe_sink_invoke(&router.sinks, |s| async move { s.on_response(ev).await }).await;
        }
        LifecycleEvent::CacheLookup { base, response } => {
            // Cache hit reported as a response with duration 0 (no round-trip).
            let ev = ResponseEvent {
                request_id: base.request_id.clone(),
                provider: base.provider_name.clone(),
                model: response.model.clone(),
                duration_ms: 0,
                usage: Some(response.usage.into()),
                finish_reason: response.finish_reason.as_str().into(),
            };
            let ev = &ev;
            safe_sink_invoke(&router.sinks, |s| async move { s.on_response(ev).await }).await;
        }
        LifecycleEvent::Error { base, error, .. } => {
            let ev = ErrorEvent {
                request_id: base.request_id.clone(),
                provider: base.provider_name.clone(),
                model: ctx.request_model.to_string(),
                data: error.clone(),
                usage: None,
            };
            let ev = &ev;
            safe_sink_invoke(&router.sinks, |s| async move { s.on_error(ev).await }).await;
        }
        LifecycleEvent::RetryAttempt {
            base,
            error,
            backoff_ms,
        } => {
            let ev = RetryAttemptSinkEvent {
                request_id: base.request_id.clone(),
                route: ctx.route.clone(),
                attempt: base.attempt,
                error: error.clone(),
                backoff_ms: *backoff_ms,
            };
            let ev = &ev;
            safe_sink_invoke(
                &router.sinks,
                |s| async move { s.on_retry_attempt(ev).await },
            )
            .await;
        }
        // Observer-only stages — no sink counterpart.
        LifecycleEvent::RouteSelect { .. }
        | LifecycleEvent::PreSubmit { .. }
        | LifecycleEvent::StreamStart { .. }
        | LifecycleEvent::Chunk { .. }
        | LifecycleEvent::StreamEnd { .. } => {}
    }
}

/// Format the current wall-clock time as an ISO-8601 UTC timestamp with
/// millisecond precision (`YYYY-MM-DDTHH:MM:SS.mmmZ`), matching JS
/// `new Date().toISOString()` so event timestamps (`startedAt`, observer `at`)
/// stay wire-compatible with the telemetry payload. Hand-rolled (Howard
/// Hinnant's `civil_from_days`) to avoid a `chrono`/`time` dependency.
#[must_use]
pub fn now_iso8601() -> String {
    let (secs, millis) = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| (d.as_secs(), d.subsec_millis()))
        .unwrap_or((0, 0));
    iso8601_from_unix_millis(secs, millis)
}

fn iso8601_from_unix_millis(secs: u64, millis: u32) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (hh, mm, ss) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    // civil_from_days: days since 1970-01-01 -> (year, month, day).
    let z = days + 719_468;
    let era = (if z >= 0 { z } else { z - 146_096 }) / 146_097;
    let doe = z - era * 146_097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}.{millis:03}Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso8601_emits_millisecond_precision() {
        // `.mmmZ` fractional seconds, zero-padded to three digits.
        assert_eq!(
            iso8601_from_unix_millis(1_700_000_000, 789),
            "2023-11-14T22:13:20.789Z"
        );
        assert_eq!(
            iso8601_from_unix_millis(1_700_000_000, 7),
            "2023-11-14T22:13:20.007Z"
        );
    }

    #[test]
    fn now_iso8601_matches_date_shape() {
        let now = now_iso8601();
        // `YYYY-MM-DDTHH:MM:SS.mmmZ` — 24 chars, matching `Date.prototype.toISOString`.
        let bytes = now.as_bytes();
        assert_eq!(bytes.len(), 24);
        assert_eq!(bytes[4], b'-');
        assert_eq!(bytes[7], b'-');
        assert_eq!(bytes[10], b'T');
        assert_eq!(bytes[19], b'.');
        assert_eq!(bytes[23], b'Z');
        // The three fractional-second positions are digits.
        assert!(now[20..23].bytes().all(|b| b.is_ascii_digit()), "{now}");
    }

    #[test]
    fn generate_request_id_has_prefix() {
        let id = generate_request_id();
        assert!(id.starts_with("req_"));
        assert!(id.len() > 4);
    }
}
