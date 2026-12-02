//! `stream_text()` — port of `typescript/packages/stream-utils/stream-text.ts`.
//!
//! String-yielding wrapper around core's `stream()`. Filters the
//! [`ChatDelta`](tokedex_core::types::ChatDelta)
//! stream down to its text payloads and yields them directly, so the common
//! "stream text to stdout / a UI" loop drops to one `while let` with no per-delta
//! property check:
//!
//! ```ignore
//! let mut s = stream_text(&router, "Hello", StreamCallOptions::default());
//! while let Some(chunk) = s.next().await {
//!     print!("{}", chunk?);
//! }
//! ```
//!
//! Non-text deltas (`tool_call_delta`, `reasoning`, `finish_reason`, `usage`) are
//! silently dropped — use [`tokedex_core::stream::stream`] directly when you
//! need them. A terminal `Err` from the underlying stream propagates as a final
//! `Err` item (any text yielded before it is surfaced first).

use futures_util::{Stream, StreamExt};
use tokedex_core::errors::RouterError;
use tokedex_core::router::TokedexRouter;
use tokedex_core::stream::{StreamCallOptions, stream};
use tokedex_core::types::ChatCallInput;

/// Stream a chat call as plain text fragments. `input` is a prompt string or a
/// full `ChatRequest` (model overlaid from the first route). Mirrors the core
/// [`stream`] entrypoint, filtered to text.
pub fn stream_text(
    router: &TokedexRouter,
    input: impl Into<ChatCallInput>,
    opts: StreamCallOptions,
) -> impl Stream<Item = Result<String, RouterError>> + Send {
    stream(router, input, opts).filter_map(|item| async move {
        match item {
            // Yield the text payload when present; drop every other delta kind.
            Ok(delta) => delta.text.map(Ok),
            // Propagate a terminal error as a final item.
            Err(error) => Some(Err(error)),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use std::sync::Arc;
    use tokedex_core::capabilities::{CapabilitySet, ProviderCapability};
    use tokedex_core::errors::{NetworkErrorSubkind, RouterError};
    use tokedex_core::provider::{ChatStream, Provider, RequestContext};
    use tokedex_core::router::{Route, RouterConfig, TokedexRouter, create_router};
    use tokedex_core::types::{
        ChatDelta, ChatRequest, ChatResponse, FinishReason, ToolCallDelta, Usage,
    };

    // ── mock streaming provider (mirrors core::stream's test fixture) ───────

    type Handler = Arc<dyn Fn() -> Vec<Result<ChatDelta, RouterError>> + Send + Sync>;

    struct StreamProvider {
        caps: CapabilitySet,
        handler: Handler,
    }

    #[async_trait]
    impl Provider for StreamProvider {
        fn name(&self) -> &str {
            "fake"
        }
        fn capabilities(&self) -> &CapabilitySet {
            &self.caps
        }
        fn implements_method_capability(&self, cap: ProviderCapability) -> bool {
            self.caps.contains(&cap)
        }
        async fn chat(
            &self,
            _req: ChatRequest,
            _ctx: RequestContext,
        ) -> Result<ChatResponse, RouterError> {
            unreachable!("chat not used in stream tests")
        }
        fn stream(&self, _req: ChatRequest, _ctx: RequestContext) -> ChatStream {
            let items = (self.handler)();
            Box::pin(async_stream_iter(items))
        }
    }

    // A tiny owned-vec stream (avoids an async-stream dep in this crate).
    fn async_stream_iter(
        items: Vec<Result<ChatDelta, RouterError>>,
    ) -> impl Stream<Item = Result<ChatDelta, RouterError>> + Send {
        futures_util::stream::iter(items)
    }

    // `RouterError` isn't `Clone` (boxed source), so the handler builds the items
    // fresh per call rather than cloning a stored vec (mirrors core's fixture).
    fn router_yielding(
        handler: impl Fn() -> Vec<Result<ChatDelta, RouterError>> + Send + Sync + 'static,
    ) -> TokedexRouter {
        let mut caps = CapabilitySet::new();
        caps.insert(ProviderCapability::Streaming);
        let provider: Arc<dyn Provider> = Arc::new(StreamProvider {
            caps,
            handler: Arc::new(handler),
        });
        create_router(RouterConfig {
            routes: vec![Route {
                deployment_id: None,
                provider,
                model: "m1".into(),
                tags: None,
            }],
            ..Default::default()
        })
        .unwrap()
    }

    fn text(s: &str) -> ChatDelta {
        ChatDelta {
            text: Some(s.into()),
            ..Default::default()
        }
    }

    async fn collect(router: &TokedexRouter) -> (Vec<String>, Option<RouterError>) {
        let stream = stream_text(router, "go", StreamCallOptions::default());
        futures_util::pin_mut!(stream);
        let mut chunks = Vec::new();
        let mut err = None;
        while let Some(item) = stream.next().await {
            match item {
                Ok(s) => chunks.push(s),
                Err(e) => {
                    err = Some(e);
                    break;
                }
            }
        }
        (chunks, err)
    }

    #[tokio::test]
    async fn yields_only_text_fragments_dropping_non_text() {
        let router = router_yielding(|| {
            vec![
                Ok(text("Hello")),
                Ok(ChatDelta {
                    reasoning: Some("thinking…".into()),
                    ..Default::default()
                }),
                Ok(text(", ")),
                Ok(ChatDelta {
                    tool_call_delta: Some(ToolCallDelta {
                        index: 0,
                        id: Some("call_x".into()),
                        name: Some("noop".into()),
                        arguments_chunk: Some("{}".into()),
                        signature: None,
                    }),
                    ..Default::default()
                }),
                Ok(text("world!")),
                Ok(ChatDelta {
                    finish_reason: Some(FinishReason::Stop),
                    ..Default::default()
                }),
                Ok(ChatDelta {
                    usage: Some(usage(1, 3, 4)),
                    ..Default::default()
                }),
            ]
        });
        let (chunks, err) = collect(&router).await;
        assert!(err.is_none());
        assert_eq!(chunks, vec!["Hello", ", ", "world!"]);
    }

    #[tokio::test]
    async fn completes_when_stream_ends_naturally() {
        let router = router_yielding(|| {
            vec![
                Ok(text("one")),
                Ok(text("two")),
                Ok(ChatDelta {
                    finish_reason: Some(FinishReason::Stop),
                    ..Default::default()
                }),
            ]
        });
        let (chunks, err) = collect(&router).await;
        assert!(err.is_none());
        assert_eq!(chunks, vec!["one", "two"]);
    }

    #[tokio::test]
    async fn propagates_mid_stream_error_after_surfacing_partial_text() {
        let router = router_yielding(|| {
            vec![
                Ok(text("partial")),
                Err(RouterError::Network {
                    admitted_fidelity: None,

                    subkind: NetworkErrorSubkind::Other,
                    provider: "fake".into(),
                    model: "m1".into(),
                    message: "source stream exploded".into(),
                    source: None,
                }),
            ]
        });
        let (chunks, err) = collect(&router).await;
        assert_eq!(chunks, vec!["partial"], "pre-throw text must surface");
        assert!(
            err.expect("error propagates")
                .to_string()
                .contains("source stream exploded")
        );
    }

    fn usage(i: u64, o: u64, t: u64) -> Usage {
        Usage {
            input_tokens: i,
            output_tokens: o,
            total_tokens: t,
            reasoning_output_tokens: None,
            cached_input_tokens: None,
            cache_creation_input_tokens: None,
            image_input_tokens: None,
            audio_input_tokens: None,
        }
    }
}
