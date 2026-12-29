//! A field the router has no name for, the status of an item sent back, and conversation items in
//! `instructions`. The TypeScript references are `codecs/src/shared/unknown-fields.test.ts` and the
//! last describe of `codecs/src/openai-chat/decode-request.test.ts`.
use serde_json::{Value, json};
use tokedex_codecs::canonical::{
    MessagesThinkingOrigin, NativePolicy, analyze_native_request,
    analyze_native_request_with_policy, encode_request,
};
use tokedex_codecs::public_wire::{decode_chat_request, decode_responses_request};
use tokedex_codecs::{bedrock_converse, cohere};
use tokedex_core::ir::{CanonicalResponseRequest, Fidelity, FidelityPolicy, FidelityReport};

const RESPONSES: &str = "openai.responses";
/// The provider APIs that have no field for what only Responses takes.
const OTHERS: [&str; 5] = ["openai", "anthropic", "google", "bedrock", "cohere"];
const POLICIES: [FidelityPolicy; 2] = [FidelityPolicy::Strict, FidelityPolicy::BestEffort];
const UNKNOWN: &str = "unknown field";

fn target(name: &str) -> (&'static str, &'static str) {
    match name {
        "openai" => ("fixture-host", "openai.chat-completions"),
        "anthropic" => ("anthropic", "anthropic.messages"),
        "google" => ("google", "google.generate-content"),
        "cohere" => (cohere::PROVIDER, cohere::COHERE),
        _ => ("fixture", RESPONSES),
    }
}

fn analyze(name: &str, request: &Value, policy: FidelityPolicy) -> FidelityReport {
    let mut request = request.clone();
    request["fidelity"] = json!(policy);
    if name == "bedrock" {
        return bedrock_converse::analyze(&request, policy, Default::default()).0;
    }
    let (provider, dialect) = target(name);
    let request = CanonicalResponseRequest::from_value(request).unwrap();
    analyze_native_request(provider, dialect, &request).unwrap()
}

