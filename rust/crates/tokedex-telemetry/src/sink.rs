//! Imperative shell for the telemetry sink — port of
//! `typescript/packages/telemetry/internal/sink.ts`.
//!
//! Holds the one mutable cell (the buffer) and the IO (transport + clock via
//! [`crate::config::TelemetryConfig`]), and adapts the pure [`crate::reducer`] to
//! the core [`Sink`] interface the router fans out to. There is **no built-in
//! timer**: a batch ships when it reaches `max_batch` (via `should_flush`) or on
//! an explicit [`flush_telemetry`]. A host that wants periodic flushing owns its
//! own interval and calls [`flush_telemetry`], per the TS contract.

use std::sync::{Arc, Mutex, MutexGuard};

use async_trait::async_trait;

use tokedex_core::errors::{BoxError, RouterError, RouterErrorData};
use tokedex_core::sinks::{
    ErrorEvent, RequestStartEvent, ResponseEvent, RetryAttemptSinkEvent, Sink,
};

use crate::config::{TelemetryConfig, TokedexTelemetryOptions, telemetry_config};
use crate::reducer::{BufferState, drain, enqueue, should_flush};
use crate::schema::{EventBatch, SCHEMA_VERSION, TelemetryEvent, WireError, sdk};

type SharedBuffer = Arc<Mutex<BufferState>>;

/// Acquire the telemetry buffer, tolerating lock poisoning.
///
/// Telemetry is best-effort/fire-and-forget and must never panic into the
/// request path. Matches the observability recorder's active-map lock policy:
/// recover via [`std::sync::PoisonError::into_inner`] so a one-time panic while
/// holding the lock does not permanently brick every later flush/record.
fn lock_buffer(buffer: &SharedBuffer) -> MutexGuard<'_, BufferState> {
    buffer
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// An opt-in telemetry handle. Wire it via
/// `create_router(... sinks: vec![telemetry.sink()] ...)`.
///
/// It buffers the privacy-bounded lifecycle events the router emits, ships them
/// in batches (on reaching `max_batch`, or on [`flush_telemetry`]), and POSTs
/// each batch to the configured endpoint, with the collector token if one is set. Delivery is
/// fire-and-forget: a failed POST is dropped and never surfaces to the caller,
/// matching the core sink contract.
pub struct Telemetry {
    /// The resolved, declarative config.
    pub config: TelemetryConfig,
    buffer: SharedBuffer,
}

/// Build an opt-in telemetry handle. Port of TS `aaTelemetry`.
///
/// # Errors
///
/// [`RouterError::Configuration`] when `endpoint` is missing or blank; nothing
/// is sent.
pub fn tokedex_telemetry(options: TokedexTelemetryOptions) -> Result<Telemetry, RouterError> {
    Ok(Telemetry {
        config: telemetry_config(options)?,
        buffer: Arc::new(Mutex::new(BufferState::default())),
    })
}

impl Telemetry {
    /// The sink object to register with the router (`Arc<dyn Sink>`). Shares this
    /// handle's buffer + config, so [`flush_telemetry`] drains what the sink
    /// recorded.
    #[must_use]
    pub fn sink(&self) -> Arc<dyn Sink> {
        Arc::new(TelemetrySink {
            config: self.config.clone(),
            buffer: Arc::clone(&self.buffer),
        })
    }

    /// The number of events currently buffered (test/introspection helper).
    #[must_use]
    pub fn buffered_len(&self) -> usize {
        lock_buffer(&self.buffer).events.len()
    }
}

/// Ship whatever is buffered now. Free-function control surface, matching
/// `chat` / `structured`. Safe to call any time; a no-op when the buffer is
/// empty. Fire-and-forget — never surfaces a transport failure. Port of TS
/// `flushTelemetry`.
pub async fn flush_telemetry(telemetry: &Telemetry) {
    flush_buffer(&telemetry.config, &telemetry.buffer).await;
}

struct TelemetrySink {
    config: TelemetryConfig,
    buffer: SharedBuffer,
}

impl TelemetrySink {
    async fn record(&self, event: TelemetryEvent) {
        // Mutate + read the flush decision under the lock, then release it before
        // any await (never hold a std Mutex across `.await`).
        let do_flush = {
            let mut buf = lock_buffer(&self.buffer);
            let current = std::mem::take(&mut *buf);
            *buf = enqueue(&self.config, current, event);
            should_flush(&self.config, &buf)
        };
        if do_flush {
            flush_buffer(&self.config, &self.buffer).await;
        }
    }
}

