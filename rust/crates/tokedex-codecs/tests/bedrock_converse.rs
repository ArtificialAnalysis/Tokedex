//! The Bedrock Converse codec, case for case with the TypeScript codec's tests,
//! and the shared `amazon-bedrock` conformance vectors. Every body here is
//! invented: no recorded provider bytes, no real model id.
use serde_json::{Value, json};
use std::collections::BTreeMap;
use tokedex_codecs::bedrock_converse::{
    ConverseStream, ConverseWire, PROFILE_ID, analyze, decode_response, encode, profile,
    stream_event,
};
use tokedex_core::errors::{ProviderErrorSubkind, RouterError};
use tokedex_core::ir::{Fidelity, FidelityPolicy};
use tokedex_core::provider_utils::aws_event_stream::{AwsEventStreamHeader, AwsEventStreamMessage};

const MODEL: &str = "fixture-converse-model";
const POLICIES: [FidelityPolicy; 2] = [FidelityPolicy::Strict, FidelityPolicy::BestEffort];
const NAMED: ConverseWire = ConverseWire {
    named_tool_choice: true,
    tool_result_status: false,
};
const STATUS: ConverseWire = ConverseWire {
    named_tool_choice: false,
    tool_result_status: true,
};

fn request(input: Value, rest: Value) -> Value {
    let mut value = json!({"model": MODEL, "input": input});
    for (key, field) in rest.as_object().cloned().unwrap_or_default() {
        value[key] = field;
    }
    value
}

fn tool() -> Value {
    json!({"type": "function", "name": "lookup", "description": "Find a fixture", "parameters": {"type": "object", "properties": {"q": {"type": "string"}}}})
}

fn body(value: &Value, wire: ConverseWire) -> Value {
    encode(value, wire).unwrap_or_else(|error| panic!("{error:?}"))
}

#[test]
fn history_in_instructions_opens_the_conversation_and_is_refused_where_it_was_written() {
    let turn = |signature: &str| {
        json!([
            {"type": "message", "role": "developer", "content": "Be brief."},
            {"type": "message", "role": "user", "content": "Look it up."},
            {"type": "reasoning", "assistantMessageId": "am_1", "summary": [],
                "content": [{"type": "reasoning_text", "text": "Plan."}],
                "providerState": [{"type": signature, "signature": "signed"}]},
            {"type": "function_call", "assistantMessageId": "am_1", "callId": "call_1",
                "callIdSource": "provider", "name": "lookup", "arguments": "{}"},
            {"type": "function_call_output", "callId": "call_1", "output": "found"},
        ])
    };
    let history = turn("bedrock.reasoning");
    let apart = request(
        json!("Go on."),
        json!({"instructions": history, "tools": [tool()]}),
    );
    let mut items = history.as_array().unwrap().clone();
    items.push(json!({"type": "message", "role": "user", "content": "Go on."}));
    let joined = request(json!(items), json!({"tools": [tool()]}));
    let sent = body(&apart, ConverseWire::default());
    assert_eq!(sent, body(&joined, ConverseWire::default()));
    assert_eq!(sent["system"], json!([{"text": "Be brief."}]));
    assert_eq!(sent["messages"].as_array().unwrap().len(), 3);

    let foreign = request(
        json!("Go on."),
        json!({"instructions": turn("anthropic.thinking"), "tools": [tool()]}),
    );
    let (report, _) = analyze(&foreign, FidelityPolicy::Strict, ConverseWire::default());
    assert_eq!(report.fidelity, Fidelity::Unsupported);
    assert_eq!(report.issues[0].path, "$.instructions[2].providerState");
}

#[test]
fn a_call_the_model_made_itself_loses_nothing_and_one_a_program_made_loses_its_caller() {
    let called = |caller: Value| {
        request(
            json!([
                {"type": "message", "role": "user", "content": "Look it up."},
                {"type": "function_call", "assistantMessageId": "am_1", "callId": "call_1",
                    "callIdSource": "provider", "name": "lookup", "arguments": "{}", "caller": caller},
                {"type": "function_call_output", "callId": "call_1", "output": "found", "caller": caller},
            ]),
            json!({"tools": [tool()]}),
        )
    };
    let direct = called(json!({"type": "direct"}));
    for policy in POLICIES {
        let (report, _) = analyze(&direct, policy, ConverseWire::default());
        assert_ne!(report.fidelity, Fidelity::Unsupported, "{report:?}");
    }
    body(&direct, ConverseWire::default());
    let program = called(json!({"type": "program", "callerId": "prog_1"}));
    for path in ["$.input[1]", "$.input[2].caller"] {
        assert_eq!(
            left_out(&program, path),
            body(&direct, ConverseWire::default())
        );
    }
}

// Refused at both fidelities, with the issue at `path`.
#[track_caller]
fn refused_with(value: &Value, path: &str, wire: ConverseWire) {
    for policy in POLICIES {
        let (report, _) = analyze(value, policy, wire);
        assert_eq!(report.fidelity, Fidelity::Unsupported, "{policy:?} {path}");
        assert!(
            report
                .issues
                .iter()
                .any(|issue| issue.path == path && issue.reason.is_some()),
            "{policy:?}: {:?}",
            report.issues
        );
        assert!(
            report
                .issues
                .iter()
                .all(|issue| issue.provider_profile_id.as_deref() == Some(PROFILE_ID))
        );
        assert!(report.degradations.is_empty());
    }
    match encode(value, wire) {
        Err(RouterError::FidelityError(error)) => {
            assert!(
                error.issues.iter().any(|issue| issue.path == path),
                "{:?}",
                error.issues
            )
        }
        other => panic!("{path}: expected a fidelity refusal, got {other:?}"),
    }
}

#[track_caller]
fn refused(value: &Value, path: &str) {
    refused_with(value, path, ConverseWire::default());
}

/// Strict refuses it at `path`. Best effort sends the conversation without it and says so once.
#[track_caller]
fn left_out(value: &Value, path: &str) -> Value {
    let wire = ConverseWire::default();
    let (report, _) = analyze(value, FidelityPolicy::Strict, wire);
    assert_eq!(report.fidelity, Fidelity::Unsupported, "{path}");
    assert!(
        report.issues.iter().any(|issue| issue.path == path),
        "{:?}",
        report.issues
    );
    let (report, _) = analyze(value, FidelityPolicy::BestEffort, wire);
    let codes: Vec<_> = report
        .degradations
        .iter()
        .map(|loss| (loss.path.as_str(), loss.code.as_str()))
        .collect();
    assert_eq!(
        codes,
        [(
            "$.input",
            "provider.degradation.bedrock.conversation_detail_omitted"
        )]
    );
    let mut value = value.clone();
    value["fidelity"] = json!("best_effort");
    body(&value, wire)
}

fn buffered() -> Value {
    json!({
        "output": {"message": {"role": "assistant", "content": [
            {"reasoningContent": {"reasoningText": {"text": "Think about the fixture.", "signature": "fixture-signature-1"}}},
            {"reasoningContent": {"redactedContent": "cmVkYWN0ZWQtZml4dHVyZQ=="}},
            {"text": "Looking it up."},
            {"toolUse": {"toolUseId": "tooluse_fixture_1", "name": "lookup", "input": {"q": "fixture"}}}
        ]}},
        "stopReason": "tool_use",
        "usage": {"inputTokens": 10, "outputTokens": 20, "totalTokens": 37, "cacheReadInputTokens": 4, "cacheWriteInputTokens": 3},
        "metrics": {"latencyMs": 5}
    })
}

fn with(mut base: Value, key: &str, value: Value) -> Value {
    base[key] = value;
    base
}

