//! System messages on a Chat Completions host whose chat template takes them only at the start.
//!
//! The TypeScript reference is `codecs/src/openai-chat/provider-canonical.hosts.test.ts`
//! ("Chat system message placement"). The leading instructions go as one `system` message; a
//! later one goes as text in the adjacent user turn, after any tool results, and is reported.
use serde_json::{Value, json};
use tokedex_codecs::canonical::{
    AnalysisContract, MessagesThinkingOrigin, NativePolicy, analyze_native_request_with_policy,
    encode_request,
};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{CanonicalResponseRequest, Fidelity};

const CODE: &str = "provider.degradation.openai.non_leading_instruction_hoisted";

fn policy(chat_wire: Option<Value>) -> NativePolicy {
    NativePolicy {
        provider: "fixture-host".into(),
        dialect: "openai.chat-completions".into(),
        model: "host-model".into(),
        catalogue_model: None,
        max_output_tokens: None,
        messages_wire: None,
        caller_cache_placement: false,
        messages_thinking_origin: MessagesThinkingOrigin::Anthropic,
        request_contract_id: None,
        reviewed_chat: false,
        exact_reasoning_aliases: false,
        chat_media: None,
        responses_cache: None,
        chat_wire,
    }
}

fn leading() -> Option<Value> {
    Some(json!({"providerId": "fixture-host", "systemMessages": "leading-only"}))
}

fn user(content: Value) -> Value {
    json!({"type": "message", "role": "user", "content": content})
}

fn system(content: &str) -> Value {
    json!({"type": "message", "role": "system", "content": content})
}

fn developer(content: &str) -> Value {
    json!({"type": "message", "role": "developer", "content": content})
}

fn assistant(text: &str, group: &str) -> Value {
    json!({"type": "message", "role": "assistant", "assistantMessageId": group,
        "content": [{"type": "output_text", "text": text, "annotations": []}]})
}

fn call() -> Value {
    json!({"type": "function_call", "assistantMessageId": "a1", "callId": "call_1",
        "callIdSource": "provider", "name": "lookup", "arguments": "{}"})
}

fn output(output: Value) -> Value {
    json!({"type": "function_call_output", "callId": "call_1", "output": output})
}

fn image() -> Value {
    json!({"type": "input_image", "source": {"type": "url", "url": "https://host.test/a.png"}})
}

fn tool_call() -> Value {
    json!({"id": "call_1", "type": "function", "function": {"name": "lookup", "arguments": "{}"}})
}

fn encode(request: Value, chat_wire: Option<Value>) -> Result<Value, RouterError> {
    let mut request = request;
    request["model"] = json!("host-model");
    encode_request(&request, &policy(chat_wire)).map(|body| body["messages"].clone())
}

fn messages(request: Value) -> Value {
    encode(request, leading()).unwrap()
}

#[test]
fn joins_two_or_more_leading_instructions_on_a_merge_leading_host_and_leaves_later_ones_in_place() {
    let merge = || Some(json!({"providerId": "fixture-host", "systemMessages": "merge-leading"}));
    let request = json!({"instructions": "Be brief.", "input": [
        developer("Use the tools."), user(json!("Hi")), assistant("Hello", "a1"),
        system("Today is Tuesday."), user(json!("What day is it?")),
    ]});
    assert_eq!(
        encode(request, merge()).unwrap(),
        json!([
            {"role": "system", "content": "Be brief.\n\nUse the tools."},
            {"role": "user", "content": "Hi"},
            {"role": "assistant", "content": "Hello"},
            {"role": "system", "content": "Today is Tuesday."},
            {"role": "user", "content": "What day is it?"},
        ])
    );
    assert_eq!(
        encode(
            json!({"instructions": "Be brief.", "input": [user(json!("Hi"))]}),
            merge()
        )
        .unwrap(),
        json!([{"role": "developer", "content": "Be brief."}, {"role": "user", "content": "Hi"}])
    );
}

#[test]
fn sends_joined_text_only_instructions_as_one_string() {
    let parts = json!({"type": "message", "role": "system", "content": [
        {"type": "input_text", "text": "Be brief."}, {"type": "input_text", "text": "Use the tools."},
    ]});
    assert_eq!(
        messages(json!({"input": [parts, developer("Sandbox: read-only."), user(json!("Hi"))]})),
        json!([
            {"role": "system", "content": "Be brief.\n\nUse the tools.\n\nSandbox: read-only."},
            {"role": "user", "content": "Hi"},
        ])
    );
}

