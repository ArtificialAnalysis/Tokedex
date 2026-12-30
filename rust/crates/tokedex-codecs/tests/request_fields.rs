//! No codec leaves out a field of the request without saying so.
//!
//! Every provider API is held to the same rule, so each case runs on all of them, through the
//! encoder a client sends with. The SDK parity corpus compares the same fields with TypeScript.
use serde_json::{Value, json};
use tokedex_codecs::canonical::{
    MessagesThinkingOrigin, NativePolicy, analyze_native_request,
    analyze_native_request_with_policy, encode_request,
};
use tokedex_codecs::{bedrock_converse, cohere};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{CanonicalResponseRequest, Fidelity, FidelityIssue, FidelityPolicy};

const CHAT: &str = "openai.chat-completions";
const RESPONSES: &str = "openai.responses";
const MESSAGES: &str = "anthropic.messages";
const GEMINI: &str = "google.generate-content";
/// Each API, a host of it and the name its raw fields go by in `extensions`.
const APIS: [(&str, &str, &str); 4] = [
    (CHAT, "fixture-host", "openai.chat"),
    (RESPONSES, "openai", "openai.responses"),
    (MESSAGES, "anthropic", "anthropic.messages"),
    (GEMINI, "google", "google.gemini"),
];
/// Each part of the request that has fields of its own: its path, and where it is.
const NODES: [(&str, &str); 9] = [
    ("$", ""),
    ("$.reasoning", "/reasoning"),
    ("$.promptCache", "/promptCache"),
    ("$.text", "/text"),
    ("$.tools[0]", "/tools/0"),
    ("$.input[0]", "/input/0"),
    ("$.input[0].content[0]", "/input/0/content/0"),
    ("$.input[1]", "/input/1"),
    ("$.input[2]", "/input/2"),
];

fn request() -> Value {
    json!({
        "model": "fixture-model",
        "maxOutputTokens": 64,
        "fidelity": "best_effort",
        "reasoning": {"effort": "low"},
        "promptCache": {},
        "text": {"format": {"type": "text"}},
        "tools": [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}],
        "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Go."}]},
            {
                "type": "function_call",
                "assistantMessageId": "a1",
                "callId": "call_1",
                "callIdSource": "provider",
                "name": "lookup",
                "arguments": "{}",
            },
            {"type": "function_call_output", "callId": "call_1", "output": "found"},
        ],
    })
}

fn with(node: &str, field: &str, value: Value) -> Value {
    let mut request = request();
    request.pointer_mut(node).unwrap()[field] = value;
    request
}

fn encode(dialect: &str, request: &Value) -> Result<Value, Vec<FidelityIssue>> {
    let (_, provider, _) = APIS.iter().find(|(api, _, _)| *api == dialect).unwrap();
    let policy = NativePolicy {
        provider: (*provider).into(),
        dialect: dialect.into(),
        model: "fixture-model".into(),
        catalogue_model: None,
        max_output_tokens: Some(1024),
        messages_wire: (dialect == MESSAGES).then(|| json!({"outputEffort": "accepted"})),
        caller_cache_placement: false,
        messages_thinking_origin: MessagesThinkingOrigin::Anthropic,
        request_contract_id: None,
        reviewed_chat: false,
        exact_reasoning_aliases: false,
        chat_media: None,
        responses_cache: None,
        chat_wire: None,
    };
    let mut request = request.clone();
    if dialect == GEMINI && request["reasoning"].is_object() {
        // Gemini's effort levels are reviewed by model, and its budget isn't.
        let reasoning = request["reasoning"].as_object_mut().unwrap();
        reasoning.remove("effort");
        reasoning.insert("budgetTokens".into(), json!(512));
    }
    encode_request(&request, &policy).map_err(|error| match error {
        RouterError::FidelityError(error) => error.issues,
        error => panic!("{dialect}: {error}"),
    })
}