fn text_only(stop_reason: &str) -> Value {
    with(
        with(
            buffered(),
            "output",
            json!({"message": {"role": "assistant", "content": [{"text": "x"}]}}),
        ),
        "stopReason",
        json!(stop_reason),
    )
}

// ── Request encoding ────────────────────────────────────────────────────

#[test]
fn puts_system_text_first_keeps_user_text_and_inline_images_and_sends_inference_controls_without_the_model()
 {
    let value = request(
        json!([
            {"type": "message", "role": "system", "content": "Be brief."},
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "What is this?"}, {"type": "input_image", "source": {"type": "base64", "mediaType": "image/png", "data": "iVBORw0K"}}]},
            {"type": "message", "role": "assistant", "assistantMessageId": "am_1", "content": [{"type": "output_text", "text": "A fixture.", "annotations": []}]},
            {"type": "message", "role": "user", "content": "Thanks."}
        ]),
        json!({"instructions": "You are a fixture.", "maxOutputTokens": 2048, "temperature": 0.2, "topP": 0.9, "stop": "END", "store": false, "truncation": "disabled"}),
    );
    assert_eq!(
        body(&value, ConverseWire::default()),
        json!({
            "system": [{"text": "You are a fixture."}, {"text": "Be brief."}],
            "messages": [
                {"role": "user", "content": [{"text": "What is this?"}, {"image": {"format": "png", "source": {"bytes": "iVBORw0K"}}}]},
                {"role": "assistant", "content": [{"text": "A fixture."}]},
                {"role": "user", "content": [{"text": "Thanks."}]}
            ],
            "inferenceConfig": {"maxTokens": 2048, "temperature": 0.2, "topP": 0.9, "stopSequences": ["END"]}
        })
    );
}

#[test]
fn refuses_every_control_converse_has_no_carrier_for_at_both_fidelities_with_a_reason() {
    for (extra, path) in [
        (json!({"seed": 7}), "$.seed"),
        (json!({"topK": 40}), "$.topK"),
        (json!({"frequencyPenalty": 0.5}), "$.frequencyPenalty"),
        (json!({"presencePenalty": 0.5}), "$.presencePenalty"),
        (json!({"logprobs": {"topLogprobs": 2}}), "$.logprobs"),
        (json!({"logitBias": {"a": 1}}), "$.logitBias"),
        (json!({"store": true}), "$.store"),
        (json!({"reasoning": {"effort": "low"}}), "$.reasoning"),
        (
            json!({"text": {"format": {"type": "json_object"}}}),
            "$.text.format",
        ),
        (json!({"candidateCount": 2}), "$.candidateCount"),
        (json!({"parallelToolCalls": false}), "$.parallelToolCalls"),
        (
            json!({"include": ["message.output_text.logprobs"]}),
            "$.include",
        ),
        (
            json!({"streamOptions": {"includeUsage": false}}),
            "$.streamOptions.includeUsage",
        ),
        (json!({"user": "u"}), "$.user"),
    ] {
        refused(&request(json!("hi"), extra), path);
    }
    // Asking for encrypted reasoning asks for nothing: Converse returns its signatures.
    for nothing in [
        json!({"include": ["reasoning.encrypted_content"]}),
        json!({"logprobs": {"enabled": false}}),
    ] {
        let (report, _) = analyze(
            &request(json!("hi"), nothing),
            FidelityPolicy::Strict,
            ConverseWire::default(),
        );
        assert_eq!(report.fidelity, Fidelity::Native);
    }
}

#[test]
fn drops_a_prompt_cache_hint_at_best_effort_and_refuses_it_under_strict() {
    let hinted = request(json!("hi"), json!({"promptCache": {"key": "k"}}));
    let code = "provider.degradation.bedrock.prompt_cache_hint_omitted";
    let (strict, _) = analyze(&hinted, FidelityPolicy::Strict, ConverseWire::default());
    assert_eq!(strict.fidelity, Fidelity::Unsupported);
    assert_eq!(strict.issues.len(), 1);
    assert_eq!(strict.issues[0].code.as_deref(), Some(code));
    assert_eq!(strict.issues[0].path, "$.promptCache");
    let (dropped, _) = analyze(&hinted, FidelityPolicy::BestEffort, ConverseWire::default());
    assert!(dropped.issues.is_empty());
    assert_eq!(dropped.degradations.len(), 1);
    assert_eq!(dropped.degradations[0].code, code);
    assert_eq!(dropped.degradations[0].path, "$.promptCache");
    assert_eq!(
        body(&hinted, ConverseWire::default()),
        body(&request(json!("hi"), json!({})), ConverseWire::default())
    );
}

#[test]
fn drops_what_a_messages_caller_sends_for_anthropic_alone_at_best_effort_and_refuses_it_under_strict()
 {
    let mark = |mut value: Value, marked: bool| {
        if marked {
            value["promptCacheBreakpoint"] = json!({"type": "prompt_cache_breakpoint"});
        }
        value
    };
    let history = |marked: bool| {
        request(
            json!([
                {"type": "message", "role": "system", "content": [mark(json!({"type": "input_text", "text": "Be brief."}), marked)]},
                {"type": "message", "role": "user", "content": [
                    mark(json!({"type": "input_text", "text": "go"}), marked),
                    mark(json!({"type": "input_image", "source": {"type": "base64", "mediaType": "image/png", "data": "iVBORw0K"}}), marked)
                ]},
                {"type": "function_call", "assistantMessageId": "am_1", "callId": "c1", "callIdSource": "provider", "name": "lookup", "arguments": "{}"},
                mark(json!({"type": "function_call_output", "callId": "c1", "output": [mark(json!({"type": "input_text", "text": "ok"}), marked)]}), marked)
            ]),
            json!({"tools": [mark(tool(), marked)]}),
        )
    };
    let bare = || request(json!("hi"), json!({}));
    for (sent, bare, name, path) in [
        (
            request(
                json!("hi"),
                json!({"providerOptions": {"anthropic": {"betas": ["fixture-beta"]}}}),
            ),
            bare(),
            "public_beta_omitted",
            "$.providerOptions.anthropic.betas",
        ),
        (
            history(true),
            history(false),
            "cache_control_omitted",
            "$.promptCacheBreakpoint",
        ),
        (
            request(json!("hi"), json!({"metadata": {"user_id": "fixture"}})),
            bare(),
            "request_metadata_omitted",
            "$.metadata",
        ),
        (
            request(
                json!("hi"),
                json!({"contextManagement": [{"type": "clear_thinking_20251015"}]}),
            ),
            bare(),
            "context_management_noop",
            "$.contextManagement",
        ),
    ] {
        let code = format!("provider.degradation.bedrock.{name}");
        let (strict, _) = analyze(&sent, FidelityPolicy::Strict, ConverseWire::default());
        assert_eq!(strict.fidelity, Fidelity::Unsupported, "{name}");
        assert_eq!(strict.issues.len(), 1, "{name}: {:?}", strict.issues);
        assert_eq!(
            (strict.issues[0].code.as_deref(), &*strict.issues[0].path),
            (Some(&*code), path)
        );
        let (dropped, _) = analyze(&sent, FidelityPolicy::BestEffort, ConverseWire::default());
        assert!(dropped.issues.is_empty(), "{name}: {:?}", dropped.issues);
        assert_eq!(dropped.degradations.len(), 1, "{name}");
        assert_eq!(
            (
                &*dropped.degradations[0].code,
                &*dropped.degradations[0].path
            ),
            (&*code, path)
        );
        assert_eq!(
            body(&sent, ConverseWire::default()),
            body(&bare, ConverseWire::default()),
            "{name}"
        );
    }
    refused(
        &request(
            json!("hi"),
            json!({"providerOptions": {"anthropic": {"container": "fixture"}}}),
        ),
        "$.providerOptions.anthropic",
    );
}