#[test]
fn restates_the_tool_call_format_at_the_end_of_the_leading_instruction_of_a_request_with_tools() {
    let host = || {
        Some(
            json!({"providerId": "fixture-host", "systemMessages": "leading-only", "toolCallFormatInstruction": true}),
        )
    };
    let sentence = "To call a function, respond with only the function call(s) in the format [func_name1(...), …] and no other text. After you get the results, call more functions or answer the user.";
    let tools = json!([{"type": "function", "name": "Write", "parameters": {"type": "object"}}]);
    let hi = json!({"role": "user", "content": "Hi"});
    let with_tools =
        json!({"instructions": "Be brief.", "input": [user(json!("Hi"))], "tools": tools});
    assert_eq!(
        encode(with_tools.clone(), host()).unwrap(),
        json!([{"role": "system", "content": format!("Be brief.\n\n{sentence}")}, hi])
    );
    assert_eq!(
        encode(
            json!({"input": [user(json!("Hi"))], "tools": tools}),
            host()
        )
        .unwrap(),
        json!([{"role": "system", "content": sentence}, hi])
    );
    let unchanged = json!([{"role": "system", "content": "Be brief."}, hi]);
    assert_eq!(
        encode(
            json!({"instructions": "Be brief.", "input": [user(json!("Hi"))]}),
            host()
        )
        .unwrap(),
        unchanged
    );
    let mut refused = with_tools.clone();
    refused["toolChoice"] = json!("none");
    assert_eq!(encode(refused, host()).unwrap(), unchanged);
    assert_eq!(messages(with_tools), unchanged);
}

#[test]
fn joins_the_leading_instructions_into_one_system_message() {
    let request = json!({"instructions": "Be brief.",
        "input": [developer("Use the tools."), developer("Sandbox: read-only."), user(json!("Hi"))]});
    assert_eq!(
        messages(request.clone()),
        json!([
            {"role": "system", "content": "Be brief.\n\nUse the tools.\n\nSandbox: read-only."},
            {"role": "user", "content": "Hi"},
        ])
    );
    let roles: Vec<Value> = encode(request, None)
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["role"].clone())
        .collect();
    assert_eq!(
        roles,
        [
            json!("developer"),
            json!("developer"),
            json!("developer"),
            json!("user")
        ]
    );
}

#[test]
fn sends_a_later_instruction_at_the_start_of_the_next_user_turn() {
    let request = json!({"instructions": "You are a coding agent.", "input": [
        user(json!("Hi")), assistant("Hello", "a1"), system("Today is Tuesday."), user(json!("What day is it?")),
    ]});
    assert_eq!(
        messages(request),
        json!([
            {"role": "system", "content": "You are a coding agent."},
            {"role": "user", "content": "Hi"},
            {"role": "assistant", "content": "Hello"},
            {"role": "user", "content": "Today is Tuesday.\n\nWhat day is it?"},
        ])
    );
}

#[test]
fn joins_parts_when_any_content_has_parts() {
    let question = user(json!([{"type": "input_text", "text": "What is this?"}, image()]));
    let sent = messages(json!({"input": [
        user(json!("Hi")), assistant("Hello", "a1"), system("Look closely."), question,
    ]}));
    assert_eq!(
        sent[2],
        json!({"role": "user", "content": [
            {"type": "text", "text": "Look closely."},
            {"type": "text", "text": "What is this?"},
            {"type": "image_url", "image_url": {"url": "https://host.test/a.png"}},
        ]})
    );
}

#[test]
fn keeps_tool_results_first() {
    assert_eq!(
        messages(json!({"input": [
            user(json!("Hi")), call(), system("Mind the sandbox."), output(json!("found")), user(json!("Next")),
        ]})),
        json!([
            {"role": "user", "content": "Hi"},
            {"role": "assistant", "content": null, "tool_calls": [tool_call()]},
            {"role": "tool", "tool_call_id": "call_1", "content": "found"},
            {"role": "user", "content": "Mind the sandbox.\n\nNext"},
        ])
    );
    let attached = messages(json!({"input": [
        user(json!("Hi")), call(), output(json!([image()])), system("Mind the sandbox."), user(json!("Next")),
    ]}));
    let last = attached.as_array().unwrap().last().unwrap();
    assert_eq!(
        last["content"].as_array().unwrap().last().unwrap(),
        &json!({"type": "text", "text": "Mind the sandbox.\n\nNext"})
    );
}

