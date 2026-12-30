//! Offline Cohere codec rules, on invented requests and responses.
use serde_json::{Value, json};
use tokedex_cohere::codec;
use tokedex_core::ir::{Fidelity, FidelityDegradationAction, FidelityPolicy};

const MODEL: &str = "invented-cohere-model";

fn request(fields: Value) -> Value {
    let mut request = json!({"model": MODEL, "input": "Hi"});
    for (key, value) in fields.as_object().expect("fields") {
        request[key] = value.clone();
    }
    request
}

fn refused(fields: Value) -> Vec<String> {
    codec::analyze(&request(fields))
        .into_iter()
        .filter(|issue| issue.fidelity == Fidelity::Unsupported)
        .map(|issue| issue.path)
        .collect()
}

fn encode(fields: Value) -> Value {
    let request = request(fields);
    assert!(
        codec::analyze(&request).is_empty(),
        "{:?}",
        codec::analyze(&request)
    );
    codec::encode(&request, false).expect("encodes")
}

#[test]
fn encodes_sampling_tools_and_structured_output() {
    let body = encode(json!({
        "instructions": "Be brief.", "temperature": 0.2, "topP": 0.9, "topK": 40,
        "maxOutputTokens": 64, "stop": ["END"], "seed": 7,
        "tools": [{"type": "function", "name": "lookup", "parameters": {"type": "object"}, "strict": true}],
        "toolChoice": "required"
    }));
    assert_eq!(
        body["messages"],
        json!([{"role": "system", "content": "Be brief."}, {"role": "user", "content": "Hi"}])
    );
    assert_eq!(
        (
            body["p"].clone(),
            body["k"].clone(),
            body["max_tokens"].clone()
        ),
        (json!(0.9), json!(40), json!(64))
    );
    assert_eq!(body["stop_sequences"], json!(["END"]));
    assert_eq!(
        body["tools"][0],
        json!({"type": "function", "function": {"name": "lookup", "parameters": {"type": "object"}}})
    );
    assert_eq!(
        (body["strict_tools"].clone(), body["tool_choice"].clone()),
        (json!(true), json!("REQUIRED"))
    );
    let schema = json!({"type": "object", "properties": {}});
    let body =
        encode(json!({"text": {"format": {"type": "json_schema", "name": "x", "schema": schema}}}));
    assert_eq!(
        body["response_format"],
        json!({"type": "json_object", "json_schema": schema})
    );
}

#[test]
fn reasoning_takes_a_budget_or_none_and_refuses_a_named_effort() {
    assert_eq!(
        encode(json!({"reasoning": {"budgetTokens": 512}}))["thinking"],
        json!({"type": "enabled", "token_budget": 512})
    );
    assert_eq!(
        encode(json!({"reasoning": {"effort": "none"}}))["thinking"],
        json!({"type": "disabled"})
    );
    let issues = codec::analyze(&request(json!({"reasoning": {"effort": "high"}})));
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].code.as_deref(), Some(codec::EFFORT_CODE));
    assert!(
        issues[0]
            .reason
            .as_deref()
            .unwrap()
            .contains("refused under every fidelity policy")
    );
}

#[test]
fn refuses_a_thinking_budget_above_the_output_limit_and_sends_one_at_it() {
    let issues: Vec<_> = codec::analyze(&request(
        json!({"maxOutputTokens": 64, "reasoning": {"budgetTokens": 65}}),
    ))
    .into_iter()
    .filter(|issue| issue.fidelity == Fidelity::Unsupported)
    .collect();
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].path, "$.reasoning.budgetTokens");
    assert_eq!(
        issues[0].related_paths,
        Some(vec!["$.maxOutputTokens".to_string()])
    );
    assert!(
        issues[0]
            .reason
            .as_deref()
            .unwrap()
            .contains("above max_tokens")
    );
    assert_eq!(
        encode(json!({"maxOutputTokens": 64, "reasoning": {"budgetTokens": 64}}))["thinking"],
        json!({"type": "enabled", "token_budget": 64})
    );
    // Without an output limit there is nothing to compare the budget to.
    assert!(refused(json!({"reasoning": {"budgetTokens": 4096}})).is_empty());
    // A limit that is not a positive integer is not one to compare against.
    assert!(
        codec::analyze(&request(
            json!({"maxOutputTokens": 0, "reasoning": {"budgetTokens": 1}})
        ))
        .iter()
        .all(|issue| issue.feature != "thinking budget above the output limit")
    );
}