#[test]
fn sends_an_instruction_inside_the_conversation_as_text_in_the_user_turn_beside_it() {
    let user = |text: &str| json!({"type": "message", "role": "user", "content": text});
    let system = |text: &str| json!({"type": "message", "role": "system", "content": text});
    let assistant = || json!({"type": "message", "role": "assistant", "assistantMessageId": "am_1", "content": "ok"});
    let call = || json!({"type": "function_call", "assistantMessageId": "am_c", "callId": "c1", "callIdSource": "provider", "name": "lookup", "arguments": "{}"});
    let result = || json!({"type": "function_call_output", "callId": "c1", "output": "found"});
    let turn = |role: &str, texts: &[&str]| {
        let content: Vec<_> = texts.iter().map(|text| json!({"text": text})).collect();
        json!({"role": role, "content": content})
    };
    let after_call = || {
        json!([
            turn("user", &["a"]),
            {"role": "assistant", "content": [{"toolUse": {"toolUseId": "c1", "name": "lookup", "input": {}}}]},
            {"role": "user", "content": [{"toolResult": {"toolUseId": "c1", "content": [{"text": "found"}]}}, {"text": "Later."}]}
        ])
    };
    let code = "provider.degradation.bedrock.non_leading_instruction_hoisted";
    for (input, leading, messages) in [
        // After the user's last message, as Claude Code sends one.
        (
            json!([user("a"), system("Later.")]),
            Value::Null,
            json!([turn("user", &["a", "Later."])]),
        ),
        (
            json!([user("a"), system("Later."), assistant(), user("b")]),
            Value::Null,
            json!([
                turn("user", &["a", "Later."]),
                turn("assistant", &["ok"]),
                turn("user", &["b"])
            ]),
        ),
        (
            json!([user("a"), assistant(), system("Later."), user("b")]),
            Value::Null,
            json!([
                turn("user", &["a"]),
                turn("assistant", &["ok"]),
                turn("user", &["Later.", "b"])
            ]),
        ),
        // Tool results come first in their turn.
        (
            json!([user("a"), call(), system("Later."), result()]),
            Value::Null,
            after_call(),
        ),
        (
            json!([user("a"), call(), result(), system("Later.")]),
            Value::Null,
            after_call(),
        ),
        // A trailing assistant turn is a prefill, which a user turn would end.
        (
            json!([user("a"), assistant(), system("Later.")]),
            json!([{"text": "Later."}]),
            json!([turn("user", &["a"]), turn("assistant", &["ok"])]),
        ),
        // Blank text is not sent: Converse refuses it.
        (
            json!([user("a"), system(" ")]),
            Value::Null,
            json!([turn("user", &["a"])]),
        ),
    ] {
        let sent = request(input, json!({"tools": [tool()]}));
        let (strict, _) = analyze(&sent, FidelityPolicy::Strict, ConverseWire::default());
        assert_eq!(strict.fidelity, Fidelity::Unsupported);
        assert_eq!(strict.issues.len(), 1, "{:?}", strict.issues);
        assert_eq!(
            (strict.issues[0].code.as_deref(), &*strict.issues[0].path),
            (Some(code), "$.input")
        );
        let (dropped, _) = analyze(&sent, FidelityPolicy::BestEffort, ConverseWire::default());
        assert_eq!(dropped.degradations.len(), 1);
        assert_eq!(dropped.degradations[0].code, code);
        let sent = body(&sent, ConverseWire::default());
        assert_eq!((&sent["system"], &sent["messages"]), (&leading, &messages));
    }
}

#[test]
fn sends_no_blank_assistant_text_which_converse_refuses() {
    let history = |text: Option<&str>| {
        let mut items = vec![json!({"type": "message", "role": "user", "content": "a"})];
        items.extend(text.map(|text| json!({"type": "message", "role": "assistant", "assistantMessageId": "am_1", "content": text})));
        items.push(json!({"type": "function_call", "assistantMessageId": "am_1", "callId": "c1", "callIdSource": "provider", "name": "lookup", "arguments": "{}"}));
        items.push(json!({"type": "function_call_output", "callId": "c1", "output": "found"}));
        body(
            &request(json!(items), json!({"tools": [tool()]})),
            ConverseWire::default(),
        )
    };
    for text in ["", " \n"] {
        assert_eq!(history(Some(text)), history(None));
    }
    assert_ne!(history(Some("Looking.")), history(None));
}

#[test]
fn treats_a_control_with_no_member_set_as_asking_for_nothing() {
    for extra in [
        json!({"reasoning": {}}),
        json!({"reasoning": {"effort": null}}),
        json!({"promptCache": {"key": null}}),
    ] {
        let (report, _) = analyze(
            &request(json!("hi"), extra),
            FidelityPolicy::Strict,
            ConverseWire::default(),
        );
        assert_eq!(report.fidelity, Fidelity::Native);
    }
}

#[test]
fn refuses_remote_and_unsupported_images_and_files() {
    refused(
        &request(
            json!([{"type": "message", "role": "user", "content": [{"type": "input_image", "source": {"type": "url", "url": "https://example.invalid/a.png"}}]}]),
            json!({}),
        ),
        "$.input[0].content[0].source",
    );
    refused(
        &request(
            json!([{"type": "message", "role": "user", "content": [{"type": "input_image", "source": {"type": "base64", "mediaType": "image/tiff", "data": "AAAA"}}]}]),
            json!({}),
        ),
        "$.input[0].content[0].source.mediaType",
    );
    refused(
        &request(
            json!([{"type": "message", "role": "user", "content": [{"type": "input_file", "source": {"type": "base64", "mediaType": "application/pdf", "data": "AAAA"}}]}]),
            json!({}),
        ),
        "$.input[0].content[0]",
    );
}

#[test]
fn maps_tools_and_tool_choice_and_a_named_choice_needs_its_reviewed_wire_fact() {
    let tools = json!([tool()]);
    let spec = json!({"toolSpec": {"name": "lookup", "description": "Find a fixture", "inputSchema": {"json": tool()["parameters"]}}});
    let config = |rest: Value, wire| body(&request(json!("hi"), rest), wire)["toolConfig"].clone();
    assert_eq!(
        config(json!({"tools": tools}), ConverseWire::default()),
        json!({"tools": [spec]})
    );
    assert_eq!(
        config(
            json!({"tools": tools, "toolChoice": "auto"}),
            ConverseWire::default()
        ),
        json!({"tools": [spec]})
    );
    assert_eq!(
        config(
            json!({"tools": tools, "toolChoice": "required"}),
            ConverseWire::default()
        ),
        json!({"tools": [spec], "toolChoice": {"any": {}}})
    );
    let named = request(
        json!("hi"),
        json!({"tools": tools, "toolChoice": {"type": "function", "name": "lookup"}}),
    );
    assert_eq!(
        body(&named, NAMED)["toolConfig"],
        json!({"tools": [spec], "toolChoice": {"tool": {"name": "lookup"}}})
    );
    refused(&named, "$.toolChoice");
    let (_, features) = analyze(&named, FidelityPolicy::Strict, NAMED);
    assert_eq!(
        features.into_iter().collect::<Vec<_>>(),
        ["tool_choice.named"]
    );
}