#[test]
fn ends_the_turn_before_an_assistant_turn_with_the_instruction() {
    assert_eq!(
        messages(json!({"input": [
            user(json!("Hi")), system("Answer in French."), assistant("Bonjour", "a1"),
        ]})),
        json!([
            {"role": "user", "content": "Hi\n\nAnswer in French."},
            {"role": "assistant", "content": "Bonjour"},
        ])
    );
    let after_tools = messages(json!({"input": [
        user(json!("Hi")), call(), output(json!("found")), system("Summarise."), assistant("Done.", "a2"),
    ]}));
    assert_eq!(
        after_tools.as_array().unwrap()[2..],
        [
            json!({"role": "tool", "tool_call_id": "call_1", "content": "found"}),
            json!({"role": "user", "content": "Summarise."}),
            json!({"role": "assistant", "content": "Done."}),
        ]
    );
}

#[test]
fn sends_an_instruction_after_the_last_assistant_turn_in_the_leading_system_message() {
    let late = json!([
        user(json!("Hi")),
        assistant("Hel", "a1"),
        system("Finish the word.")
    ]);
    assert_eq!(
        messages(json!({"instructions": "Be brief.", "input": late.clone()})),
        json!([
            {"role": "system", "content": "Be brief.\n\nFinish the word."},
            {"role": "user", "content": "Hi"},
            {"role": "assistant", "content": "Hel"},
        ])
    );
    assert_eq!(
        messages(json!({"input": late}))[0],
        json!({"role": "system", "content": "Finish the word."})
    );
}

#[test]
fn drops_a_blank_later_instruction_and_refuses_a_named_one() {
    let blank = messages(json!({"input": [
        user(json!("Hi")), assistant("Hello", "a1"), system("  "), user(json!("Bye")),
    ]}));
    assert_eq!(blank[2], json!({"role": "user", "content": "Bye"}));
    let mut named = system("Be brief.");
    named["name"] = json!("lead");
    let Err(RouterError::FidelityError(error)) =
        encode(json!({"input": [named, user(json!("Hi"))]}), leading())
    else {
        panic!("expected a fidelity error");
    };
    let issues = serde_json::to_value(error.issues).unwrap();
    assert_eq!(issues[0]["feature"], "named system message");
}

#[test]
fn reports_a_later_instruction_as_a_degradation_that_best_effort_admits() {
    let analyze = |leading_system_message: bool, request: &CanonicalResponseRequest| {
        analyze_native_request_with_policy(
            "openai-compatible",
            "openai.chat-completions",
            request,
            None,
            None,
            Some(AnalysisContract {
                request_id: "",
                origin: MessagesThinkingOrigin::Anthropic,
                reviewed_chat: false,
                preserves_messages: false,
                leading_system_message,
            }),
            None,
        )
        .unwrap()
    };
    let request = |fidelity: &str| {
        CanonicalResponseRequest::from_value(json!({"model": "host-model", "fidelity": fidelity,
            "instructions": "Be brief.", "input": [
                user(json!("Hi")), assistant("Hello", "a1"), system("Today is Tuesday."), user(json!("Bye")),
            ]}))
        .unwrap()
    };
    let strict = analyze(true, &request("strict"));
    assert_eq!(strict.fidelity, Fidelity::Unsupported);
    let issues = serde_json::to_value(&strict.issues).unwrap();
    assert_eq!(
        (issues[0]["code"].clone(), issues[0]["path"].clone()),
        (json!(CODE), json!("$.input"))
    );
    let best = analyze(true, &request("best_effort"));
    let losses = serde_json::to_value(&best.degradations).unwrap();
    assert_eq!(
        losses
            .as_array()
            .unwrap()
            .iter()
            .map(|loss| (
                loss["code"].clone(),
                loss["path"].clone(),
                loss["action"].clone()
            ))
            .collect::<Vec<_>>(),
        [(json!(CODE), json!("$.input"), json!("approximate"))]
    );
    let other = analyze(false, &request("strict"));
    assert!(
        other.issues.is_empty() && other.degradations.is_empty(),
        "{other:?}"
    );
}
