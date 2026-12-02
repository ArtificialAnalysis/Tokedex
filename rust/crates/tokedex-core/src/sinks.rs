//! Privacy-bounded sinks.
//!
//! Port of `core/src/internal/sinks.ts`. Sinks are fire-and-forget observability
//! callbacks that see **metadata about the shape of a request, never its
//! content** — no prompts, tool arguments, or response text. They are the
//! cross-boundary-safe counterpart to in-process [`crate::observers::Observer`]s.
//! Sink errors are caught and logged via [`safe_sink_invoke`]; they never
//! propagate into the user's request.

use std::future::Future;
use std::sync::Arc;

use async_trait::async_trait;
use serde::Serialize;

use crate::errors::{BoxError, RouterErrorData};
use crate::router::Route;
use crate::types::{ChatRequest, ContentPart, Message, MessageContent, Usage};

/// Privacy invariant: a sink sees only this summary of a request, never its
/// content. Mirrors the TS `RequestSummary`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestSummary {
    /// Number of messages.
    pub message_count: usize,
    /// Whether any tools are present.
    pub has_tools: bool,
    /// Whether any message carries an image part.
    pub has_images: bool,
    /// Whether reasoning config is present.
    pub has_reasoning: bool,
    /// Number of tools, when > 0.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_count: Option<usize>,
}

/// Build a [`RequestSummary`] from a request — the port of `summarizeRequest`.
#[must_use]
pub fn summarize_request(req: &ChatRequest) -> RequestSummary {
    let tool_count = req.tools.as_ref().map_or(0, Vec::len);
    RequestSummary {
        message_count: req.messages.len(),
        has_tools: tool_count > 0,
        has_images: any_message_has_image(&req.messages),
        has_reasoning: req.reasoning.is_some(),
        tool_count: (tool_count > 0).then_some(tool_count),
    }
}

fn any_message_has_image(messages: &[Message]) -> bool {
    messages.iter().any(|m| {
        let content = match m {
            Message::User { content } | Message::Assistant { content, .. } => content,
            Message::System { .. } | Message::Tool { .. } => return false,
        };
        match content {
            MessageContent::Text(_) => false,
            MessageContent::Parts(parts) => {
                parts.iter().any(|p| matches!(p, ContentPart::Image { .. }))
            }
        }
    })
}

/// `on_request_start` payload.
#[derive(Clone, Debug)]
pub struct RequestStartEvent {
    /// Stable per-call request id.
    pub request_id: String,
    /// Provider name.
    pub provider: String,
    /// Model id.
    pub model: String,
    /// ISO-8601 start timestamp.
    pub started_at: String,
    /// Route-level tags, if set.
    pub route_tags: Option<Vec<String>>,
    /// The privacy-bounded request summary.
    pub request_summary: RequestSummary,
}

/// Reported token counts at the sink boundary, preserving native counter width.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_creation_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_input_tokens: Option<u64>,
}

impl From<Usage> for ResponseUsage {
    fn from(usage: Usage) -> Self {
        Self {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            total_tokens: usage.total_tokens,
            reasoning_output_tokens: usage.reasoning_output_tokens,
            cached_input_tokens: usage.cached_input_tokens,
            cache_creation_input_tokens: usage.cache_creation_input_tokens,
            image_input_tokens: usage.image_input_tokens,
            audio_input_tokens: usage.audio_input_tokens,
        }
    }
}

/// `on_response` payload.
#[derive(Clone, Debug)]
pub struct ResponseEvent {
    /// Stable per-call request id.
    pub request_id: String,
    /// Provider name.
    pub provider: String,
    /// Model id.
    pub model: String,
    /// Wall-clock duration, in milliseconds.
    pub duration_ms: u64,
    /// Absent when the provider did not report usage, rather than a zero estimate.
    pub usage: Option<ResponseUsage>,
    /// Reported terminal semantics, including explicitly unknown values.
    pub finish_reason: String,
}

/// `on_error` payload.
#[derive(Clone, Debug)]
pub struct ErrorEvent {
    /// Stable per-call request id.
    pub request_id: String,
    /// Provider name.
    pub provider: String,
    /// Model id.
    pub model: String,
    /// The error (serializable projection).
    pub data: RouterErrorData,
    /// Usage already reported by a response that subsequently failed.
    pub usage: Option<ResponseUsage>,
}