fn refused(dialect: &str, request: &Value) -> Vec<String> {
    let issues = if dialect == cohere::COHERE {
        cohere::analyze(request)
    } else if dialect == bedrock_converse::BEDROCK_CONVERSE {
        let policy = FidelityPolicy::BestEffort;
        bedrock_converse::analyze(request, policy, Default::default())
            .0
            .issues
    } else {
        encode(dialect, request).err().unwrap_or_default()
    };
    issues
        .into_iter()
        .filter(|issue| issue.fidelity == Fidelity::Unsupported)
        .map(|issue| issue.path)
        .collect()
}

#[test]
fn a_field_the_codec_does_not_know_is_refused_by_name() {
    // A field added to the canonical request is refused until the codec sends it.
    for dialect in [
        CHAT,
        MESSAGES,
        GEMINI,
        bedrock_converse::BEDROCK_CONVERSE,
        cohere::COHERE,
    ] {
        for (path, node) in NODES {
            let paths = refused(dialect, &with(node, "fieldAddedLater", json!(1)));
            assert!(
                paths.contains(&format!("{path}.fieldAddedLater")),
                "{dialect} {path}: {paths:?}"
            );
        }
    }
}

#[test]
fn responses_sends_or_refuses_a_field_it_does_not_know() {
    for (path, node) in NODES {
        match encode(RESPONSES, &with(node, "fieldAddedLater", json!("a value"))) {
            Ok(body) => assert!(body.to_string().contains("a value"), "{path}: {body}"),
            Err(issues) => assert_eq!(issues[0].path, format!("{path}.fieldAddedLater")),
        }
    }
}

/// The places the report of the conversation's unknown fields names.
fn reported(dialect: &str, request: &Value) -> Vec<String> {
    let policy = FidelityPolicy::BestEffort;
    let report = if dialect == cohere::COHERE {
        cohere::analyze_report(request, policy).unwrap()
    } else if dialect == bedrock_converse::BEDROCK_CONVERSE {
        bedrock_converse::analyze(request, policy, Default::default()).0
    } else {
        let (_, provider, _) = APIS.iter().find(|(api, _, _)| *api == dialect).unwrap();
        // Which thinking a model takes is reviewed by model.
        let mut request = request.clone();
        request.as_object_mut().unwrap().remove("reasoning");
        let request = CanonicalResponseRequest::from_value(request).unwrap();
        analyze_native_request(provider, dialect, &request).unwrap()
    };
    let losses = report.degradations.iter();
    losses
        .filter(|loss| loss.code.ends_with(".unknown_field_omitted"))
        .flat_map(|loss| loss.related_paths.clone().unwrap_or_default())
        .collect()
}

#[test]
fn a_raw_field_is_sent_reported_or_refused_by_name() {
    let others = [
        (bedrock_converse::BEDROCK_CONVERSE, "bedrock.converse"),
        (cohere::COHERE, "cohere.chat"),
    ];
    let apis = APIS.map(|(dialect, _, namespace)| (dialect, namespace));
    for (dialect, namespace) in apis.into_iter().chain(others) {
        // The raw fields of a cache hint have a rule of their own.
        for (path, node) in NODES
            .into_iter()
            .filter(|(path, _)| *path != "$.promptCache")
        {
            let raw = |value| {
                with(
                    node,
                    "extensions",
                    json!({namespace: {"fixture_field": value}}),
                )
            };
            let asked = raw(json!("raw value"));
            if path.starts_with("$.input") && dialect != RESPONSES {
                // The conversation goes without it, and the report names it.
                let open = path
                    .replace("[0]", "[*]")
                    .replace("[1]", "[*]")
                    .replace("[2]", "[*]");
                assert_eq!(reported(dialect, &asked), [format!("{open}.fixture_field")]);
                assert!(reported(dialect, &raw(Value::Null)).is_empty(), "{path}");
                if APIS.iter().any(|(api, _, _)| *api == dialect) {
                    assert_eq!(encode(dialect, &asked), encode(dialect, &request()));
                    let strict = |mut request: Value| {
                        request["fidelity"] = json!("strict");
                        encode(dialect, &request)
                    };
                    // Strict refuses an unsigned call on Gemini whatever else the request says.
                    if strict(request()).is_ok() {
                        let issues = strict(asked).unwrap_err();
                        assert_eq!(issues[0].path, "$.input", "{dialect} {path}: {issues:?}");
                    }
                }
                continue;
            }
            let refusals = refused(dialect, &asked);
            if refusals.is_empty() {
                let body = encode(dialect, &asked).unwrap().to_string();
                assert!(body.contains("raw value"), "{dialect} {path}: {body}");
            } else {
                let place = format!("{path}.extensions");
                assert!(
                    refusals.iter().any(|refusal| refusal.starts_with(&place)),
                    "{dialect}: {refusals:?}"
                );
            }
        }
    }
}

