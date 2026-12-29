//! What a Chat client sends back of an earlier answer beside its text and calls: the router's
//! `reasoning_details`, a plain reasoning echo, and state another gateway added. The TypeScript
//! references are `codecs/src/openai-chat/reasoning-details.test.ts` and
//! `codecs/src/openai-chat/decode-request.test.ts`.
use serde_json::{Value, json};
use tokedex_codecs::canonical::{
    AnalysisContract, MessagesThinkingOrigin, analyze_native_request_with_policy,
};
use tokedex_codecs::public_wire::decode_chat_request;
use tokedex_core::ir::{CanonicalResponseRequest, Fidelity};

const CIPHERTEXT: &str = "opaque-λ-\"-\\-bytes";
const ECHOED: &str = "provider.openai.reasoning_echo_omitted";

fn with_assistant(fields: Value) -> Result<Value, String> {
    let mut assistant = json!({"role": "assistant", "content": "Done."});
    for (field, value) in fields.as_object().unwrap() {
        assistant[field] = value.clone();
    }
    let body = json!({"model": "m", "messages": [
        {"role": "user", "content": "Think."}, assistant, {"role": "user", "content": "Again?"},
    ]});
    decode_chat_request(&body)
        .map(|request| serde_json::to_value(request).unwrap())
        .map_err(|error| error.to_string())
}

/// A tagged entry of `reasoning_details`.
fn detail(kind: &str, format: &str, fields: Value) -> Value {
    let mut entry = json!({"type": kind, "format": format, "tokedex": {
        "provider": "invented-provider", "continuation_domain": "invented.conversation", "model": "invented-model",
    }});
    for (field, value) in fields.as_object().unwrap() {
        entry[field] = value.clone();
    }
    entry
}

fn openai(kind: &str, fields: Value) -> Value {
    detail(kind, "openai-responses-v1", fields)
}

/// The reasoning items `details` decode to.
fn reasoning(details: Value) -> Result<Vec<Value>, String> {
    let request = with_assistant(json!({ "reasoning_details": details }))?;
    assert_eq!(request["extensions"], Value::Null);
    let input = request["input"].as_array().unwrap();
    let answer = input
        .iter()
        .find(|item| item["role"] == "assistant")
        .unwrap();
    Ok(input
        .iter()
        .filter(|item| item["type"] == "reasoning")
        .map(|item| {
            assert_eq!(item["assistantMessageId"], answer["assistantMessageId"]);
            assert_eq!(
                item["extensions"]["tokedex.reasoning-origin"],
                json!({"provider": "invented-provider", "continuationDomain": "invented.conversation", "model": "invented-model"})
            );
            item.clone()
        })
        .collect())
}

#[test]
fn encrypted_responses_reasoning_comes_back_as_one_item_with_its_origin() {
    let items = reasoning(json!([
        openai(
            "reasoning.summary",
            json!({"id": "rs_1", "summary": "Plan.", "index": 0})
        ),
        openai(
            "reasoning.text",
            json!({"id": "rs_1", "text": "Thought.", "index": 1})
        ),
        openai(
            "reasoning.encrypted",
            json!({"id": "rs_1", "data": CIPHERTEXT, "index": 2})
        ),
        openai(
            "reasoning.encrypted",
            json!({"id": "rs_2", "data": "second"})
        ),
    ]))
    .unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["encryptedContent"], CIPHERTEXT);
    assert_eq!(
        items[0]["providerState"],
        json!([{"type": "openai.reasoning", "itemId": "rs_1", "encryptedContent": CIPHERTEXT}])
    );
    assert_eq!(
        items[0]["summary"],
        json!([{"type": "summary_text", "text": "Plan."}])
    );
    assert_eq!(
        items[0]["content"],
        json!([{"type": "reasoning_text", "text": "Thought."}])
    );
    assert_eq!(
        (&items[1]["id"], &items[1]["summary"]),
        (&json!("rs_2"), &json!([]))
    );
}

#[test]
fn signed_and_redacted_thinking_comes_back_as_the_state_its_provider_reads() {
    for (format, signed, redacted) in [
        (
            "anthropic-claude-v1",
            "anthropic.thinking",
            "anthropic.redacted_thinking",
        ),
        (
            "bedrock-converse-v1",
            "bedrock.reasoning",
            "bedrock.redacted_reasoning",
        ),
    ] {
        let items = reasoning(json!([
            detail(
                "reasoning.text",
                format,
                json!({"text": "Thought.", "signature": CIPHERTEXT})
            ),
            detail(
                "reasoning.encrypted",
                format,
                json!({"data": "cmVkYWN0ZWQ="})
            ),
        ]))
        .unwrap();
        let states: Vec<_> = items
            .iter()
            .map(|item| item["providerState"].clone())
            .collect();
        assert_eq!(
            states,
            [
                json!([{"type": signed, "signature": CIPHERTEXT}]),
                json!([{"type": redacted, "data": "cmVkYWN0ZWQ="}]),
            ]
        );
        assert_eq!(
            items[0]["content"],
            json!([{"type": "reasoning_text", "text": "Thought."}])
        );
    }
}