#[async_trait]
impl Sink for TelemetrySink {
    async fn on_request_start(&self, event: &RequestStartEvent) -> Result<(), BoxError> {
        self.record(to_request_start(event)).await;
        Ok(())
    }
    async fn on_response(&self, event: &ResponseEvent) -> Result<(), BoxError> {
        self.record(to_response(event)).await;
        Ok(())
    }
    async fn on_error(&self, event: &ErrorEvent) -> Result<(), BoxError> {
        self.record(to_error(event)).await;
        Ok(())
    }
    async fn on_retry_attempt(&self, event: &RetryAttemptSinkEvent) -> Result<(), BoxError> {
        self.record(to_retry_attempt(event)).await;
        Ok(())
    }
}

async fn flush_buffer(config: &TelemetryConfig, buffer: &SharedBuffer) {
    // Swap the buffer out before awaiting so events enqueued during the POST land
    // in the next batch rather than being lost or double-sent.
    let batch = {
        let mut buf = lock_buffer(buffer);
        let (batch, next) = drain(std::mem::take(&mut *buf));
        *buf = next;
        batch
    };
    if batch.is_empty() {
        return;
    }
    let envelope = EventBatch {
        sdk: sdk(),
        schema_version: SCHEMA_VERSION,
        sent_at: (config.now)(),
        events: batch,
    };
    let body = match serde_json::to_string(&envelope) {
        Ok(body) => body,
        Err(e) => {
            // Do not silent-drop: serialization failure is an internal bug
            // (schema should always encode). Log and skip the POST — still
            // fire-and-forget from the caller's perspective.
            tracing::warn!(
                target: "tokedex",
                "[tokedex] telemetry envelope serialization failed — dropped: {e}"
            );
            return;
        }
    };
    // Fire-and-forget: telemetry must never affect the caller. Drop on failure.
    if let Err(e) = config
        .transport
        .send(&config.endpoint, config.collector_token.as_deref(), body)
        .await
    {
        tracing::debug!(target: "tokedex", "[tokedex] telemetry POST failed — dropped: {e}");
    }
}

// ── Core Sink event → wire TelemetryEvent mappers (pure) ────────────────────

fn to_request_start(event: &RequestStartEvent) -> TelemetryEvent {
    TelemetryEvent::RequestStart {
        request_id: event.request_id.clone(),
        provider: event.provider.clone(),
        model: event.model.clone(),
        started_at: event.started_at.clone(),
        route_tags: event.route_tags.clone(),
        request_summary: event.request_summary.clone(),
    }
}

fn to_response(event: &ResponseEvent) -> TelemetryEvent {
    TelemetryEvent::Response {
        request_id: event.request_id.clone(),
        provider: event.provider.clone(),
        model: event.model.clone(),
        duration_ms: event.duration_ms,
        finish_reason: event.finish_reason.clone(),
        usage: event.usage,
    }
}

fn to_error(event: &ErrorEvent) -> TelemetryEvent {
    TelemetryEvent::Error {
        request_id: event.request_id.clone(),
        provider: event.provider.clone(),
        model: event.model.clone(),
        error: to_wire_error(&event.data),
    }
}

fn to_retry_attempt(event: &RetryAttemptSinkEvent) -> TelemetryEvent {
    TelemetryEvent::RetryAttempt {
        request_id: event.request_id.clone(),
        provider: event.route.provider.name().to_string(),
        model: event.route.model.clone(),
        attempt: event.attempt,
        backoff_ms: event.backoff_ms,
        error: to_wire_error(&event.error),
    }
}