/// `on_retry_attempt` payload.
#[derive(Clone, Debug)]
pub struct RetryAttemptSinkEvent {
    /// Stable per-call request id.
    pub request_id: String,
    /// The route being retried.
    pub route: Route,
    /// The attempt index that just failed.
    pub attempt: u32,
    /// The error that triggered the retry.
    pub error: RouterErrorData,
    /// The backoff before the next attempt, in milliseconds.
    pub backoff_ms: u64,
}

/// `on_stream_start` payload.
#[derive(Clone, Debug)]
pub struct StreamStartEvent {
    /// Stable per-call request id.
    pub request_id: String,
    /// Provider name.
    pub provider: String,
    /// Model id.
    pub model: String,
    /// ISO-8601 start timestamp.
    pub started_at: String,
}

/// `on_stream_chunk` payload — per-delta metadata only (char counts, not text).
#[derive(Clone, Debug)]
pub struct StreamChunkEvent {
    /// Stable per-call request id.
    pub request_id: String,
    /// Provider name.
    pub provider: String,
    /// Model id.
    pub model: String,
    /// Zero-based chunk index.
    pub chunk_index: usize,
    /// Elapsed time since stream start, in milliseconds.
    pub elapsed_ms: u64,
    /// Characters of text delta in this chunk.
    pub text_delta_chars: usize,
    /// Characters of reasoning delta in this chunk.
    pub reasoning_delta_chars: usize,
    /// Characters of tool-argument delta in this chunk.
    pub tool_argument_delta_chars: usize,
    /// Whether this chunk carried a finish reason.
    pub has_finish_reason: bool,
    /// Whether this chunk carried usage.
    pub has_usage: bool,
}

/// `on_stream_end` payload — aggregate metadata only.
#[derive(Clone, Debug)]
pub struct StreamEndEvent {
    /// Stable per-call request id.
    pub request_id: String,
    /// Provider name.
    pub provider: String,
    /// Model id.
    pub model: String,
    /// Total stream duration, in milliseconds.
    pub duration_ms: u64,
    /// Number of chunks.
    pub chunk_count: usize,
    /// Total text characters.
    pub text_chars: usize,
    /// Total reasoning characters.
    pub reasoning_chars: usize,
    /// Total tool-argument characters.
    pub tool_argument_chars: usize,
    /// Time to first chunk, in milliseconds.
    pub time_to_first_chunk_ms: Option<u64>,
    /// Time to first text token, in milliseconds.
    pub time_to_first_token_ms: Option<u64>,
    /// Terminal error, if the stream failed.
    pub error: Option<RouterErrorData>,
}

/// A privacy-bounded observability sink. Every method defaults to no-op; impls
/// override only the events they care about. Methods are fallible
/// (`Result<(), BoxError>`) — the TS analog is a callback that may throw — and
/// errors are swallowed by [`safe_sink_invoke`].
#[async_trait]
pub trait Sink: Send + Sync {
    /// A request started.
    async fn on_request_start(&self, _event: &RequestStartEvent) -> Result<(), BoxError> {
        Ok(())
    }
    /// A response completed.
    async fn on_response(&self, _event: &ResponseEvent) -> Result<(), BoxError> {
        Ok(())
    }
    /// An attempt errored.
    async fn on_error(&self, _event: &ErrorEvent) -> Result<(), BoxError> {
        Ok(())
    }
    /// A retry was scheduled.
    async fn on_retry_attempt(&self, _event: &RetryAttemptSinkEvent) -> Result<(), BoxError> {
        Ok(())
    }
    /// A stream started.
    async fn on_stream_start(&self, _event: &StreamStartEvent) -> Result<(), BoxError> {
        Ok(())
    }
    /// A stream chunk was emitted.
    async fn on_stream_chunk(&self, _event: &StreamChunkEvent) -> Result<(), BoxError> {
        Ok(())
    }
    /// A stream ended.
    async fn on_stream_end(&self, _event: &StreamEndEvent) -> Result<(), BoxError> {
        Ok(())
    }
}

/// Invoke a per-sink async action across all sinks fire-and-forget, swallowing
/// (and logging) any error so it never reaches the user. Port of `safeSinkInvoke`.
pub async fn safe_sink_invoke<F, Fut>(sinks: &[Arc<dyn Sink>], invoke: F)
where
    F: Fn(Arc<dyn Sink>) -> Fut,
    Fut: Future<Output = Result<(), BoxError>>,
{
    // The per-sink future borrows the sink (`&self`), so the closure owns a
    // cloned `Arc` and threads it into an `async move` block — see the call
    // convention in the tests: `|s| async move { s.on_response(&event).await }`.
    let futures = sinks.iter().cloned().map(|sink| {
        let fut = invoke(sink);
        async move {
            if let Err(e) = fut.await {
                tracing::warn!(target: "tokedex", "[tokedex] sink threw — suppressed: {e}");
            }
        }
    });
    futures::future::join_all(futures).await;
}