#[test]
fn a_raw_field_of_a_cache_hint_is_not_refused() {
    for (dialect, _, namespace) in APIS {
        let hint = |extensions| {
            with(
                "",
                "promptCache",
                json!({"ttl": "1h", "extensions": extensions}),
            )
        };
        assert_eq!(
            refused(dialect, &hint(json!({namespace: {"fixture_field": 1}}))),
            refused(dialect, &hint(json!({}))),
            "{dialect}"
        );
    }
}

#[test]
fn openai_chat_is_sent_a_whole_cache_hint_or_none_of_it() {
    let paths = |hint: Value| {
        let request = json!({"model": "target", "input": "Go.", "promptCache": hint});
        let request = CanonicalResponseRequest::from_value(request).unwrap();
        analyze_native_request("openai", CHAT, &request)
            .unwrap()
            .issues
            .into_iter()
            .map(|issue| issue.path)
            .collect::<Vec<_>>()
    };
    assert!(paths(json!({"key": "fixture-key", "retention": "24h"})).is_empty());
    for (member, value) in [
        ("mode", json!("explicit")),
        ("ttl", json!("1h")),
        ("extensions", json!({"openai.chat": {"fixture_field": 1}})),
    ] {
        for mut hint in [json!({}), json!({"key": "fixture-key"})] {
            hint[member] = value.clone();
            assert_eq!(paths(hint), ["$.promptCache"], "{member}");
        }
    }
}

#[test]
fn the_automatic_service_tier_asks_for_nothing() {
    let asked = with("", "serviceTier", json!("auto"));
    for dialect in [
        CHAT,
        MESSAGES,
        GEMINI,
        RESPONSES,
        bedrock_converse::BEDROCK_CONVERSE,
        cohere::COHERE,
    ] {
        assert_eq!(
            refused(dialect, &asked),
            refused(dialect, &request()),
            "{dialect}"
        );
    }
}

#[test]
fn a_raw_prompt_cache_field_is_reported_on_messages() {
    let hinted = |fields: Value| with("/promptCache", "extensions", json!({MESSAGES: fields}));
    let raw = hinted(json!({"fixture_field": 1, "unset": null}));
    let plain = encode(MESSAGES, &hinted(json!({}))).unwrap();
    assert_eq!(encode(MESSAGES, &raw).unwrap(), plain);
    let mut raw = raw;
    // Which thinking a model takes is reviewed by model.
    raw.as_object_mut().unwrap().remove("reasoning");
    let raw = CanonicalResponseRequest::from_value(raw).unwrap();
    let report = analyze_native_request("anthropic", MESSAGES, &raw).unwrap();
    let noted: Vec<_> = report
        .issues
        .iter()
        .filter(|issue| issue.code.as_deref() == Some("provider.anthropic.cache_field_omitted"))
        .map(|issue| issue.path.as_str())
        .collect();
    assert_eq!(
        noted,
        ["$.promptCache.extensions.anthropic.messages.fixture_field"]
    );
}

