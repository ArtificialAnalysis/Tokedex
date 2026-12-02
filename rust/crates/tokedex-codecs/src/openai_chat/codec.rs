//! The OpenAI Chat Completions SERVER-direction [`Codec`].
//!
//! Port of `codecs/src/openai-chat/codec.ts`: the bundle the gateway composer
//! consumes (`decode_request` / `encode_response` / `encode_stream`). Plain
//! OpenAI only — the Chat metadata overlay layers atop this gateway-side.
//! Keyed by PROTOCOL, never provider; route-blind.

use futures::StreamExt;
use serde_json::Value;
use tokedex_core::codec::{Codec, Decoded, DeltaStream, EncodeMeta, WireStream};
use tokedex_core::errors::RouterError;
use tokedex_core::types::ChatResponse;

use super::decode_request::{OpenAiChatExtra, decode_request};
use super::encode::{
    ChatCompletionWire, encode_response, stream_content_frame, stream_finish_frame,
    stream_logprobs_frame, stream_role_frame, stream_usage_frame,
};
use crate::shared::errors::wire_parse_to_router_error;
use crate::shared::sse::DONE_FRAME;

/// The OpenAI Chat Completions server-direction codec.
#[derive(Debug, Default, Clone, Copy)]
pub struct OpenAiChatCodec;

/// The canonical instance the gateway composer wires up.
pub const OPENAI_CHAT_CODEC: OpenAiChatCodec = OpenAiChatCodec;

impl Codec for OpenAiChatCodec {
    type Extra = OpenAiChatExtra;
    type Wire = ChatCompletionWire;

    fn decode_request(&self, raw: Value) -> Result<Decoded<Self::Extra>, RouterError> {
        decode_request(raw).map_err(wire_parse_to_router_error)
    }

    fn encode_response(&self, response: ChatResponse, meta: EncodeMeta) -> Self::Wire {
        encode_response(&response, &meta)
    }

    fn encode_stream(&self, deltas: DeltaStream, meta: EncodeMeta) -> WireStream {
        // A true streaming transform: the leading role frame, per-delta
        // content/finish frames as deltas arrive, an optional trailing usage
        // frame, then `[DONE]`. Mirrors the TS `encodeStream` async generator.
        Box::pin(async_stream::stream! {
            yield stream_role_frame(&meta);
            let mut final_usage = None;
            let mut saw_finish = false;
            let mut deltas = deltas;
            while let Some(delta) = deltas.next().await {
                if let Some(content) = stream_content_frame(&delta, &meta) {
                    yield content;
                }
                // Per-chunk logprobs fragment: its own chunk, logprobs at the
                // choice level (empty delta), passed through verbatim.
                if let Some(logprobs) = &delta.logprobs {
                    yield stream_logprobs_frame(logprobs, &meta);
                }
                if let Some(finish) = delta.finish_reason {
                    yield stream_finish_frame(finish, &meta);
                    saw_finish = true;
                }
                if let Some(usage) = delta.usage {
                    final_usage = Some(usage);
                }
            }
            if let Some(usage) = final_usage {
                yield stream_usage_frame(&usage, &meta);
            }
            // `[DONE]` only when finish_reason was seen; incomplete streams
            // leave the gateway's in-band error frame as the sole terminal.
            if saw_finish {
                yield DONE_FRAME.to_owned();
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::stream;
    use serde_json::json;
    use tokedex_core::errors::ConfigurationErrorSubkind;
    use tokedex_core::finish_reason::FinishReason;
    use tokedex_core::types::{ChatDelta, Usage};

    fn meta() -> EncodeMeta {
        EncodeMeta {
            id: "chatcmpl-1".into(),
            model: "gpt-4o-mini".into(),
            created: 1_700_000_000,
            include_reasoning_signature: None,
            include_reasoning_summary: None,
        }
    }

    #[test]
    fn decode_request_maps_wire_parse_error_to_configuration() {
        let err = OPENAI_CHAT_CODEC
            .decode_request(json!("not an object"))
            .unwrap_err();
        assert!(matches!(
            err,
            RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                ..
            }
        ));
        assert!(err.to_string().contains("must be a JSON object"));
    }

    #[test]
    fn encode_response_round_trips_through_trait() {
        let response = ChatResponse {
            refusal: None,
            fidelity: None,
            id: "chatcmpl-1".into(),
            provider: "openai".into(),
            model: "gpt-4o-mini-2024-07-18".into(),
            text: "Hello!".into(),
            assistant: None,
            reasoning: None,
            reasoning_signature: None,
            tool_calls: vec![],
            finish_reason: FinishReason::Stop,
            usage: Usage {
                input_tokens: 4,
                output_tokens: 1,
                total_tokens: 5,
                reasoning_output_tokens: None,
                cached_input_tokens: None,
                cache_creation_input_tokens: None,
                image_input_tokens: None,
                audio_input_tokens: None,
            },
            raw: None,
            provider_metadata: None,
            logprobs: None,
        };
        let wire = OPENAI_CHAT_CODEC.encode_response(response, meta());
        assert_eq!(wire.object, "chat.completion");
        assert_eq!(wire.choices[0].finish_reason, "stop");
    }

    #[tokio::test]
    async fn encode_stream_yields_role_content_finish_usage_done() {
        let deltas: Vec<ChatDelta> = vec![
            ChatDelta {
                refusal: None,
                fidelity: None,
                text: Some("Hello".into()),
                reasoning: None,
                reasoning_signature: None,
                tool_call_delta: None,
                finish_reason: None,
                usage: None,
                provider_metadata: None,
                logprobs: None,
                assistant: None,
            },
            ChatDelta {
                refusal: None,
                fidelity: None,
                text: None,
                reasoning: None,
                reasoning_signature: None,
                tool_call_delta: None,
                finish_reason: Some(FinishReason::Stop),
                usage: Some(Usage {
                    input_tokens: 4,
                    output_tokens: 2,
                    total_tokens: 6,
                    reasoning_output_tokens: None,
                    cached_input_tokens: None,
                    cache_creation_input_tokens: None,
                    image_input_tokens: None,
                    audio_input_tokens: None,
                }),
                provider_metadata: None,
                logprobs: None,
                assistant: None,
            },
        ];
        let delta_stream: DeltaStream = Box::pin(stream::iter(deltas));
        let frames: Vec<String> = OPENAI_CHAT_CODEC
            .encode_stream(delta_stream, meta())
            .collect()
            .await;

        assert!(frames[0].contains("\"role\":\"assistant\""));
        assert!(frames.iter().any(|f| f.contains("\"content\":\"Hello\"")));
        assert!(
            frames
                .iter()
                .any(|f| f.contains("\"finish_reason\":\"stop\""))
        );
        assert!(frames.iter().any(|f| f.contains("\"total_tokens\":6")));
        assert_eq!(frames.last().unwrap(), "data: [DONE]\n\n");
    }
}