/// Project a [`RouterErrorData`] into the metadata-only [`WireError`] — kind +
/// subkind + status/retry only, never the message. Port of TS `toWireError`.
fn to_wire_error(data: &RouterErrorData) -> WireError {
    match data {
        RouterErrorData::Provider {
            subkind,
            status_code,
            retry_after_ms,
            ..
        } => WireError {
            kind: "Provider".into(),
            subkind: subkind_string(subkind),
            status_code: *status_code,
            retry_after_ms: *retry_after_ms,
        },
        RouterErrorData::Network { subkind, .. } => WireError {
            kind: "Network".into(),
            subkind: subkind_string(subkind),
            status_code: None,
            retry_after_ms: None,
        },
        RouterErrorData::Configuration { subkind, .. } => WireError {
            kind: "Configuration".into(),
            subkind: subkind_string(subkind),
            status_code: None,
            retry_after_ms: None,
        },
        RouterErrorData::AllRoutesFailed { .. } => WireError {
            kind: "AllRoutesFailed".into(),
            subkind: None,
            status_code: None,
            retry_after_ms: None,
        },
        RouterErrorData::ToolExecution { subkind, .. } => WireError {
            kind: "ToolExecution".into(),
            subkind: subkind_string(subkind),
            status_code: None,
            retry_after_ms: None,
        },
        RouterErrorData::FidelityError { .. } => WireError {
            kind: "FidelityError".into(),
            subkind: Some("UnsupportedRequest".into()),
            status_code: None,
            retry_after_ms: None,
        },
        RouterErrorData::DocumentInput { .. } => WireError {
            kind: "DocumentInput".into(),
            subkind: Some("InvalidDocument".into()),
            status_code: None,
            retry_after_ms: None,
        },
        RouterErrorData::StructuredOutput { subkind, .. } => WireError {
            kind: "StructuredOutput".into(),
            subkind: subkind_string(subkind),
            status_code: None,
            retry_after_ms: None,
        },
    }
}