#[test]
fn an_automatic_summary_is_lost_only_where_the_model_gives_none_by_default() {
    let request = CanonicalResponseRequest::from_value(
        json!({"model": "fixture-model", "input": "Go.", "reasoning": {"summary": "auto"}}),
    )
    .unwrap();
    let reported = |changed: &[(&str, &str)]| {
        let mut wire = json!({
            "midConversationSystem": "absent",
            "thinkingBlock": "accepted",
            "adaptiveThinking": "absent",
            "outputEffort": "absent",
            "disabledThinking": "accepted",
        });
        for (field, support) in changed {
            wire[*field] = json!(support);
        }
        analyze_native_request_with_policy(
            "anthropic",
            MESSAGES,
            &request,
            None,
            Some(&wire),
            None,
            None,
        )
        .unwrap()
        .degradations
        .iter()
        .any(|loss| loss.path == "$.reasoning.summary")
    };
    // A model with only a manual budget summarizes its thinking by default.
    assert!(!reported(&[]));
    assert!(reported(&[("adaptiveThinking", "accepted")]));
    // One that takes a budget without honouring it makes no such promise.
    assert!(reported(&[("thinkingBudget", "ignored")]));
}

#[test]
fn a_raw_field_that_would_replace_another_is_refused_by_name() {
    let raw = json!({"model": "other-model", "stream": true});
    for (dialect, provider, namespace) in APIS {
        // Responses reads no raw option bag, and Gemini takes the model from its address.
        let fields = match dialect {
            GEMINI => vec!["contents"],
            _ => vec!["model", "stream", "tools"],
        };
        for field in fields {
            let value = raw.get(field).cloned().unwrap_or_else(|| json!([]));
            let extension = with("", "extensions", json!({namespace: {field: value}}));
            assert_eq!(
                refused(dialect, &extension),
                [format!("$.extensions.{namespace}.{field}")]
            );
            if dialect != RESPONSES && field != "stream" {
                let options = json!({"other": {provider: {field: value}}});
                assert_eq!(
                    refused(dialect, &with("", "providerOptions", options)),
                    [format!("$.providerOptions.other.{provider}.{field}")]
                );
            }
        }
    }
}

#[test]
fn a_raw_stream_that_contradicts_the_call_is_left_out_and_reported() {
    for (dialect, provider, family) in [
        (CHAT, "fixture-host", "openai"),
        (MESSAGES, "anthropic", "anthropic"),
    ] {
        let mut asked = with(
            "",
            "providerOptions",
            json!({"other": {provider: {"stream": true}}}),
        );
        asked.as_object_mut().unwrap().remove("reasoning");
        let mut plain = asked.clone();
        plain.as_object_mut().unwrap().remove("providerOptions");
        assert_eq!(encode(dialect, &asked), encode(dialect, &plain));
        let analyze = |request: &Value| {
            let request = CanonicalResponseRequest::from_value(request.clone()).unwrap();
            analyze_native_request(provider, dialect, &request).unwrap()
        };
        let path = format!("$.providerOptions.other.{provider}.stream");
        let note = |issue: &FidelityIssue| issue.path == path;
        let report = analyze(&asked);
        let noted = report.issues.iter().find(|issue| note(issue)).unwrap();
        let code = format!("provider.{family}.raw_stream_omitted");
        assert_eq!(noted.code.as_deref(), Some(code.as_str()));
        asked["fidelity"] = json!("strict");
        let report = analyze(&asked);
        let refusal = report.issues.iter().find(|issue| note(issue)).unwrap();
        assert_eq!(refusal.fidelity, Fidelity::Unsupported);
    }
}

/// What each API is sent for a request that thinks as the model does by default.
fn body(dialect: &str, request: &Value) -> Value {
    let mut request = request.clone();
    request.as_object_mut().unwrap().remove("reasoning");
    if dialect == bedrock_converse::BEDROCK_CONVERSE {
        return bedrock_converse::encode(&request, Default::default()).unwrap();
    }
    let policy = NativePolicy {
        provider: "cohere".into(),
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
    };
    if dialect == cohere::COHERE {
        return encode_request(&request, &policy).unwrap();
    }
    encode(dialect, &request).unwrap()
}

