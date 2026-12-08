//! Bedrock Converse reasoning state reaches only Converse: every other
//! provider dialect refuses it, under either fidelity policy, before sending.
use serde_json::{Value, json};
use tokedex_codecs::canonical::{
    MessagesThinkingOrigin, NativePolicy, analyze_native_request, encode_request,
};
use tokedex_core::ir::{CanonicalResponseRequest, Fidelity};

fn policy(provider: &str, dialect: &str) -> NativePolicy {
    NativePolicy {
        provider: provider.into(),
        dialect: dialect.into(),
        model: "fixture-model".into(),
        catalogue_model: None,
        max_output_tokens: Some(1024),
        messages_wire: None,
        caller_cache_placement: false,
        messages_thinking_origin: MessagesThinkingOrigin::Anthropic,
        request_contract_id: None,
        reviewed_chat: false,
        exact_reasoning_aliases: false,
        chat_media: None,
        responses_cache: None,
        chat_wire: None,
    }
}

fn replay(state: Value, fidelity: &str) -> Value {
    let content = if state["type"] == "bedrock.reasoning" {
        json!([{"type":"reasoning_text","text":"thinking"}])
    } else {
        json!([])
    };
    json!({"model":"fixture-model","fidelity":fidelity,"maxOutputTokens":64,"input":[
        {"type":"message","role":"user","content":"hi"},
        {"type":"reasoning","id":"rs_fixture","assistantMessageId":"turn","content":content,"summary":[],"providerState":[state]},
        {"type":"message","role":"assistant","assistantMessageId":"turn","content":[{"type":"output_text","text":"answer","annotations":[]}]},
        {"type":"message","role":"user","content":"again"}
    ]})
}

#[test]
fn every_other_provider_dialect_refuses_bedrock_reasoning_state() {
    for (provider, dialect) in [
        ("openai", "openai.responses"),
        ("xai", "openai.responses"),
        ("openai", "openai.chat-completions"),
        ("anthropic", "anthropic.messages"),
        ("google", "google.generate-content"),
    ] {
        for state in [
            json!({"type":"bedrock.reasoning","signature":"fixture-signature"}),
            json!({"type":"bedrock.redacted_reasoning","data":"cmVkYWN0ZWQ="}),
        ] {
            for fidelity in ["strict", "best_effort"] {
                let value = replay(state.clone(), fidelity);
                let request = CanonicalResponseRequest::from_value(value.clone()).unwrap();
                let report = analyze_native_request(provider, dialect, &request).unwrap();
                let label = format!("{provider} {dialect} {} {fidelity}", state["type"]);
                if provider == "xai" && fidelity == "best_effort" {
                    // xAI's reviewed degradation omits any other provider's
                    // state, and reports it.
                    assert!(
                        report.degradations.iter().any(|rule| rule.code
                            == "provider.degradation.openai.foreign_reasoning_state_dropped"),
                        "{label}: {report:?}"
                    );
                    continue;
                }
                assert_eq!(report.fidelity, Fidelity::Unsupported, "{label}");
                if let Some(code) = match dialect {
                    "openai.responses" if provider == "openai" => {
                        Some("provider.fidelity.openai.foreign_reasoning_state")
                    }
                    "google.generate-content" => {
                        Some("provider.fidelity.google.foreign_reasoning_replay")
                    }
                    _ => None,
                } {
                    assert!(
                        report
                            .issues
                            .iter()
                            .any(|issue| issue.code.as_deref() == Some(code)
                                && issue.path == "$.input[1].providerState"),
                        "{label}: {:?}",
                        report.issues
                    );
                }
                assert!(
                    encode_request(&value, &policy(provider, dialect)).is_err(),
                    "{label}"
                );
            }
        }
    }
}
