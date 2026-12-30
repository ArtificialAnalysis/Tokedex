//! What a caller sends that the target's API has no field for is refused or told, never dropped
//! in silence. The TypeScript reference is each codec's request analysis (`UNSUPPORTED` and
//! `shared/file-detail.ts`, `shared/anthropic-document.ts`).
use serde_json::{Value, json};
use tokedex_codecs::canonical::{
    AnalysisContract, MessagesThinkingOrigin, NativePolicy, analyze_native_request,
    analyze_native_request_with_policy, encode_admitted_request, encode_request,
};
use tokedex_codecs::public_wire::{MessagesRequestSnapshot, decode_messages_request};
use tokedex_codecs::{bedrock_converse, cohere};
use tokedex_core::ir::{
    CanonicalResponseRequest, Fidelity, FidelityDecision, FidelityPolicy, FidelityReport,
};

const CHAT: (&str, &str) = ("fixture-host", "openai.chat-completions");
const MESSAGES: (&str, &str) = ("anthropic", "anthropic.messages");
const GEMINI: (&str, &str) = ("google", "google.generate-content");
const RESPONSES: (&str, &str) = ("openai", "openai.responses");
const GEMINI_CONTRACT: &str = "google.generate-content.request.v2";

fn policy((provider, dialect): (&str, &str)) -> NativePolicy {
    NativePolicy {
        provider: provider.into(),
        dialect: dialect.into(),
        model: "fixture-model".into(),
        catalogue_model: None,
        max_output_tokens: Some(1024),
        messages_wire: None,
        caller_cache_placement: false,
        messages_thinking_origin: MessagesThinkingOrigin::Anthropic,
        request_contract_id: (dialect == GEMINI.1).then(|| GEMINI_CONTRACT.into()),
        reviewed_chat: false,
        exact_reasoning_aliases: false,
        chat_media: None,
        responses_cache: None,
        chat_wire: None,
    }
}

fn request(fields: &Value) -> Value {
    let mut request = json!({"model": "fixture-model", "input": "Hi", "fidelity": "best_effort"});
    for (field, value) in fields.as_object().unwrap() {
        request[field] = value.clone();
    }
    request
}

fn analyze(target: (&str, &str), request: &Value) -> FidelityReport {
    let request = CanonicalResponseRequest::from_value(request.clone()).unwrap();
    analyze_native_request(target.0, target.1, &request).unwrap()
}

/// The paths an analysis refuses, having checked that the encoder refuses the request too.
fn refused(target: (&str, &str), request: &Value) -> Vec<String> {
    let paths: Vec<String> = analyze(target, request)
        .issues
        .into_iter()
        .filter(|issue| issue.fidelity == Fidelity::Unsupported)
        .map(|issue| issue.path)
        .collect();
    assert_eq!(
        encode_request(request, &policy(target)).is_err(),
        !paths.is_empty(),
        "{target:?} {request}"
    );
    paths
}

fn told<'a>(report: &'a FidelityReport, code: &str) -> Option<(&'a str, &'a str)> {
    report
        .issues
        .iter()
        .find(|issue| issue.code.as_deref() == Some(code))
        .map(|issue| (issue.path.as_str(), issue.reason.as_deref().unwrap_or("")))
}

#[test]
fn a_control_the_target_has_no_field_for_is_refused_by_name() {
    let everywhere = [
        ("conversation", json!("conv_1")),
        ("modalities", json!(["text", "audio"])),
        ("truncation", json!("auto")),
        ("background", json!(true)),
        ("bestOf", json!(2)),
        ("echo", json!(true)),
        ("suffix", json!("end")),
    ];
    for (field, value) in &everywhere {
        for target in [CHAT, MESSAGES, GEMINI] {
            assert_eq!(
                refused(target, &request(&json!({ *field: value }))),
                [format!("$.{field}")],
                "{target:?}"
            );
        }
    }
    for tier in ["flex", "priority"] {
        for target in [CHAT, GEMINI] {
            let asked = request(&json!({"serviceTier": tier}));
            assert_eq!(refused(target, &asked), ["$.serviceTier"], "{target:?}");
        }
        let body = encode_request(&request(&json!({"serviceTier": tier})), &policy(MESSAGES));
        assert_eq!(body.unwrap()["service_tier"], tier);
    }
    assert_eq!(refused(CHAT, &request(&json!({"topK": 4}))), ["$.topK"]);
}

