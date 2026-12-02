//! The OpenAI Responses SERVER-direction [`Codec`].
//!
//! Port of `codecs/src/responses/codec.ts`: the bundle a composer consumes
//! (`decode_request` / `encode_response` / `encode_stream`). Responses is
//! SERVER-ONLY + LANE-LESS — there is no client inverse and no metadata-lane
//! overlay, so this bundle IS the whole transformation (the gateway egress
//! re-exports it verbatim, no overlay). The malformed-input
//! [`WireParseError`](crate::shared::errors::WireParseError) →
//! 400 mapping + the `previous_response_id` lookup + the `store` persist stay
//! gateway-edge concerns. Keyed by PROTOCOL, never provider.

use tokedex_core::codec::{Codec, Decoded, DeltaStream, EncodeMeta, WireStream};
use tokedex_core::errors::RouterError;
use tokedex_core::types::ChatResponse;

use super::decode_request::{ResponsesExtra, decode_request};
use super::encode::{ResponseObjectWire, encode_response, encode_stream};
use crate::shared::errors::wire_parse_to_router_error;

/// The OpenAI Responses server-direction codec.
#[derive(Debug, Default, Clone, Copy)]
pub struct ResponsesCodec;

/// The canonical instance the gateway composer wires up.
pub const RESPONSES_CODEC: ResponsesCodec = ResponsesCodec;

impl Codec for ResponsesCodec {
    type Extra = ResponsesExtra;
    type Wire = ResponseObjectWire;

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
            id: "resp_1".into(),
            model: "gpt-4o-mini".into(),
            created: 1_700_000_000,
            include_reasoning_signature: None,
            include_reasoning_summary: None,
        }
    }

    #[test]
    fn decode_request_maps_wire_parse_error_to_configuration() {
        let err = RESPONSES_CODEC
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
            id: "resp_1".into(),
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
        let wire = RESPONSES_CODEC.encode_response(response, meta());
        assert_eq!(wire.object, "response");
        assert_eq!(wire.output[0].kind, "message");
    }

    #[tokio::test]
    async fn encode_stream_yields_responses_event_lifecycle() {
        let deltas: Vec<ChatDelta> = vec![
            ChatDelta {
                text: Some("Hi".into()),
                ..Default::default()
            },
            ChatDelta {
                finish_reason: Some(FinishReason::Stop),
                usage: Some(Usage {
                    input_tokens: 4,
                    output_tokens: 1,
                    total_tokens: 5,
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
        let frames: Vec<String> = RESPONSES_CODEC
            .encode_stream(delta_stream, meta())
            .collect()
            .await;
        assert!(frames[0].starts_with("event: response.created\n"));
        assert!(
            frames
                .last()
                .unwrap()
                .starts_with("event: response.completed\n")
        );
    }
}
