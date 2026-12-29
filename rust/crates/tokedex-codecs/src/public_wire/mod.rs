//! Public client-dialect codecs over ordered canonical execution.
//! These codecs contain no HTTP host or provider transport dependencies.
mod chat;
#[cfg(feature = "openai-chat")]
mod chat_history;
mod event_kind;
mod event_view;
pub use event_kind::{MessagesEventKind, ResponseEventKind};
pub use event_view::{
    EventViewError, MessagesDeltaRef, MessagesEventView, MessagesMessageRef, ResponseEventView,
};
mod gemini;
pub use gemini::{GeminiInvocationProjector, decode_gemini_request, encode_gemini_invocation};
mod messages;
mod messages_policy;
mod messages_projection;
pub use messages_projection::{
    validate_messages_fallback_usage, validate_messages_policy_response,
    validate_messages_refusal_details,
};
mod policy_types;
#[doc(hidden)]
pub mod request_types;
mod responses;
mod types;
#[doc(hidden)]
pub mod web_search;
use crate::shared::termination::ended_unexplained;
#[cfg(feature = "openai-chat")]
pub use chat::decode_chat_request;
pub use chat::{ChatProjector, encode_chat_response};
pub use messages::{
    MessagesProjector, MessagesRequestSnapshot, decode_messages_request, encode_messages_response,
    messages_native_blocks,
};
pub use messages_policy::MessagesFallbackIntent;
pub(crate) use messages_policy::validate_messages_fallback_block;
pub use policy_types::{MessagesCreditMode, MessagesCreditToken, MessagesFallbacks};
pub use request_types::*;
pub use responses::{
    ResponsesEgressOptions, decode_responses_request, decode_responses_request_with_references,
    encode_responses_event, encode_responses_event_with, encode_responses_response,
    encode_responses_response_with,
};
pub(crate) use responses::{
    image_source as responses_image_source, input_part as responses_input_part,
    item_to_wire as responses_item_to_wire, read_tool as responses_read_tool,
};
use serde_json::{Map, Value};
use tokedex_core::{
    errors::RouterError,
    ir::{CanonicalResponseRequest, validate_request},
};
pub use types::*;

fn present<'de, D: serde::Deserializer<'de>, T: serde::Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

// OpenAI ingress selects streaming only from a boolean. Messages uses `present`.
fn openai_stream_flag<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<bool>, D::Error> {
    Ok(<Value as serde::Deserialize>::deserialize(deserializer)?.as_bool())
}