fn encode((provider, dialect): (&str, &str), request: &Value) -> Result<Value, String> {
    let policy = NativePolicy {
        provider: provider.into(),
        dialect: dialect.into(),
        model: "fixture".into(),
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
    encode_request(request, &policy).map_err(|error| error.to_string())
}

/// The body each of [`OTHERS`] is sent. The Converse and Cohere encoders leave a loss to their
/// analysis, which the engine runs first; the others refuse it themselves too.
fn body(name: &str, request: &Value, policy: FidelityPolicy) -> Result<Value, String> {
    let mut request = request.clone();
    request["fidelity"] = json!(policy);
    if analyze(name, &request, policy).fidelity == Fidelity::Unsupported {
        if !matches!(name, "bedrock" | "cohere") {
            encode(target(name), &request).unwrap_err();
        }
        return Err("unsupported".into());
    }
    match name {
        "bedrock" => bedrock_converse::encode(&request, Default::default()),
        "cohere" => cohere::encode(&request, false),
        _ => return encode(target(name), &request),
    }
    .map_err(|error| error.to_string())
}

/// A Responses request with `fields`, as its public decoder reads it.
fn responses(fields: &Value) -> Value {
    let mut request =
        json!({"model": "fixture", "max_output_tokens": 64, "input": [asked()], "tools": [tool()]});
    for (field, value) in fields.as_object().unwrap() {
        request[field] = value.clone();
    }
    serde_json::to_value(decode_responses_request(&request).unwrap()).unwrap()
}

fn chat(messages: &Value) -> Value {
    let body = json!({"model": "m", "max_completion_tokens": 64, "messages": messages});
    serde_json::to_value(decode_chat_request(&body).unwrap()).unwrap()
}

/// `value` with a field no API has a name for.
fn extended(mut value: Value) -> Value {
    value["fixture_field"] = json!("kept");
    value
}

fn asked() -> Value {
    json!({"role": "user", "content": "Hi"})
}

fn tool() -> Value {
    json!({"type": "function", "name": "lookup", "parameters": {"type": "object", "properties": {}}})
}

fn call() -> Value {
    json!({"type": "function_call", "call_id": "call_1", "name": "lookup", "arguments": "{}"})
}

fn result() -> Value {
    json!({"type": "function_call_output", "call_id": "call_1", "output": "found"})
}

/// The same unknown field in each setting of a request, and where the refusal says it is.
fn settings() -> Vec<(&'static str, Value)> {
    vec![
        ("$", extended(json!({}))),
        ("$.text", json!({"text": extended(json!({}))})),
        ("$.reasoning", json!({"reasoning": extended(json!({}))})),
        ("$.tools[0]", json!({"tools": [extended(tool())]})),
    ]
}

/// The same unknown field at each level of the conversation, and the one path that names it.
fn conversation() -> Vec<(&'static str, Value)> {
    let part = extended(json!({"type": "input_text", "text": "found"}));
    let mut parts = result();
    parts["output"] = json!([part]);
    vec![
        (
            "$.instructions[*]",
            json!({"instructions": [extended(asked())]}),
        ),
        ("$.input[*]", json!({"input": [extended(asked())]})),
        (
            "$.input[*].content[*]",
            json!({"input": [{"role": "user", "content": [part]}]}),
        ),
        (
            "$.input[*]",
            json!({"input": [asked(), extended(call()), result()]}),
        ),
        (
            "$.input[*]",
            json!({"input": [asked(), call(), extended(result())]}),
        ),
        (
            "$.input[*].output[*]",
            json!({"input": [asked(), call(), parts]}),
        ),
    ]
}

/// The code, the path and the named paths of each reported loss of an unknown field.
fn omitted(report: &FidelityReport) -> Vec<(&str, &str, Vec<String>)> {
    report
        .degradations
        .iter()
        .filter(|loss| loss.feature == UNKNOWN)
        .map(|loss| {
            let named = loss.related_paths.clone().unwrap_or_default();
            (loss.code.as_str(), loss.path.as_str(), named)
        })
        .collect()
}

fn refused(report: &FidelityReport) -> Vec<&str> {
    report
        .issues
        .iter()
        .filter(|issue| issue.fidelity == Fidelity::Unsupported)
        .map(|issue| issue.path.as_str())
        .collect()
}

#[test]
fn an_unknown_conversation_field_is_reported_by_name_on_every_other_api_and_refused_under_strict() {
    for (path, fields) in conversation() {
        let request = responses(&fields);
        let named = vec![format!("{path}.fixture_field")];
        for name in OTHERS {
            let served = analyze(name, &request, FidelityPolicy::BestEffort);
            assert_ne!(
                served.fidelity,
                Fidelity::Unsupported,
                "{name} {path}: {served:?}"
            );
            let code = format!("provider.degradation.{name}.unknown_field_omitted");
            assert_eq!(
                omitted(&served),
                [(code.as_str(), "$.input", named.clone())],
                "{name} {path}"
            );
            let sent = body(name, &request, FidelityPolicy::BestEffort).unwrap();
            assert!(!sent.to_string().contains("fixture_field"), "{name} {sent}");

            let strict = analyze(name, &request, FidelityPolicy::Strict);
            let issue = strict
                .issues
                .iter()
                .find(|issue| issue.feature == UNKNOWN)
                .unwrap_or_else(|| panic!("{name} {path}: {strict:?}"));
            assert_eq!(
                (issue.fidelity, &*issue.path, issue.related_paths.as_ref()),
                (Fidelity::Unsupported, "$.input", Some(&named)),
                "{name} {path}"
            );
            assert!(issue.reason.as_ref().unwrap().contains(&named[0]));
            assert!(
                body(name, &request, FidelityPolicy::Strict).is_err(),
                "{name} {path}"
            );
        }
    }
}

#[test]
fn an_unknown_field_on_every_message_is_reported_once_and_a_long_list_or_an_odd_name_stays_short() {
    let report = |items: Vec<Value>| {
        let request = responses(&json!({ "input": items }));
        let report = analyze("google", &request, FidelityPolicy::BestEffort);
        let mut reported = omitted(&report);
        assert_eq!(reported.len(), 1);
        reported.remove(0).2
    };
    assert_eq!(
        report(vec![extended(asked()); 500]),
        ["$.input[*].fixture_field"]
    );
    let mut many = asked();
    for index in 0..200 {
        many[format!("field_{index}")] = json!(1);
    }
    assert_eq!(report(vec![many]).len(), 16);
    for name in ["naïve\nname", "", &"n".repeat(65)] {
        let mut odd = asked();
        odd[name] = json!(1);
        assert_eq!(report(vec![odd]), ["$.input[*].?"], "{name:?}");
    }
}

#[test]
fn an_unknown_setting_is_refused_by_name_on_every_other_api() {
    for (path, fields) in settings() {
        let request = responses(&fields);
        let raw = format!("{path}.extensions.openai.responses.fixture_field");
        for name in OTHERS {
            for policy in POLICIES {
                let report = analyze(name, &request, policy);
                assert!(
                    refused(&report).contains(&raw.as_str()),
                    "{name} {policy:?}: {report:?}"
                );
                assert!(
                    body(name, &request, policy).is_err(),
                    "{name} {path} {policy:?}"
                );
            }
        }
    }
    // Cohere reads the request through the Chat rules, which name the field once.
    let report = analyze(
        "cohere",
        &responses(&settings()[0].1),
        FidelityPolicy::BestEffort,
    );
    assert_eq!(
        refused(&report),
        ["$.extensions.openai.responses.fixture_field"]
    );
}

#[test]
fn an_unknown_field_reaches_a_responses_host_wherever_it_is() {
    let reference = extended(json!({"type": "item_reference", "id": "msg_1"}));
    let reference = ("$.input[0]", json!({"input": [reference, asked()]}));
    for (path, fields) in settings()
        .into_iter()
        .chain(conversation())
        .chain([reference])
    {
        let request = responses(&fields);
        for policy in POLICIES {
            let report = analyze("responses", &request, policy);
            assert_ne!(report.fidelity, Fidelity::Unsupported, "{path}: {report:?}");
            assert_eq!(omitted(&report), [], "{path}");
        }
        let sent = encode(("openai", RESPONSES), &request).unwrap().to_string();
        let count = sent.matches(r#""fixture_field":"kept""#).count();
        assert_eq!(count, 1, "{path}: {sent}");
    }
}

#[test]
fn an_instruction_after_the_conversation_began_never_moves_unsaid() {
    let instruction = json!({"role": "system", "content": "Be brief."});
    for fields in [
        json!({"instructions": [asked(), instruction]}),
        json!({"instructions": [asked()], "input": [instruction, asked()]}),
        json!({"input": [asked(), instruction, asked()]}),
    ] {
        let request = responses(&fields);
        for name in ["anthropic", "google", "bedrock"] {
            let served = analyze(name, &request, FidelityPolicy::BestEffort);
            let codes: Vec<_> = served.degradations.iter().map(|loss| &*loss.code).collect();
            let code = format!("provider.degradation.{name}.non_leading_instruction_hoisted");
            assert_eq!(codes, [&code], "{name} {fields}");
            let strict = analyze(name, &request, FidelityPolicy::Strict);
            assert_eq!(strict.fidelity, Fidelity::Unsupported, "{name} {fields}");
        }
    }
}

#[test]
fn a_null_field_asks_for_nothing_and_neither_does_the_label_codex_sends() {
    for fields in [
        json!({"fixture_field": null}),
        json!({"client_metadata": {"session": "fixture"}}),
        json!({"input": [{"role": "user", "content": "Hi", "fixture_field": null}]}),
    ] {
        for name in OTHERS {
            let report = analyze(name, &responses(&fields), FidelityPolicy::Strict);
            assert_eq!(refused(&report), [""; 0], "{name} {fields}");
        }
    }
}

#[test]
fn a_raw_field_cannot_choose_how_the_answer_is_delivered() {
    let mut request = responses(&json!({}));
    request["extensions"] = json!({RESPONSES: {"stream": true}});
    for name in OTHERS.into_iter().chain(["responses"]) {
        for policy in POLICIES {
            let report = analyze(name, &request, policy);
            let raw = "$.extensions.openai.responses.stream";
            assert!(refused(&report).contains(&raw), "{name}: {report:?}");
            assert!(body(name, &request, policy).is_err(), "{name}");
        }
    }
}

/// `fields` in an otherwise plain request in the SDK's own form.
fn holding(fields: Value) -> Value {
    let mut request = responses(&json!({}));
    for (field, value) in fields.as_object().unwrap() {
        request[field] = value.clone();
    }
    request
}

/// What both policies refuse, after checking that no body is encoded.
fn both_refuse(name: &str, request: &Value) -> Vec<String> {
    let [strict, best_effort] = POLICIES.map(|policy| {
        assert!(body(name, request, policy).is_err(), "{name} {request}");
        let report = analyze(name, request, policy);
        refused(&report)
            .into_iter()
            .map(str::to_owned)
            .collect::<Vec<_>>()
    });
    assert_eq!(strict, best_effort, "{name}");
    strict
}

#[test]
fn a_raw_field_is_refused_where_nothing_reads_it() {
    let raw = json!({"extensions": {RESPONSES: {"fixture_field": 1}}});
    for (name, bag) in [
        ("openai", "openai"),
        ("responses", "openai"),
        ("anthropic", "anthropic"),
        ("google", "google"),
    ] {
        let request = holding(json!({"providerOptions": {bag: raw}}));
        let path = format!("$.providerOptions.{bag}.extensions");
        assert_eq!(both_refuse(name, &request), [path], "{name}");
        for nothing in [json!({}), json!({RESPONSES: {"fixture_field": null}})] {
            let request = holding(json!({"providerOptions": {bag: {"extensions": nothing}}}));
            let sent = body(name, &request, FidelityPolicy::Strict).unwrap();
            assert!(sent.get("extensions").is_none(), "{name} {sent}");
        }
    }
    let request = holding(json!({"providerOptions": raw}));
    for name in OTHERS.into_iter().chain(["responses"]) {
        let paths = both_refuse(name, &request);
        assert!(
            paths.contains(&"$.providerOptions.extensions".to_owned()),
            "{name}: {paths:?}"
        );
    }
    let request = holding(json!({"extensions": {"openai.chat": {"seed": 7, "user": null}}}));
    assert_eq!(
        both_refuse("openai", &request),
        ["$.extensions.openai.chat.seed"]
    );
    for stream in [false, true] {
        let mut request = holding(json!({"extensions": {"anthropic.messages": {"stream": true}}}));
        request["stream"] = json!(stream);
        assert_eq!(
            both_refuse("anthropic", &request),
            ["$.extensions.anthropic.messages.stream"]
        );
    }
}

#[test]
fn an_unknown_prompt_cache_option_reaches_responses_and_is_never_lost_elsewhere() {
    let request = responses(&json!({"prompt_cache_options": {"fixture_field": 1}}));
    let sent = body("responses", &request, FidelityPolicy::Strict).unwrap();
    assert_eq!(sent["prompt_cache_options"], json!({"fixture_field": 1}));
    assert_eq!(
        both_refuse("anthropic", &request),
        ["$.promptCache.extensions.openai.responses.fixture_field"]
    );
    for name in ["google", "bedrock", "cohere"] {
        let report = analyze(name, &request, FidelityPolicy::BestEffort);
        let left_out: Vec<_> = report
            .degradations
            .iter()
            .map(|loss| loss.path.as_str())
            .collect();
        assert_eq!(left_out, ["$.promptCache"], "{name}");
        let strict = analyze(name, &request, FidelityPolicy::Strict);
        assert_eq!(strict.fidelity, Fidelity::Unsupported, "{name}");
    }
}

#[test]
fn a_raw_field_on_a_gemini_attachment_is_refused_unless_it_is_reviewed() {
    let request = |kind: &str, fields: Value| {
        let source = json!({"type": "base64", "mediaType": "video/mp4", "data": "aGk="});
        let part = json!({"type": kind, "source": source, "extensions": {"google.gemini": fields}});
        holding(json!({"input": [{"type": "message", "role": "user", "content": [part]}]}))
    };
    let known =
        json!({"mediaResolution": {"level": "MEDIA_RESOLUTION_LOW"}, "videoMetadata": {"fps": 2}});
    let at = "$.input[0].content[0].extensions.google.gemini";
    let sent = body(
        "google",
        &request("input_video", known.clone()),
        FidelityPolicy::Strict,
    )
    .unwrap();
    assert_eq!(
        sent["contents"][0]["parts"][0]["videoMetadata"],
        known["videoMetadata"]
    );
    for (kind, fields, field) in [
        ("input_file", known, "videoMetadata"),
        ("input_video", json!({"fixture_field": 1}), "fixture_field"),
    ] {
        assert_eq!(
            both_refuse("google", &request(kind, fields)),
            [format!("{at}.{field}")]
        );
    }
}

#[test]
fn a_messages_host_reads_the_raw_options_of_its_api_alone() {
    let request =
        |bag: &str| holding(json!({"providerOptions": {"other": {bag: {"system": "Be brief."}}}}));
    let host = ("fixture-host", "anthropic.messages");
    assert_eq!(
        encode(host, &request("anthropic")).unwrap()["system"],
        "Be brief."
    );
    let error = encode(host, &request("fixture-host")).unwrap_err();
    assert!(error.contains("$.providerOptions.other"), "{error}");
}

/// A call, its result and an answer that all say they ended with `status`.
fn history(status: &str) -> Value {
    let ended = |mut item: Value| {
        item["status"] = json!(status);
        item
    };
    let answer = json!({"type": "message", "id": "msg_1", "role": "assistant",
        "content": [{"type": "output_text", "text": "Hi", "annotations": []}]});
    responses(&json!({"input": [asked(), ended(call()), ended(result()), ended(answer), asked()]}))
}

/// The paths of the notes that say an item is sent without its status.
fn status_notes(report: &FidelityReport, family: &str) -> Vec<String> {
    let code = format!("provider.{family}.item_status_omitted");
    report
        .issues
        .iter()
        .filter(|issue| issue.code.as_deref() == Some(code.as_str()))
        .map(|issue| {
            assert_eq!(issue.fidelity, Fidelity::Native);
            issue.path.clone()
        })
        .collect()
}

#[test]
fn an_unfinished_item_is_noted_where_the_provider_has_no_field_for_its_status() {
    let paths = [
        "$.input[1].status",
        "$.input[2].status",
        "$.input[3].status",
    ];
    for name in ["openai", "anthropic", "google", "bedrock"] {
        for policy in POLICIES {
            for status in ["incomplete", "in_progress"] {
                let report = analyze(name, &history(status), policy);
                assert_eq!(status_notes(&report, name), paths, "{name} {status}");
            }
            let done = analyze(name, &history("completed"), policy);
            assert_eq!(status_notes(&done, name), [""; 0], "{name}");
        }
    }
}

#[test]
fn a_status_reaches_the_responses_hosts_that_take_it_and_is_noted_on_the_others() {
    let statuses = |provider: &str, status: &str| {
        let sent = encode((provider, RESPONSES), &history(status)).unwrap();
        let items = sent["input"].as_array().unwrap();
        Value::from_iter(items.iter().map(|item| item["status"].clone()))
    };
    let half = "incomplete";
    assert_eq!(
        statuses("openai", half),
        json!([null, half, half, half, null])
    );
    assert_eq!(
        statuses("fixture", half),
        json!([null, null, null, half, null])
    );
    // A call and its result are taken as completed without one.
    assert_eq!(
        statuses("openai", "completed"),
        json!([null, null, null, "completed", null])
    );

    let noted = |provider: &str| {
        let request = CanonicalResponseRequest::from_value(history(half)).unwrap();
        status_notes(
            &analyze_native_request(provider, RESPONSES, &request).unwrap(),
            "openai",
        )
    };
    assert_eq!(noted("openai"), [""; 0]);
    assert_eq!(noted("fixture"), ["$.input[1].status", "$.input[2].status"]);
}

/// Canonical history that a caller put in `instructions`, whose call ended with `status`.
fn instruction_items(status: Option<&str>) -> Vec<Value> {
    let turn = format!("am_{}", status.unwrap_or("done"));
    let mut call = json!({"type": "function_call", "assistantMessageId": turn, "callId": "call_1",
        "callIdSource": "provider", "name": "lookup", "arguments": "{}"});
    if let Some(status) = status {
        call["status"] = json!(status);
    }
    vec![
        json!({"type": "message", "role": "system", "content": "Be brief."}),
        call,
        json!({"type": "function_call_output", "callId": "call_1", "output": "found"}),
    ]
}

#[test]
fn items_in_instructions_open_the_input_of_a_responses_host() {
    let sent = |instructions: Value, input: Value| {
        let request = json!({"model": "fixture", "instructions": instructions, "input": input});
        encode(("openai", RESPONSES), &request).unwrap()
    };
    let user = json!({"type": "message", "role": "user", "content": "Go on."});
    let items = instruction_items(None);
    let apart = sent(json!(items), json!([user]));
    let input = [items.clone(), vec![user]].concat();
    let joined = json!({"model": "fixture", "input": input});
    assert_eq!(apart, encode(("openai", RESPONSES), &joined).unwrap());
    assert!(apart.get("instructions").is_none());
    let text = sent(json!(items), json!("Go on."));
    assert_eq!(text["input"].as_array().unwrap().len(), 4);
    assert_eq!(
        sent(json!("Be brief."), json!("Go on."))["instructions"],
        "Be brief."
    );
}

#[test]
fn items_in_instructions_are_refused_beside_a_stored_conversation() {
    for (field, stored) in [
        ("previousResponseId", json!("resp_1")),
        ("conversation", json!("conv_1")),
        ("prompt", json!({"id": "pmpt_1"})),
    ] {
        let mut request =
            json!({"model": "fixture", "input": "Go on.", "instructions": instruction_items(None)});
        request[field] = stored;
        for policy in POLICIES {
            let report = analyze("responses", &request, policy);
            assert_eq!(report.fidelity, Fidelity::Unsupported, "{field}");
        }
        assert!(encode(("openai", RESPONSES), &request).is_err(), "{field}");
    }
}

#[test]
fn items_in_instructions_are_reported_where_the_caller_wrote_them() {
    let noted = |instructions: Vec<Value>, input: Value| {
        let request = json!({"model": "fixture", "instructions": instructions, "input": input});
        status_notes(
            &analyze("responses", &request, FidelityPolicy::BestEffort),
            "openai",
        )
    };
    let unfinished = instruction_items(Some("incomplete"));
    assert_eq!(
        noted(unfinished.clone(), json!("Go on.")),
        ["$.instructions[1].status"]
    );
    let user = json!({"type": "message", "role": "user", "content": "Go on."});
    let input = Value::Array([vec![user], unfinished].concat());
    assert_eq!(noted(instruction_items(None), input), ["$.input[2].status"]);
}

fn function_call() -> Value {
    json!({"id": "call_1", "type": "function", "function": {"name": "lookup", "arguments": "{}"}})
}

fn custom_call() -> Value {
    json!({"id": "call_2", "type": "custom", "custom": {"name": "patch", "input": "x"}})
}

#[test]
fn a_chat_message_field_with_no_name_is_reported_by_place_and_refused_under_strict() {
    let within = |mut node: Value, field: &str| {
        node[field] = extended(node[field].clone());
        node
    };
    let calls = |call: Value| json!([{"role": "assistant", "content": null, "tool_calls": [call]}]);
    let content = |role: &str, part: Value| json!([{"role": role, "content": [part]}]);
    let text = json!({"type": "text", "text": "Hi"});
    let image = json!({"type": "image_url", "image_url": {"url": "https://example.com/a.png"}});
    let system = json!({"role": "system", "content": "Be brief."});
    let answer = json!({"role": "assistant", "content": "Hi"});
    let turn = json!({"role": "assistant", "content": null, "tool_calls": [function_call()]});
    let found = json!({"role": "tool", "tool_call_id": "call_1", "content": "found"});
    for (path, messages) in [
        ("", json!([extended(system), asked()])),
        ("", json!([extended(asked())])),
        ("", json!([extended(answer)])),
        ("", json!([turn, extended(found)])),
        (".content[*]", content("user", extended(text.clone()))),
        (".content[*]", content("assistant", extended(text))),
        (
            ".content[*].image_url",
            content("user", within(image, "image_url")),
        ),
        (".tool_calls[*]", calls(extended(function_call()))),
        (
            ".tool_calls[*].function",
            calls(within(function_call(), "function")),
        ),
        (".tool_calls[*]", calls(extended(custom_call()))),
        (
            ".tool_calls[*].custom",
            calls(within(custom_call(), "custom")),
        ),
    ] {
        let request = chat(&messages);
        let named = vec![format!("$.messages[*]{path}.fixture_field")];
        // A Responses host has no field for what a Chat caller added either.
        for name in OTHERS.into_iter().chain(["responses"]) {
            let family = if name == "responses" { "openai" } else { name };
            let code = format!("provider.degradation.{family}.unknown_field_omitted");
            let served = analyze(name, &request, FidelityPolicy::BestEffort);
            // Some APIs refuse a custom call for reasons of their own.
            if served.fidelity != Fidelity::Unsupported {
                assert_eq!(
                    omitted(&served),
                    [(code.as_str(), "$.input", named.clone())],
                    "{name} {messages}"
                );
            }
            let strict = analyze(name, &request, FidelityPolicy::Strict);
            let issue = strict.issues.iter().find(|issue| issue.feature == UNKNOWN);
            assert_eq!(
                issue.map(|issue| (issue.code.as_deref(), issue.related_paths.as_ref())),
                Some((Some(code.as_str()), Some(&named))),
                "{name} {messages}"
            );
        }
        // The engine turns a custom call into a function call before a Chat host's encoder reads it.
        if messages[0]["tool_calls"][0]["type"] == "custom" {
            continue;
        }
        let sent = body("openai", &request, FidelityPolicy::BestEffort)
            .unwrap()
            .to_string();
        assert!(
            !sent.contains("fixture_field") && !sent.contains("unknown-fields"),
            "{sent}"
        );
    }
}

#[test]
fn a_chat_field_that_is_null_empty_or_named_says_nothing() {
    for (field, value) in [
        ("fixture_field", Value::Null),
        ("fixture_field", json!([])),
        ("name", json!("ada")),
        ("cache_control", json!({"type": "ephemeral"})),
    ] {
        let mut message = asked();
        message[field] = value;
        let report = analyze("openai", &chat(&json!([message])), FidelityPolicy::Strict);
        assert!(
            !report.issues.iter().any(|issue| issue.feature == UNKNOWN),
            "{field}: {report:?}"
        );
    }
}

#[test]
fn a_chat_setting_with_a_field_of_no_name_is_refused_by_name() {
    let function = json!({"name": "lookup"});
    let custom = json!({"name": "patch"});
    let schema = json!({"name": "answer", "schema": {"type": "object"}});
    let of = |kind: &str, held: Value| json!({"type": kind, kind: held});
    for (path, field, value) in [
        (
            "tools[0]",
            "tools",
            json!([extended(of("function", function.clone()))]),
        ),
        (
            "tools[0].function",
            "tools",
            json!([of("function", extended(function.clone()))]),
        ),
        (
            "tools[1]",
            "tools",
            json!([
                of("function", function.clone()),
                extended(of("custom", custom.clone()))
            ]),
        ),
        (
            "tools[0].custom",
            "tools",
            json!([of("custom", extended(custom.clone()))]),
        ),
        (
            "tool_choice",
            "tool_choice",
            extended(of("function", function.clone())),
        ),
        (
            "tool_choice.function",
            "tool_choice",
            of("function", extended(function.clone())),
        ),
        (
            "tool_choice",
            "tool_choice",
            extended(of("custom", custom.clone())),
        ),
        (
            "tool_choice.custom",
            "tool_choice",
            of("custom", extended(custom.clone())),
        ),
        (
            "response_format",
            "response_format",
            extended(json!({"type": "json_object"})),
        ),
        (
            "response_format.json_schema",
            "response_format",
            of("json_schema", extended(schema)),
        ),
    ] {
        let mut body = json!({"model": "m", "messages": [asked()],
            "tools": [of("function", function.clone()), of("custom", custom.clone())]});
        body[field] = value;
        let error = decode_chat_request(&body).unwrap_err().to_string();
        let expected =
            format!(r#""{path}.fixture_field" is not a field of the Chat Completions API"#);
        assert!(error.contains(&expected), "{path}: {error}");
        let quiet = body.to_string().replace(r#""kept""#, "null");
        assert!(
            decode_chat_request(&serde_json::from_str(&quiet).unwrap()).is_ok(),
            "{path}"
        );
    }
}

#[test]
fn a_setting_in_another_form_is_refused_by_name() {
    let tool = |kind: &str, field: &str, value: Value| {
        let mut tool = json!({"type": kind});
        tool[kind] = json!({"name": "lookup"});
        tool[kind][field] = value;
        json!({"tools": [tool]})
    };
    let schema = json!({"name": "answer", "schema": {}, "strict": 1});
    for (problem, fields) in [
        (
            r#"tools[0].function.description" must be a string or null"#,
            tool("function", "description", json!(1)),
        ),
        (
            r#"tools[0].function.parameters" must be an object or null"#,
            tool("function", "parameters", json!("{}")),
        ),
        (
            r#"tools[0].function.strict" must be a boolean or null"#,
            tool("function", "strict", json!("true")),
        ),
        (
            r#"tools[0].custom.description" must be a string or null"#,
            tool("custom", "description", json!(["x"])),
        ),
        (
            r#"tools[0].custom.format" must be an object or null"#,
            tool("custom", "format", json!("text")),
        ),
        (
            r#"response_format.json_schema.strict" must be a boolean or null"#,
            json!({"response_format": {"type": "json_schema", "json_schema": schema}}),
        ),
        (
            r#"response_format.json_schema" is not a field of the Chat Completions API"#,
            json!({"response_format": {"type": "json_object", "json_schema": schema}}),
        ),
    ] {
        let mut body = json!({"model": "m", "messages": [asked()]});
        body.as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        let error = decode_chat_request(&body).unwrap_err().to_string();
        assert!(error.contains(problem), "{problem}: {error}");
    }
}

#[test]
fn a_custom_call_sent_back_needs_its_name_and_input_and_takes_no_signature() {
    let decode = |field: &str, value: Value| {
        let mut call = custom_call();
        call[field] = value;
        let messages = json!([{"role": "assistant", "content": null, "tool_calls": [call]}]);
        decode_chat_request(&json!({"model": "m", "messages": messages}))
            .map_err(|error| error.to_string())
    };
    assert!(decode("extra_content", Value::Null).is_ok());
    let signed = decode(
        "extra_content",
        json!({"google": {"thought_signature": "c2ln"}}),
    )
    .unwrap_err();
    assert!(signed.contains(r#"takes no "extra_content""#), "{signed}");
    let wordless = decode("custom", json!({"name": "patch"})).unwrap_err();
    assert!(
        wordless.contains(r#"string "name" and "input""#),
        "{wordless}"
    );
}

#[test]
fn messages_refuses_an_effort_below_its_lowest() {
    let request = json!({
        "model": "fixture",
        "maxOutputTokens": 64,
        "input": "Hi",
        "reasoning": {"effort": "minimal"},
    });
    for policy in POLICIES {
        let mut request = request.clone();
        request["fidelity"] = json!(policy);
        let request = CanonicalResponseRequest::from_value(request).unwrap();
        let wire = json!({"outputEffort": "accepted"});
        let report = analyze_native_request_with_policy(
            "anthropic",
            "anthropic.messages",
            &request,
            None,
            Some(&wire),
            None,
            None,
        )
        .unwrap();
        assert_eq!(report.fidelity, Fidelity::Unsupported);
        let raised = report.issues.iter().any(|issue| {
            issue.code.as_deref() == Some("provider.fidelity.anthropic.reasoning_effort_raised")
                && issue.path == "$.reasoning.effort"
        });
        assert!(raised, "{:?}", report.issues);
    }
}

#[test]
fn raw_messages_fields_take_wire_names_but_for_what_the_caller_named() {
    let named = json!({"type": "object", "properties": {"userName": {"type": "string"}}});
    let raw = json!({
        "system": [{"type": "image", "source": {"type": "base64", "mediaType": "image/png"}}],
        "thinking": {"type": "enabled", "budgetTokens": 1024},
        "metadata": {"userId": "a"},
        "outputConfig": {"format": {"type": "json_schema", "schema": named}},
    });
    let wire = json!({
        "system": [{"type": "image", "source": {"type": "base64", "media_type": "image/png"}}],
        "thinking": {"type": "enabled", "budget_tokens": 1024},
        "metadata": {"user_id": "a"},
        "output_config": {"format": {"type": "json_schema", "schema": named}},
    });
    let host = ("anthropic", "anthropic.messages");
    let sent = encode(
        host,
        &holding(json!({"extensions": {"anthropic.messages": raw}})),
    );
    let sent = sent.unwrap();
    for (key, value) in wire.as_object().unwrap() {
        assert_eq!(&sent[key], value, "{key}");
    }
    let options = json!({"other": {"anthropic": {"system": raw["system"]}}});
    let sent = encode(host, &holding(json!({"providerOptions": options}))).unwrap();
    assert_eq!(sent["system"], wire["system"]);
}