/// Default sink: structured JSON, one line per event. Consumes the
/// `request_summary` metadata, never the raw request — privacy is enforced at
/// the event type, not here. Port of `LoggingSink`.
#[derive(Clone)]
pub struct LoggingSink {
    logger: Arc<dyn Fn(String) + Send + Sync>,
}

impl Default for LoggingSink {
    fn default() -> Self {
        Self::new()
    }
}

impl std::fmt::Debug for LoggingSink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoggingSink").finish_non_exhaustive()
    }
}

impl LoggingSink {
    /// A logging sink that emits each JSON line via `tracing::info!`.
    #[must_use]
    pub fn new() -> Self {
        Self {
            logger: Arc::new(|line: String| tracing::info!(target: "tokedex", "{line}")),
        }
    }

    /// A logging sink with a custom line consumer (used in tests).
    #[must_use]
    pub fn with_logger(logger: Arc<dyn Fn(String) + Send + Sync>) -> Self {
        Self { logger }
    }

    fn log(&self, value: &serde_json::Value) {
        (self.logger)(value.to_string());
    }
}

#[async_trait]
impl Sink for LoggingSink {
    async fn on_request_start(&self, e: &RequestStartEvent) -> Result<(), BoxError> {
        self.log(&serde_json::json!({
            "event": "request_start",
            "requestId": e.request_id,
            "provider": e.provider,
            "model": e.model,
            "startedAt": e.started_at,
            "routeTags": e.route_tags,
            "requestSummary": e.request_summary,
        }));
        Ok(())
    }
    async fn on_response(&self, e: &ResponseEvent) -> Result<(), BoxError> {
        let mut value = serde_json::json!({
            "event": "response",
            "requestId": e.request_id,
            "provider": e.provider,
            "model": e.model,
            "durationMs": e.duration_ms,
            "finishReason": e.finish_reason,
        });
        if let Some(usage) = e.usage {
            value["usage"] = serde_json::to_value(usage).expect("response usage");
        }
        self.log(&value);
        Ok(())
    }
    async fn on_error(&self, e: &ErrorEvent) -> Result<(), BoxError> {
        self.log(&serde_json::json!({
            "event": "error",
            "requestId": e.request_id,
            "provider": e.provider,
            "model": e.model,
            "error": e.data,
        }));
        Ok(())
    }
    async fn on_retry_attempt(&self, e: &RetryAttemptSinkEvent) -> Result<(), BoxError> {
        self.log(&serde_json::json!({
            "event": "retry_attempt",
            "requestId": e.request_id,
            "attempt": e.attempt,
            "backoffMs": e.backoff_ms,
            "error": e.error,
        }));
        Ok(())
    }
    async fn on_stream_start(&self, e: &StreamStartEvent) -> Result<(), BoxError> {
        self.log(&serde_json::json!({
            "event": "stream_start",
            "requestId": e.request_id,
            "provider": e.provider,
            "model": e.model,
            "startedAt": e.started_at,
        }));
        Ok(())
    }
    async fn on_stream_chunk(&self, e: &StreamChunkEvent) -> Result<(), BoxError> {
        self.log(&serde_json::json!({
            "event": "stream_chunk",
            "requestId": e.request_id,
            "provider": e.provider,
            "model": e.model,
            "chunkIndex": e.chunk_index,
            "elapsedMs": e.elapsed_ms,
            "textDeltaChars": e.text_delta_chars,
            "reasoningDeltaChars": e.reasoning_delta_chars,
            "toolArgumentDeltaChars": e.tool_argument_delta_chars,
            "hasFinishReason": e.has_finish_reason,
            "hasUsage": e.has_usage,
        }));
        Ok(())
    }
    async fn on_stream_end(&self, e: &StreamEndEvent) -> Result<(), BoxError> {
        self.log(&serde_json::json!({
            "event": "stream_end",
            "requestId": e.request_id,
            "provider": e.provider,
            "model": e.model,
            "durationMs": e.duration_ms,
            "chunkCount": e.chunk_count,
            "textChars": e.text_chars,
            "reasoningChars": e.reasoning_chars,
            "toolArgumentChars": e.tool_argument_chars,
            "timeToFirstChunkMs": e.time_to_first_chunk_ms,
            "timeToFirstTokenMs": e.time_to_first_token_ms,
            "error": e.error,
        }));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{BinarySource, ImageDetail};
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU32, Ordering};

