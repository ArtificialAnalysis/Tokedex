//! What a Responses provider has no field for on a replayed tool call, its result and its text.
//! The TypeScript reference is `codecs/src/responses/tool-replay-state.test.ts`.
use serde_json::{Value, json};
use tokedex_codecs::canonical::{
    MessagesThinkingOrigin, NativePolicy, analyze_native_request, encode_gateway_request,
    encode_request,
};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{CanonicalResponseRequest, Fidelity, FidelityReport};

const POLICIES: [&str; 2] = ["strict", "best_effort"];

fn user() -> Value {
    json!({"type": "message", "role": "user", "content": "Look it up."})
}

fn call(id: &str) -> Value {
    json!({
        "type": "function_call",
        "assistantMessageId": format!("a_{id}"),
        "callId": id,
        "callIdSource": "provider",
        "name": "lookup",
        "arguments": "{}",
    })
}

fn result(id: &str, output: &Value, flag: &Value) -> Value {
    json!({"type": "function_call_output", "callId": id, "output": output, "isError": flag})
}

fn signed(mut node: Value) -> Value {
    node["providerState"] = json!([
        {"type": "google.thought_signature", "signature": "b3BhcXVl", "encoding": "base64"}
    ]);
    node
}

fn ask(items: Value) -> Value {
    json!({"model": "target", "maxOutputTokens": 64, "input": items})
}

fn analyze(request: &Value, policy: &str) -> FidelityReport {
    let mut request = request.clone();
    request["fidelity"] = json!(policy);
    let request = CanonicalResponseRequest::from_value(request).unwrap();
    analyze_native_request("openai", "openai.responses", &request).unwrap()
}

fn found(report: &FidelityReport) -> Vec<(&str, &str)> {
    report
        .issues
        .iter()
        .map(|issue| {
            (
                issue.code.as_deref().unwrap_or(issue.feature.as_str()),
                issue.path.as_str(),
            )
        })
        .collect()
}

fn encode(request: &Value, gateway: bool) -> Result<Value, RouterError> {
    let policy = NativePolicy {
        provider: "openai".into(),
        dialect: "openai.responses".into(),
        model: "target".into(),
        catalogue_model: None,
        max_output_tokens: Some(64),
        messages_wire: None,
        caller_cache_placement: false,
        messages_thinking_origin: MessagesThinkingOrigin::Anthropic,
        request_contract_id: None,
        reviewed_chat: false,
        exact_reasoning_aliases: false,
        chat_media: None,
        responses_cache: None,
        chat_wire: None,
    };
    let encode = if gateway {
        encode_gateway_request
    } else {
        encode_request
    };
    encode(request, &policy).map(|body| body["input"].clone())
}

#[test]
fn a_failed_tool_result_says_so_in_its_text() {
    let text = |text: &str| json!({"type": "input_text", "text": text});
    for (output, sent) in [
        (json!("not found"), json!("Error: not found")),
        (json!(""), json!("Error")),
        (
            json!([text("not found")]),
            json!([text("Error:"), text("not found")]),
        ),
    ] {
        let request = ask(json!([
            user(),
            call("call_1"),
            result("call_1", &output, &json!(true))
        ]));
        let item = &encode(&request, false).unwrap()[2];
        assert_eq!(item["output"], sent);
        assert!(item.get("is_error").is_none());
    }
}

#[test]
fn failed_tool_results_are_reported_once() {
    let failed = |id: &str| result(id, &json!("not found"), &json!(true));
    let request = ask(json!([
        user(),
        call("call_1"),
        failed("call_1"),
        call("call_2"),
        failed("call_2")
    ]));
    let mut opening = ask(json!([user()]));
    opening["instructions"] = json!([call("call_1"), failed("call_1")]);
    for policy in POLICIES {
        for (request, path) in [
            (&request, "$.input[2].isError"),
            (&opening, "$.instructions[1].isError"),
        ] {
            let report = analyze(request, policy);
            assert_eq!(report.fidelity, Fidelity::LosslessTransform);
            assert_eq!(
                found(&report),
                [("provider.openai.tool_error_flag_inlined", path)]
            );
        }
    }
}

#[test]
fn a_tool_result_that_did_not_fail_is_left_as_it_is() {
    for flag in [json!(false), Value::Null] {
        let request = ask(json!([
            user(),
            call("call_1"),
            result("call_1", &json!("found"), &flag)
        ]));
        assert_eq!(found(&analyze(&request, "strict")), []);
        assert_eq!(encode(&request, false).unwrap()[2]["output"], "found");
    }
}

#[test]
fn another_gateway_is_told_that_a_tool_failed() {
    for flag in [true, false] {
        let request = ask(json!([
            user(),
            call("call_1"),
            result("call_1", &json!("not found"), &json!(flag))
        ]));
        let item = &encode(&request, true).unwrap()[2];
        assert_eq!(item["output"], "not found");
        assert_eq!(item["is_error"], flag);
    }
}

#[test]
fn strict_refuses_a_signed_tool_call_by_name_and_another_gateway_gets_it() {
    let request = ask(json!([user(), signed(call("call_1"))]));
    let Err(RouterError::FidelityError(refused)) = encode(&request, false) else {
        panic!("a Responses provider was sent another provider's signed call");
    };
    assert_eq!(refused.issues[0].feature, "signed tool call");
    assert_eq!(refused.issues[0].path, "$.input[1].providerState");
    assert_eq!(
        encode(&request, true).unwrap()[1]["extra_content"],
        json!({"google": {"thought_signature": "b3BhcXVl"}})
    );
}

#[test]
fn best_effort_sends_a_signed_tool_call_without_its_signature_and_reports_it_once() {
    let mut request = ask(json!([
        user(),
        signed(call("call_1")),
        result("call_1", &json!("found"), &Value::Null),
        signed(call("call_2"))
    ]));
    let report = analyze(&request, "best_effort");
    assert_eq!(report.fidelity, Fidelity::LosslessTransform);
    assert_eq!(
        found(&report),
        [(
            "provider.openai.tool_call_signature_omitted",
            "$.input[1].providerState"
        )]
    );
    let reason = report.issues[0].reason.as_deref().unwrap();
    assert!(reason.contains("2 signed tool calls are sent without it"));
    request["fidelity"] = json!("best_effort");
    let sent = json!({"type":"function_call","call_id":"call_1","name":"lookup","arguments":"{}"});
    assert_eq!(encode(&request, false).unwrap()[1], sent);
}

#[test]
fn a_signature_left_off_text_is_reported_once() {
    let part = signed(json!({"type": "output_text", "text": "Looking.", "annotations": []}));
    let other = signed(json!({"type": "output_text", "text": "Found.", "annotations": []}));
    let text = |id: &str, part: &Value| json!({"type": "message", "role": "assistant", "assistantMessageId": id, "content": [part]});
    let request = ask(json!([
        user(),
        text("a1", &part),
        user(),
        text("a2", &other)
    ]));
    for policy in POLICIES {
        let report = analyze(&request, policy);
        assert_eq!(report.fidelity, Fidelity::LosslessTransform);
        assert_eq!(
            found(&report),
            [(
                "provider.openai.text_signature_omitted",
                "$.input[1].content[0].providerState"
            )]
        );
        let reason = report.issues[0].reason.as_deref().unwrap();
        assert!(reason.contains("2 signed content parts are sent without it"));
    }
    assert!(
        !encode(&request, false)
            .unwrap()
            .to_string()
            .contains("b3BhcXVl")
    );
}
