//! What a request asks for that its target's API has no field for is refused or told on every
//! API, in the order TypeScript lists it. The reference is each codec's `analyze-request.ts`.
use serde_json::{Value, json};
use tokedex_codecs::canonical::{
    AnalysisContract, MessagesThinkingOrigin, NativePolicy, analyze_native_request,
    analyze_native_request_with_policy, chat_request, encode_gateway_request, encode_request,
};
use tokedex_codecs::cohere;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{CanonicalResponseRequest, Fidelity, FidelityPolicy, FidelityReport};

type Target = (&'static str, &'static str);

const CHAT: Target = ("fixture-host", "openai.chat-completions");
/// A Chat host whose request schema is closed.
const CLOSED_CHAT: Target = ("mistral", "openai.chat-completions");
const OPENAI_CHAT: Target = ("openai", "openai.chat-completions");
const MESSAGES: Target = ("anthropic", "anthropic.messages");
const GEMINI: Target = ("google", "google.generate-content");
const RESPONSES: Target = ("openai", "openai.responses");
const XAI: Target = ("xai", "openai.responses");
const POLICIES: [&str; 2] = ["strict", "best_effort"];

fn request(fidelity: &str, fields: Value) -> Value {
    let mut request = json!({"model": "fixture-model", "input": "Hi", "fidelity": fidelity});
    for (field, value) in fields.as_object().unwrap() {
        request[field] = value.clone();
    }
    request
}

fn analyze(target: Target, request: &Value) -> FidelityReport {
    let request = CanonicalResponseRequest::from_value(request.clone()).unwrap();
    analyze_native_request(target.0, target.1, &request).unwrap()
}

/// Whether the report says that part of the conversation was left out.
fn left_out(report: &FidelityReport) -> bool {
    report
        .degradations
        .iter()
        .any(|loss| loss.code.ends_with(".conversation_detail_omitted"))
}

/// The path and feature of each refusal and loss, in the order the analysis lists them.
fn listed(report: &FidelityReport) -> Vec<(&str, &str)> {
    report
        .issues
        .iter()
        .filter(|issue| issue.fidelity == Fidelity::Unsupported)
        .map(|issue| (issue.path.as_str(), issue.feature.as_str()))
        .collect()
}

fn paths(target: Target, request: &Value) -> Vec<String> {
    listed(&analyze(target, request))
        .into_iter()
        .map(|(path, _)| path.to_owned())
        .collect()
}