#[test]
fn a_control_that_asks_for_what_the_target_does_anyway_is_served() {
    for fields in [
        json!({"background": false}),
        json!({"conversation": null}),
        json!({"modalities": ["text"]}),
        json!({"serviceTier": "auto"}),
        json!({"truncation": "disabled"}),
    ] {
        for target in [CHAT, MESSAGES, GEMINI] {
            assert!(refused(target, &request(&fields)).is_empty(), "{target:?}");
        }
    }
}

#[test]
fn verbosity_is_refused_where_messages_would_state_it_as_an_instruction() {
    let asked = request(&json!({"text": {"verbosity": "low"}}));
    assert_eq!(refused(CHAT, &asked), ["$.text.verbosity"]);
    assert_eq!(refused(GEMINI, &asked), ["$.text"]);
    assert!(refused(MESSAGES, &asked).is_empty());
}

#[test]
fn a_responses_moderation_setting_never_reaches_another_chat_host() {
    let options = |value: Value| request(&json!({"providerOptions": {"openai": value}}));
    let paths = |request: &Value| {
        analyze(CHAT, request)
            .issues
            .into_iter()
            .filter(|issue| issue.fidelity == Fidelity::Unsupported)
            .map(|issue| issue.path)
            .collect::<Vec<_>>()
    };
    assert_eq!(
        paths(&options(json!({"moderation": {"mode": "strict"}}))),
        ["$.providerOptions.openai"]
    );
    assert!(paths(&options(json!({"moderation": null}))).is_empty());
}

#[test]
fn a_pdf_page_resolution_is_left_out_where_no_field_carries_it() {
    let file = |source: Value, detail: &str| json!({"type": "input_file", "source": source, "detail": detail});
    let pdf = json!({"type": "base64", "mediaType": "application/pdf", "data": "JVBERi0xLjQK"});
    let message = |part: Value| {
        request(&json!({"input": [{"type": "message", "role": "user", "content": [part]}]}))
    };
    let unnamed = json!({"type": "url", "url": "https://files.test/a"});
    for target in [CHAT, MESSAGES, GEMINI, ("xai", "openai.responses")] {
        for source in [&pdf, &unnamed] {
            let mut asked = message(file(source.clone(), "low"));
            let report = analyze(target, &asked);
            assert!(
                report.degradations.iter().any(|loss| {
                    loss.code.ends_with(".conversation_detail_omitted")
                        && loss.related_paths.as_deref()
                            == Some(&["$.input[*].content[*].detail".to_owned()])
                }),
                "{target:?} {source} {report:?}"
            );
            asked["fidelity"] = json!("strict");
            let asked = analyze(target, &asked);
            let issue = asked
                .issues
                .iter()
                .find(|issue| issue.path == "$.input[0].content[0].detail")
                .unwrap_or_else(|| panic!("{target:?} {source} {asked:?}"));
            assert_eq!(issue.fidelity, Fidelity::Unsupported);
        }
        let text = json!({"type": "base64", "mediaType": "text/plain", "data": "SGk="});
        for quiet in [file(pdf.clone(), "auto"), file(text, "high")] {
            let report = analyze(target, &message(quiet));
            assert!(
                !report
                    .issues
                    .iter()
                    .any(|issue| issue.path.ends_with(".detail")),
                "{target:?} {report:?}"
            );
        }
    }
    let body = encode_request(&message(file(pdf, "low")), &policy(RESPONSES)).unwrap();
    assert_eq!(body["input"][0]["content"][0]["detail"], "low");
}