#[test]
fn refuses_tool_choice_none_and_sends_tool_history_without_tools_as_text() {
    refused(
        &request(
            json!("hi"),
            json!({"tools": [tool()], "toolChoice": "none"}),
        ),
        "$.toolChoice",
    );
    refused(
        &request(json!("hi"), json!({"toolChoice": "none"})),
        "$.toolChoice",
    );
    let sent = left_out(
        &request(
            json!([
                {"type": "message", "role": "user", "content": "go"},
                {"type": "function_call", "assistantMessageId": "am_1", "callId": "c1", "callIdSource": "provider", "name": "lookup", "arguments": "{}"},
                {"type": "function_call_output", "callId": "c1", "output": "ok"}
            ]),
            json!({}),
        ),
        "$.tools",
    );
    assert_eq!(
        sent["messages"][1]["content"],
        json!([{"text": "Tool call c1 (lookup): {}"}])
    );
    assert_eq!(
        sent["messages"][2]["content"],
        json!([{"text": "Tool result c1: ok"}])
    );
}

#[test]
fn leaves_out_the_program_a_call_or_result_names_and_serves_the_models_own() {
    let turn = |called: Option<&Value>, answered: Option<&Value>| {
        let mut call = json!({"type": "function_call", "assistantMessageId": "a1", "callId": "c1", "callIdSource": "provider", "name": "lookup", "arguments": "{}"});
        let mut output = json!({"type": "function_call_output", "callId": "c1", "output": "found"});
        for (item, caller) in [(&mut call, called), (&mut output, answered)] {
            if let Some(caller) = caller {
                item["caller"] = caller.clone();
            }
        }
        let user = json!({"type": "message", "role": "user", "content": "Hi"});
        request(json!([user, call, output]), json!({"tools": [tool()]}))
    };
    let program = json!({"type": "program", "callerId": "prog_1"});
    let plain = body(&turn(None, None), ConverseWire::default());
    for (called, path) in [
        (turn(Some(&program), None), "$.input[1]"),
        (turn(None, Some(&program)), "$.input[2].caller"),
    ] {
        assert_eq!(left_out(&called, path), plain);
    }
    let direct = json!({"type": "direct"});
    assert_eq!(
        body(&turn(Some(&direct), Some(&direct)), NAMED),
        body(&turn(None, None), NAMED)
    );
}

#[test]
fn sends_a_tool_result_status_only_for_an_error_and_only_where_the_model_takes_it() {
    let history = |is_error: Option<Value>| {
        let mut output =
            json!({"type": "function_call_output", "callId": "c1", "output": "failed"});
        if let Some(flag) = is_error {
            output["isError"] = flag;
        }
        request(
            json!([
                {"type": "message", "role": "user", "content": "go"},
                {"type": "function_call", "assistantMessageId": "am_1", "callId": "c1", "callIdSource": "provider", "name": "lookup", "arguments": "{\"q\":\"x\"}"},
                output
            ]),
            json!({"tools": [tool()]}),
        )
    };
    let result = |value: Value| value["messages"][2]["content"][0].clone();
    // Absent and null are canonically the same, and false says nothing either.
    for flag in [None, Some(Value::Null), Some(json!(false))] {
        for wire in [ConverseWire::default(), STATUS] {
            assert_eq!(
                result(body(&history(flag.clone()), wire)),
                json!({"toolResult": {"toolUseId": "c1", "content": [{"text": "failed"}]}})
            );
        }
    }
    assert_eq!(
        result(body(&history(Some(json!(true))), STATUS)),
        json!({"toolResult": {"toolUseId": "c1", "content": [{"text": "failed"}], "status": "error"}})
    );
    refused(&history(Some(json!(true))), "$.input[2].isError");
}

#[test]
fn merges_same_role_turns_but_never_assistant_turns_with_signed_reasoning() {
    let turn = |id: &str, signed: bool| {
        let mut items = Vec::new();
        if signed {
            items.push(json!({"type": "reasoning", "assistantMessageId": id, "content": [{"type": "reasoning_text", "text": "t"}], "summary": [], "providerState": [{"type": "bedrock.reasoning", "signature": format!("sig-{id}")}]}));
        }
        items.push(json!({"type": "message", "role": "assistant", "assistantMessageId": id, "content": format!("from {id}")}));
        items
    };
    let mut input = vec![
        json!({"type": "message", "role": "user", "content": "a"}),
        json!({"type": "message", "role": "user", "content": "b"}),
    ];
    input.extend(turn("am_1", false));
    input.extend(turn("am_2", false));
    assert_eq!(
        body(&request(json!(input), json!({})), ConverseWire::default())["messages"],
        json!([
            {"role": "user", "content": [{"text": "a"}, {"text": "b"}]},
            {"role": "assistant", "content": [{"text": "from am_1"}, {"text": "from am_2"}]}
        ])
    );
    let mut signed = vec![json!({"type": "message", "role": "user", "content": "a"})];
    signed.extend(turn("am_1", true));
    signed.extend(turn("am_2", false));
    refused(&request(json!(signed), json!({})), "$.input[3]");
}

#[test]
fn refuses_reasoning_it_cannot_replay_unsigned_foreign_or_summarised() {
    let reasoning = |extra: Value| {
        let mut item = json!({"type": "reasoning", "assistantMessageId": "am_1", "content": [{"type": "reasoning_text", "text": "t"}], "summary": []});
        for (key, value) in extra.as_object().cloned().unwrap_or_default() {
            item[key] = value;
        }
        request(
            json!([
                {"type": "message", "role": "user", "content": "a"},
                item,
                {"type": "message", "role": "user", "content": "b"}
            ]),
            json!({}),
        )
    };
    refused(&reasoning(json!({})), "$.input[1]");
    refused(
        &reasoning(
            json!({"providerState": [{"type": "anthropic.thinking", "signature": "foreign"}]}),
        ),
        "$.input[1].providerState",
    );
    refused(
        &reasoning(
            json!({"providerState": [{"type": "bedrock.reasoning", "signature": "s"}], "summary": [{"type": "summary_text", "text": "x"}]}),
        ),
        "$.input[1].summary",
    );
}

#[test]
fn another_providers_replay_state_on_assistant_text_is_left_out_and_reported() {
    let sent = left_out(
        &request(
            json!([
                {"type": "message", "role": "user", "content": "a"},
                {"type": "message", "role": "assistant", "assistantMessageId": "am_1", "content": [{"type": "output_text", "text": "x", "annotations": [], "providerState": [{"type": "google.thought_signature", "signature": "U0lH", "encoding": "base64"}]}]},
                {"type": "message", "role": "user", "content": "b"}
            ]),
            json!({}),
        ),
        "$.input[1].content[0].providerState",
    );
    assert_eq!(sent["messages"][1]["content"], json!([{"text": "x"}]));
}

#[test]
fn refuses_a_tool_input_schema_whose_top_level_is_not_an_object_and_keeps_the_absent_schema_fallback()
 {
    let with_parameters = |parameters: Value| {
        let mut definition = tool();
        definition["parameters"] = parameters;
        request(json!("hi"), json!({"tools": [definition]}))
    };
    refused(
        &with_parameters(json!({"type": "array", "items": {"type": "string"}})),
        "$.tools[0].parameters",
    );
    refused(
        &with_parameters(json!({"anyOf": [{"type": "object"}]})),
        "$.tools[0].parameters",
    );
    // An explicit null is not an omission.
    refused(
        &request(
            json!("hi"),
            json!({"tools": [{"type": "function", "name": "bare", "parameters": null}]}),
        ),
        "$.tools[0].parameters",
    );
    assert_eq!(
        body(
            &request(
                json!("hi"),
                json!({"tools": [{"type": "function", "name": "bare"}]})
            ),
            ConverseWire::default()
        )["toolConfig"],
        json!({"tools": [{"toolSpec": {"name": "bare", "inputSchema": {"json": {"type": "object", "properties": {}}}}}]})
    );
    assert_eq!(profile()["functionInputSchema"]["topLevel"], "object");
}