fn policy(target: Target) -> NativePolicy {
    NativePolicy {
        provider: target.0.into(),
        dialect: target.1.into(),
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

fn body(target: Target, request: &Value) -> Value {
    encoded(target, request).unwrap()
}

fn encoded(target: Target, request: &Value) -> Result<Value, RouterError> {
    encode_request(request, &policy(target))
}

#[test]
fn options_for_another_provider_are_refused_on_every_api() {
    let google = json!({"google": {"cachedContent": "cachedContents/fixture"}});
    let unknown = json!({"other": {"elsewhere": {"flag": true}}});
    let anthropic = json!({"anthropic": {"container": "fixture"}});
    let prediction = json!({"openai": {"prediction": {"type": "content", "content": "Hi"}}});
    for (target, options, path) in [
        (CHAT, &google, "$.providerOptions.google"),
        (CHAT, &unknown, "$.providerOptions.other"),
        (CHAT, &anthropic, "$.providerOptions.anthropic"),
        (CLOSED_CHAT, &google, "$.providerOptions.google"),
        (CLOSED_CHAT, &unknown, "$.providerOptions.other"),
        (OPENAI_CHAT, &google, "$.providerOptions.google"),
        (MESSAGES, &google, "$.providerOptions.google"),
        (MESSAGES, &unknown, "$.providerOptions.other"),
        (MESSAGES, &prediction, "$.providerOptions.openai"),
        (GEMINI, &unknown, "$.providerOptions"),
        (GEMINI, &anthropic, "$.providerOptions"),
        (GEMINI, &prediction, "$.providerOptions"),
        (RESPONSES, &google, "$.providerOptions.google"),
        (RESPONSES, &unknown, "$.providerOptions.other"),
        (RESPONSES, &anthropic, "$.providerOptions.anthropic"),
        (
            RESPONSES,
            &prediction,
            "$.providerOptions.openai.prediction",
        ),
        (XAI, &google, "$.providerOptions.google"),
        (XAI, &unknown, "$.providerOptions.other"),
        (XAI, &anthropic, "$.providerOptions.anthropic"),
        (XAI, &prediction, "$.providerOptions.openai.prediction"),
    ] {
        for fidelity in POLICIES {
            let asked = request(fidelity, json!({"providerOptions": options}));
            assert_eq!(paths(target, &asked), [path], "{target:?} {options}");
        }
    }
}

#[test]
fn chat_options_with_canonical_fields_leave_no_bag_to_refuse() {
    let chat = |options: Value| {
        let request = json!({
            "model": "fixture-model",
            "messages": [{"role": "user", "content": "Hi"}],
            "providerOptions": options,
        });
        chat_request(&serde_json::from_value(request).unwrap()).unwrap()
    };
    let keyed = chat(json!({"openai": {"prompt_cache_key": "fixture"}}));
    assert_eq!(keyed["promptCache"], json!({"key": "fixture"}));
    assert!(keyed["providerOptions"].is_null());
    let empty = chat(json!({"openai": {}}));
    assert!(empty["providerOptions"].is_null());
    for target in [CHAT, MESSAGES, RESPONSES, XAI, GEMINI] {
        for asked in [&keyed, &empty] {
            let found = paths(target, asked);
            assert!(
                !found
                    .iter()
                    .any(|path| path.starts_with("$.providerOptions")),
                "{target:?} {found:?}"
            );
        }
    }
    // A host's own bag is kept even when it is empty, and what is left of one still counts.
    let own = chat(json!({"fixture-host": {}}));
    assert_eq!(
        own["providerOptions"],
        json!({"other": {"fixture-host": {}}})
    );
    let more = chat(json!({"openai": {"prompt_cache_key": "fixture", "flag": true}}));
    assert_eq!(paths(MESSAGES, &more), ["$.providerOptions.other"]);
}

#[test]
fn a_chat_host_is_sent_the_raw_options_under_its_own_name_or_openais() {
    for name in ["fixture-host", "openai"] {
        let asked = request(
            "strict",
            json!({"providerOptions": {"other": {name: {"fixture_field": 1}}}}),
        );
        assert!(paths(CHAT, &asked).is_empty(), "{name}");
        assert_eq!(body(CHAT, &asked)["fixture_field"], 1, "{name}");
    }
}

fn image(detail: &str) -> Value {
    json!({
        "type": "input_image", "detail": detail,
        "source": {"type": "url", "url": "https://files.test/a.png"},
    })
}

fn call() -> Value {
    json!({
        "type": "function_call", "assistantMessageId": "a1", "callId": "call_1",
        "callIdSource": "provider", "name": "lookup", "arguments": "{}",
    })
}

fn output(content: Value) -> Value {
    json!({"type": "function_call_output", "callId": "call_1", "output": content})
}

fn user(content: Value) -> Value {
    json!({"type": "message", "role": "user", "content": content})
}

#[test]
fn original_image_detail_is_refused_where_it_is_not_reviewed() {
    let input = json!([
        user(json!([image("original")])),
        call(),
        output(json!([image("original")])),
    ]);
    for (target, api) in [
        (CHAT, "This Chat Completions host"),
        (CLOSED_CHAT, "This Chat Completions host"),
        (XAI, "xAI Responses"),
        (MESSAGES, "Anthropic Messages"),
        (GEMINI, "Gemini"),
    ] {
        for fidelity in POLICIES {
            let report = analyze(target, &request(fidelity, json!({"input": input})));
            let refused: Vec<_> = report
                .issues
                .iter()
                .filter(|issue| issue.feature == "original image detail")
                .map(|issue| (issue.path.as_str(), issue.reason.clone().unwrap()))
                .collect();
            let reason = format!("{api} is not reviewed for image detail \"original\"");
            assert_eq!(
                refused,
                [
                    ("$.input[0].content[0].detail", reason.clone()),
                    ("$.input[2].output[0].detail", reason),
                ],
                "{target:?}"
            );
        }
    }
}

#[test]
fn original_image_detail_is_sent_to_openai_and_to_a_chat_model_reviewed_for_it() {
    let asked = request(
        "strict",
        json!({"input": [user(json!([image("original")]))]}),
    );
    for target in [OPENAI_CHAT, RESPONSES] {
        assert!(paths(target, &asked).is_empty(), "{target:?}");
        assert!(body(target, &asked).to_string().contains("original"));
    }
    let reviewed = |original_image_detail| {
        analyze_native_request_with_policy(
            CHAT.0,
            CHAT.1,
            &CanonicalResponseRequest::from_value(asked.clone()).unwrap(),
            None,
            None,
            Some(AnalysisContract {
                request_id: "openai.chat-completions.request.v1",
                origin: MessagesThinkingOrigin::Anthropic,
                reviewed_chat: true,
                preserves_messages: false,
                leading_system_message: false,
                original_image_detail,
            }),
            None,
        )
        .unwrap()
    };
    assert_eq!(listed(&reviewed(true)), []);
    assert_eq!(listed(&reviewed(false)).len(), 1);
}

#[test]
fn a_replayed_calls_caller_is_left_out_where_only_responses_has_it() {
    let caller = json!({"type": "program", "callerId": "caller_1"});
    let replay = "function call metadata/replay state";
    let turn = |target: Target, item: usize| {
        let mut items = [user(json!("Hi")), call(), output(json!("found"))];
        items[item]["caller"] = caller.clone();
        if target == GEMINI && item == 2 {
            items[1]["providerState"] = json!([{"type": "google.thought_signature", "signature": "c2ln", "encoding": "base64"}]);
        }
        json!(items)
    };
    for (target, call, result) in [
        (CHAT, replay, "tool result metadata"),
        (CLOSED_CHAT, replay, "tool result metadata"),
        (OPENAI_CHAT, replay, "tool result metadata"),
        (MESSAGES, replay, "function result metadata"),
        (
            GEMINI,
            "function call namespace/caller",
            "function result metadata",
        ),
    ] {
        for (item, feature) in [(1, call), (2, result)] {
            let asked = request("strict", json!({"input": turn(target, item)}));
            assert_eq!(
                listed(&analyze(target, &asked)),
                [(format!("$.input[{item}]").as_str(), feature)],
                "{target:?}"
            );
            let asked = request("best_effort", json!({"input": turn(target, item)}));
            assert!(listed(&analyze(target, &asked)).is_empty(), "{target:?}");
            assert!(left_out(&analyze(target, &asked)), "{target:?}");
        }
    }
    for (item, feature) in [(1, replay), (2, "tool result metadata")] {
        let asked = request("strict", json!({"input": turn(CHAT, item)}));
        let report = cohere::analyze_report(&asked, FidelityPolicy::Strict).unwrap();
        assert_eq!(
            listed(&report),
            [(format!("$.input[{item}]").as_str(), feature)]
        );
        let report = cohere::analyze_report(&asked, FidelityPolicy::BestEffort).unwrap();
        assert!(listed(&report).is_empty() && left_out(&report));
    }
}

/// A conversation that replays both kinds of call, each made by `caller`.
fn replayed_by(caller: &Value) -> Value {
    let mut items = json!([
        user(json!("Hi")),
        call(),
        output(json!("found")),
        {"type": "custom_tool_call", "assistantMessageId": "a2", "callId": "call_2", "callIdSource": "provider", "name": "patch", "input": "one"},
        {"type": "custom_tool_call_output", "callId": "call_2", "output": "done"},
    ]);
    for item in &mut items.as_array_mut().unwrap()[1..] {
        item["caller"] = caller.clone();
    }
    items
}

fn sent_callers(body: &Value) -> Vec<&Value> {
    body["input"].as_array().unwrap()[1..]
        .iter()
        .map(|item| &item["caller"])
        .collect()
}

#[test]
fn a_replayed_calls_caller_is_sent_to_the_responses_hosts_that_take_it() {
    let direct = json!({"type": "direct"});
    let program = json!({"type": "program", "caller_id": "prog_1"});
    for target in [RESPONSES, ("azure", "openai.responses")] {
        for fidelity in POLICIES {
            for caller in [&direct, &program] {
                let asked = request(fidelity, json!({"input": replayed_by(caller)}));
                assert_eq!(listed(&analyze(target, &asked)), [], "{target:?}");
                assert_eq!(
                    sent_callers(&body(target, &asked)),
                    [caller; 4],
                    "{target:?}"
                );
            }
        }
    }
}

/// The gateway judges it against the provider it selects.
#[test]
fn a_replayed_calls_caller_reaches_a_tokedex_gateway() {
    let program = json!({"type": "program", "caller_id": "prog_1"});
    for fidelity in POLICIES {
        let asked = request(fidelity, json!({"input": replayed_by(&program)}));
        let sent = encode_gateway_request(&asked, &policy(("tokedex", "openai.responses")));
        assert_eq!(sent_callers(&sent.unwrap()), [&program; 4]);
    }
}

#[test]
fn a_replayed_calls_caller_is_left_out_on_a_responses_host_that_does_not_document_it() {
    let paths = [
        "$.input[1].caller",
        "$.input[2].caller",
        "$.input[3].caller",
        "$.input[4].caller",
    ];
    for provider in ["amazon-bedrock", "upstage", "wafer", "fixture-host", "xai"] {
        let target = (provider, "openai.responses");
        let program =
            json!({"input": replayed_by(&json!({"type": "program", "caller_id": "prog_1"}))});
        let asked = request("strict", program.clone());
        let report = analyze(target, &asked);
        assert_eq!(
            listed(&report),
            paths.map(|path| (path, "tool caller")),
            "{provider}"
        );
        let code = (provider == "xai").then_some("provider.fidelity.xai.unsupported");
        assert!(
            report
                .issues
                .iter()
                .filter(|issue| issue.fidelity == Fidelity::Unsupported)
                .all(|issue| issue.code.as_deref() == code)
        );
        assert!(encode_request(&asked, &policy(target)).is_err());
        let asked = request("best_effort", program);
        assert!(left_out(&analyze(target, &asked)), "{provider}");
        let sent = encode_request(&asked, &policy(target)).unwrap();
        assert!(!sent.to_string().contains("prog_1"), "{provider}: {sent}");
    }
}

#[test]
fn a_provider_with_no_field_for_it_serves_a_call_the_model_made_itself() {
    let cohere = ("cohere", cohere::COHERE);
    let targets = [
        CHAT,
        CLOSED_CHAT,
        OPENAI_CHAT,
        MESSAGES,
        GEMINI,
        cohere,
        XAI,
    ];
    let hosts = ["amazon-bedrock", "upstage", "wafer", "fixture-host"];
    for target in targets
        .into_iter()
        .chain(hosts.map(|provider| (provider, "openai.responses")))
    {
        for fidelity in POLICIES {
            let turn = |caller: Option<Value>| {
                let mut items = [user(json!("Hi")), call(), output(json!("found"))];
                if target == GEMINI {
                    items[1]["providerState"] = json!([{"type": "google.thought_signature", "signature": "c2ln", "encoding": "base64"}]);
                }
                if let Some(caller) = caller {
                    items[1]["caller"] = caller.clone();
                    items[2]["caller"] = caller;
                }
                request(fidelity, json!({"input": items}))
            };
            let asked = turn(Some(json!({"type": "direct"})));
            assert_eq!(listed(&analyze(target, &asked)), [], "{target:?}");
            assert_eq!(
                body(target, &asked),
                body(target, &turn(None)),
                "{target:?}"
            );
        }
    }
}

#[test]
fn xai_refuses_what_it_has_no_field_for() {
    for (fields, path) in [
        (
            json!({"include": ["reasoning.encrypted_content", "file_search_call.results"]}),
            "$.include[1]",
        ),
        (json!({"prompt": {"id": "prompt_1"}}), "$.prompt"),
        (json!({"conversation": "conv_1"}), "$.conversation"),
        (
            json!({"previousResponseId": "resp_1"}),
            "$.previousResponseId",
        ),
        (json!({"background": true}), "$.background"),
        (json!({"modalities": ["text", "audio"]}), "$.modalities"),
        (
            json!({"reasoning": {"context": "all_turns"}}),
            "$.reasoning.context",
        ),
        (json!({"reasoning": {"mode": "pro"}}), "$.reasoning.mode"),
    ] {
        for fidelity in POLICIES {
            let report = analyze(XAI, &request(fidelity, fields.clone()));
            let codes: Vec<_> = report
                .issues
                .iter()
                .filter(|issue| issue.fidelity == Fidelity::Unsupported)
                .map(|issue| (issue.path.as_str(), issue.code.as_deref()))
                .collect();
            assert_eq!(codes, [(path, Some("provider.fidelity.xai.unsupported"))]);
        }
    }
}

const HOSTED_TOOL: &str = "xAI Responses here serves functions, translated custom tools and automatic web search at best effort.";
const SHARED_NAME: &str = "xAI tells a custom tool's calls from a function's by name alone.";
const OTHER_CHOICE: &str = "xAI Responses accepts auto, none, required or one named function.";

fn function(name: &str) -> Value {
    json!({"type": "function", "name": name, "parameters": {"type": "object"}})
}

fn custom(name: &str) -> Value {
    json!({"type": "custom", "name": name})
}

/// The path, feature and reason of each refusal on xAI, all of which carry its code.
fn xai_refusals(request: &Value) -> Vec<(String, String, String)> {
    analyze(XAI, request)
        .issues
        .into_iter()
        .filter(|issue| issue.fidelity == Fidelity::Unsupported)
        .map(|issue| {
            assert_eq!(
                issue.code.as_deref(),
                Some("provider.fidelity.xai.unsupported")
            );
            (issue.path, issue.feature, issue.reason.unwrap_or_default())
        })
        .collect()
}

fn refusal(path: &str, feature: &str, reason: &str) -> (String, String, String) {
    (path.into(), feature.into(), reason.into())
}

#[test]
fn xai_refuses_a_raw_field_on_a_custom_tool_and_is_sent_one_on_a_function() {
    let extended = |mut tool: Value| {
        tool["extensions"] = json!({"openai.responses": {"fixture_field": "kept", "unset": null}});
        tool
    };
    for fidelity in POLICIES {
        let tools = |tool: Value| request(fidelity, json!({"tools": [function("lookup"), tool]}));
        let refused = analyze(XAI, &tools(extended(custom("patch"))));
        assert!(
            listed(&refused)
                .iter()
                .any(|(path, _)| *path == "$.tools[1].extensions.openai.responses.fixture_field"),
            "{refused:?}"
        );
        let served = tools(extended(function("other")));
        assert_eq!(xai_refusals(&served), []);
        let body = encode_request(&served, &policy(XAI)).unwrap();
        assert_eq!(body["tools"][1]["fixture_field"], "kept");
    }
}

#[test]
fn a_raw_reasoning_field_is_refused_by_name_where_messages_turns_thinking_off() {
    let off = |dialect: &str| {
        let fields = json!({"thinking": {"type": "enabled", "budget_tokens": 1024}});
        request(
            "strict",
            json!({"reasoning": {"effort": "none", "extensions": {dialect: fields}}}),
        )
    };
    let raw = encode_request(&off("openai.responses"), &policy(MESSAGES)).unwrap_err();
    assert!(
        raw.to_string()
            .contains("$.reasoning.extensions.openai.responses.thinking"),
        "{raw}"
    );
    let own = encode_request(&off("anthropic.messages"), &policy(MESSAGES)).unwrap_err();
    assert!(own.to_string().contains("$.reasoning"), "{own}");
}

#[test]
fn xai_refuses_a_choice_it_does_not_take() {
    let allowed =
        |mode: &str, tool: Value| json!({"type": "allowed_tools", "mode": mode, "tools": [tool]});
    let choice = [refusal(
        "$.toolChoice",
        "allowed_tools tool choice",
        OTHER_CHOICE,
    )];
    for fidelity in POLICIES {
        for chosen in [
            allowed("auto", json!({"type": "function", "name": "a"})),
            allowed("required", custom("b")),
        ] {
            let fields = json!({"tools": [function("a"), custom("b")], "toolChoice": chosen});
            assert_eq!(xai_refusals(&request(fidelity, fields)), choice);
        }
        let hosted = json!({"type": "web_search"});
        assert_eq!(
            xai_refusals(&request(
                fidelity,
                json!({"tools": [hosted], "toolChoice": hosted})
            )),
            [
                refusal("$.tools[0]", "web_search tool", HOSTED_TOOL),
                refusal("$.toolChoice", "web_search tool choice", OTHER_CHOICE),
            ]
        );
    }
}

#[test]
fn xai_refuses_a_hosted_tool_it_does_not_serve() {
    for tool in [
        json!({"type": "local_shell"}),
        json!({"type": "code_interpreter", "container": {"type": "auto"}}),
        json!({"type": "file_search", "vectorStoreIds": ["vs_1"]}),
        json!({"type": "image_generation"}),
        json!({"type": "mcp", "serverLabel": "s", "serverUrl": "https://mcp.example.com"}),
        json!({"type": "web_search", "searchContextSize": "low"}),
        json!({"type": "web_search_preview"}),
    ] {
        let feature = format!("{} tool", tool["type"].as_str().unwrap());
        for fidelity in POLICIES {
            let asked = request(fidelity, json!({"tools": [function("a"), tool]}));
            assert_eq!(
                xai_refusals(&asked),
                [refusal("$.tools[1]", &feature, HOSTED_TOOL)]
            );
        }
    }
}

#[test]
fn xai_serves_a_plain_web_search_the_model_may_use_under_best_effort() {
    let refused = [refusal("$.tools[0]", "web_search tool", HOSTED_TOOL)];
    for choice in [Value::Null, json!("auto"), json!("none"), json!("required")] {
        let mut fields = json!({"tools": [{"type": "web_search"}]});
        if !choice.is_null() {
            fields["toolChoice"] = choice.clone();
        }
        assert_eq!(
            xai_refusals(&request("strict", fields.clone())),
            refused,
            "{choice}"
        );
        let asked = request("best_effort", fields);
        if choice.is_null() || choice == "auto" {
            assert!(xai_refusals(&asked).is_empty(), "{choice}");
            assert_eq!(body(XAI, &asked)["tools"], json!([{"type": "web_search"}]));
        } else {
            assert_eq!(xai_refusals(&asked), refused, "{choice}");
        }
    }
}

#[test]
fn xai_is_sent_a_cache_marked_search_only_when_the_router_translated_it() {
    let mark = json!({"anthropic.messages": {"cache_control": {"type": "ephemeral"}}});
    let fields = json!({"tools": [{"type": "web_search", "extensions": mark}]});
    let asked = request("best_effort", fields);
    assert_eq!(
        xai_refusals(&asked),
        [refusal("$.tools[0]", "web_search tool", HOSTED_TOOL)]
    );
    let routed = AnalysisContract {
        request_id: "",
        origin: MessagesThinkingOrigin::Anthropic,
        reviewed_chat: false,
        preserves_messages: false,
        leading_system_message: false,
        original_image_detail: false,
    };
    let report = analyze_native_request_with_policy(
        XAI.0,
        XAI.1,
        &CanonicalResponseRequest::from_value(asked).unwrap(),
        None,
        None,
        Some(routed),
        None,
    )
    .unwrap();
    assert!(listed(&report).is_empty(), "{:?}", report.issues);
    let lost: Vec<_> = report.degradations.iter().map(|loss| &loss.code).collect();
    assert_eq!(lost, ["provider.degradation.openai.cache_control_omitted"]);
}

#[test]
fn xai_refuses_each_tool_whose_name_is_taken() {
    for (tools, again) in [
        (json!([function("a"), function("a")]), vec![1]),
        (json!([function("a"), custom("a")]), vec![1]),
        (json!([custom("a"), function("a")]), vec![1]),
        (json!([custom("a"), custom("a")]), vec![1]),
        (
            json!([function("a"), function("b"), custom("a"), function("b")]),
            vec![2, 3],
        ),
    ] {
        let expected: Vec<_> = again
            .iter()
            .map(|index| {
                let path = format!("$.tools[{index}].name");
                refusal(&path, "tool name declared twice", SHARED_NAME)
            })
            .collect();
        for fidelity in POLICIES {
            assert_eq!(
                xai_refusals(&request(fidelity, json!({"tools": tools}))),
                expected,
                "{tools}"
            );
        }
    }
}

#[test]
fn xai_lists_every_tool_it_refuses_in_typescripts_order() {
    let mut grammar = custom("g");
    grammar["format"] = json!({"type": "grammar", "syntax": "regex", "definition": "[a-z]+"});
    let fields = json!({
        "include": ["file_search_call.results"],
        "tools": [grammar, function("a"), {"type": "local_shell"}, custom("a")],
        "toolChoice": {"type": "allowed_tools", "mode": "auto", "tools": [custom("g")]},
        "input": [{"type": "item_reference", "id": "item_1"}, user(json!([{"type": "input_text", "text": "Hi"}]))],
    });
    let mut expected = vec![
        "$.include[0]",
        "$.tools[2]",
        "$.tools[3].name",
        "$.toolChoice",
        "$.input[0]",
    ];
    assert_eq!(
        paths(XAI, &request("best_effort", fields.clone())),
        expected
    );
    // Best effort describes the grammar to the model.
    expected.push("$.tools[0].format");
    let strict = request("strict", fields);
    assert_eq!(paths(XAI, &strict), expected);
    assert_eq!(
        xai_refusals(&strict).pop(),
        Some(refusal(
            "$.tools[0].format",
            "custom tool grammar",
            "A function taking one string cannot enforce a custom tool grammar.",
        ))
    );
}

#[test]
fn xai_is_sent_a_choice_of_one_named_tool() {
    for (choice, name) in [
        (custom("a"), "a"),
        (json!({"type": "function", "name": "b"}), "b"),
    ] {
        for fidelity in POLICIES {
            let asked = request(
                fidelity,
                json!({"tools": [custom("a"), function("b")], "toolChoice": choice}),
            );
            assert!(xai_refusals(&asked).is_empty());
            let sent = body(XAI, &asked);
            assert_eq!(sent["tools"][0]["type"], "function");
            assert_eq!(
                sent["tool_choice"],
                json!({"type": "function", "name": name})
            );
        }
    }
}

#[test]
fn messages_refuses_each_tool_whose_name_is_taken() {
    for (tools, again) in [
        (json!([function("a"), function("a")]), vec![1]),
        (json!([function("a"), custom("a")]), vec![1]),
        (json!([custom("a"), function("a")]), vec![1]),
        (json!([custom("a"), custom("a")]), vec![1]),
        (
            json!([function("a"), function("b"), custom("a"), function("b")]),
            vec![2, 3],
        ),
    ] {
        let expected: Vec<_> = again
            .iter()
            .map(|index| format!("$.tools[{index}].name"))
            .collect();
        for fidelity in POLICIES {
            let asked = request(fidelity, json!({"tools": tools}));
            let report = analyze(MESSAGES, &asked);
            let expected: Vec<_> = expected
                .iter()
                .map(|path| (path.as_str(), "tool name declared twice"))
                .collect();
            assert_eq!(listed(&report), expected, "{tools}");
            assert!(encode_request(&asked, &policy(MESSAGES)).is_err());
        }
    }
}

#[test]
fn gemini_lists_each_name_a_custom_tool_shares_in_typescripts_order() {
    let analyzed = |fields: Value| {
        let compiled = AnalysisContract {
            request_id: "google.generate-content.request.v2",
            origin: MessagesThinkingOrigin::Anthropic,
            reviewed_chat: false,
            preserves_messages: false,
            leading_system_message: false,
            original_image_detail: false,
        };
        let asked = CanonicalResponseRequest::from_value(request("best_effort", fields)).unwrap();
        analyze_native_request_with_policy(
            GEMINI.0,
            GEMINI.1,
            &asked,
            None,
            None,
            Some(compiled),
            None,
        )
        .unwrap()
    };
    let image = json!({"type": "input_image", "detail": "original", "source": {"type": "base64", "data": "YWJj", "mediaType": "image/png"}});
    let report = analyzed(json!({
        "tools": [custom("a"), function("b"), function("b"), function("a"), custom("a")],
        "input": [user(json!([image]))],
        "logitBias": {"1": 1},
    }));
    assert_eq!(
        listed(&report),
        [
            ("$.logitBias", "logitBias"),
            ("$.tools[3].name", "tool name declared twice"),
            ("$.tools[4].name", "tool name declared twice"),
            ("$.input[0].content[0].detail", "original image detail"),
        ]
    );
    for tools in [
        json!([function("a"), function("a")]),
        json!([function("a"), function("a"), custom("b")]),
    ] {
        assert!(listed(&analyzed(json!({"tools": tools}))).is_empty());
    }
}

#[test]
fn messages_lists_a_taken_name_before_the_choice_it_refuses() {
    let image = json!({"type": "input_image", "detail": "original", "source": {"type": "base64", "data": "YWJj", "mediaType": "image/png"}});
    let fields = json!({
        "tools": [function("a"), function("a")],
        "toolChoice": {"type": "allowed_tools", "mode": "auto", "tools": [{"type": "function", "name": "a"}]},
        "input": [user(json!([image]))],
        "seed": 3,
    });
    for fidelity in POLICIES {
        assert_eq!(
            paths(MESSAGES, &request(fidelity, fields.clone())),
            [
                "$.seed",
                "$.tools[1].name",
                "$.toolChoice",
                "$.input[0].content[0].detail",
            ]
        );
    }
}

#[test]
fn functions_are_sent_when_their_names_differ_or_the_api_tells_them_apart() {
    for (target, names) in [
        (MESSAGES, ["a", "b"]),
        (CHAT, ["a", "a"]),
        (RESPONSES, ["a", "a"]),
        (GEMINI, ["a", "a"]),
    ] {
        for fidelity in POLICIES {
            let asked = request(fidelity, json!({"tools": names.map(function)}));
            assert!(paths(target, &asked).is_empty(), "{target:?}");
            let sent = body(target, &asked)["tools"].clone();
            let declared = match target {
                GEMINI => sent[0]["functionDeclarations"].clone(),
                _ => sent,
            };
            let sent: Vec<_> = declared
                .as_array()
                .unwrap()
                .iter()
                .map(|tool| tool.get("function").unwrap_or(tool)["name"].clone())
                .collect();
            assert_eq!(sent, names);
        }
    }
}

#[test]
fn xai_is_sent_no_auto_choice_or_parallel_switch_without_tools() {
    // Codex's compaction request: earlier calls in the history and nothing left to call.
    let input = json!([
        user(json!([{"type": "input_text", "text": "Hi"}])),
        {"type": "function_call", "assistantMessageId": "am_1", "callId": "call_1", "callIdSource": "provider", "name": "a", "arguments": "{}"},
        {"type": "function_call_output", "callId": "call_1", "output": "Done"},
    ]);
    for fidelity in POLICIES {
        for declared in [Value::Null, json!([])] {
            let mut fields = json!({"input": input});
            if !declared.is_null() {
                fields["tools"] = declared.clone();
            }
            let plain = request(fidelity, fields);
            let expected = body(XAI, &plain);
            assert_eq!(expected["tools"], declared);
            assert_eq!(expected["input"].as_array().unwrap().len(), 3);
            for parallel in [true, false] {
                let mut asked = plain.clone();
                asked["toolChoice"] = json!("auto");
                asked["parallelToolCalls"] = json!(parallel);
                let sent = body(XAI, &asked);
                assert_eq!(sent, expected);
                assert!(sent.get("tool_choice").is_none());
                assert!(sent.get("parallel_tool_calls").is_none());
                assert_eq!(analyze(XAI, &asked).issues, analyze(XAI, &plain).issues);
            }
        }
    }
}

#[test]
fn xai_judges_any_other_choice_made_without_tools() {
    for choice in ["none", "required"] {
        let fields = json!({"tools": [], "toolChoice": choice, "parallelToolCalls": false});
        let sent = body(XAI, &request("best_effort", fields));
        assert_eq!(sent["tools"], json!([]));
        assert_eq!(sent["tool_choice"], choice);
        assert!(sent.get("parallel_tool_calls").is_none());
    }
}

#[test]
fn xai_is_sent_the_choice_and_parallel_switch_beside_a_tool() {
    let fields =
        json!({"tools": [function("a")], "toolChoice": "auto", "parallelToolCalls": false});
    let sent = body(XAI, &request("strict", fields));
    assert_eq!(sent["tools"][0]["name"], "a");
    assert_eq!(sent["tool_choice"], "auto");
    assert_eq!(sent["parallel_tool_calls"], false);
}

#[test]
fn xai_is_not_sent_metadata_and_lists_its_own_losses_first() {
    let named = json!([{"type": "message", "role": "user", "name": "ana", "content": "Hi"}]);
    let fields = json!({"input": named, "metadata": {"ticket": "a"}});
    let codes = [
        "provider.degradation.xai.metadata_omitted",
        "provider.degradation.openai.message_name_omitted",
    ];
    let strict = analyze(XAI, &request("strict", fields.clone()));
    let refused: Vec<_> = strict
        .issues
        .iter()
        .filter(|issue| issue.fidelity == Fidelity::Unsupported)
        .filter_map(|issue| issue.code.as_deref())
        .collect();
    assert_eq!(refused, codes);
    let asked = request("best_effort", fields);
    let best_effort = analyze(XAI, &asked);
    let lost: Vec<_> = best_effort
        .degradations
        .iter()
        .map(|loss| loss.code.as_str())
        .collect();
    assert_eq!(lost, codes);
    assert!(body(XAI, &asked).get("metadata").is_none());
    assert_eq!(
        body(
            RESPONSES,
            &request("strict", json!({"metadata": {"ticket": "a"}}))
        )["metadata"],
        json!({"ticket": "a"})
    );
}

#[test]
fn xai_is_not_sent_in_the_raw_extension_what_it_is_not_sent_typed() {
    let raw = |fields: Value| {
        request(
            "best_effort",
            json!({"extensions": {"openai.responses": fields}}),
        )
    };
    let told = |asked: &Value| {
        let report = analyze(XAI, asked);
        let losses = report.degradations.into_iter().map(|loss| loss.code);
        let notes = report.issues.into_iter().filter_map(|issue| issue.code);
        let mut codes: Vec<String> = losses.chain(notes).collect();
        codes.retain(|code| code != "provider.xai.reasoning_state_withheld");
        codes
    };
    for (field, value, code) in [
        (
            "metadata",
            json!({"ticket": "a"}),
            "provider.degradation.xai.metadata_omitted",
        ),
        (
            "prompt_cache_retention",
            json!("24h"),
            "provider.degradation.xai.prompt_cache_options_omitted",
        ),
        (
            "prompt_cache_options",
            json!({"mode": "explicit"}),
            "provider.degradation.xai.prompt_cache_options_omitted",
        ),
    ] {
        let asked = raw(json!({field: value}));
        assert_eq!(told(&asked), [code]);
        assert!(body(XAI, &asked).get(field).is_none(), "{field}");
    }
    let stored = raw(json!({"store": true}));
    assert_eq!(told(&stored), ["provider.xai.store_sent_false"]);
    assert_eq!(body(XAI, &stored)["store"], false);
    // What xAI takes is sent as it came, and told where xAI ignores it.
    let ignored = raw(json!({"max_tool_calls": 2, "truncation": "auto", "fixture_field": 1}));
    assert_eq!(
        told(&ignored),
        [
            "provider.xai.max_tool_calls_ignored",
            "provider.xai.truncation_ignored"
        ]
    );
    for target in [XAI, RESPONSES] {
        let sent = body(target, &ignored);
        for field in ["max_tool_calls", "truncation", "fixture_field"] {
            assert_eq!(
                sent[field],
                ignored["extensions"]["openai.responses"][field]
            );
        }
    }
    // The typed cache settings go the same way: the key alone is sent.
    let cache = json!({"key": "fixture", "retention": "24h", "mode": "explicit", "ttl": "30m"});
    let sent = body(XAI, &request("best_effort", json!({"promptCache": cache})));
    assert_eq!(sent["prompt_cache_key"], "fixture");
    for field in ["prompt_cache_retention", "prompt_cache_options"] {
        assert!(sent.get(field).is_none(), "{field}");
    }
}

#[test]
fn a_client_of_its_own_refuses_stored_state_and_reasoning_controls_it_cannot_send() {
    let previous = json!({"previousResponseId": "resp_1"});
    let store = json!({"store": true});
    let context = json!({"reasoning": {"context": "all_turns"}});
    let summary = json!({"reasoning": {"summary": "detailed"}});
    let budget = json!({"reasoning": {"budgetTokens": 2048}});
    let thoughts = json!({"reasoning": {"includeThoughts": true}});
    let mode = json!({"reasoning": {"mode": "standard"}});
    for (target, fields, path) in [
        (CHAT, &previous, "$.previousResponseId"),
        (CHAT, &store, "$.store"),
        (CHAT, &context, "$.reasoning"),
        (CHAT, &summary, "$.reasoning"),
        (CHAT, &budget, "$.reasoning.budgetTokens"),
        (CHAT, &thoughts, "$.reasoning.includeThoughts"),
        (CHAT, &mode, "$.reasoning.mode"),
        (MESSAGES, &previous, "$.previousResponseId"),
        (MESSAGES, &store, "$.store"),
        (MESSAGES, &context, "$.reasoning.context"),
        (MESSAGES, &summary, "$.reasoning.summary"),
        (MESSAGES, &thoughts, "$.reasoning.includeThoughts"),
        (MESSAGES, &mode, "$.reasoning.mode"),
        (GEMINI, &previous, "$.previousResponseId"),
        (GEMINI, &store, "$.store"),
        (GEMINI, &context, "$.reasoning.context"),
        (GEMINI, &summary, "$.reasoning.summary"),
        (GEMINI, &mode, "$.reasoning.mode"),
    ] {
        for fidelity in POLICIES {
            let asked = request(fidelity, fields.clone());
            // The fixture has no reviewed reasoning on Messages, which the analysis lists too.
            let refused = paths(target, &asked);
            assert_eq!(refused[0], path, "{target:?} {fields}");
            assert!(refused[1..].iter().all(|path| path == "$.reasoning"));
        }
    }
    for target in [CHAT, MESSAGES, GEMINI] {
        let asked = request("strict", json!({"store": false}));
        assert!(paths(target, &asked).is_empty(), "{target:?}");
    }
}

/// A choice among allowed functions, as a request that names `names` makes it.
fn allowed(mode: &str, names: &[&str]) -> Value {
    let tools: Vec<_> = names
        .iter()
        .map(|name| json!({"type": "function", "name": name}))
        .collect();
    json!({"type": "allowed_tools", "mode": mode, "tools": tools})
}

const NOTHING_TO_CALL: (&str, &str) =
    ("$.toolChoice", "tool choice without a function declaration");
const NOT_A_FORCED_LIST: (&str, &str) = (
    "$.toolChoice",
    "allowed tools other than required functions",
);

#[test]
fn gemini_takes_no_choice_without_a_function_to_call() {
    let undeclared = [Value::Null, json!([]), json!([{"type": "web_search"}])];
    for (choice, expected) in [
        (json!("required"), vec![NOTHING_TO_CALL]),
        (
            allowed("required", &[]),
            vec![NOT_A_FORCED_LIST, NOTHING_TO_CALL],
        ),
        (
            allowed("auto", &[]),
            vec![NOT_A_FORCED_LIST, NOTHING_TO_CALL],
        ),
    ] {
        for (fidelity, tools) in POLICIES
            .into_iter()
            .flat_map(|fidelity| undeclared.iter().map(move |tools| (fidelity, tools)))
        {
            let mut asked = request(fidelity, json!({"toolChoice": choice}));
            if !tools.is_null() {
                asked["tools"] = tools.clone();
            }
            let report = analyze(GEMINI, &asked);
            let listed: Vec<_> = listed(&report)
                .into_iter()
                .filter(|(path, _)| *path == "$.toolChoice")
                .collect();
            assert_eq!(listed, expected, "{asked}");
            // The encoder of a client that skips the analysis refuses it too.
            let Err(RouterError::FidelityError(error)) = encoded(GEMINI, &asked) else {
                panic!("{asked} was encoded")
            };
            let refused: Vec<_> = error
                .issues
                .iter()
                .map(|issue| (issue.path.as_str(), issue.feature.as_str()))
                .collect();
            assert_eq!(refused, expected, "{asked}");
        }
    }
}

#[test]
fn gemini_takes_a_forced_call_to_a_declared_function() {
    for fidelity in POLICIES {
        for (choice, names) in [
            (json!("required"), Value::Null),
            (json!({"type": "function", "name": "a"}), json!(["a"])),
            (allowed("required", &["a"]), json!(["a"])),
        ] {
            let fields = json!({"tools": [function("a")], "toolChoice": choice});
            let asked = request(fidelity, fields);
            assert!(paths(GEMINI, &asked).is_empty(), "{asked}");
            let config = &body(GEMINI, &asked)["toolConfig"]["functionCallingConfig"];
            assert_eq!(config["mode"], "ANY");
            assert_eq!(config["allowedFunctionNames"], names);
        }
        let fields =
            json!({"tools": [function("a"), function("b")], "toolChoice": allowed("auto", &["a"])});
        let report = analyze(GEMINI, &request(fidelity, fields));
        assert_eq!(listed(&report), [NOT_A_FORCED_LIST]);
        assert_eq!(
            report.issues[0].reason.as_deref(),
            Some("Gemini limits only a forced (ANY) call to a list of functions")
        );
    }
}

#[test]
fn only_the_compiled_gemini_operation_counts_a_custom_tool_as_a_function() {
    let fields = json!({"tools": [custom("a")], "toolChoice": "required"});
    let asked = request("best_effort", fields);
    assert!(listed(&analyze(GEMINI, &asked)).contains(&NOTHING_TO_CALL));
    let compiled = AnalysisContract {
        request_id: "google.generate-content.request.v2",
        origin: MessagesThinkingOrigin::Anthropic,
        reviewed_chat: false,
        preserves_messages: false,
        leading_system_message: false,
        original_image_detail: false,
    };
    let report = analyze_native_request_with_policy(
        GEMINI.0,
        GEMINI.1,
        &CanonicalResponseRequest::from_value(asked).unwrap(),
        None,
        None,
        Some(compiled),
        None,
    )
    .unwrap();
    assert!(!listed(&report).contains(&NOTHING_TO_CALL));
}

#[test]
fn an_analysis_lists_everything_it_refuses_in_typescripts_order() {
    let fields = json!({
        "input": [
            user(json!([image("original")])),
            {"type": "message", "role": "user", "name": "ana", "content": "Hi"},
            {"type": "message", "role": "developer", "content": "Answer in French."},
        ],
        "maxToolCalls": 2,
        "providerOptions": {
            "anthropic": {"betas": ["fixture-2026-01-01"]},
            "google": {"safetySettings": [{"category": "HARM_CATEGORY_HARASSMENT", "threshold": "BLOCK_NONE"}]},
            "other": {"elsewhere": {"flag": true}},
        },
    });
    let detail = "$.input[0].content[0].detail";
    let expected: [(Target, &[&str]); 4] = [
        (
            CHAT,
            &[
                "$.maxToolCalls",
                detail,
                "$.providerOptions.anthropic.betas",
                "$.providerOptions.google",
                "$.providerOptions.other",
            ],
        ),
        (
            MESSAGES,
            &[
                "$.maxToolCalls",
                "$.input",
                "$.providerOptions.google",
                "$.providerOptions.other",
                detail,
                "$.input",
            ],
        ),
        (
            GEMINI,
            &[
                "$.maxToolCalls",
                "$.input",
                "$.providerOptions",
                "$.providerOptions.anthropic.betas",
                "$.input",
                detail,
            ],
        ),
        (
            XAI,
            &[
                detail,
                "$.providerOptions.anthropic.betas",
                "$.input",
                "$.providerOptions.google",
                "$.providerOptions.other",
            ],
        ),
    ];
    for (target, expected) in expected {
        assert_eq!(
            paths(target, &request("strict", fields.clone())),
            expected,
            "{target:?}"
        );
    }
}

#[test]
fn the_note_on_a_tool_results_name_follows_the_names_that_are_lost() {
    let answered = |id: &str, name: &str| {
        let mut output = output(json!("done"));
        output["callId"] = json!(id);
        output["name"] = json!(name);
        output
    };
    let mut second = call();
    second["callId"] = json!("call_2");
    let called = call()["callId"].as_str().unwrap().to_owned();
    let name = call()["name"].as_str().unwrap().to_owned();
    let asked = request(
        "strict",
        json!({
            "input": [call(), second, answered(&called, &name), answered("call_2", "other")],
            "providerOptions": {"google": {"safetySettings": [{"category": "HARM_CATEGORY_HARASSMENT", "threshold": "BLOCK_NONE"}]}},
        }),
    );
    for target in [CHAT, RESPONSES] {
        let found: Vec<String> = analyze(target, &asked)
            .issues
            .into_iter()
            .map(|issue| issue.code.unwrap_or(issue.path))
            .collect();
        assert_eq!(
            found,
            [
                "provider.degradation.openai.message_name_omitted",
                "provider.openai.tool_result_name_implied",
                "$.providerOptions.google",
            ],
            "{target:?}"
        );
    }
}