    fn user_text(s: &str) -> Message {
        Message::User {
            content: MessageContent::Text(s.into()),
        }
    }

    #[test]
    fn summarize_request_is_metadata_only() {
        let req = ChatRequest::builder()
            .model("m")
            .messages(vec![
                user_text("hi"),
                Message::User {
                    content: MessageContent::Parts(vec![ContentPart::Image {
                        prompt_cache_breakpoint: None,
                        source: BinarySource::Url {
                            url: "https://x/y.png".into(),
                            media_type: None,
                        },
                        detail: Some(ImageDetail::Auto),
                    }]),
                },
            ])
            .build();
        let summary = summarize_request(&req);
        assert_eq!(summary.message_count, 2);
        assert!(!summary.has_tools);
        assert!(summary.has_images);
        assert!(!summary.has_reasoning);
        assert_eq!(summary.tool_count, None);
    }

    // safe_sink_invoke runs every sink fire-and-forget; one erroring does not
    // block the others and the error is swallowed (port of safeSinkInvoke).
    #[tokio::test]
    async fn safe_sink_invoke_runs_all_and_swallows_errors() {
        struct Recorder {
            hits: Arc<AtomicU32>,
            fail: bool,
        }
        #[async_trait]
        impl Sink for Recorder {
            async fn on_request_start(&self, _e: &RequestStartEvent) -> Result<(), BoxError> {
                self.hits.fetch_add(1, Ordering::SeqCst);
                if self.fail {
                    return Err("boom".into());
                }
                Ok(())
            }
        }
        let hits = Arc::new(AtomicU32::new(0));
        let sinks: Vec<Arc<dyn Sink>> = vec![
            Arc::new(Recorder {
                hits: Arc::clone(&hits),
                fail: true,
            }),
            Arc::new(Recorder {
                hits: Arc::clone(&hits),
                fail: false,
            }),
            Arc::new(Recorder {
                hits: Arc::clone(&hits),
                fail: false,
            }),
        ];
        let event = RequestStartEvent {
            request_id: "r".into(),
            provider: "p".into(),
            model: "m".into(),
            started_at: "2026-06-10T00:00:00Z".into(),
            route_tags: None,
            request_summary: RequestSummary {
                message_count: 0,
                has_tools: false,
                has_images: false,
                has_reasoning: false,
                tool_count: None,
            },
        };
        // Must not panic/propagate despite the failing sink.
        let event_ref = &event;
        safe_sink_invoke(
            &sinks,
            |s| async move { s.on_request_start(event_ref).await },
        )
        .await;
        assert_eq!(hits.load(Ordering::SeqCst), 3);
    }

    // LoggingSink emits a metadata-only JSON line; the request summary is
    // present and no prompt content leaks.
    #[tokio::test]
    async fn logging_sink_emits_structured_json() {
        let lines = Arc::new(Mutex::new(Vec::<String>::new()));
        let captured = Arc::clone(&lines);
        let sink = LoggingSink::with_logger(Arc::new(move |line: String| {
            captured.lock().unwrap().push(line);
        }));
        sink.on_response(&ResponseEvent {
            request_id: "req_1".into(),
            provider: "openai".into(),
            model: "gpt-4o".into(),
            duration_ms: 12,
            usage: Some(
                Usage {
                    input_tokens: 4,
                    output_tokens: 1,
                    total_tokens: 5,
                    reasoning_output_tokens: None,
                    cached_input_tokens: None,
                    cache_creation_input_tokens: None,
                    image_input_tokens: None,
                    audio_input_tokens: None,
                }
                .into(),
            ),
            finish_reason: "stop".into(),
        })
        .await
        .unwrap();
        let lines = lines.lock().unwrap();
        assert_eq!(lines.len(), 1);
        let parsed: serde_json::Value = serde_json::from_str(&lines[0]).unwrap();
        assert_eq!(parsed["event"], "response");
        assert_eq!(parsed["finishReason"], "stop");
        assert_eq!(parsed["usage"]["totalTokens"], 5);
    }
}