#[test]
fn a_messages_document_tells_what_each_api_does_with_its_context_and_citations() {
    let document = |citations: bool, fidelity: &str| {
        request(&json!({"fidelity": fidelity, "input": [
            {"type": "message", "role": "user", "content": [
                {"type": "input_file", "filename": "Page",
                    "source": {"type": "base64", "mediaType": "application/pdf", "data": "JVBERi0xLjQK"},
                    "extensions": {"anthropic.messages": {"context": "A page.", "citations": {"enabled": citations}}}},
            ]},
            {"type": "message", "role": "assistant", "assistantMessageId": "a1", "content": [
                {"type": "output_text", "text": "Done.", "annotations": [
                    {"type": "provider_citation", "dialect": "anthropic.messages", "citation": {"type": "char_location"}},
                ]},
            ]},
            {"type": "message", "role": "user", "content": "Go on."},
        ]}))
    };
    for (target, family, api) in [
        (CHAT, "openai", "Chat Completions"),
        (GEMINI, "google", "Gemini"),
        (RESPONSES, "openai", "The Responses API"),
    ] {
        let report = analyze(target, &document(false, "strict"));
        let (path, reason) = told(
            &report,
            &format!("provider.{family}.document_context_inlined"),
        )
        .unwrap_or_else(|| panic!("{target:?} {report:?}"));
        assert_eq!(
            path,
            "$.input[0].content[0].extensions.anthropic.messages.context"
        );
        assert!(reason.starts_with(api), "{reason}");
        let (path, _) = told(
            &report,
            &format!("provider.{family}.replayed_citations_omitted"),
        )
        .unwrap();
        assert_eq!(path, "$.input[1].content[0].annotations");
        assert_ne!(report.fidelity, Fidelity::Unsupported, "{report:?}");

        let code = format!("provider.degradation.{family}.document_citations_omitted");
        let strict = analyze(target, &document(true, "strict"));
        assert_eq!(strict.fidelity, Fidelity::Unsupported);
        assert_eq!(told(&strict, &code).unwrap().0, "$.input");
        let best = analyze(target, &document(true, "best_effort"));
        assert!(
            best.degradations.iter().any(|loss| loss.code == code),
            "{best:?}"
        );
    }
    let report = analyze(MESSAGES, &document(true, "strict"));
    assert_eq!(report.degradations, []);
    assert!(told(&report, "provider.openai.document_context_inlined").is_none());
}

#[test]
fn a_grammar_is_stated_to_gemini_at_best_effort_and_refused_under_strict() {
    let grammar = json!({"type": "grammar", "syntax": "lark", "definition": "start: WORD"});
    let asked = |fidelity: &str, format: &Value| {
        request(&json!({"fidelity": fidelity, "tools": [
            {"type": "custom", "name": "patch", "description": "Patch a file.", "format": format},
        ]}))
    };
    for format in [grammar, json!({"type": "text"})] {
        let body = encode_request(&asked("best_effort", &format), &policy(GEMINI)).unwrap();
        assert_eq!(
            body["tools"],
            json!([{"functionDeclarations": [{
                "name": "patch",
                "description": "Patch a file.",
                "parametersJsonSchema": {"type": "object", "properties": {"input": {
                    "type": "string",
                    "description": format!("Input constrained by the caller's custom format: {format}"),
                }}, "required": ["input"]},
            }]}])
        );
        let report = analyze_native_request_with_policy(
            GEMINI.0,
            GEMINI.1,
            &CanonicalResponseRequest::from_value(asked("strict", &format)).unwrap(),
            None,
            None,
            Some(AnalysisContract {
                request_id: GEMINI_CONTRACT,
                origin: MessagesThinkingOrigin::Anthropic,
                reviewed_chat: false,
                preserves_messages: false,
                leading_system_message: false,
                original_image_detail: false,
            }),
            None,
        )
        .unwrap();
        assert_eq!(report.fidelity, Fidelity::Unsupported);
    }
}

