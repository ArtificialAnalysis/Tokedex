//! `collect_text()` — port of `typescript/packages/stream-utils/collect-text.ts`.
//!
//! Drain a [`ChatDelta`] stream into the full concatenated text. Useful when you
//! want streaming over the wire but don't need to progressively render — e.g.
//! "stream for cancellation, but log the full response at the end".
//!
//! Non-text deltas are ignored. For full response synthesis (text + tool calls +
//! finish reason + usage), use `stream()` and rely on the runner's accumulator +
//! `on_completion` hook instead.

use futures_util::{Stream, StreamExt};
use tokedex_core::errors::RouterError;
use tokedex_core::types::ChatDelta;

/// Drain a delta stream into its concatenated text, propagating the first error.
///
/// Generic over any `Stream<Item = Result<ChatDelta, RouterError>>` — pass a core
/// [`tokedex_core::stream::stream`] result directly, or any delta stream. A
/// terminal `Err` short-circuits and is returned (the TS `for await` re-throw).
pub async fn collect_text<S>(deltas: S) -> Result<String, RouterError>
where
    S: Stream<Item = Result<ChatDelta, RouterError>>,
{
    futures_util::pin_mut!(deltas);
    let mut out = String::new();
    while let Some(item) = deltas.next().await {
        match item {
            Ok(delta) => {
                if let Some(text) = delta.text {
                    out.push_str(&text);
                }
            }
            Err(error) => return Err(error),
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokedex_core::errors::NetworkErrorSubkind;
    use tokedex_core::types::{FinishReason, ToolCallDelta, Usage};

    fn text(s: &str) -> ChatDelta {
        ChatDelta {
            text: Some(s.into()),
            ..Default::default()
        }
    }

    /// A stream over a fixed list of `Result` items.
    fn stream_of(
        items: Vec<Result<ChatDelta, RouterError>>,
    ) -> impl Stream<Item = Result<ChatDelta, RouterError>> {
        futures_util::stream::iter(items)
    }

    fn err() -> RouterError {
        RouterError::Network {
            admitted_fidelity: None,

            subkind: NetworkErrorSubkind::Other,
            provider: "fake".into(),
            model: "m1".into(),
            message: "source stream exploded".into(),
            source: None,
        }
    }

    #[tokio::test]
    async fn empty_stream_yields_empty_string() {
        let out = collect_text(stream_of(vec![])).await.unwrap();
        assert_eq!(out, "");
    }

    #[tokio::test]
    async fn propagates_error_after_partial_text() {
        let result = collect_text(stream_of(vec![Ok(text("partial")), Err(err())])).await;
        let e = result.unwrap_err();
        assert!(e.to_string().contains("source stream exploded"));
    }

    #[tokio::test]
    async fn ignores_non_text_deltas() {
        let out = collect_text(stream_of(vec![
            Ok(ChatDelta {
                reasoning: Some("thinking…".into()),
                ..Default::default()
            }),
            Ok(text("a")),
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
            Ok(text("b")),
            Ok(ChatDelta {
                finish_reason: Some(FinishReason::Stop),
                ..Default::default()
            }),
            Ok(ChatDelta {
                usage: Some(Usage {
                    input_tokens: 1,
                    output_tokens: 2,
                    total_tokens: 3,
                    reasoning_output_tokens: None,
                    cached_input_tokens: None,
                    cache_creation_input_tokens: None,
                    image_input_tokens: None,
                    audio_input_tokens: None,
                }),
                ..Default::default()
            }),
        ]))
        .await
        .unwrap();
        assert_eq!(out, "ab");
    }
}
