//! Cross-dialect wire spelling for the provider-neutral
//! [`tokedex_core::types::ToolCall::signature`] (core IR — an opaque per-call
//! signature a provider requires back on replay; today only Google/Gemini signs
//! tool calls).
//!
//! Port of `codecs/src/shared/tool-call-signature.ts`.
//!
//! The OpenAI-flavored dialects (openai-chat, responses) spell it
//! `extra_content.google.thought_signature` — the exact path Gemini's own
//! OpenAI-compatibility layer uses, so OpenAI-SDK clients
//! already written against Gemini-compat echo it back verbatim with no client
//! changes:
//!
//! ```json
//! "extra_content": { "google": { "thought_signature": "<base64>" } }
//! ```
//!
//! The Anthropic dialect does NOT use this shape: it reuses its native
//! `signature` precedent (`thinking.signature`) as an optional `signature`
//! field on `tool_use` blocks instead. That dialect still routes its
//! empty-means-absent rule through [`non_empty_signature`] here so the rule
//! lives in exactly one place.
//!
//! Every wire touchpoint on every dialect (encode / decode-request / translator
//! egress / response parse) reads and writes through this one module so the
//! carrier shape can never drift.
//!
//! TRIPWIRE — the wire key is google-branded but the IR field is neutral. If a
//! SECOND provider ever signs tool calls, its signatures would still round-trip
//! correctly (the value is opaque end-to-end) but would be mislabeled `google`
//! on this wire. That is the trigger to generalize: namespace `extra_content`
//! per provider (e.g. a small core-keyed registry mapping provider → wire
//! namespace) rather than adding another provider-branded branch here. Until
//! then, this module is deliberately the ONLY place the google spelling lives.
//!
//! WHY THIS LIVES IN THE CODECS CRATE AND NOT THE GOOGLE PROVIDER CRATE (asked
//! and settled at review): the dependency direction forbids it. Codecs run
//! PRE-ROUTING — request decode can only key off wire shape, before any
//! provider is chosen — so this crate cannot depend on provider crates. A
//! provider-owned home would require runtime registration, making decode
//! behavior depend on registration order. The cost of the branded key sitting
//! here is also unusually low: the value is opaque end-to-end, so even a
//! mislabeled second provider's signature would still round-trip correctly —
//! the tripwire above triggers a refactor for honesty, not for correctness.

use serde::Serialize;
use serde_json::{Value, json};

/// The `extra_content` envelope on an OpenAI-flavored wire tool call.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ToolCallSignatureExtra {
    /// The `google` namespace (the only namespace today — see the tripwire).
    pub google: GoogleSignatureNamespace,
}

/// The `google` namespace inside `extra_content`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct GoogleSignatureNamespace {
    /// The opaque, provider-minted per-call signature (base64; never decoded).
    pub thought_signature: String,
}

impl ToolCallSignatureExtra {
    /// Build the envelope for an opaque tool-call signature, or `None` when the
    /// call is unsigned — so `extra_content` is omitted from the wire entirely
    /// and the bytes stay identical to an unsigned call. An EMPTY signature
    /// counts as absent (the uniform rule; see [`non_empty_signature`]).
    #[must_use]
    pub fn from_signature(signature: Option<&str>) -> Option<Self> {
        non_empty_signature(signature).map(|sig| Self {
            google: GoogleSignatureNamespace {
                thought_signature: sig,
            },
        })
    }
}

/// The one empty-means-absent rule, applied at EVERY read and write site on
/// every dialect: a present-but-empty signature is indistinguishable from an
/// unsigned call, so it never reaches the wire and never reaches the IR.
#[must_use]
pub fn non_empty_signature(signature: Option<&str>) -> Option<String> {
    signature.filter(|s| !s.is_empty()).map(str::to_owned)
}

/// Build the `extra_content` value for a `json!`-assembled wire tool-call
/// object (the streaming frames), or `None` when the call is unsigned. Same
/// shape as [`ToolCallSignatureExtra::from_signature`], as a [`Value`].
#[must_use]
pub fn tool_call_signature_extra_value(signature: Option<&str>) -> Option<Value> {
    non_empty_signature(signature).map(|sig| json!({ "google": { "thought_signature": sig } }))
}

/// Read the namespaced signature out of a raw `extra_content` value. Returns
/// `None` for any shape that does not carry a NON-EMPTY string signature at
/// `google.thought_signature`. Mirrors TS `extractToolCallSignature`.
#[must_use]
pub fn extract_tool_call_signature(extra_content: Option<&Value>) -> Option<String> {
    non_empty_signature(
        extra_content?
            .as_object()?
            .get("google")?
            .as_object()?
            .get("thought_signature")?
            .as_str(),
    )
}

/// Read the namespaced signature off a whole raw wire tool-call object (the
/// object that CARRIES `extra_content`), for call sites that hold the tool call
/// rather than the envelope.
#[must_use]
pub fn read_tool_call_signature(raw_tool_call: &Value) -> Option<String> {
    extract_tool_call_signature(raw_tool_call.as_object()?.get("extra_content"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extra_is_none_when_signature_absent_or_empty() {
        assert_eq!(ToolCallSignatureExtra::from_signature(None), None);
        assert_eq!(ToolCallSignatureExtra::from_signature(Some("")), None);
        assert_eq!(tool_call_signature_extra_value(None), None);
        assert_eq!(tool_call_signature_extra_value(Some("")), None);
    }

    #[test]
    fn extra_wraps_signature_in_namespaced_object() {
        assert_eq!(
            serde_json::to_value(ToolCallSignatureExtra::from_signature(Some("c2ln")).unwrap())
                .unwrap(),
            json!({ "google": { "thought_signature": "c2ln" } })
        );
        assert_eq!(
            tool_call_signature_extra_value(Some("c2ln")),
            Some(json!({ "google": { "thought_signature": "c2ln" } }))
        );
    }

    #[test]
    fn read_returns_none_for_missing_or_malformed() {
        assert_eq!(read_tool_call_signature(&json!({ "id": "x" })), None);
        assert_eq!(
            read_tool_call_signature(&json!({ "extra_content": {} })),
            None
        );
        assert_eq!(
            read_tool_call_signature(&json!({ "extra_content": { "google": {} } })),
            None
        );
        // Non-string signature is ignored.
        assert_eq!(
            read_tool_call_signature(
                &json!({ "extra_content": { "google": { "thought_signature": 5 } } })
            ),
            None
        );
        assert_eq!(read_tool_call_signature(&json!("nope")), None);
    }
}