#[test]
fn reads_only_checked_cohere_options() {
    assert_eq!(
        encode(
            json!({"providerOptions": {"other": {"cohere": {"safety_mode": "STRICT", "priority": 3}}}})
        )["safety_mode"],
        json!("STRICT")
    );
    assert_eq!(
        refused(json!({"providerOptions": {"other": {"openai": {"user": "x"}}}})),
        ["$.providerOptions.other.openai"]
    );
    assert_eq!(
        refused(json!({"providerOptions": {"anthropic": {"x": 1}}})),
        ["$.providerOptions.anthropic"]
    );
    for (key, value) in [
        ("priority", json!(1000)),
        ("safety_mode", json!("LOUD")),
        ("__proto__", json!({})),
        ("messages", json!([])),
    ] {
        assert_eq!(
            refused(json!({"providerOptions": {"other": {"cohere": {key: value}}}})),
            [format!("$.providerOptions.other.cohere.{key}")]
        );
    }
    let tools = json!([{"type": "function", "name": "lookup"}]);
    assert_eq!(
        refused(
            json!({"tools": tools, "providerOptions": {"other": {"cohere": {"safety_mode": "OFF"}}}})
        ),
        ["$.providerOptions.other.cohere.safety_mode"]
    );
}

#[test]
fn refuses_fields_cohere_cannot_carry() {
    assert_eq!(
        refused(json!({"text": {"verbosity": "low"}})),
        ["$.text.verbosity"]
    );
    assert_eq!(
        refused(json!({"stream": true, "streamOptions": {"includeObfuscation": true}})),
        ["$.streamOptions.includeObfuscation"]
    );
    assert_eq!(refused(json!({"topK": 501})), ["$.topK"]);
    assert_eq!(
        refused(json!({"logprobs": {"enabled": true}})),
        ["$.logprobs"]
    );
    assert!(refused(json!({"logprobs": {"enabled": false}})).is_empty());
    assert_eq!(
        refused(json!({"stop": ["a", "b", "c", "d", "e", "f"]})),
        ["$.stop"]
    );
    assert_eq!(
        refused(json!({"toolChoice": {"type": "function", "name": "lookup"}})),
        ["$.toolChoice"]
    );
    let mixed = json!([{"type": "function", "name": "a", "strict": true}, {"type": "function", "name": "b"}]);
    assert_eq!(refused(json!({"tools": mixed})), ["$.tools"]);
    assert_eq!(refused(json!({"metadata": {"k": "v"}})), ["$.metadata"]);
}

fn assistant_text(part: Value) -> Value {
    let mut content = json!({"type": "output_text", "text": "Hello."});
    for (key, value) in part.as_object().expect("part") {
        content[key] = value.clone();
    }
    json!({"input": [
        {"type": "message", "role": "user", "content": "Hi"},
        {"type": "message", "role": "assistant", "content": [content]},
        {"type": "message", "role": "user", "content": "Again"}
    ]})
}

#[test]
fn refuses_replayed_url_citations_and_logprobs() {
    let url = json!({"type": "url_citation", "url": "https://example.test", "title": "t", "startIndex": 0, "endIndex": 5});
    assert_eq!(
        refused(assistant_text(json!({"annotations": [url]}))),
        ["$.input[1].content[0]"]
    );
    assert_eq!(
        refused(assistant_text(json!({"annotations": [], "logprobs": []}))),
        ["$.input[1].content[0]"]
    );
}

#[test]
fn drops_replayed_anthropic_citations_with_a_report() {
    let citation = json!({"type": "provider_citation", "dialect": "anthropic.messages", "data": {"type": "char_location"}});
    let request = request(assistant_text(json!({"annotations": [citation]})));
    let issues = codec::analyze(&request);
    assert_eq!(issues.len(), 1);
    assert_eq!(
        (
            issues[0].path.as_str(),
            issues[0].fidelity,
            issues[0].code.as_deref()
        ),
        (
            "$.input[1].content[0].annotations",
            Fidelity::LosslessTransform,
            Some(codec::REPLAYED_CITATIONS_CODE)
        )
    );
    let body = codec::encode(&request, false).unwrap();
    assert_eq!(
        body["messages"][1],
        json!({"role": "assistant", "content": [{"type": "text", "text": "Hello."}]})
    );
}

#[test]
fn replays_thinking_and_tool_plan_apart_on_one_turn() {
    let body = encode(json!({"input": [
        {"type": "message", "role": "user", "content": "Weather?"},
        {"type": "reasoning", "assistantMessageId": "m1", "content": [{"type": "reasoning_text", "text": "Think."}], "summary": []},
        {"type": "reasoning", "assistantMessageId": "m1", "content": [], "summary": [{"type": "summary_text", "text": "I will look it up."}]},
        {"type": "function_call", "assistantMessageId": "m1", "callId": "c1", "name": "weather", "arguments": "{}"},
        {"type": "function_call_output", "callId": "c1", "output": "sunny"}
    ]}));
    assert_eq!(
        body["messages"][1],
        json!({
            "role": "assistant",
            "content": [{"type": "thinking", "thinking": "Think."}],
            "tool_plan": "I will look it up.",
            "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "weather", "arguments": "{}"}}]
        })
    );
    assert_eq!(
        body["messages"][2],
        json!({"role": "tool", "tool_call_id": "c1", "content": [{"type": "text", "text": "sunny"}]})
    );
}

