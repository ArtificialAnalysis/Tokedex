//! Client-direction Server-Sent Events record framing.
//!
//! [`frame_sse`] is a hand port (we deliberately avoid an SSE crate — the TS
//! `parseSse` has specific semantics we reproduce exactly) of
//! `codecs/src/shared/sse.ts` `parseSse`: cross-chunk byte buffering, CRLF/LF
//! normalization, `:` comment lines, multi-line `data:` records joined with
//! `\n`, a single optional space stripped after `data:`, and a trailing record
//! flushed when the stream closes without a final blank line. It passes the
//! underlying byte-stream error type through unchanged.
//!
//! Stream semantics — a `[DONE]` terminator, what a close before a finish
//! means, how a transport error is classified — are each dialect's, layered
//! on top in its decoder or provider stream loop, never here.

use bytes::Bytes;
use futures_util::{Stream, StreamExt};

/// A single parsed SSE record. `data` is the concatenation (joined by `\n`) of
/// every `data:` line in the record. Mirrors the TS `SseEvent`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SseEvent {
    /// The record's `data` payload.
    pub data: String,
    /// The record's `event:` name, if one was present (e.g. Anthropic's
    /// `message_start` / `content_block_delta`). `None` for the OpenAI-style
    /// data-only records that carry no `event:` line. The framer only
    /// **preserves** the name — dispatching on it is the codec/provider's job.
    pub event: Option<String>,
}

/// Frame a byte stream into [`SseEvent`] records. Direct port of the TS
/// `parseSse` record framer; it knows nothing about `[DONE]` or premature close
/// (the dialect's decoder owns those). The underlying byte-stream error type
/// `E` is passed through unchanged.
pub fn frame_sse<S, E>(body: S) -> impl Stream<Item = Result<SseEvent, E>>
where
    S: Stream<Item = Result<Bytes, E>>,
{
    async_stream::stream! {
        futures_util::pin_mut!(body);
        // `buffer` holds decoded text not yet terminated by a record separator.
        // `pending` holds trailing bytes that form an incomplete UTF-8 sequence
        // straddling a chunk boundary (decoded once the rest arrives).
        let mut buffer = String::new();
        let mut pending: Vec<u8> = Vec::new();

        while let Some(chunk) = body.next().await {
            let bytes = match chunk {
                Ok(b) => b,
                Err(e) => {
                    yield Err(e);
                    return;
                }
            };
            pending.extend_from_slice(&bytes);
            // Decode the longest valid UTF-8 prefix; keep any incomplete tail.
            let valid_up_to = match std::str::from_utf8(&pending) {
                Ok(s) => {
                    buffer.push_str(s);
                    pending.len()
                }
                Err(e) => {
                    let valid = e.valid_up_to();
                    // `valid` is a known-good UTF-8 boundary by construction.
                    buffer.push_str(std::str::from_utf8(&pending[..valid]).unwrap());
                    valid
                }
            };
            pending.drain(..valid_up_to);

            // Normalize CRLF→LF so a single `\n\n` split covers both endings, then
            // peel off every complete record, leaving the unterminated tail.
            let normalized = buffer.replace("\r\n", "\n");
            let parts: Vec<&str> = normalized.split("\n\n").collect();
            let split_at = parts.len() - 1; // always ≥ 1; last part is the tail
            for part in &parts[..split_at] {
                if let Some(event) = parse_record(part) {
                    yield Ok(event);
                }
            }
            buffer = parts[split_at].to_string();
        }

        // Stream closed: flush a trailing record if the buffer holds a complete
        // one (some servers omit the final blank line).
        if !buffer.trim().is_empty()
            && let Some(event) = parse_record(&buffer)
        {
            yield Ok(event);
        }
    }
}