/// Serialize a subkind enum to its wire string (the PascalCase the core subkinds
/// already serialize to).
fn subkind_string<T: serde::Serialize>(subkind: &T) -> Option<String> {
    match serde_json::to_value(subkind) {
        Ok(serde_json::Value::String(s)) => Some(s),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use tokedex_core::errors::{ProviderErrorSubkind, RouterError};
    use tokedex_core::finish_reason::FinishReason;
    use tokedex_core::sinks::{RequestSummary, summarize_request};
    use tokedex_core::tools::ToolDef;
    use tokedex_core::types::{ChatRequest, Message, MessageContent, ToolCall, Usage};

    // ── recording transport (the offline HTTP seam) ─────────────────────────

    #[derive(Clone, Default)]
    struct Recorder {
        calls: Arc<Mutex<Vec<RecordedCall>>>,
    }
    #[derive(Clone)]
    struct RecordedCall {
        endpoint: String,
        collector_token: Option<String>,
        body: String,
    }
    #[async_trait]
    impl crate::config::TelemetryTransport for Recorder {
        async fn send(
            &self,
            endpoint: &str,
            collector_token: Option<&str>,
            body: String,
        ) -> Result<(), BoxError> {
            self.calls.lock().unwrap().push(RecordedCall {
                endpoint: endpoint.to_string(),
                collector_token: collector_token.map(String::from),
                body,
            });
            Ok(())
        }
    }
    impl Recorder {
        fn calls(&self) -> Vec<RecordedCall> {
            self.calls.lock().unwrap().clone()
        }
    }

    /// A transport that always fails (to prove fire-and-forget never surfaces).
    struct FailingTransport;
    #[async_trait]
    impl crate::config::TelemetryTransport for FailingTransport {
        async fn send(&self, _e: &str, _t: Option<&str>, _b: String) -> Result<(), BoxError> {
            Err("network down".into())
        }
    }

    const FIXED_NOW: &str = "2026-01-02T03:04:05.000Z";

    fn telemetry_with(
        recorder: Recorder,
        opts_fn: impl FnOnce(TokedexTelemetryOptions) -> TokedexTelemetryOptions,
    ) -> Telemetry {
        let base = TokedexTelemetryOptions::new()
            .collector_token("synthetic-collector-token")
            .endpoint("http://x/ingest")
            .transport(Arc::new(recorder))
            .now(Arc::new(|| FIXED_NOW.to_string()));
        tokedex_telemetry(opts_fn(base)).unwrap()
    }

    fn req_start() -> RequestStartEvent {
        RequestStartEvent {
            request_id: "req_1".into(),
            provider: "openai".into(),
            model: "gpt-4o-mini".into(),
            started_at: "2026-01-01T00:00:00.000Z".into(),
            route_tags: Some(vec!["prod".into()]),
            request_summary: RequestSummary {
                message_count: 2,
                has_tools: false,
                has_images: false,
                has_reasoning: false,
                tool_count: None,
            },
        }
    }

    fn response() -> ResponseEvent {
        ResponseEvent {
            request_id: "req_1".into(),
            provider: "openai".into(),
            model: "gpt-4o-mini".into(),
            duration_ms: 100,
            usage: Some(
                Usage {
                    input_tokens: 10,
                    output_tokens: 5,
                    total_tokens: 15,
                    reasoning_output_tokens: None,
                    cached_input_tokens: None,
                    cache_creation_input_tokens: None,
                    image_input_tokens: None,
                    audio_input_tokens: None,
                }
                .into(),
            ),
            finish_reason: FinishReason::Stop.as_str().into(),
        }
    }

    // ── driver tests (port of sink.test.ts) ─────────────────────────────────

    #[tokio::test]
    async fn flush_posts_batch_with_auth_fixed_sent_at_and_envelope() {
        let recorder = Recorder::default();
        let t = telemetry_with(recorder.clone(), |o| o);
        let sink = t.sink();
        sink.on_request_start(&req_start()).await.unwrap();
        sink.on_response(&response()).await.unwrap();
        flush_telemetry(&t).await;

        let calls = recorder.calls();
        assert_eq!(calls.len(), 1);
        let call = &calls[0];
        assert_eq!(call.endpoint, "http://x/ingest");
        assert_eq!(
            call.collector_token.as_deref(),
            Some("synthetic-collector-token")
        );

        let batch: Value = serde_json::from_str(&call.body).unwrap();
        assert_eq!(batch["schemaVersion"], json!(1));
        assert_eq!(batch["sdk"]["name"], json!("@tokedex/telemetry"));
        assert_eq!(batch["sentAt"], json!(FIXED_NOW));
        let events = batch["events"].as_array().unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["type"], json!("request_start"));
        assert_eq!(events[0]["requestSummary"]["messageCount"], json!(2));
        assert_eq!(events[0]["routeTags"], json!(["prod"]));
        assert_eq!(events[1]["type"], json!("response"));
        assert_eq!(events[1]["usage"]["totalTokens"], json!(15));
        assert_eq!(events[1]["finishReason"], json!("stop"));
    }

    #[tokio::test]
    async fn response_metadata_preserves_unreported_and_wide_usage() {
        use tokedex_core::sinks::ResponseUsage;

        for usage in [
            None,
            Some(ResponseUsage {
                input_tokens: 4_294_967_312,
                output_tokens: 2,
                total_tokens: 4_294_967_314,
                cached_input_tokens: Some(4_294_967_300),
                reasoning_output_tokens: None,
                cache_creation_input_tokens: None,
                image_input_tokens: None,
                audio_input_tokens: None,
            }),
        ] {
            let recorder = Recorder::default();
            let telemetry = telemetry_with(recorder.clone(), |options| options);
            let mut event = response();
            event.usage = usage;
            event.finish_reason = "vendor.finished".into();
            telemetry.sink().on_response(&event).await.unwrap();
            flush_telemetry(&telemetry).await;

            let calls = recorder.calls();
            let batch: Value = serde_json::from_str(&calls[0].body).unwrap();
            crate::schema::validate_event_batch(&batch).unwrap();
            let event = &batch["events"][0];
            assert_eq!(event["finishReason"], "vendor.finished");
            if let Some(usage) = usage {
                assert_eq!(event["usage"]["inputTokens"], usage.input_tokens);
                assert_eq!(event["usage"]["cachedInputTokens"], 4_294_967_300_u64);
            } else {
                assert!(event.get("usage").is_none());
            }
        }
    }

    #[tokio::test]
    async fn nothing_flushes_below_max_batch_until_explicit_flush() {
        let recorder = Recorder::default();
        let t = telemetry_with(recorder.clone(), |o| o);
        t.sink().on_request_start(&req_start()).await.unwrap();
        assert_eq!(recorder.calls().len(), 0, "below max_batch, no timer");
        flush_telemetry(&t).await;
        assert_eq!(recorder.calls().len(), 1);
    }

    #[tokio::test]
    async fn flush_empty_buffer_is_noop() {
        let recorder = Recorder::default();
        let t = telemetry_with(recorder.clone(), |o| o);
        flush_telemetry(&t).await;
        assert_eq!(recorder.calls().len(), 0);
    }

    #[tokio::test]
    async fn failing_transport_never_surfaces() {
        let t = tokedex_telemetry(
            TokedexTelemetryOptions::new()
                .endpoint("http://x")
                .transport(Arc::new(FailingTransport)),
        )
        .unwrap();
        t.sink().on_request_start(&req_start()).await.unwrap();
        // Must not panic / propagate; buffer is drained regardless.
        flush_telemetry(&t).await;
        assert_eq!(t.buffered_len(), 0);
    }

    #[tokio::test]
    async fn on_error_forwards_metadata_only_no_message() {
        let recorder = Recorder::default();
        let t = telemetry_with(recorder.clone(), |o| o);
        let data = RouterError::Provider {
            admitted_fidelity: None,
            credential_fault: false,
            signed_state_rejected: false,
            client_safe_detail: None,
            upstream: None,

            invalid_response: false,
            subkind: ProviderErrorSubkind::RateLimit,
            provider: "openai".into(),
            model: "gpt-4o-mini".into(),
            status_code: Some(429),
            message: "rate limited: do-not-leak".into(),
            provider_code: None,
            provider_type: None,
            retry_after_ms: Some(5000),
            request_id: None,
            raw: None,
        }
        .to_data();
        t.sink()
            .on_error(&ErrorEvent {
                request_id: "req_2".into(),
                provider: "openai".into(),
                model: "gpt-4o-mini".into(),
                data,
                usage: response().usage,
            })
            .await
            .unwrap();
        flush_telemetry(&t).await;

        let call = &recorder.calls()[0];
        let batch: Value = serde_json::from_str(&call.body).unwrap();
        let ev = &batch["events"][0];
        assert_eq!(ev["type"], json!("error"));
        assert_eq!(ev["error"]["kind"], json!("Provider"));
        assert_eq!(ev["error"]["subkind"], json!("RateLimit"));
        assert_eq!(ev["error"]["statusCode"], json!(429));
        assert_eq!(ev["error"]["retryAfterMs"], json!(5000));
        assert!(ev["error"].get("message").is_none());
        assert!(ev.get("usage").is_none());
        assert!(
            !call.body.contains("do-not-leak"),
            "free-text message must not be forwarded"
        );
    }

    // ── e2e (port of telemetry.e2e.test.ts) ─────────────────────────────────

    #[tokio::test]
    async fn e2e_lifecycle_events_become_one_post() {
        let recorder = Recorder::default();
        let t = tokedex_telemetry(
            TokedexTelemetryOptions::new()
                .collector_token("synthetic-collector-token")
                .endpoint("http://local/api/v1/events")
                .transport(Arc::new(recorder.clone())),
        )
        .unwrap();
        // The events createRouter would emit for `chat(router, "hello")` with a
        // route tagged ["prod"], model "demo-model".
        let sink = t.sink();
        sink.on_request_start(&RequestStartEvent {
            request_id: "resp_e2e".into(),
            provider: "stub".into(),
            model: "demo-model".into(),
            started_at: "2026-01-01T00:00:00.000Z".into(),
            route_tags: Some(vec!["prod".into()]),
            request_summary: RequestSummary {
                message_count: 1,
                has_tools: false,
                has_images: false,
                has_reasoning: false,
                tool_count: None,
            },
        })
        .await
        .unwrap();
        sink.on_response(&ResponseEvent {
            request_id: "resp_e2e".into(),
            provider: "stub".into(),
            model: "demo-model".into(),
            duration_ms: 3,
            usage: Some(
                Usage {
                    input_tokens: 5,
                    output_tokens: 2,
                    total_tokens: 7,
                    reasoning_output_tokens: None,
                    cached_input_tokens: None,
                    cache_creation_input_tokens: None,
                    image_input_tokens: None,
                    audio_input_tokens: None,
                }
                .into(),
            ),
            finish_reason: FinishReason::Stop.as_str().into(),
        })
        .await
        .unwrap();
        flush_telemetry(&t).await;

        let calls = recorder.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].endpoint, "http://local/api/v1/events");
        assert_eq!(
            calls[0].collector_token.as_deref(),
            Some("synthetic-collector-token")
        );
        let batch: Value = serde_json::from_str(&calls[0].body).unwrap();
        assert_eq!(batch["schemaVersion"], json!(1));
        let events = batch["events"].as_array().unwrap();
        let start = events
            .iter()
            .find(|e| e["type"] == "request_start")
            .unwrap();
        assert_eq!(start["model"], json!("demo-model"));
        assert_eq!(start["routeTags"], json!(["prod"]));
        let resp = events.iter().find(|e| e["type"] == "response").unwrap();
        assert_eq!(resp["usage"]["totalTokens"], json!(7));
        assert_eq!(resp["finishReason"], json!("stop"));
    }

    // The metadata-only guarantee: drive a content-rich request through the same
    // path the router uses (summarize_request → RequestStartEvent) plus a response
    // event, and assert NONE of the leak-prone strings appear in the POST body.
    #[tokio::test]
    async fn e2e_no_content_leaks_into_the_batch() {
        const PROMPT: &str = "PROMPT_must_not_leak_alpha";
        const COMPLETION: &str = "COMPLETION_must_not_leak_bravo";
        const TOOL_NAME: &str = "tool_name_must_not_leak_charlie";
        const TOOL_DESC: &str = "TOOL_DESCRIPTION_must_not_leak_delta";
        const PRIOR_ARGS: &str = "PRIOR_TOOL_ARGS_must_not_leak_echo";
        const TOOL_RESULT: &str = "TOOL_RESULT_must_not_leak_foxtrot";
        const RESPONSE_ARGS: &str = "RESPONSE_TOOL_ARGS_must_not_leak_golf";
        let sentinels = [
            PROMPT,
            COMPLETION,
            TOOL_NAME,
            TOOL_DESC,
            PRIOR_ARGS,
            TOOL_RESULT,
            RESPONSE_ARGS,
        ];

        // A tool whose name/description carry sentinels (constructed via the
        // data-only ToolDef Deserialize — no schemars needed in this crate).
        let secret_tool: ToolDef = serde_json::from_value(json!({
            "name": TOOL_NAME,
            "description": TOOL_DESC,
            "parameters": { "type": "object", "properties": { "query": { "type": "string" } }, "required": ["query"], "additionalProperties": false },
            "strictCompatible": true
        }))
        .unwrap();

        // A multi-turn request packing content into every leak-prone channel.
        let request = ChatRequest::builder()
            .model("demo-model")
            .tools(vec![secret_tool])
            .messages(vec![
                Message::User {
                    content: MessageContent::Text(PROMPT.into()),
                },
                Message::Assistant {
                    refusal: None,
                    content: MessageContent::Text(String::new()),
                    tool_calls: Some(vec![ToolCall {
                        id: "call_0".into(),
                        name: TOOL_NAME.into(),
                        arguments: json!({ "query": PRIOR_ARGS }),
                        signature: None,
                    }]),
                    reasoning: None,
                    reasoning_signature: None,
                    replay: None,
                },
                Message::Tool {
                    prompt_cache_breakpoint: None,
                    tool_call_id: "call_0".into(),
                    content: TOOL_RESULT.into(),
                },
                Message::User {
                    content: MessageContent::Text("and now?".into()),
                },
            ])
            .build();

        let recorder = Recorder::default();
        let t = tokedex_telemetry(
            TokedexTelemetryOptions::new()
                .collector_token("synthetic-collector-token")
                .endpoint("http://local/api/v1/events")
                .transport(Arc::new(recorder.clone())),
        )
        .unwrap();
        let sink = t.sink();
        // The router derives RequestStartEvent via summarize_request (metadata only).
        sink.on_request_start(&RequestStartEvent {
            request_id: "resp_tools".into(),
            provider: "stub".into(),
            model: "demo-model".into(),
            started_at: "2026-01-01T00:00:00.000Z".into(),
            route_tags: None,
            request_summary: summarize_request(&request),
        })
        .await
        .unwrap();
        // The completion text + response tool-args never reach a sink event.
        let _ = (COMPLETION, RESPONSE_ARGS);
        sink.on_response(&ResponseEvent {
            request_id: "resp_tools".into(),
            provider: "stub".into(),
            model: "demo-model".into(),
            duration_ms: 4,
            usage: Some(
                Usage {
                    input_tokens: 9,
                    output_tokens: 4,
                    total_tokens: 13,
                    reasoning_output_tokens: None,
                    cached_input_tokens: None,
                    cache_creation_input_tokens: None,
                    image_input_tokens: None,
                    audio_input_tokens: None,
                }
                .into(),
            ),
            finish_reason: FinishReason::ToolCalls.as_str().into(),
        })
        .await
        .unwrap();
        flush_telemetry(&t).await;

        let call = &recorder.calls()[0];
        let batch: Value = serde_json::from_str(&call.body).unwrap();
        // Sanity: the batch really carried the lifecycle metadata.
        let events = batch["events"].as_array().unwrap();
        let start = events
            .iter()
            .find(|e| e["type"] == "request_start")
            .unwrap();
        assert_eq!(start["requestSummary"]["hasTools"], json!(true));
        assert_eq!(start["requestSummary"]["toolCount"], json!(1));
        assert_eq!(start["requestSummary"]["messageCount"], json!(4));
        let resp = events.iter().find(|e| e["type"] == "response").unwrap();
        assert_eq!(resp["finishReason"], json!("tool_calls"));

        // The actual guarantee: not one sentinel may appear in the POST body.
        for secret in sentinels {
            assert!(
                !call.body.contains(secret),
                "metadata-only guarantee broken: \"{secret}\" leaked into the batch body"
            );
        }
    }
}