const EVERY_API: [&str; 6] = [
    CHAT,
    RESPONSES,
    MESSAGES,
    GEMINI,
    cohere::COHERE,
    bedrock_converse::BEDROCK_CONVERSE,
];

/// A null setting is the provider's usual one. Only an API that takes null is sent it.
#[test]
fn a_null_setting_asks_for_nothing() {
    let without = |node: &str, field: &str| {
        let mut request = request();
        request
            .pointer_mut(node)
            .unwrap()
            .as_object_mut()
            .unwrap()
            .remove(field);
        request
    };
    for (node, field) in [
        ("", "temperature"),
        ("", "topP"),
        ("", "stop"),
        ("", "metadata"),
        ("", "serviceTier"),
        ("", "safetyIdentifier"),
        ("", "parallelToolCalls"),
        ("/text", "verbosity"),
        ("/text", "format"),
        ("/promptCache", "key"),
        ("/promptCache", "retention"),
    ] {
        let null = with(node, field, Value::Null);
        for dialect in EVERY_API {
            let sent = body(dialect, &null);
            if dialect != RESPONSES {
                let plain = body(dialect, &without(node, field));
                assert_eq!(sent, plain, "{dialect} {node}/{field}");
            }
        }
    }
    let sent = body(RESPONSES, &with("/text", "verbosity", Value::Null));
    assert_eq!(sent["text"].get("verbosity"), Some(&Value::Null));
}

#[test]
fn options_that_say_nothing_are_for_no_provider() {
    for options in [
        json!({"google": {}}),
        json!({"google": {"cachedContent": null}}),
        json!({"anthropic": {}, "openai": {"prediction": null}}),
    ] {
        let asked = with("", "providerOptions", options);
        for dialect in EVERY_API {
            assert_eq!(
                body(dialect, &asked),
                body(dialect, &request()),
                "{dialect}"
            );
        }
    }
}

#[test]
fn a_raw_field_for_another_api_is_not_for_this_one() {
    for (dialect, _, namespace) in APIS {
        let others: serde_json::Map<_, _> = APIS
            .iter()
            // Raw Responses fields have a rule of their own.
            .filter(|(_, _, name)| ![namespace, "openai.responses"].contains(name))
            .map(|(_, _, name)| ((*name).to_owned(), json!({"fixture_field": 1})))
            .collect();
        assert_eq!(
            encode(dialect, &with("", "extensions", others.into())).unwrap(),
            encode(dialect, &request()).unwrap()
        );
    }
}

#[test]
fn one_stop_sequence_is_a_list_where_the_api_takes_only_a_list() {
    let request = with("", "stop", json!("END"));
    assert_eq!(
        encode(MESSAGES, &request).unwrap()["stop_sequences"],
        json!(["END"])
    );
    assert_eq!(
        encode(GEMINI, &request).unwrap()["generationConfig"]["stopSequences"],
        json!(["END"])
    );
    assert_eq!(encode(CHAT, &request).unwrap()["stop"], "END");
}

#[test]
fn an_output_format_the_api_lacks_is_refused_and_a_null_one_asks_for_nothing() {
    for dialect in [CHAT, MESSAGES, GEMINI] {
        let none = encode(dialect, &with("/text", "format", Value::Null)).unwrap();
        let mut absent = request();
        absent.as_object_mut().unwrap().remove("text");
        assert_eq!(none, encode(dialect, &absent).unwrap(), "{dialect}");
        for format in [
            json!({"type": "grammar", "syntax": "lark", "definition": "start: \"a\""}),
            json!({"type": "python"}),
        ] {
            let paths = refused(dialect, &with("/text", "format", format));
            assert_eq!(paths, ["$.text.format"], "{dialect}");
        }
    }
}

#[test]
fn a_failed_tool_result_says_so_on_cohere() {
    let mut request = with("/input/2", "isError", json!(true));
    request.as_object_mut().unwrap().remove("reasoning");
    let body = cohere::encode(&request, false).unwrap();
    assert_eq!(
        body["messages"][2]["content"],
        json!([{"type": "text", "text": "Error: found"}])
    );
}