/// Parse a single blank-line-delimited record into its `data` payload, or `None`
/// if the record carries no `data:` lines (e.g. a comment-only or empty record).
/// Direct port of TS `parseRecord`.
fn parse_record(raw: &str) -> Option<SseEvent> {
    let mut data_lines: Vec<&str> = Vec::new();
    let mut event: Option<String> = None;
    for line in raw.split('\n') {
        if line.starts_with(':') {
            continue; // SSE comment
        }
        if let Some(rest) = line.strip_prefix("data:") {
            // Per spec, strip a single leading space after the colon if present.
            data_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
        } else if let Some(rest) = line.strip_prefix("event:") {
            // Preserve the event name (last `event:` line wins, per the SSE
            // event-type buffer). The codec/provider dispatches on it; we only
            // carry it. `id:`/`retry:` remain ignored.
            event = Some(rest.strip_prefix(' ').unwrap_or(rest).to_string());
        }
    }
    if data_lines.is_empty() {
        // No data ⇒ no event dispatched (SSE spec), even if `event:` was set.
        return None;
    }
    Some(SseEvent {
        data: data_lines.join("\n"),
        event,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Error as IoError;

    /// A byte stream from string chunks (each becomes one `Ok(Bytes)`).
    fn stream_of(chunks: &[&str]) -> impl Stream<Item = Result<Bytes, IoError>> {
        let items: Vec<Result<Bytes, IoError>> = chunks
            .iter()
            .map(|c| Ok(Bytes::from(c.to_string())))
            .collect();
        futures_util::stream::iter(items)
    }

    async fn collect_frames<S>(stream: S) -> Vec<SseEvent>
    where
        S: Stream<Item = Result<SseEvent, IoError>>,
    {
        futures_util::pin_mut!(stream);
        let mut out = Vec::new();
        while let Some(item) = stream.next().await {
            out.push(item.expect("frame_sse should not error in these tests"));
        }
        out
    }

    fn ev(data: &str) -> SseEvent {
        SseEvent {
            data: data.to_string(),
            event: None,
        }
    }

    /// An [`SseEvent`] with both a `data` payload and an `event:` name.
    fn named_ev(event: &str, data: &str) -> SseEvent {
        SseEvent {
            data: data.to_string(),
            event: Some(event.to_string()),
        }
    }

    // ── frame_sse: port of codecs/src/shared/sse.test.ts ────────────────────

    #[tokio::test]
    async fn parses_multiple_events_separated_by_blank_lines() {
        let events = collect_frames(frame_sse(stream_of(&[
            "data: one\n\ndata: two\n\ndata: three\n\n",
        ])))
        .await;
        assert_eq!(events, vec![ev("one"), ev("two"), ev("three")]);
    }

    #[tokio::test]
    async fn handles_crlf_line_endings() {
        let events =
            collect_frames(frame_sse(stream_of(&["data: a\r\n\r\ndata: b\r\n\r\n"]))).await;
        assert_eq!(events, vec![ev("a"), ev("b")]);
    }

    #[tokio::test]
    async fn reassembles_event_split_across_byte_chunks() {
        let events = collect_frames(frame_sse(stream_of(&[
            "data: {\"tex",
            "t\":\"hello",
            "\"}\n\n",
        ])))
        .await;
        assert_eq!(events, vec![ev("{\"text\":\"hello\"}")]);
    }

    #[tokio::test]
    async fn ignores_comment_lines() {
        let events = collect_frames(frame_sse(stream_of(&[": ping\ndata: real\n\n"]))).await;
        assert_eq!(events, vec![ev("real")]);
    }

    #[tokio::test]
    async fn reassembles_multibyte_char_split_across_chunks() {
        // The two bytes of `é` (0xC3 0xA9) straddle a chunk boundary.
        let chunk1 = Bytes::from_static(b"data: caf\xc3");
        let chunk2 = Bytes::from_static(b"\xa9\n\n");
        let body =
            futures_util::stream::iter(vec![Ok::<_, IoError>(chunk1), Ok::<_, IoError>(chunk2)]);
        let events = collect_frames(frame_sse(body)).await;
        assert_eq!(events, vec![ev("café")]);
    }

    // ── event-named records (Anthropic-style; the name is preserved, not dispatched) ──

    #[tokio::test]
    async fn captures_the_event_name_alongside_data() {
        let events = collect_frames(frame_sse(stream_of(&[
            "event: message_start\ndata: {\"type\":\"message_start\"}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\"}\n\n",
        ])))
        .await;
        assert_eq!(
            events,
            vec![
                named_ev("message_start", "{\"type\":\"message_start\"}"),
                named_ev("content_block_delta", "{\"type\":\"content_block_delta\"}"),
            ]
        );
    }

    #[tokio::test]
    async fn event_name_strips_one_leading_space_and_last_wins() {
        // Two spaces after the colon → one stripped; two `event:` lines → last wins.
        let events = collect_frames(frame_sse(stream_of(&[
            "event: first\nevent:  second\ndata: x\n\n",
        ])))
        .await;
        assert_eq!(events, vec![named_ev(" second", "x")]);
    }

    #[tokio::test]
    async fn event_only_record_without_data_is_dropped() {
        // An `event:` with no `data:` dispatches nothing (SSE spec); a following
        // data record still parses.
        let events = collect_frames(frame_sse(stream_of(&["event: ping\n\ndata: real\n\n"]))).await;
        assert_eq!(events, vec![ev("real")]);
    }
}