#[test]
fn decodes_content_plan_calls_usage_and_citations() {
    let citation = json!({"start": 0, "end": 5, "text": "Hello", "sources": []});
    let response = codec::decode_response(&json!({
        "id": "cohere-response-1", "finish_reason": "TOOL_CALL",
        "message": {"role": "assistant",
            "content": [{"type": "thinking", "thinking": "Hm."}, {"type": "text", "text": "Hello"}],
            "tool_plan": "Call it.", "citations": [citation],
            "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "f", "arguments": "{}"}}]},
        "usage": {"tokens": {"input_tokens": 10, "output_tokens": 4}}
    }), MODEL).unwrap();
    let kinds: Vec<_> = response["output"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["type"].as_str().unwrap())
        .collect();
    assert_eq!(
        kinds,
        ["reasoning", "message", "reasoning", "function_call"]
    );
    assert_eq!(
        response["termination"],
        json!({"reason": "tool_calls", "nativeReason": "TOOL_CALL"})
    );
    assert_eq!(response["usage"]["inputTokens"], json!(10));
    assert_eq!(
        response["extensions"][codec::COHERE_CHAT_EXTENSION]["citations"],
        json!([citation])
    );
    let repeated = json!({"id": "r", "finish_reason": "COMPLETE", "message": {"tool_calls": [
        {"id": "c1", "function": {"name": "f"}}, {"id": "c1", "function": {"name": "g"}}]}});
    assert!(codec::decode_response(&repeated, MODEL).is_err());
}

fn stream(packets: &[Value]) -> Result<(Vec<Value>, Value), tokedex_core::errors::RouterError> {
    let mut decoder = codec::CohereStream::new(MODEL);
    let mut events = Vec::new();
    for packet in packets {
        events.extend(decoder.push(packet)?);
    }
    let (tail, response) = decoder.finish()?;
    events.extend(tail);
    Ok((events, response))
}

#[test]
fn streams_text_plan_and_tool_calls() {
    let (events, response) = stream(&[
        json!({"type": "message-start", "id": "s1"}),
        json!({"type": "tool-plan-delta", "delta": {"message": {"tool_plan": "Plan."}}}),
        json!({"type": "tool-call-start", "index": 0, "delta": {"message": {"tool_calls": {"id": "c1", "type": "function", "function": {"name": "f", "arguments": "{\"a\""}}}}}),
        json!({"type": "tool-call-delta", "index": 0, "delta": {"message": {"tool_calls": {"function": {"arguments": ":1}"}}}}}),
        json!({"type": "tool-call-end", "index": 0}),
        json!({"type": "message-end", "delta": {"finish_reason": "TOOL_CALL", "usage": {"tokens": {"input_tokens": 3, "output_tokens": 2}}}}),
    ]).unwrap();
    assert_eq!(events.last().unwrap()["type"], "response.completed");
    assert_eq!(response["output"][1]["arguments"], "{\"a\":1}");
    assert_eq!(
        response["output"][0]["summary"],
        json!([{"type": "summary_text", "text": "Plan."}])
    );
    let sequence: Vec<_> = events
        .iter()
        .map(|event| event["sequenceNumber"].as_u64().unwrap())
        .collect();
    assert_eq!(sequence, (0..events.len() as u64).collect::<Vec<_>>());
}

#[test]
fn refuses_a_repeated_stream_call_id() {
    let start = |index: u64| json!({"type": "tool-call-start", "index": index, "delta": {"message": {"tool_calls": {"id": "c1", "function": {"name": "f"}}}}});
    let result = stream(&[
        json!({"type": "message-start", "id": "s1"}),
        start(0),
        json!({"type": "tool-call-end", "index": 0}),
        start(1),
    ]);
    assert!(result.is_err());
}

#[test]
fn refuses_a_second_message_start() {
    let mut decoder = codec::CohereStream::new(MODEL);
    for packet in [
        json!({"type": "message-start", "id": "first-response"}),
        json!({"type": "content-start", "index": 0, "delta": {"message": {"content": {"type": "text"}}}}),
        json!({"type": "content-delta", "index": 0, "delta": {"message": {"content": {"text": "Hi"}}}}),
    ] {
        decoder.push(&packet).expect("first response streams");
    }
    let second = decoder.push(&json!({"type": "message-start", "id": "second-response"}));
    assert!(
        second
            .unwrap_err()
            .to_string()
            .contains("a second message-start")
    );
}

#[test]
fn store_false_is_sent_as_nothing_and_a_request_to_store_is_refused() {
    assert!(refused(json!({"store": false})).is_empty());
    assert_eq!(refused(json!({"store": true})).len(), 1);
}

// TypeScript: "drops what a Messages caller sends for Anthropic alone at best
// effort with Cohere's report codes, and refuses it under strict" in
// packages/codecs/src/cohere/canonical.test.ts.
#[test]
fn drops_what_a_messages_caller_sends_for_anthropic_alone_at_best_effort() {
    let message = |part: serde_json::Value| json!({"input": [{"type": "message", "role": "user", "content": [part]}]});
    let plain = request(message(json!({"type": "input_text", "text": "Hi"})));
    let with = |field: &str, value: serde_json::Value| {
        let mut asked = plain.clone();
        asked[field] = value;
        asked
    };
    for (name, path, asked) in [
        (
            "public_beta_omitted",
            "$.providerOptions.anthropic.betas",
            with(
                "providerOptions",
                json!({"anthropic": {"betas": ["fixture-beta"]}}),
            ),
        ),
        (
            "cache_control_omitted",
            "$.promptCacheBreakpoint",
            request(message(json!({
                "type": "input_text", "text": "Hi",
                "promptCacheBreakpoint": {"type": "prompt_cache_breakpoint"}
            }))),
        ),
        (
            "request_metadata_omitted",
            "$.metadata",
            with("metadata", json!({"user_id": "fixture-user"})),
        ),
        (
            "context_management_noop",
            "$.contextManagement",
            with(
                "contextManagement",
                json!([{"type": "clear_thinking_20251015"}]),
            ),
        ),
    ] {
        let code = format!("provider.degradation.cohere.{name}");
        let strict = codec::analyze_report(&asked, FidelityPolicy::Strict).expect("analyzes");
        assert_eq!(
            strict
                .issues
                .iter()
                .map(|issue| (issue.code.as_deref(), issue.path.as_str()))
                .collect::<Vec<_>>(),
            [(Some(code.as_str()), path)]
        );
        assert!(codec::prepare(&asked).is_err(), "{name}");
        let best = codec::analyze_report(&asked, FidelityPolicy::BestEffort).expect("analyzes");
        assert_eq!(
            best.degradations
                .iter()
                .map(|loss| (loss.code.as_str(), loss.path.as_str()))
                .collect::<Vec<_>>(),
            [(code.as_str(), path)]
        );
        let mut relaxed = asked.clone();
        relaxed["fidelity"] = json!("best_effort");
        assert_eq!(
            codec::prepare(&relaxed).expect("prepares"),
            codec::prepare(&plain).expect("prepares"),
            "{name}"
        );
    }
    // Any other Anthropic option is refused at best effort too.
    let other = with(
        "providerOptions",
        json!({"anthropic": {"betas": ["fixture-beta"], "speed": "fast"}}),
    );
    let report = codec::analyze_report(&other, FidelityPolicy::BestEffort).expect("analyzes");
    assert!(
        report
            .issues
            .iter()
            .any(|issue| issue.path == "$.providerOptions.anthropic")
    );
}

// TypeScript: "drops a prompt-cache hint at best effort with Cohere's report code, and
// refuses it under strict" in packages/codecs/src/cohere/canonical.test.ts.
#[test]
fn drops_a_prompt_cache_hint_at_best_effort_and_refuses_it_under_strict() {
    let code = "provider.degradation.cohere.prompt_cache_hint_omitted";
    let hinted = request(json!({"promptCache": {"key": "fixture-session"}}));
    let strict = codec::analyze_report(&hinted, FidelityPolicy::Strict).expect("analyzes");
    assert_eq!(strict.fidelity, Fidelity::Unsupported);
    assert_eq!(
        strict
            .issues
            .iter()
            .map(|issue| (issue.code.as_deref(), issue.path.as_str()))
            .collect::<Vec<_>>(),
        [(Some(code), "$.promptCache")]
    );
    assert!(codec::prepare(&hinted).is_err());
    let best = codec::analyze_report(&hinted, FidelityPolicy::BestEffort).expect("analyzes");
    assert_eq!(best.fidelity, Fidelity::LossyTransform);
    assert_eq!(
        best.degradations
            .iter()
            .map(|loss| (loss.code.as_str(), loss.path.as_str(), loss.action))
            .collect::<Vec<_>>(),
        [(code, "$.promptCache", FidelityDegradationAction::Omit)]
    );
    let mut relaxed = hinted.clone();
    relaxed["fidelity"] = json!("best_effort");
    assert_eq!(
        codec::prepare(&relaxed).expect("prepares"),
        codec::prepare(&request(json!({}))).expect("prepares")
    );
    // A hint whose every member is null asks for nothing.
    let null = request(json!({"promptCache": {"key": null}}));
    let report = codec::analyze_report(&null, FidelityPolicy::Strict).expect("analyzes");
    assert_eq!(report.fidelity, Fidelity::Native, "{report:?}");
}