pub(crate) fn bad(path: &str, message: &str) -> RouterError {
    crate::canonical::unsupported(path, message)
}
/// What an answer holds that the caller's API cannot carry.
pub(crate) fn projection_error(path: &str, feature: &str) -> RouterError {
    tokedex_core::errors::FidelityError::new(
        vec![tokedex_core::ir::unsupported(path, feature, None)],
        tokedex_core::errors::FidelityPhase::Response,
    )
    .into()
}
/// Refuse a content part the caller's API has no place for: only Gemini's has one for media, and
/// an answer that is only media would read as empty.
pub(crate) fn refuse_media(part: &Value) -> Result<(), RouterError> {
    if part["type"] == "output_media" {
        return Err(projection_error("$.part", "output_media"));
    }
    Ok(())
}
/// Whether Chat and Messages must refuse to end a stream on this terminal response. A reason
/// nobody has named is no failure: the answer ends as it does when it isn't streamed.
pub(crate) fn ended_unsuccessfully(kind: &str, response: &Value) -> bool {
    matches!(
        response["termination"]["reason"].as_str(),
        Some("error" | "cancelled")
    ) || kind == "response.incomplete" && ended_unexplained(response)
}
pub(crate) fn object<'a>(
    value: &'a Value,
    path: &str,
) -> Result<&'a Map<String, Value>, RouterError> {
    value
        .as_object()
        .ok_or_else(|| bad(path, "expected an object"))
}
pub(crate) fn typed_request(value: Value) -> Result<CanonicalResponseRequest, RouterError> {
    let request: CanonicalResponseRequest = serde_json::from_value(value)
        .map_err(|error| bad("$", &format!("invalid native request: {error}")))?;
    validate_request(&request)?;
    Ok(request)
}
pub(crate) fn fields(source: &Value, target: &mut Value, pairs: &[(&str, &str)]) {
    for (source_key, target_key) in pairs {
        if let Some(value) = source.get(*source_key) {
            target[*target_key] = value.clone();
        }
    }
}
pub(crate) fn serial<T: serde::Serialize>(value: &T) -> Result<Value, RouterError> {
    serde_json::to_value(value).map_err(|error| bad("$", &error.to_string()))
}
pub(crate) fn decode<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, RouterError> {
    serde_json::from_value(value).map_err(|error| bad("$", &error.to_string()))
}
pub(crate) fn merge_extension(
    result: &mut Value,
    value: &Value,
    dialect: &str,
) -> Result<(), RouterError> {
    if let Some(extensions) = value.get("extensions").and_then(Value::as_object) {
        for (namespace, extension) in extensions {
            if dialect != "openai.responses"
                && namespace != dialect
                && extension
                    .as_object()
                    .is_some_and(|fields| !fields.is_empty())
            {
                return Err(bad(
                    "$.extensions",
                    "foreign extension has no public dialect carrier",
                ));
            }
            if namespace == dialect {
                for (key, entry) in object(extension, "$.extensions")? {
                    if result.get(key).is_some() {
                        return Err(bad("$.extensions", "extension overrides a public field"));
                    }
                    result[key] = entry.clone();
                }
            }
        }
    }
    Ok(())
}

/// Serialize typed public parameters, rejecting extension keys that replace typed fields.
/// Validation traverses nested native blocks while leaving application-owned JSON intact.
pub fn request_value<T: serde::Serialize>(input: &T) -> Result<Value, RouterError> {
    struct Unique;
    impl<'de> serde::Deserialize<'de> for Unique {
        fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct Visitor;
            impl<'de> serde::de::Visitor<'de> for Visitor {
                type Value = Unique;
                fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    f.write_str("JSON without duplicate native fields")
                }
                fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Unique, E> {
                    Ok(Unique)
                }
                fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Unique, E> {
                    Ok(Unique)
                }
                fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Unique, E> {
                    Ok(Unique)
                }
                fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Unique, E> {
                    Ok(Unique)
                }
                fn visit_str<E: serde::de::Error>(self, _: &str) -> Result<Unique, E> {
                    Ok(Unique)
                }
                fn visit_unit<E: serde::de::Error>(self) -> Result<Unique, E> {
                    Ok(Unique)
                }
                fn visit_seq<A: serde::de::SeqAccess<'de>>(
                    self,
                    mut sequence: A,
                ) -> Result<Unique, A::Error> {
                    while sequence.next_element::<Unique>()?.is_some() {}
                    Ok(Unique)
                }
                fn visit_map<A: serde::de::MapAccess<'de>>(
                    self,
                    mut map: A,
                ) -> Result<Unique, A::Error> {
                    let mut seen = std::collections::HashSet::new();
                    while let Some(key) = map.next_key::<String>()? {
                        if !seen.insert(key.clone()) {
                            return Err(serde::de::Error::custom(format!(
                                "extension overrides typed native field {key}"
                            )));
                        }
                        map.next_value::<Unique>()?;
                    }
                    Ok(Unique)
                }
            }
            deserializer.deserialize_any(Visitor)
        }
    }
    let bytes = serde_json::to_vec(input).map_err(|error| bad("$", &error.to_string()))?;
    serde_json::from_slice::<Unique>(&bytes).map_err(|error| bad("$", &error.to_string()))?;
    serial(input)
}