fn tool_turn(output: Value) -> Value {
    json!([
        {"type": "function_call", "assistantMessageId": "a1", "callId": "call_1",
            "callIdSource": "provider", "name": "lookup", "arguments": "{}"},
        {"type": "function_call_output", "callId": "call_1", "output": output},
    ])
}

#[test]
fn a_chat_tool_attachment_never_takes_in_a_turn_from_another_field_or_a_named_one() {
    let image = json!([{"type": "input_image", "source": {"type": "url", "url": "https://files.test/a.png"}}]);
    let across = request(&json!({"instructions": tool_turn(image.clone()), "input": "Hi"}));
    let body = encode_request(&across, &policy(CHAT)).unwrap();
    let messages = body["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 4, "{messages:?}");
    assert_eq!(messages[2]["content"].as_array().unwrap().len(), 2);
    assert_eq!(messages[3], json!({"role": "user", "content": "Hi"}));

    let turn = |name: Option<&str>| {
        let mut items = tool_turn(image.clone()).as_array().unwrap().clone();
        let mut user = json!({"type": "message", "role": "user", "content": "Hi"});
        if let Some(name) = name {
            user["name"] = json!(name);
        }
        items.push(user);
        encode_request(&request(&json!({"input": items})), &policy(CHAT)).unwrap()["messages"]
            .as_array()
            .unwrap()
            .clone()
    };
    assert_eq!(turn(None).len(), 3, "an unnamed turn joins the attachments");
    assert_eq!(
        turn(Some("ada")).last().unwrap(),
        &json!({"role": "user", "content": "Hi", "name": "ada"})
    );
}

#[test]
fn a_gemini_signature_on_a_tool_call_is_carried_by_chat_and_refused_by_messages() {
    let signed = |kind: &str| {
        let mut items = tool_turn(json!("found"));
        items[0]["providerState"] =
            json!([{"type": kind, "signature": "U0lH", "encoding": "base64"}]);
        request(&json!({"input": items}))
    };
    let signature = signed("google.thought_signature");
    let body = encode_request(&signature, &policy(CHAT)).unwrap();
    assert_eq!(
        body["messages"][0]["tool_calls"][0]["extra_content"],
        json!({"google": {"thought_signature": "U0lH"}})
    );
    assert_eq!(refused(MESSAGES, &signature), ["$.input[0]"]);
}

const EPHEMERAL: &str = r#"{"type":"ephemeral","ttl":"1h"}"#;

/// Messages history with one `cache_control`, on the block at `path`.
fn marked(path: &str) -> Value {
    let mut body = json!({"model": "fixture-model", "max_tokens": 64, "messages": [
        {"role": "user", "content": "Look it up."},
        {"role": "assistant", "content": [
            {"type": "text", "text": "Looking."},
            {"type": "tool_use", "id": "toolu_1", "name": "lookup", "input": {}},
        ]},
        {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "toolu_1", "content": [{"type": "text", "text": "found"}]},
        ]},
    ]});
    body.pointer_mut(path).unwrap()["cache_control"] = serde_json::from_str(EPHEMERAL).unwrap();
    body
}