#[test]
fn an_image_in_a_tool_result_is_named_in_its_place() {
    let sent = left_out(
        &request(
            json!([
                {"type": "message", "role": "user", "content": "go"},
                {"type": "function_call", "assistantMessageId": "am_1", "callId": "c1", "callIdSource": "provider", "name": "lookup", "arguments": "{}"},
                {"type": "function_call_output", "callId": "c1", "output": [{"type": "input_image", "source": {"type": "base64", "mediaType": "image/png", "data": "iVBORw0K"}}]}
            ]),
            json!({"tools": [tool()]}),
        ),
        "$.input[2].output[0]",
    );
    let result = &sent["messages"][2]["content"][0]["toolResult"]["content"];
    assert_eq!(
        result,
        &json!([{"text": "[The tool also returned image content that this model can't be sent in a tool result.]"}])
    );
}

#[test]
fn never_resolves_an_inherited_key_an_image_media_type_or_a_stop_reason_named_like_an_object_member()
 {
    for media_type in ["constructor", "__proto__", "toString"] {
        refused(
            &request(
                json!([{"type": "message", "role": "user", "content": [{"type": "input_image", "source": {"type": "base64", "mediaType": media_type, "data": "AAAA"}}]}]),
                json!({}),
            ),
            "$.input[0].content[0].source.mediaType",
        );
    }
    for stop_reason in ["constructor", "__proto__", "toString"] {
        let response = decode_response(&text_only(stop_reason), MODEL).unwrap();
        assert_eq!(
            response["termination"],
            json!({"reason": "unknown", "nativeReason": stop_reason})
        );
    }
}

// ── Response decoding ───────────────────────────────────────────────────

fn assert_canonical_response(response: &Value) {
    tokedex_core::ir::validate_canonical_value("CanonicalResponseSchema", response)
        .unwrap_or_else(|error| panic!("{error:?}: {response}"));
}

#[test]
fn decodes_signed_and_redacted_reasoning_text_and_a_tool_use_one_item_per_block_with_cache_exclusive_usage()
 {
    let response = decode_response(&buffered(), MODEL).unwrap();
    assert_canonical_response(&response);
    let output = response["output"].as_array().unwrap();
    assert_eq!(
        output
            .iter()
            .map(|item| item["type"].clone())
            .collect::<Vec<_>>(),
        ["reasoning", "reasoning", "message", "function_call"]
    );
    assert_eq!(
        output[0]["content"],
        json!([{"type": "reasoning_text", "text": "Think about the fixture."}])
    );
    assert_eq!(
        output[0]["providerState"],
        json!([{"type": "bedrock.reasoning", "signature": "fixture-signature-1"}])
    );
    assert_eq!(
        output[1]["providerState"],
        json!([{"type": "bedrock.redacted_reasoning", "data": "cmVkYWN0ZWQtZml4dHVyZQ=="}])
    );
    assert_eq!(output[3]["arguments"], "{\"q\":\"fixture\"}");
    assert_eq!(
        response["termination"],
        json!({"reason": "tool_calls", "nativeReason": "tool_use"})
    );
    assert_eq!(response["usage"]["inputTokens"], 17);
    assert_eq!(response["usage"]["inputTokensDetails"]["cachedTokens"], 4);
    assert_eq!(
        response["usage"]["inputTokensDetails"]["cacheWriteTokens"],
        3
    );
    assert_eq!(response["usage"]["totalTokens"], 37);
}

#[test]
fn maps_each_stop_reason_and_a_malformed_one_is_an_invalid_response() {
    for (native, reason, status) in [
        ("end_turn", "stop", "completed"),
        ("stop_sequence", "stop", "completed"),
        ("tool_use", "tool_calls", "completed"),
        ("max_tokens", "length", "incomplete"),
        ("model_context_window_exceeded", "length", "incomplete"),
        ("guardrail_intervened", "content_filter", "incomplete"),
        ("content_filtered", "content_filter", "incomplete"),
    ] {
        let response = decode_response(&text_only(native), MODEL).unwrap();
        assert_eq!(
            (response["termination"].clone(), response["status"].clone()),
            (
                json!({"reason": reason, "nativeReason": native}),
                json!(status)
            )
        );
    }
    for native in ["malformed_model_output", "malformed_tool_use"] {
        assert!(
            decode_response(&text_only(native), MODEL).is_err(),
            "{native}"
        );
    }
}

#[test]
fn refuses_a_total_that_disagrees_with_the_counts_and_blocks_it_does_not_carry() {
    let mut usage = buffered();
    usage["usage"]["totalTokens"] = json!(30);
    assert!(decode_response(&usage, MODEL).is_err());
    for block in [
        json!({"image": {"format": "png", "source": {"bytes": "AAAA"}}}),
        json!({"toolUse": {"toolUseId": "t", "name": "n", "input": {}, "type": "server_tool_use"}}),
        json!({"text": "a", "citationsContent": {}}),
        json!({"reasoningContent": {"redactedContent": "not base64!"}}),
    ] {
        let value = with(
            buffered(),
            "output",
            json!({"message": {"role": "assistant", "content": [block.clone()]}}),
        );
        assert!(decode_response(&value, MODEL).is_err(), "{block}");
    }
}

fn unsupported_message(error: RouterError) -> String {
    format!("{error:?}")
}

#[test]
fn reads_a_client_tool_use_that_names_its_tool_use_type_as_aws_returns_it_and_replays_it_without_the_type()
 {
    // The shape AWS returned live for a required tool call (invented ids and values).
    let native = json!({
        "output": {"message": {"role": "assistant", "content": [{"toolUse": {"input": {"city": "Paris"}, "name": "lookup", "toolUseId": "tooluse_fixture_typed", "type": "tool_use"}}]}},
        "stopReason": "tool_use",
        "usage": {"cacheReadInputTokenCount": 0, "cacheReadInputTokens": 0, "cacheWriteInputTokenCount": 0, "cacheWriteInputTokens": 0, "inputTokens": 61, "outputTokens": 38, "serverToolUsage": {}, "totalTokens": 99},
        "metrics": {"latencyMs": 498}
    });
    let response = decode_response(&native, MODEL).unwrap();
    let call = response["output"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "function_call")
        .unwrap()
        .clone();
    assert_eq!(call["callId"], "tooluse_fixture_typed");
    assert_eq!(call["name"], "lookup");
    assert_eq!(
        serde_json::from_str::<Value>(call["arguments"].as_str().unwrap()).unwrap(),
        json!({"city": "Paris"})
    );
    let mut input =
        vec![json!({"type": "message", "role": "user", "content": "Weather in Paris?"})];
    input.extend(response["output"].as_array().unwrap().iter().cloned());
    input.push(
        json!({"type": "function_call_output", "callId": "tooluse_fixture_typed", "output": "sunny"}),
    );
    let replay = body(
        &request(json!(input), json!({"tools": [tool()]})),
        ConverseWire::default(),
    );
    assert_eq!(
        replay["messages"][1]["content"],
        json!([{"toolUse": {"toolUseId": "tooluse_fixture_typed", "name": "lookup", "input": {"city": "Paris"}}}])
    );
    for kind in [
        json!("server_tool_use"),
        json!("tool"),
        json!(""),
        Value::Null,
        json!(1),
    ] {
        let mut typed = native.clone();
        typed["output"]["message"]["content"][0]["toolUse"]["type"] = kind.clone();
        let error = decode_response(&typed, MODEL).unwrap_err();
        assert!(
            unsupported_message(error).contains("toolUse.type: unsupported Converse tool use"),
            "{kind}"
        );
    }
}

