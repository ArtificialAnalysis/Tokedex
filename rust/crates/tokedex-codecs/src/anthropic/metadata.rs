//! Client-direction capture for the outbound provider-metadata lane (Anthropic).
//!
//! Port of `codecs/src/anthropic/metadata.ts`. This reads the raw `stop_reason`
//! (the value canonical finish-reason normalization loses:
//! `end_turn` + `stop_sequence` both → `stop`) plus the real `stop_sequence` off
//! the verbatim wire into a namespaced metadata bag.
//!
//! Scope: `stop_reason` + `stop_sequence` ONLY. Other live-wire extras
//! (`stop_details`, `usage.service_tier`, `inference_geo`) are deliberately out
//! of scope.
//!
//! ROUTE-BLIND: the bag is keyed under whatever `namespace` string the caller
//! hands it (the provider client, configured gateway-side). The codec bakes in
//! nothing about routing — never `anthropic`.
//!

use serde_json::{Map, Value};
use tokedex_core::types::MetadataBag;

/// Read the Anthropic `stop_reason` + `stop_sequence` off a verbatim response
/// body into a single-namespace [`MetadataBag`], or `None` when the body is not
/// an object or carries neither (self-gating).
///
/// Semantics: raw `stop_reason` is carried whenever it is a string; the
/// `stop_sequence` is carried ONLY when it is a non-null string (the common
/// `null` default is dropped — the canonical egress already emits it).
#[must_use]
pub fn extract_provider_metadata(raw: &Value, namespace: &str) -> Option<MetadataBag> {
    let obj = raw.as_object()?;
    let mut bag = Map::new();

    // The raw upstream stop_reason, surviving the FinishReason collapse.
    if let Some(stop_reason) = obj.get("stop_reason").and_then(Value::as_str) {
        bag.insert("stop_reason".into(), Value::String(stop_reason.to_owned()));
    }
    // The matched stop sequence — a STRING when a sequence triggered, `null`
    // otherwise. Only a string is meaningful.
    if let Some(stop_sequence) = obj.get("stop_sequence").and_then(Value::as_str) {
        bag.insert(
            "stop_sequence".into(),
            Value::String(stop_sequence.to_owned()),
        );
    }

    // Self-gating: a body carrying neither → no lane entry.
    if bag.is_empty() {
        return None;
    }
    let mut out = MetadataBag::new();
    out.insert(namespace.to_owned(), bag);
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn stop_sequence_raw() -> Value {
        json!({
            "id": "msg_abc123", "type": "message", "role": "assistant",
            "model": "claude-haiku-4-5",
            "content": [{ "type": "text", "text": "partial answer" }],
            "stop_reason": "stop_sequence", "stop_sequence": "END",
            "usage": { "input_tokens": 9, "output_tokens": 3 }
        })
    }

    fn end_turn_raw() -> Value {
        json!({
            "id": "msg_def456", "type": "message", "role": "assistant",
            "model": "claude-haiku-4-5",
            "content": [{ "type": "text", "text": "full answer" }],
            "stop_reason": "end_turn", "stop_sequence": null,
            "usage": { "input_tokens": 9, "output_tokens": 5 }
        })
    }

    #[test]
    fn captures_both_raw_stop_reason_and_real_stop_sequence() {
        let meta = extract_provider_metadata(&stop_sequence_raw(), "anthropic").unwrap();
        assert_eq!(
            Value::Object(meta["anthropic"].clone()),
            json!({ "stop_reason": "stop_sequence", "stop_sequence": "END" })
        );
    }

    #[test]
    fn is_route_blind_keys_under_handed_namespace() {
        let meta =
            extract_provider_metadata(&stop_sequence_raw(), "some-custom-namespace").unwrap();
        let keys: Vec<&String> = meta.keys().collect();
        assert_eq!(keys, vec!["some-custom-namespace"]);
        assert_eq!(
            meta["some-custom-namespace"]["stop_reason"],
            json!("stop_sequence")
        );
        assert_eq!(meta["some-custom-namespace"]["stop_sequence"], json!("END"));
    }

    #[test]
    fn common_end_turn_carries_stop_reason_and_omits_null_stop_sequence() {
        let meta = extract_provider_metadata(&end_turn_raw(), "anthropic").unwrap();
        assert_eq!(
            Value::Object(meta["anthropic"].clone()),
            json!({ "stop_reason": "end_turn" })
        );
    }

    #[test]
    fn self_gates_when_neither_field_present() {
        let bare = json!({ "id": "msg_x", "type": "message", "role": "assistant", "model": "m", "content": [], "usage": {} });
        assert_eq!(extract_provider_metadata(&bare, "anthropic"), None);
    }
}