#[test]
fn a_cache_breakpoint_on_any_messages_block_is_sent_to_messages_and_told_elsewhere() {
    for (path, sent) in [
        ("/messages/1/content/0", "/messages/1/content/0"),
        ("/messages/1/content/1", "/messages/1/content/1"),
        ("/messages/2/content/0", "/messages/2/content/0"),
        (
            "/messages/2/content/0/content/0",
            "/messages/2/content/0/content/0",
        ),
    ] {
        let request = decode_messages_request(&marked(path)).unwrap();
        let mut value = serde_json::to_value(&request).unwrap();
        let body = encode_request(&value, &policy(MESSAGES)).unwrap();
        assert_eq!(
            body.pointer(sent).unwrap()["cache_control"],
            serde_json::from_str::<Value>(EPHEMERAL).unwrap(),
            "{path}: {body}"
        );
        assert_eq!(
            body.to_string().matches("cache_control").count(),
            1,
            "{path}"
        );
        value["fidelity"] = json!("best_effort");
        let best_effort = FidelityPolicy::BestEffort;
        for (api, report) in [
            ("chat", analyze(CHAT, &value)),
            ("google", analyze(GEMINI, &value)),
            ("responses", analyze(RESPONSES, &value)),
            (
                "cohere",
                cohere::analyze_report(&value, best_effort).unwrap(),
            ),
            (
                "bedrock",
                bedrock_converse::analyze(&value, best_effort, Default::default()).0,
            ),
        ] {
            assert!(
                report.degradations.iter().any(|loss| {
                    loss.path == "$.promptCacheBreakpoint"
                        && loss.code.ends_with(".cache_control_omitted")
                }),
                "{api} {path}: {report:?}"
            );
        }
    }
    let invalid = json!({"type": "persistent"});
    let mut body = marked("/messages/1/content/1");
    body["messages"][1]["content"][1]["cache_control"] = invalid;
    assert!(MessagesRequestSnapshot::decode(&body).is_err());
}

#[test]
fn a_cache_breakpoint_on_a_hosted_search_is_sent_to_messages_and_told_elsewhere() {
    let control: Value = serde_json::from_str(EPHEMERAL).unwrap();
    let declared = json!({"model": "fixture-model", "max_tokens": 64,
        "messages": [{"role": "user", "content": "Search."}],
        "tools": [{"type": "web_search_20250305", "name": "web_search", "cache_control": control}]});
    let replayed = json!({"model": "fixture-model", "max_tokens": 64, "messages": [
        {"role": "user", "content": "Search."},
        {"role": "assistant", "content": [
            {"type": "server_tool_use", "id": "srvtoolu_1", "name": "web_search", "input": {"query": "ready"}},
            {"type": "web_search_tool_result", "tool_use_id": "srvtoolu_1", "content": [], "cache_control": control},
            {"type": "text", "text": "Done."},
        ]},
        {"role": "user", "content": "Go on."},
    ]});
    for (body, path) in [(declared, "/tools/0"), (replayed, "/messages/1/content/1")] {
        let mut request = serde_json::to_value(decode_messages_request(&body).unwrap()).unwrap();
        let search: FidelityDecision = serde_json::from_value(json!({
            "policy": "best_effort", "providerProfileId": "fixture", "fidelity": "lossy_transform", "degradations": [{
                "code": "provider.degradation.hosted_web_search_translated", "path": "$.tools",
                "feature": "hosted web search", "action": "approximate", "source": "fixture",
                "reason": "fixture",
            }],
        }))
        .unwrap();
        let sent = if path == "/tools/0" {
            encode_admitted_request(&request, &policy(MESSAGES), &search, &request)
        } else {
            encode_request(&request, &policy(MESSAGES))
        }
        .unwrap();
        assert_eq!(
            sent.pointer(path).unwrap()["cache_control"],
            control,
            "{sent}"
        );
        // Any other API is sent a past search as text, which holds the breakpoint until its
        // encoder reports it.
        for item in request["input"].as_array_mut().unwrap() {
            tokedex_codecs::public_wire::web_search::visible_history(item).unwrap();
        }
        request["fidelity"] = json!("best_effort");
        for target in [CHAT, GEMINI, RESPONSES] {
            let report = analyze(target, &request);
            assert!(
                report
                    .degradations
                    .iter()
                    .any(|loss| loss.code.ends_with(".cache_control_omitted"))
                    || report
                        .issues
                        .iter()
                        .any(|issue| issue.path == "$.promptCacheBreakpoint"),
                "{target:?} {path}: {report:?}"
            );
        }
    }
    let mut invalid = json!({"model": "fixture-model", "max_tokens": 64,
        "messages": [{"role": "user", "content": "Search."}],
        "tools": [{"type": "web_search_20250305", "name": "web_search"}]});
    invalid["tools"][0]["cache_control"] = json!({"type": "persistent"});
    assert!(decode_messages_request(&invalid).is_err());
}
