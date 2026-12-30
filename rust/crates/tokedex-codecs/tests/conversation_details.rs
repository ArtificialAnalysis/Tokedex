//! What an earlier turn holds that its next target has no place for. Best effort sends the
//! conversation without it, keeps every text and says so once. Strict refuses it where it is.
//! Every case runs on each API with the same gap; the canonical request corpus compares the whole
//! request with TypeScript.
use serde_json::{Value, json};
use tokedex_codecs::bedrock_converse::{self, BEDROCK_CONVERSE};
use tokedex_codecs::canonical::{NativePolicy, analyze_native_request, encode_request};
use tokedex_codecs::cohere::{self, COHERE};
use tokedex_codecs::public_wire::decode_responses_request;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{CanonicalResponseRequest, Fidelity, FidelityPolicy, FidelityReport};

/// A provider, its API and the name its losses are reported under.
type Target = (&'static str, &'static str, &'static str);

const CHAT: Target = ("fixture-host", "openai.chat-completions", "openai");
const RESPONSES: Target = ("openai", "openai.responses", "openai");
const XAI: Target = ("xai", "openai.responses", "openai");
const MESSAGES: Target = ("anthropic", "anthropic.messages", "anthropic");
const GEMINI: Target = ("google", "google.generate-content", "google");
const COHERE_CHAT: Target = ("cohere", COHERE, "cohere");
const CONVERSE: Target = ("amazon-bedrock", BEDROCK_CONVERSE, "bedrock");

fn request(items: Value, tools: Value) -> Value {
    let mut input = vec![user(json!("Go."))];
    input.extend(items.as_array().unwrap().iter().cloned());
    json!({"model": "fixture-model", "maxOutputTokens": 64, "input": input, "tools": tools})
}

fn user(content: Value) -> Value {
    json!({"type": "message", "role": "user", "content": content})
}

fn answer(part: Value) -> Value {
    json!([
        {"type": "message", "role": "assistant", "assistantMessageId": "am_1", "content": [
            {"type": "output_text", "text": "First.", "annotations": []}, part,
        ]},
        user(json!("Next.")),
    ])
}

/// A function the model called, and what it returned.
fn called(change: impl Fn(&mut Value, &mut Value)) -> Value {
    let mut call = json!({"type": "function_call", "assistantMessageId": "am_1", "callId": "call_1",
        "callIdSource": "provider", "name": "lookup", "arguments": "{\"q\":1}"});
    let mut output = json!({"type": "function_call_output", "callId": "call_1", "output": "found"});
    change(&mut call, &mut output);
    json!([call, output])
}

fn lookup() -> Value {
    json!([{"type": "function", "name": "lookup", "parameters": {"type": "object"}}])
}

fn report(target: Target, request: &Value, policy: FidelityPolicy) -> FidelityReport {
    let mut request = request.clone();
    request["fidelity"] = json!(policy);
    match target.1 {
        COHERE => cohere::analyze_report(&request, policy).unwrap(),
        BEDROCK_CONVERSE => bedrock_converse::analyze(&request, policy, Default::default()).0,
        _ => {
            let request = CanonicalResponseRequest::from_value(request).unwrap();
            analyze_native_request(target.0, target.1, &request).unwrap()
        }
    }
}

fn encoded(
    target: Target,
    request: &Value,
    fidelity: FidelityPolicy,
) -> Result<Value, RouterError> {
    let policy = NativePolicy {
        provider: target.0.into(),
        dialect: target.1.into(),
        model: "fixture-model".into(),
        catalogue_model: None,
        max_output_tokens: Some(1024),
        messages_wire: None,
        caller_cache_placement: false,
        messages_thinking_origin: Default::default(),
        request_contract_id: None,
        reviewed_chat: false,
        exact_reasoning_aliases: false,
        chat_media: None,
        responses_cache: None,
        chat_wire: None,
    };
    let mut request = request.clone();
    request["fidelity"] = json!(fidelity);
    if target == CONVERSE {
        return bedrock_converse::encode(&request, Default::default());
    }
    encode_request(&request, &policy)
}

fn sent(target: Target, request: &Value) -> Value {
    encoded(target, request, FidelityPolicy::BestEffort)
        .unwrap_or_else(|error| panic!("{target:?}: {error}"))
}

/// Holds a target to the rule and gives what it was sent.
#[track_caller]
fn left_out(target: Target, request: &Value, strict: &str, open: &[&str]) -> Value {
    // A client analyses the request and then encodes it, and either may refuse it.
    let mut issues = report(target, request, FidelityPolicy::Strict).issues;
    if let Err(RouterError::FidelityError(refusal)) =
        encoded(target, request, FidelityPolicy::Strict)
    {
        issues.extend(refusal.issues);
    }
    assert!(
        issues
            .iter()
            .any(|issue| issue.fidelity == Fidelity::Unsupported && issue.path == strict),
        "{target:?} {strict}: {issues:?}"
    );
    let report = report(target, request, FidelityPolicy::BestEffort);
    assert_ne!(
        report.fidelity,
        Fidelity::Unsupported,
        "{target:?}: {report:?}"
    );
    let code = format!(
        "provider.degradation.{}.conversation_detail_omitted",
        target.2
    );
    let losses: Vec<_> = report
        .degradations
        .iter()
        .filter(|loss| loss.code.ends_with(".conversation_detail_omitted"))
        .collect();
    assert_eq!(losses.len(), 1, "{target:?}: {report:?}");
    assert_eq!(
        (losses[0].code.as_str(), losses[0].path.as_str()),
        (code.as_str(), "$.input")
    );
    assert_eq!(
        losses[0].related_paths.as_deref().unwrap(),
        open,
        "{target:?}"
    );
    sent(target, request)
}

#[test]
fn a_refusal_is_sent_as_the_text_it_was() {
    let asked = request(
        answer(json!({"type": "refusal", "refusal": "I won't."})),
        json!([]),
    );
    for target in [MESSAGES, GEMINI, COHERE_CHAT, CONVERSE] {
        let body = left_out(
            target,
            &asked,
            "$.input[1].content[1]",
            &["$.input[*].content[*]"],
        )
        .to_string();
        assert!(
            body.contains("I won't.") && !body.contains("refusal"),
            "{body}"
        );
    }
    let kept = sent(RESPONSES, &asked);
    assert_eq!(kept["input"][1]["content"][1]["type"], "refusal");
}

#[test]
fn reasoning_inside_a_message_is_left_out_where_only_an_item_holds_it() {
    let asked = request(
        answer(json!({"type": "reasoning_text", "text": "A plan."})),
        json!([]),
    );
    for target in [RESPONSES, XAI] {
        let body = left_out(
            target,
            &asked,
            "$.input[1].content[1]",
            &["$.input[*].content[*]"],
        )
        .to_string();
        assert!(
            body.contains("First.") && !body.contains("A plan."),
            "{body}"
        );
    }
}

#[test]
fn a_cited_page_is_named_after_the_text_that_cited_it() {
    let cited = |url: &str| {
        request(
            answer(
                json!({"type": "output_text", "text": "Found.", "annotations": [
                    {"type": "url_citation", "url": url, "title": "Fixture", "startIndex": 0, "endIndex": 5},
                ]}),
            ),
            json!([]),
        )
    };
    for target in [CHAT, COHERE_CHAT, CONVERSE, GEMINI] {
        let body = left_out(
            target,
            &cited("https://example.com/a"),
            "$.input[1].content[1]",
            &["$.input[*].content[*]"],
        );
        assert!(
            body.to_string().contains("Found.\\nhttps://example.com/a"),
            "{body}"
        );
        // Only an ordinary web address is worth reading.
        let body = sent(target, &cited("javascript:alert(1)")).to_string();
        assert!(
            body.contains("Found.") && !body.contains("javascript"),
            "{body}"
        );
    }
}

#[test]
fn the_program_behind_a_call_is_left_out_where_no_field_names_it() {
    let program = json!({"type": "program", "caller_id": "prog_1"});
    let both = request(
        called(|call, output| {
            call["caller"] = program.clone();
            output["caller"] = program.clone();
        }),
        lookup(),
    );
    let plain = request(called(|_, _| {}), lookup());
    for (target, strict) in [
        (CHAT, "$.input[1]"),
        (MESSAGES, "$.input[1]"),
        (GEMINI, "$.input[1]"),
        (COHERE_CHAT, "$.input[1]"),
        (CONVERSE, "$.input[1]"),
        (XAI, "$.input[1].caller"),
    ] {
        let body = left_out(target, &both, strict, &["$.input[*].caller"]);
        assert_eq!(body, sent(target, &plain), "{target:?}");
    }
    let kept = sent(RESPONSES, &both);
    assert_eq!(kept["input"][1]["caller"]["caller_id"], "prog_1");
}

#[test]
fn a_past_search_or_custom_call_is_sent_as_text_where_no_item_holds_it() {
    let search = request(
        json!([
            {"type": "web_search_call", "id": "ws_1", "idSource": "provider",
                "assistantMessageId": "am_1", "status": "completed",
                "action": {"type": "search", "query": "news", "queries": ["news"]}},
            user(json!("Next.")),
        ]),
        json!([]),
    );
    let custom = request(
        json!([
            {"type": "custom_tool_call", "assistantMessageId": "am_1", "callId": "call_1",
                "callIdSource": "provider", "name": "patch", "input": "edit"},
            {"type": "custom_tool_call_output", "callId": "call_1", "output": "done"},
        ]),
        json!([]),
    );
    for target in [CHAT, COHERE_CHAT, CONVERSE] {
        let body = left_out(target, &search, "$.input[1]", &["$.input[*]"]).to_string();
        assert!(body.contains("news"), "{target:?}: {body}");
    }
    for target in [CHAT, GEMINI, COHERE_CHAT, CONVERSE] {
        let body = left_out(target, &custom, "$.input[1]", &["$.input[*]"]).to_string();
        assert!(body.contains("Tool call call_1 (patch): edit"), "{body}");
        assert!(body.contains("Tool result call_1: done"), "{body}");
    }
    // Messages takes a call to a tool the request doesn't declare.
    let body = sent(MESSAGES, &custom);
    assert_eq!(
        body["messages"][1]["content"][0]["input"],
        json!({"input": "edit"})
    );
}

/// The mark a call carries is told apart from the call: the text keeps it where the API has one.
#[test]
fn a_call_sent_as_text_keeps_its_cache_mark_or_reports_it() {
    let marked = request(
        called(|call, _| call["promptCacheBreakpoint"] = json!({"mode": "explicit"})),
        json!([]),
    );
    let report = report(CONVERSE, &marked, FidelityPolicy::BestEffort);
    let codes: Vec<_> = report
        .degradations
        .iter()
        .map(|loss| loss.code.as_str())
        .collect();
    assert_eq!(
        codes,
        [
            "provider.degradation.bedrock.conversation_detail_omitted",
            "provider.degradation.bedrock.cache_control_omitted",
        ]
    );
}

#[test]
fn another_providers_own_item_is_left_out() {
    let asked = request(
        json!([
            {"type": "opaque", "id": "op_1", "idSource": "provider", "assistantMessageId": "am_1",
                "dialect": "elsewhere", "nativeType": "notes", "data": {"secret": "note"}},
            user(json!("Next.")),
        ]),
        json!([]),
    );
    for target in [
        CHAT,
        RESPONSES,
        XAI,
        MESSAGES,
        GEMINI,
        COHERE_CHAT,
        CONVERSE,
    ] {
        let report = report(target, &asked, FidelityPolicy::BestEffort);
        assert_ne!(
            report.fidelity,
            Fidelity::Unsupported,
            "{target:?}: {report:?}"
        );
        assert!(!sent(target, &asked).to_string().contains("secret"));
    }
}

/// A provider has no reasoning under an id the router made up.
#[test]
fn a_reasoning_item_with_the_routers_own_id_is_sent_without_it() {
    let turn = |item: Value| {
        let body = json!({"model": "fixture-model", "input": [
            {"role": "user", "content": "Go."}, item, {"role": "user", "content": "Next."},
        ]});
        serde_json::to_value(decode_responses_request(&body).unwrap()).unwrap()
    };
    let ours = "rs_tokedex_0123456789abcdef0123456789abcdef";
    let reasoning = |id: &str| json!({"type": "reasoning", "id": id, "summary": [], "content": [{"type": "reasoning_text", "text": "A plan."}]});
    for target in [RESPONSES, XAI] {
        let body = sent(target, &turn(reasoning(ours))).to_string();
        assert!(!body.contains(ours), "{target:?}: {body}");
    }
    let theirs = sent(RESPONSES, &turn(reasoning("rs_0123")));
    assert_eq!(theirs["input"][1]["id"], "rs_0123");
}

#[test]
fn a_prompt_cache_hint_is_left_out_of_a_chat_host_nobody_reviewed() {
    let mut asked = request(json!([]), json!([]));
    let plain = sent(CHAT, &asked);
    asked["promptCache"] = json!({"key": "stable"});
    let strict = report(CHAT, &asked, FidelityPolicy::Strict);
    assert_eq!(strict.fidelity, Fidelity::Unsupported);
    let report = report(CHAT, &asked, FidelityPolicy::BestEffort);
    let losses: Vec<_> = report
        .degradations
        .iter()
        .map(|loss| (loss.code.as_str(), loss.path.as_str()))
        .collect();
    assert_eq!(
        losses,
        [(
            "provider.degradation.openai.prompt_cache_hint_omitted",
            "$.promptCache"
        )]
    );
    assert_eq!(sent(CHAT, &asked), plain);
}