#[test]
fn malformed_reasoning_details_are_refused_where_they_are_wrong() {
    let encrypted = |fields: Value| openai("reasoning.encrypted", fields);
    let whole = json!({"id": "rs_1", "data": "x"});
    let mut elsewhere = encrypted(json!({"id": "rs_2", "data": "x"}));
    elsewhere["tokedex"]["provider"] = json!("other-provider");
    let mut untagged = encrypted(whole.clone());
    untagged["tokedex"] = json!({"provider": "invented-provider"});
    for (details, expected) in [
        (json!([encrypted(whole.clone()), elsewhere]), "[1].tokedex"),
        (json!([untagged]), "[0].tokedex"),
        (
            json!([openai(
                "reasoning.summary",
                json!({"id": "rs_1", "summary": "Plan."})
            )]),
            "no encrypted entry",
        ),
        (json!([encrypted(json!({"data": "x"}))]), "[0].id"),
        (
            json!([encrypted(json!({"id": "rs_1", "data": "x", "index": -1}))]),
            "[0].index",
        ),
        (
            json!([encrypted(
                json!({"id": "rs_1", "data": "x", "future": true})
            )]),
            "[0].future",
        ),
        (
            json!([detail("reasoning.encrypted", "future-v1", whole)]),
            "[0].format",
        ),
        (
            json!([detail(
                "reasoning.encrypted",
                "bedrock-converse-v1",
                json!({"data": "not base64!"})
            )]),
            "[0].data",
        ),
        (
            json!([detail(
                "reasoning.text",
                "anthropic-claude-v1",
                json!({"text": "Thought."})
            )]),
            "[0].signature",
        ),
    ] {
        let error = reasoning(details.clone()).unwrap_err();
        assert!(error.contains(expected), "{details}: {error}");
    }
}

fn ingress(fields: Value) -> Value {
    with_assistant(fields).unwrap()["extensions"]["tokedex.chat-public"].clone()
}

#[test]
fn a_plain_reasoning_echo_can_be_replayed_only_from_the_field_the_router_sends_it_in() {
    let echo = |replayable: bool| json!({"unsignedReasoningEcho": true, "replayable": replayable});
    assert_eq!(ingress(json!({"reasoning_content": "plan"})), echo(true));
    assert_eq!(ingress(json!({"reasoning_text": "plan"})), echo(false));
    assert_eq!(
        ingress(json!({"reasoning_content": "plan", "reasoning_wire_field": "reasoning_text"})),
        echo(false)
    );
}

#[test]
fn state_the_canonical_request_has_no_place_for_is_marked_to_be_refused() {
    let call = |fields: Value| {
        let mut call = json!({"id": "call_1", "type": "function", "function": {"name": "lookup", "arguments": "{}"}});
        for (field, value) in fields.as_object().unwrap() {
            call[field] = value.clone();
        }
        json!({"content": null, "tool_calls": [call]})
    };
    let refused = json!({"unrepresentableAssistantFields": true});
    for state in [
        json!({"signature": "signed"}),
        json!({"reasoning_opaque": "opaque"}),
        json!({"audio": {"id": "audio_1"}}),
        json!({"reasoning_details": [{"type": "reasoning.text", "text": "another gateway's"}]}),
        json!({"annotations": [{"type": "url_citation"}]}),
        json!({"content": [{"type": "text", "text": "Done.", "signature": "signed"}]}),
        call(json!({"thought_signature": "signed"})),
        call(json!({"index": 1})),
        call(json!({"extra_content": {"other": {"signature": "signed"}}})),
        // Beside a readable echo too.
        json!({"reasoning_content": "plan", "thinking_blocks": [{"type": "thinking"}]}),
    ] {
        assert_eq!(ingress(state.clone()), refused, "{state}");
    }
    assert_eq!(
        ingress(call(
            json!({"index": 0, "extra_content": {"google": {"thought_signature": "c2ln"}}})
        )),
        Value::Null
    );
}

#[test]
fn the_members_an_answer_left_empty_say_nothing() {
    for empty in [
        json!({"signature": null}),
        json!({"reasoning_content": null, "reasoning_text": null}),
        json!({"annotations": [], "reasoning_details": []}),
        json!({"function_call": null, "audio": null, "refusal": null}),
    ] {
        assert_eq!(ingress(empty.clone()), Value::Null, "{empty}");
    }
}

#[test]
fn a_chat_host_that_takes_no_reasoning_text_is_noted_and_one_that_does_is_sent_it() {
    let noted = |fields: Value, takes_echo: bool| {
        let mut request = with_assistant(fields).unwrap();
        request["fidelity"] = json!("strict");
        let contract = AnalysisContract {
            request_id: "openai.chat-completions.request.v1",
            origin: MessagesThinkingOrigin::Anthropic,
            reviewed_chat: takes_echo,
            preserves_messages: false,
            leading_system_message: false,
            original_image_detail: false,
        };
        let report = analyze_native_request_with_policy(
            "fixture-host",
            "openai.chat-completions",
            &CanonicalResponseRequest::from_value(request).unwrap(),
            None,
            None,
            Some(contract),
            None,
        )
        .unwrap();
        assert_ne!(report.fidelity, Fidelity::Unsupported, "{report:?}");
        report
            .issues
            .iter()
            .filter(|issue| issue.code.as_deref() == Some(ECHOED))
            .count()
    };
    let echo = json!({"reasoning_content": "plan"});
    assert_eq!(noted(echo.clone(), false), 1);
    assert_eq!(noted(echo, true), 0);
    assert_eq!(noted(json!({}), false), 0);
}