#[test]
fn replays_a_decoded_turn_with_its_blocks_and_boundaries_unchanged() {
    let response = decode_response(&buffered(), MODEL).unwrap();
    let mut input =
        vec![json!({"type": "message", "role": "user", "content": "Find the fixture."})];
    input.extend(response["output"].as_array().unwrap().iter().cloned());
    input.push(
        json!({"type": "function_call_output", "callId": "tooluse_fixture_1", "output": "found"}),
    );
    let replay = body(
        &request(json!(input), json!({"tools": [tool()]})),
        ConverseWire::default(),
    );
    assert_eq!(
        replay["messages"],
        json!([
            {"role": "user", "content": [{"text": "Find the fixture."}]},
            {"role": "assistant", "content": buffered()["output"]["message"]["content"]},
            {"role": "user", "content": [{"toolResult": {"toolUseId": "tooluse_fixture_1", "content": [{"text": "found"}]}}]}
        ])
    );
}

// ── Stream decoding ─────────────────────────────────────────────────────

fn stream() -> Vec<(&'static str, Value)> {
    vec![
        ("messageStart", json!({"role": "assistant"})),
        (
            "contentBlockDelta",
            json!({"contentBlockIndex": 0, "delta": {"reasoningContent": {"text": "Think about "}}}),
        ),
        (
            "contentBlockDelta",
            json!({"contentBlockIndex": 0, "delta": {"reasoningContent": {"text": "the fixture."}}}),
        ),
        (
            "contentBlockDelta",
            json!({"contentBlockIndex": 0, "delta": {"reasoningContent": {"signature": "fixture-signature-1"}}}),
        ),
        ("contentBlockStop", json!({"contentBlockIndex": 0})),
        (
            "contentBlockDelta",
            json!({"contentBlockIndex": 1, "delta": {"reasoningContent": {"redactedContent": "cmVkYWN0ZWQtZml4dHVyZQ=="}}}),
        ),
        ("contentBlockStop", json!({"contentBlockIndex": 1})),
        (
            "contentBlockDelta",
            json!({"contentBlockIndex": 2, "delta": {"text": "Looking "}}),
        ),
        (
            "contentBlockDelta",
            json!({"contentBlockIndex": 2, "delta": {"text": "it up."}}),
        ),
        ("contentBlockStop", json!({"contentBlockIndex": 2})),
        (
            "contentBlockStart",
            json!({"contentBlockIndex": 3, "start": {"toolUse": {"toolUseId": "tooluse_fixture_1", "name": "lookup"}}}),
        ),
        (
            "contentBlockDelta",
            json!({"contentBlockIndex": 3, "delta": {"toolUse": {"input": "{\"q\":"}}}),
        ),
        (
            "contentBlockDelta",
            json!({"contentBlockIndex": 3, "delta": {"toolUse": {"input": "\"fixture\"}"}}}),
        ),
        ("contentBlockStop", json!({"contentBlockIndex": 3})),
        ("messageStop", json!({"stopReason": "tool_use"})),
        (
            "metadata",
            json!({"usage": buffered()["usage"], "metrics": {"latencyMs": 5}}),
        ),
    ]
}

fn run(frames: &[(&str, Value)]) -> Result<Vec<Value>, RouterError> {
    let mut decoder = ConverseStream::new(MODEL);
    let mut events = Vec::new();
    for (kind, payload) in frames {
        events.extend(decoder.decode(kind, payload)?);
    }
    events.extend(decoder.finish()?);
    Ok(events)
}

