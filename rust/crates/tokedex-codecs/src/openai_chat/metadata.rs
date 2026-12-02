//! Client-direction capture for the outbound provider-metadata lane.
//!
//! OpenAI Chat Completions-compatible upstreams may return extra fields such as
//! `provider`, `native_finish_reason`, `usage.cost`, `cost_details`, and `is_byok`.
//! Read them from the verbatim body so they survive canonical decoding.
//!
//! The caller supplies the namespace for the metadata bag.

use serde_json::{Map, Value};
use tokedex_core::types::MetadataBag;

/// Read the OpenAI-Chat-superset extras off a verbatim response body into a
/// single-namespace [`MetadataBag`], or `None` when the body is not an object
/// or carries none of the extras (self-gating: a plain OpenAI body → `None`).
#[must_use]
pub fn extract_provider_metadata(raw: &Value, namespace: &str) -> Option<MetadataBag> {
    let obj = raw.as_object()?;
    let mut bag = Map::new();

    if let Some(provider) = obj.get("provider").and_then(Value::as_str) {
        bag.insert("provider".into(), Value::String(provider.to_owned()));
    }

    let first_choice = obj
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
        .and_then(Value::as_object);
    if let Some(nfr) = first_choice
        .and_then(|c| c.get("native_finish_reason"))
        .and_then(Value::as_str)
    {
        bag.insert("native_finish_reason".into(), Value::String(nfr.to_owned()));
    }

    if let Some(usage) = obj.get("usage").and_then(Value::as_object) {
        if let Some(cost) = usage.get("cost").filter(|v| v.is_number()) {
            bag.insert("cost".into(), cost.clone());
        }
        // Any present value rides, `null` included, as the TypeScript lane keeps it.
        if let Some(cost_details) = usage.get("cost_details") {
            bag.insert("cost_details".into(), cost_details.clone());
        }
        if let Some(is_byok) = usage.get("is_byok").filter(|v| v.is_boolean()) {
            bag.insert("is_byok".into(), is_byok.clone());
        }
    }

    // Self-gating: a plain OpenAI body carries none of these → no lane entry.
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

    fn response_with_extras() -> Value {
        json!({
            "id": "gen-abc123",
            "provider": "Anthropic",
            "model": "anthropic/claude-sonnet-4.5",
            "object": "chat.completion",
            "choices": [{
                "index": 0,
                "message": { "role": "assistant", "content": "action items extracted" },
                "finish_reason": "stop",
                "native_finish_reason": "end_turn"
            }],
            "usage": {
                "prompt_tokens": 11,
                "completion_tokens": 4,
                "total_tokens": 15,
                "cost": 0.00021,
                "cost_details": { "upstream_inference_cost": 0.0002 },
                "is_byok": false
            }
        })
    }

    fn plain_openai_raw() -> Value {
        json!({
            "id": "chatcmpl-x",
            "model": "gpt-4o-mini",
            "object": "chat.completion",
            "choices": [{ "index": 0, "message": { "role": "assistant", "content": "hi there" }, "finish_reason": "stop" }],
            "usage": { "prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7 }
        })
    }

    #[test]
    fn extracts_all_response_extras() {
        let meta = extract_provider_metadata(&response_with_extras(), "fixture-provider").unwrap();
        let bag = &meta["fixture-provider"];
        assert_eq!(bag["provider"], json!("Anthropic"));
        assert_eq!(bag["native_finish_reason"], json!("end_turn"));
        assert_eq!(bag["cost"], json!(0.00021));
        assert_eq!(
            bag["cost_details"],
            json!({ "upstream_inference_cost": 0.0002 })
        );
        assert_eq!(bag["is_byok"], json!(false));
        assert_eq!(bag.len(), 5);
    }

    #[test]
    fn is_route_blind_keys_under_handed_namespace() {
        let meta =
            extract_provider_metadata(&response_with_extras(), "some-custom-namespace").unwrap();
        let keys: Vec<&String> = meta.keys().collect();
        assert_eq!(keys, vec!["some-custom-namespace"]);
        assert_eq!(
            meta["some-custom-namespace"]["provider"],
            json!("Anthropic")
        );
        assert_eq!(meta["some-custom-namespace"]["cost"], json!(0.00021));
    }

    #[test]
    fn self_gates_on_plain_openai_body() {
        assert_eq!(
            extract_provider_metadata(&plain_openai_raw(), "openai"),
            None
        );
    }

    #[test]
    fn captures_only_present_partial_extras() {
        let mut partial = plain_openai_raw();
        partial
            .as_object_mut()
            .unwrap()
            .insert("provider".into(), json!("OpenAI"));
        let meta = extract_provider_metadata(&partial, "fixture-provider").unwrap();
        assert_eq!(
            Value::Object(meta["fixture-provider"].clone()),
            json!({ "provider": "OpenAI" })
        );
    }
}
