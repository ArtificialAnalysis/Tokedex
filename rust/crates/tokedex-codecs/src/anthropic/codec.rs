//! The Anthropic Messages SERVER-direction [`Codec`].
//!
//! Port of `codecs/src/anthropic/codec.ts`: the bundle the gateway composer
//! consumes (`decode_request` / `encode_response` / `encode_stream`). This carries
//! the BASE (route-blind) `encode_response`; the gateway layers the outbound
//! metadata-lane overlay atop it gateway-side (mirroring the Chat metadata overlay on
//! `openai_chat`), so the bundle itself stays provider-blind. The malformed-input
//! [`WireParseError`](crate::shared::errors::WireParseError) → 400 mapping is
//! also a gateway-edge concern. Keyed by
//! PROTOCOL, never provider.

use tokedex_core::codec::{Codec, Decoded, DeltaStream, EncodeMeta, WireStream};
use tokedex_core::errors::RouterError;
use tokedex_core::types::ChatResponse;

use super::decode_request::{AnthropicExtra, decode_request};
use super::encode::{AnthropicMessageWire, encode_response, encode_stream};
use crate::shared::errors::wire_parse_to_router_error;

/// The Anthropic Messages server-direction codec.
#[derive(Debug, Default, Clone, Copy)]
pub struct AnthropicCodec;

/// The canonical instance the gateway composer wires up.
pub const ANTHROPIC_CODEC: AnthropicCodec = AnthropicCodec;

impl Codec for AnthropicCodec {
    type Extra = AnthropicExtra;
    type Wire = AnthropicMessageWire;

    fn decode_request(&self, raw: serde_json::Value) -> Result<Decoded<Self::Extra>, RouterError> {
        decode_request(raw).map_err(wire_parse_to_router_error)
    }

    fn encode_response(&self, response: ChatResponse, meta: EncodeMeta) -> Self::Wire {
        encode_response(&response, &meta)
    }

    fn encode_stream(&self, deltas: DeltaStream, meta: EncodeMeta) -> WireStream {
        encode_stream(deltas, meta)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::StreamExt;
    use serde_json::json;
    use tokedex_core::errors::ConfigurationErrorSubkind;
    use tokedex_core::finish_reason::FinishReason;
    use tokedex_core::types::{ChatDelta, Usage};

    fn meta() -> EncodeMeta {
        EncodeMeta {
            id: "msg_1".into(),
            model: "claude-sonnet-4-5".into(),
            created: 1_700_000_000,
            include_reasoning_signature: None,
            include_reasoning_summary: None,
        }
    }

    #[test]
    fn decode_request_maps_wire_parse_error_to_configuration() {
        let err = ANTHROPIC_CODEC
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
            id: "msg_1".into(),
            provider: "anthropic".into(),
            model: "claude-sonnet-4-5-20250101".into(),
            text: "Hello!".into(),
            assistant: None,
            reasoning: None,
            reasoning_signature: None,
            tool_calls: vec![],
            finish_reason: FinishReason::Stop,
            usage: Usage {
                input_tokens: 8,
                output_tokens: 3,
                total_tokens: 11,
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
        let wire = ANTHROPIC_CODEC.encode_response(response, meta());
        assert_eq!(wire.kind, "message");
        assert_eq!(wire.stop_reason.as_deref(), Some("end_turn"));
    }

    #[tokio::test]
    async fn encode_stream_yields_anthropic_event_lifecycle() {
        let deltas: Vec<ChatDelta> = vec![
            ChatDelta {
                text: Some("Hi".into()),
                ..Default::default()
            },
            ChatDelta {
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
                ..Default::default()
            },
        ];
        let delta_stream: DeltaStream = Box::pin(futures::stream::iter(deltas));
        let frames: Vec<String> = ANTHROPIC_CODEC
            .encode_stream(delta_stream, meta())
            .collect()
            .await;

        assert!(frames[0].starts_with("event: message_start\n"));
        assert!(frames.iter().any(|f| f.contains("\"text_delta\"")));
        assert!(
            frames
                .iter()
                .any(|f| f.contains("\"stop_reason\":\"end_turn\""))
        );
        assert!(frames.last().unwrap().starts_with("event: message_stop\n"));
    }
}