#[test]
fn yields_the_buffered_response_from_fragmented_deltas_signature_and_redacted_block_included() {
    let events = run(&stream()).unwrap();
    let mut accumulator = tokedex_core::ir::CanonicalStreamAccumulator::new();
    for event in &events {
        let parsed = tokedex_core::ir::CanonicalStreamEvent::from_value(event.clone())
            .unwrap_or_else(|error| panic!("{error:?}: {event}"));
        accumulator.apply(&parsed).unwrap();
    }
    let streamed = serde_json::to_value(accumulator.current().unwrap()).unwrap();
    let buffered = decode_response(&buffered(), MODEL).unwrap();
    let shape = |items: &Value| {
        items
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                let mut item = item.clone();
                let fields = item.as_object_mut().unwrap();
                fields.remove("id");
                fields.remove("assistantMessageId");
                item
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(shape(&streamed["output"]), shape(&buffered["output"]));
    assert_eq!(events.last().unwrap()["type"], "response.completed");
    assert_eq!(streamed["usage"], buffered["usage"]);
    assert_eq!(
        events.last().unwrap()["response"]["output"],
        streamed["output"]
    );
}

#[test]
fn streams_a_client_tool_use_whose_start_names_its_tool_use_type_and_refuses_any_other_type() {
    let typed = |kind: Value| {
        stream()
            .into_iter()
            .map(|(event, payload)| {
                if event == "contentBlockStart" {
                    (
                        event,
                        json!({"contentBlockIndex": 3, "start": {"toolUse": {"toolUseId": "tooluse_fixture_1", "name": "lookup", "type": kind}}}),
                    )
                } else {
                    (event, payload)
                }
            })
            .collect::<Vec<_>>()
    };
    let events = run(&typed(json!("tool_use"))).unwrap();
    let done = events
        .iter()
        .rfind(|event| event["type"] == "response.output_item.done")
        .unwrap();
    assert_eq!(
        (
            done["item"]["callId"].clone(),
            done["item"]["arguments"].clone()
        ),
        (json!("tooluse_fixture_1"), json!("{\"q\":\"fixture\"}"))
    );
    for kind in [
        json!("server_tool_use"),
        json!("tool"),
        json!(""),
        Value::Null,
        json!(1),
    ] {
        let error = run(&typed(kind.clone())).unwrap_err();
        assert!(
            unsupported_message(error)
                .contains("start.toolUse.type: unsupported Converse tool use"),
            "{kind}"
        );
    }
}

#[test]
fn reads_an_empty_tool_input_as_an_empty_object() {
    let events = run(&[
        ("messageStart", json!({"role": "assistant"})),
        (
            "contentBlockStart",
            json!({"contentBlockIndex": 0, "start": {"toolUse": {"toolUseId": "t0", "name": "lookup"}}}),
        ),
        ("contentBlockStop", json!({"contentBlockIndex": 0})),
        ("messageStop", json!({"stopReason": "tool_use"})),
        (
            "metadata",
            json!({"usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2}, "metrics": {"latencyMs": 1}}),
        ),
    ])
    .unwrap();
    let done = events
        .iter()
        .find(|event| event["type"] == "response.output_item.done")
        .unwrap();
    assert_eq!(done["item"]["arguments"], "{}");
}

#[test]
fn skips_an_event_name_it_does_not_know() {
    let mut frames = stream();
    frames.insert(1, ("futureEvent", json!({"anything": true})));
    assert_eq!(
        run(&frames).unwrap().last().unwrap()["type"],
        "response.completed"
    );
}

#[test]
fn fails_a_stream_whose_lifecycle_is_incomplete_or_out_of_order() {
    let base = stream();
    let last = base.len() - 1;
    let usage = buffered()["usage"].clone();
    let join = |parts: &[&[(&'static str, Value)]]| parts.concat();
    let cases: Vec<(&str, Vec<(&'static str, Value)>)> = vec![
        ("ends before metadata", base[..last].to_vec()),
        ("ends before messageStop", base[..last - 1].to_vec()),
        ("second metadata", join(&[&base, &base[last..]])),
        (
            "event after metadata",
            join(&[
                &base,
                &[(
                    "contentBlockDelta",
                    json!({"contentBlockIndex": 9, "delta": {"text": "x"}}),
                )],
            ]),
        ),
        (
            "metadata before messageStop",
            join(&[&base[..last - 1], &base[last..]]),
        ),
        ("second messageStart", join(&[&base[..1], &base])),
        ("event before messageStart", base[1..].to_vec()),
        (
            "delta on a stopped block",
            join(&[
                &base[..5],
                &[(
                    "contentBlockDelta",
                    json!({"contentBlockIndex": 0, "delta": {"reasoningContent": {"text": "x"}}}),
                )],
            ]),
        ),
        (
            "text on a reasoning block",
            join(&[
                &base[..2],
                &[(
                    "contentBlockDelta",
                    json!({"contentBlockIndex": 0, "delta": {"text": "x"}}),
                )],
            ]),
        ),
        (
            "reasoning text after its signature",
            join(&[
                &base[..4],
                &[(
                    "contentBlockDelta",
                    json!({"contentBlockIndex": 0, "delta": {"reasoningContent": {"text": "x"}}}),
                )],
            ]),
        ),
        (
            "tool input for no tool",
            join(&[
                &base[..1],
                &[(
                    "contentBlockDelta",
                    json!({"contentBlockIndex": 0, "delta": {"toolUse": {"input": "{}"}}}),
                )],
            ]),
        ),
        (
            "image block start",
            join(&[
                &base[..1],
                &[(
                    "contentBlockStart",
                    json!({"contentBlockIndex": 0, "start": {"image": {"format": "png"}}}),
                )],
            ]),
        ),
        (
            "server tool use start",
            join(&[
                &base[..1],
                &[(
                    "contentBlockStart",
                    json!({"contentBlockIndex": 0, "start": {"toolUse": {"toolUseId": "t", "name": "n", "type": "server_tool_use"}}}),
                )],
            ]),
        ),
        (
            "tool input that is not an object",
            join(&[
                &base[..1],
                &base[10..11],
                &[(
                    "contentBlockDelta",
                    json!({"contentBlockIndex": 3, "delta": {"toolUse": {"input": "[1]"}}}),
                )],
                &base[13..14],
            ]),
        ),
        (
            "malformed stop reason",
            join(&[
                &base[..14],
                &[("messageStop", json!({"stopReason": "malformed_tool_use"}))],
            ]),
        ),
        (
            "messageStop with a block open",
            join(&[&base[..3], &base[14..15]]),
        ),
        (
            "metadata without metrics",
            join(&[&base[..last], &[("metadata", json!({"usage": usage}))]]),
        ),
        (
            "metadata with empty metrics",
            join(&[
                &base[..last],
                &[("metadata", json!({"usage": usage, "metrics": {}}))],
            ]),
        ),
        (
            "metadata with a non-numeric latency",
            join(&[
                &base[..last],
                &[(
                    "metadata",
                    json!({"usage": usage, "metrics": {"latencyMs": "oops"}}),
                )],
            ]),
        ),
        (
            "a block opened before an earlier index",
            join(&[
                &base[..1],
                &[(
                    "contentBlockDelta",
                    json!({"contentBlockIndex": 1, "delta": {"text": "1"}}),
                )],
            ]),
        ),
        (
            "a tool start that skips an index",
            join(&[
                &base[..1],
                &[(
                    "contentBlockStart",
                    json!({"contentBlockIndex": 1, "start": {"toolUse": {"toolUseId": "t", "name": "n"}}}),
                )],
            ]),
        ),
        (
            "a redacted block that skips an index",
            join(&[
                &base[..1],
                &[(
                    "contentBlockDelta",
                    json!({"contentBlockIndex": 2, "delta": {"reasoningContent": {"redactedContent": "AAAA"}}}),
                )],
            ]),
        ),
    ];
    for (name, frames) in cases {
        assert!(run(&frames).is_err(), "{name}");
    }
    // The lifecycle refusals name what is missing, rather than leaving it to a later validation.
    assert!(
        unsupported_message(run(&base[..last]).unwrap_err()).contains("ended before its metadata")
    );
    assert!(
        unsupported_message(run(&base[..last - 1]).unwrap_err())
            .contains("ended before messageStop")
    );
    // Otherwise complete: index 1 finishes before index 0 opens, which would publish the blocks reversed.
    let reversed = run(&[
        base[0].clone(),
        (
            "contentBlockDelta",
            json!({"contentBlockIndex": 1, "delta": {"text": "1"}}),
        ),
        ("contentBlockStop", json!({"contentBlockIndex": 1})),
        (
            "contentBlockDelta",
            json!({"contentBlockIndex": 0, "delta": {"text": "0"}}),
        ),
        ("contentBlockStop", json!({"contentBlockIndex": 0})),
        ("messageStop", json!({"stopReason": "end_turn"})),
        (
            "metadata",
            json!({"usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2}, "metrics": {"latencyMs": 1}}),
        ),
    ]);
    assert!(unsupported_message(reversed.unwrap_err()).contains("block 1 opened before block 0"));
}

// ── Event stream frames ─────────────────────────────────────────────────

fn message(headers: &[(&str, &str)], payload: &str) -> AwsEventStreamMessage {
    AwsEventStreamMessage {
        headers: headers
            .iter()
            .map(|(name, value)| {
                (
                    (*name).to_owned(),
                    AwsEventStreamHeader::String((*value).to_owned()),
                )
            })
            .collect(),
        payload: payload.as_bytes().to_vec(),
    }
}

fn provider_error(error: RouterError) -> (ProviderErrorSubkind, bool, Option<String>, String) {
    match error {
        RouterError::Provider {
            subkind,
            invalid_response,
            provider_type,
            message,
            ..
        } => (subkind, invalid_response, provider_type, message),
        other => panic!("expected a provider error, got {other:?}"),
    }
}

#[test]
fn classifies_stream_exceptions_and_errors_and_refuses_malformed_frames() {
    let event = stream_event(
        &message(
            &[(":message-type", "event"), (":event-type", "messageStart")],
            "{\"role\":\"assistant\"}",
        ),
        "amazon-bedrock",
        MODEL,
    )
    .unwrap();
    assert_eq!(event, ("messageStart".into(), json!({"role": "assistant"})));
    for (exception, subkind, typed) in [
        ("throttlingException", ProviderErrorSubkind::RateLimit, true),
        (
            "serviceUnavailableException",
            ProviderErrorSubkind::ServiceUnavailable,
            true,
        ),
        (
            "validationException",
            ProviderErrorSubkind::BadRequest,
            true,
        ),
        (
            "internalServerException",
            ProviderErrorSubkind::ServerError,
            true,
        ),
        (
            "modelStreamErrorException",
            ProviderErrorSubkind::ServerError,
            true,
        ),
        ("futureException", ProviderErrorSubkind::ServerError, false),
    ] {
        let error = stream_event(
            &message(
                &[
                    (":message-type", "exception"),
                    (":exception-type", exception),
                ],
                "{\"message\":\"fixture prose\"}",
            ),
            "amazon-bedrock",
            MODEL,
        )
        .unwrap_err();
        let (kind, invalid, provider_type, text) = provider_error(error);
        assert_eq!(kind, subkind, "{exception}");
        assert!(!invalid);
        assert_eq!(provider_type.as_deref(), typed.then_some(exception));
        // The provider's prose is never carried.
        assert_eq!(
            text,
            "bedrock converse stream: provider reported an exception"
        );
    }
    let (kind, _, _, text) = provider_error(
        stream_event(
            &message(
                &[
                    (":message-type", "error"),
                    (":error-code", "InternalFailure"),
                    (":error-message", "fixture"),
                ],
                "",
            ),
            "amazon-bedrock",
            MODEL,
        )
        .unwrap_err(),
    );
    assert_eq!(
        (kind, text.as_str()),
        (
            ProviderErrorSubkind::ServerError,
            "bedrock converse stream: provider reported an error"
        )
    );
    let deep = format!("{}{}", "[".repeat(128), "]".repeat(128));
    for (headers, payload) in [
        (vec![(":message-type", "error"), (":error-code", "X")], ""),
        (vec![(":message-type", "exception")], "{}"),
        (
            vec![
                (":message-type", "exception"),
                (":exception-type", "throttlingException"),
            ],
            "[]",
        ),
        (vec![(":message-type", "event")], "{}"),
        (
            vec![(":message-type", "event"), (":event-type", "metadata")],
            "not json",
        ),
        (
            vec![(":message-type", "event"), (":event-type", "metadata")],
            deep.as_str(),
        ),
        (vec![(":message-type", "other")], "{}"),
        (vec![], "{}"),
    ] {
        let (_, invalid, _, text) = provider_error(
            stream_event(&message(&headers, payload), "amazon-bedrock", MODEL).unwrap_err(),
        );
        assert!(invalid, "{headers:?}");
        assert_eq!(
            text,
            "bedrock converse stream: upstream sent a malformed event"
        );
    }
    // 127 nested containers is the shared limit; it parses.
    let within = format!("{}{}", "[".repeat(127), "]".repeat(127));
    assert!(
        stream_event(
            &message(
                &[(":message-type", "event"), (":event-type", "futureEvent")],
                &within
            ),
            "amazon-bedrock",
            MODEL,
        )
        .is_ok()
    );
}

// ── Conformance vectors ─────────────────────────────────────────────────

const VECTORS: &str = "amazon-bedrock";

fn canonical_of(chat: &Value) -> Value {
    let request: tokedex_core::types::ChatRequest = serde_json::from_value(chat.clone()).unwrap();
    tokedex_codecs::canonical::chat_request(&request).unwrap()
}

#[track_caller]
fn assert_subset(actual: &Value, expected: &Value) {
    match (actual, expected) {
        (Value::Object(actual), Value::Object(expected)) => {
            for (key, value) in expected {
                assert_subset(actual.get(key).unwrap_or(&Value::Null), value);
            }
        }
        (Value::Array(actual), Value::Array(expected)) => {
            assert_eq!(actual.len(), expected.len(), "{actual:?} vs {expected:?}");
            for (actual, expected) in actual.iter().zip(expected) {
                assert_subset(actual, expected);
            }
        }
        _ => assert_eq!(actual, expected),
    }
}

// The vectors' SSE notation: `event: <type>` and `data: <json>` per record;
// `event: exception <type>` is an exception frame.
fn records(body: &str) -> Vec<AwsEventStreamMessage> {
    body.split("\n\n")
        .filter(|record| !record.trim().is_empty())
        .map(|record| {
            let mut event = "";
            let mut data = "";
            for line in record.lines() {
                if let Some(value) = line.strip_prefix("event: ") {
                    event = value;
                } else if let Some(value) = line.strip_prefix("data: ") {
                    data = value;
                }
            }
            match event.strip_prefix("exception ") {
                Some(exception) => message(
                    &[
                        (":message-type", "exception"),
                        (":exception-type", exception),
                    ],
                    data,
                ),
                None => message(&[(":message-type", "event"), (":event-type", event)], data),
            }
        })
        .collect()
}

fn replay(body: &str) -> Result<Vec<Value>, RouterError> {
    let mut decoder = ConverseStream::new(MODEL);
    let mut events = Vec::new();
    for frame in records(body) {
        let (kind, payload) = stream_event(&frame, "amazon-bedrock", MODEL)?;
        events.extend(decoder.decode(&kind, &payload)?);
    }
    events.extend(decoder.finish()?);
    Ok(events)
}

#[test]
fn the_amazon_bedrock_base_vector_round_trips_and_classifies_its_errors() {
    let base = tokedex_test_suite::vectors::load_base(VECTORS);
    assert!(!base.wire.model_in_wire_body);
    let wire = body(&canonical_of(&base.request), ConverseWire::default());
    assert!(wire.get("model").is_none());
    assert_subset(&wire, &base.native_request_subset);
    let response = decode_response(&base.native_response, MODEL).unwrap();
    let chat = tokedex_codecs::canonical::chat_response(&response).unwrap();
    let expected = &base.expected_response_subset;
    assert_eq!(chat.provider, expected["provider"]);
    assert_eq!(chat.text, expected["text"]);
    assert_eq!(
        serde_json::to_value(chat.finish_reason).unwrap(),
        expected["finishReason"]
    );
    assert_subset(
        &serde_json::to_value(chat.usage).unwrap(),
        &expected["usage"],
    );
    for case in base.negative {
        let headers: BTreeMap<String, String> = case
            .response
            .headers
            .iter()
            .map(|(name, value)| (name.to_ascii_lowercase(), value.clone()))
            .collect();
        let text = case.response.body.to_string();
        let classified = tokedex_codecs::shared::errors::bedrock_converse_http_error(
            case.response.status,
            &case.response.body,
            &text,
            &headers,
            &[],
        );
        assert_eq!(
            format!("{:?}", classified.subkind),
            case.expected.subkind,
            "{}",
            case.case
        );
        assert_eq!(
            classified.credential_fault,
            case.response.status == 401,
            "{}",
            case.case
        );
        if let Some(retry) = case.expected.retry_after_ms {
            assert_eq!(classified.retry_after_ms, Some(retry), "{}", case.case);
        }
    }
}

#[test]
fn the_amazon_bedrock_vision_vector_sends_inline_image_bytes() {
    let vision = tokedex_test_suite::vectors::load_vision(VECTORS);
    let wire = body(&canonical_of(&vision.request), ConverseWire::default()).to_string();
    let marker = regex::Regex::new(&vision.base64_wire_marker).unwrap();
    assert!(marker.is_match(&wire), "{wire}");
    assert!(decode_response(&vision.native_response, MODEL).is_ok());
}

#[test]
fn the_amazon_bedrock_stream_vectors_decode_and_classify_a_mid_stream_exception() {
    let streaming = tokedex_test_suite::vectors::load_streaming(VECTORS);
    assert_eq!(
        streaming.stream_framing.as_deref(),
        Some("aws-event-stream")
    );
    let events = replay(&streaming.basic_streaming_sse_body).unwrap();
    let text: String = events
        .iter()
        .filter(|event| event["type"] == "response.output_text.delta")
        .filter_map(|event| event["delta"].as_str())
        .collect();
    assert_eq!(text, "Hello!");
    assert_eq!(events.last().unwrap()["type"], "response.completed");
    let expected = streaming.mid_stream_error_expected.unwrap();
    let (subkind, _, _, message) =
        provider_error(replay(&streaming.mid_stream_error_sse_body).unwrap_err());
    assert_eq!(format!("{subkind:?}"), expected.subkind);
    assert_eq!(message, expected.message);

    let tools = tokedex_test_suite::vectors::load_tool_streaming(VECTORS);
    assert_eq!(tools.stream_framing.as_deref(), Some("aws-event-stream"));
    let events = replay(&tools.tool_call_streaming_sse_body).unwrap();
    let calls: Vec<Value> = events
        .iter()
        .filter(|event| {
            event["type"] == "response.output_item.done" && event["item"]["type"] == "function_call"
        })
        .map(|event| {
            json!({
                "id": event["item"]["callId"],
                "name": event["item"]["name"],
                "arguments": serde_json::from_str::<Value>(event["item"]["arguments"].as_str().unwrap()).unwrap()
            })
        })
        .collect();
    let expected: Vec<Value> = tools
        .expected_tool_calls
        .iter()
        .map(|call| json!({"id": call.id, "name": call.name, "arguments": call.arguments}))
        .collect();
    assert_eq!(calls, expected);
}
