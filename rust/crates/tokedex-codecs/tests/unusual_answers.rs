//! What a provider can say that nobody has described, and how each provider API is read.
//!
//! The answer corpus of `conformance/parity` holds the whole path to the gateway. These tests hold
//! the shared rules on every provider API, whole and streamed.
use serde_json::{Value, json};
use tokedex_codecs::canonical::{NativePolicy, NativeStreamDecoder, decode_response};
use tokedex_codecs::public_wire::{
    ChatProjector, MessagesProjector, encode_chat_response, encode_messages_response,
};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{CanonicalResponse, CanonicalStreamEvent};

const CHAT: &str = "openai.chat-completions";
const MESSAGES: &str = "anthropic.messages";
const RESPONSES: &str = "openai.responses";
const COHERE: &str = "cohere.chat";
const CONVERSE: &str = "bedrock.converse";
const GEMINI: &str = "google.generate-content";
const MODEL: &str = "fixture-model";

fn policy(dialect: &str) -> NativePolicy {
    NativePolicy {
        provider: "fixture".into(),
        dialect: dialect.into(),
        model: MODEL.into(),
        catalogue_model: None,
        max_output_tokens: Some(100),
        messages_wire: None,
        caller_cache_placement: false,
        messages_thinking_origin: Default::default(),
        request_contract_id: None,
        reviewed_chat: false,
        exact_reasoning_aliases: false,
        chat_media: None,
        responses_cache: None,
        chat_wire: None,
    }
}

fn whole(dialect: &str, wire: &Value) -> Result<Value, RouterError> {
    decode_response(wire, &policy(dialect), MODEL)
}

/// Every event of a stream and the finished answer.
fn streamed(dialect: &str, frames: &[Value]) -> Result<(Vec<Value>, Value), RouterError> {
    let mut decoder = NativeStreamDecoder::new(policy(dialect), MODEL.into());
    let mut events = Vec::new();
    for frame in frames {
        events.extend(decoder.push(frame)?);
    }
    decoder.done();
    let (last, response) = decoder.finish()?;
    events.extend(last);
    Ok((events, response))
}

fn canonical(response: &Value) -> CanonicalResponse {
    CanonicalResponse::from_value(response.clone()).unwrap()
}

/// `value` with the members of `more`.
fn with(mut value: Value, more: Value) -> Value {
    for (name, member) in more.as_object().unwrap() {
        value[name] = member.clone();
    }
    value
}

/// `value` with a member nobody has named.
fn extra(value: Value) -> Value {
    with(value, json!({"x_new":{"added":true}}))
}

fn message(change: Value) -> Value {
    with(
        json!({"id":"msg_1","type":"message","role":"assistant","model":MODEL,
            "content":[{"type":"text","text":"Hi."}],"stop_reason":"end_turn","stop_sequence":null,
            "usage":{"input_tokens":3,"output_tokens":2}}),
        change,
    )
}

fn message_frames(start: Value, end: Value) -> Vec<Value> {
    vec![
        json!({"type":"message_start",
            "message":with(message(json!({"content":[],"stop_reason":null})), start)}),
        json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi."}}),
        json!({"type":"content_block_stop","index":0}),
        with(
            json!({"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},
                "usage":{"output_tokens":2}}),
            end,
        ),
        json!({"type":"message_stop"}),
    ]
}

#[test]
fn an_unknown_stop_reason_reads_as_an_ordinary_end_and_reaches_its_own_api_as_sent() {
    let details = json!({"category":"fixture","nested_detail":{"wire_key":"value"}});
    let stop = json!({"stop_reason":"fixture_reason","stop_details":details,"stop_sequence":null});
    let frames = message_frames(json!({}), json!({"delta":stop}));
    for response in [
        whole(MESSAGES, &message(stop.clone())).unwrap(),
        streamed(MESSAGES, &frames).unwrap().1,
    ] {
        assert_eq!(response["status"], "completed");
        assert_eq!(response["termination"]["reason"], "unknown");
        assert_eq!(response["termination"]["nativeReason"], "fixture_reason");
        let messages = json!(encode_messages_response(&canonical(&response), MODEL).unwrap());
        assert_eq!(messages["stop_reason"], "fixture_reason");
        assert_eq!(messages["stop_details"], details);
        // The engine takes the raw reason away before another API reads it.
        let mut other = response;
        other["termination"]
            .as_object_mut()
            .unwrap()
            .retain(|name, _| name == "reason");
        let chat = json!(encode_chat_response(&canonical(&other), MODEL).unwrap());
        assert_eq!(chat["choices"][0]["finish_reason"], "stop");
        let messages = json!(encode_messages_response(&canonical(&other), MODEL).unwrap());
        assert_eq!(messages["stop_reason"], "end_turn");
    }
}

#[test]
fn missing_null_and_empty_usage_is_unknown_and_reads_zero_only_in_messages() {
    for usage in [None, Some(json!(null)), Some(json!({}))] {
        let mut wire = message(json!({"usage":usage}));
        let mut frames = message_frames(json!({"usage":usage}), json!({"usage":usage}));
        if usage.is_none() {
            wire.as_object_mut().unwrap().remove("usage");
            frames[0]["message"]
                .as_object_mut()
                .unwrap()
                .remove("usage");
            frames[4].as_object_mut().unwrap().remove("usage");
        }
        for response in [
            whole(MESSAGES, &wire).unwrap(),
            streamed(MESSAGES, &frames).unwrap().1,
        ] {
            assert!(response["usage"].is_null());
            let messages = json!(encode_messages_response(&canonical(&response), MODEL).unwrap());
            assert_eq!(messages["usage"]["input_tokens"], 0);
            assert_eq!(messages["usage"]["output_tokens"], 0);
            let chat = json!(encode_chat_response(&canonical(&response), MODEL).unwrap());
            assert!(chat.get("usage").is_none());
        }
    }
}

#[test]
fn the_counts_a_messages_stream_starts_with_are_not_its_final_usage() {
    let frames = message_frames(json!({}), json!({"usage":null}));
    assert!(streamed(MESSAGES, &frames).unwrap().1["usage"].is_null());
}

#[test]
fn half_a_messages_usage_report_is_refused() {
    for usage in [
        json!({"input_tokens":3}),
        json!("3"),
        json!({"input_tokens":-1}),
    ] {
        assert!(whole(MESSAGES, &message(json!({"usage":usage}))).is_err());
        let frames = message_frames(json!({"usage":null}), json!({"usage":usage}));
        assert!(streamed(MESSAGES, &frames).is_err(), "{usage}");
    }
}

#[test]
fn a_messages_stream_that_never_counts_half_is_refused() {
    for (start, end) in [
        (json!(null), json!({"output_tokens":2})),
        (json!({"output_tokens":1}), json!({"output_tokens":2})),
        (json!({"input_tokens":3}), json!({"input_tokens":3})),
        // What the turn had used when it began is not what it used.
        (
            json!({"input_tokens":3,"output_tokens":1}),
            json!({"input_tokens":3}),
        ),
        (
            json!({"input_tokens":-1}),
            json!({"input_tokens":3,"output_tokens":2}),
        ),
        (
            json!({"output_tokens":"3"}),
            json!({"input_tokens":3,"output_tokens":2}),
        ),
    ] {
        let frames = message_frames(json!({"usage":start}), json!({"usage":end}));
        assert!(streamed(MESSAGES, &frames).is_err(), "{start} {end}");
    }
}

#[test]
fn the_counts_of_a_messages_stream_are_judged_once_the_last_is_in() {
    for (start, end) in [
        (json!({"input_tokens":3}), json!({"output_tokens":2})),
        (
            json!({"input_tokens":3,"output_tokens":null}),
            json!({"input_tokens":null,"output_tokens":2}),
        ),
        (
            json!({"output_tokens":1}),
            json!({"input_tokens":3,"output_tokens":2}),
        ),
        (json!({}), json!({"input_tokens":3,"output_tokens":2})),
    ] {
        let frames = message_frames(json!({"usage":start}), json!({"usage":end}));
        let usage = &streamed(MESSAGES, &frames).unwrap().1["usage"];
        assert_eq!(usage["inputTokens"], 3, "{start} {end}");
        assert_eq!(usage["outputTokens"], 2, "{start} {end}");
        let frames = message_frames(json!({"usage":start}), json!({"usage":null}));
        assert!(streamed(MESSAGES, &frames).unwrap().1["usage"].is_null());
    }
}

#[test]
fn an_unknown_event_is_left_out_for_every_client_and_keeps_its_name() {
    let mut frames = message_frames(json!({}), json!({}));
    let unknown = json!({"type":"fixture.event","note":"x"});
    frames.insert(3, unknown.clone());
    frames.insert(0, unknown);
    let (events, _) = streamed(MESSAGES, &frames).unwrap();
    let named: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "opaque")
        .map(|event| &event["nativeType"])
        .collect();
    assert_eq!(named, ["fixture.event", "fixture.event"]);
    let (mut chat, mut messages) = (ChatProjector::new(MODEL), MessagesProjector::new(MODEL));
    for event in &events {
        let event = CanonicalStreamEvent::from_value(event.clone()).unwrap();
        let sent = json!([
            chat.project(&event).unwrap(),
            messages.project(&event).unwrap()
        ]);
        assert!(!sent.to_string().contains("fixture.event"), "{sent}");
    }
}

#[test]
fn an_unknown_event_that_carries_content_is_refused() {
    for (dialect, frame) in [
        (MESSAGES, json!({"type":"content_block_fixture","index":0})),
        (CHAT, json!({"type":"fixture.text.delta","delta":"Hi."})),
        (COHERE, json!({"type":"content-fixture","index":0})),
        (
            CONVERSE,
            json!({"contentBlockFixture":{"contentBlockIndex":0}}),
        ),
    ] {
        assert!(streamed(dialect, &[frame]).is_err(), "{dialect}");
    }
    // A client of another API cannot be sent a Responses event, so it is refused there.
    for (kind, served) in [
        ("response.fixture", true),
        ("response.fixture.delta", false),
    ] {
        let created = &streamed(MESSAGES, &message_frames(json!({}), json!({})))
            .unwrap()
            .0[0];
        let event = |value: Value| CanonicalStreamEvent::from_value(value).unwrap();
        let unknown = event(json!({"type":"opaque","sequenceNumber":1,
            "responseId":created["responseId"],"dialect":RESPONSES,"nativeType":kind,
            "data":{"type":kind}}));
        let (mut chat, mut messages) = (ChatProjector::new(MODEL), MessagesProjector::new(MODEL));
        chat.project(&event(created.clone())).unwrap();
        messages.project(&event(created.clone())).unwrap();
        let chat = chat.project(&unknown).map(|parts| parts.len());
        let messages = messages.project(&unknown).map(|parts| parts.len());
        for sent in [chat, messages] {
            assert_eq!(sent.ok(), served.then_some(0), "{kind}");
        }
    }
}

/// Each API's answer, whole and streamed, with a member nobody has named on every object, and
/// where those inside what the model said are.
fn answers() -> Vec<(&'static str, Value, Vec<Value>, Vec<&'static str>)> {
    let chat_usage = extra(json!({"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}));
    let call = extra(json!({"id":"call_1","type":"function",
        "function":extra(json!({"name":"lookup","arguments":"{}"}))}));
    let chunk = |delta: Value, finish: Value| {
        extra(
            json!({"id":"native","object":"chat.completion.chunk","created":1,"model":MODEL,
            "choices":[extra(json!({"index":0,"finish_reason":finish,"delta":delta}))]}),
        )
    };
    let tokens = extra(json!({"input_tokens":3,"output_tokens":2}));
    let part = extra(json!({"type":"output_text","text":"Hi.","annotations":[]}));
    let item = extra(
        json!({"type":"message","id":"msg_1","role":"assistant","status":"completed",
        "content":[part]}),
    );
    let response = extra(
        json!({"id":"native","object":"response","created_at":1,"model":MODEL,
        "status":"completed","output":[item],
        "usage":with(tokens.clone(), json!({"total_tokens":5}))}),
    );
    let at = |value: Value| {
        with(
            extra(value),
            json!({"item_id":"msg_1","output_index":0,"content_index":0}),
        )
    };
    let gemini = extra(json!({"modelVersion":MODEL,"responseId":"native",
    "modelStatus":extra(json!({"modelStage":"STABLE"})),
    "usageMetadata":extra(json!({"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5})),
    "candidates":[extra(json!({"index":0,"finishReason":"STOP","content":extra(json!({
        "role":"model","parts":[
            extra(json!({"text":"Hi."})),
            {"functionCall":extra(json!({"name":"lookup","args":{"x_new":"an argument"}}))},
        ]}))}))]}));
    let converse_usage = extra(json!({"inputTokens":3,"outputTokens":2,"totalTokens":5}));
    let tool_use = extra(json!({"toolUseId":"call_1","name":"lookup"}));
    let block = |value: Value| json!({"contentBlockIndex":0,"delta":value});
    vec![
        (
            CHAT,
            extra(json!({"id":"native","object":"chat.completion","created":1,"model":MODEL,
                "usage":chat_usage,"choices":[extra(json!({"index":0,"finish_reason":"tool_calls",
                    "message":extra(json!({"role":"assistant","content":"Hi.","tool_calls":[call]}))}))]})),
            vec![
                chunk(
                    extra(json!({"role":"assistant","content":"Hi."})),
                    Value::Null,
                ),
                chunk(
                    json!({"tool_calls":[with(call.clone(), json!({"index":0}))]}),
                    Value::Null,
                ),
                with(
                    chunk(json!({}), json!("tool_calls")),
                    json!({"usage":chat_usage}),
                ),
            ],
            vec![
                "$.choices[*].message",
                "$.choices[*].message.tool_calls[*]",
                "$.choices[*].message.tool_calls[*].function",
            ],
        ),
        (
            MESSAGES,
            extra(message(
                json!({"content":[extra(json!({"type":"text","text":"Hi."}))],"usage":tokens}),
            )),
            vec![
                extra(json!({"type":"message_start","message":extra(message(
                    json!({"content":[],"stop_reason":null,"usage":tokens})))})),
                extra(json!({"type":"content_block_start","index":0,
                    "content_block":extra(json!({"type":"text","text":""}))})),
                json!({"type":"content_block_delta","index":0,
                    "delta":extra(json!({"type":"text_delta","text":"Hi."}))}),
                extra(json!({"type":"content_block_stop","index":0})),
                extra(json!({"type":"message_delta","usage":extra(json!({"output_tokens":2})),
                    "delta":extra(json!({"stop_reason":"end_turn","stop_sequence":null}))})),
                extra(json!({"type":"message_stop"})),
            ],
            vec!["$.content[*]"],
        ),
        (
            RESPONSES,
            response.clone(),
            [
                json!({"type":"response.created",
                    "response":with(response.clone(), json!({"status":"in_progress","output":[]}))}),
                json!({"type":"response.output_item.added","output_index":0,
                    "item":with(item.clone(), json!({"status":"in_progress","content":[]}))}),
                at(json!({"type":"response.content_part.added",
                    "part":{"type":"output_text","text":"","annotations":[]}})),
                at(json!({"type":"response.output_text.delta","delta":"Hi.","logprobs":[]})),
                at(json!({"type":"response.output_text.done","text":"Hi.","logprobs":[]})),
                at(json!({"type":"response.content_part.done","part":part})),
                json!({"type":"response.output_item.done","output_index":0,"item":item}),
                json!({"type":"response.completed","response":response}),
            ]
            .into_iter()
            .enumerate()
            .map(|(index, frame)| with(frame, json!({"sequence_number":index})))
            .collect(),
            vec!["$.output[*]", "$.output[*].content[*]"],
        ),
        (
            COHERE,
            extra(json!({"id":"native","finish_reason":"COMPLETE",
                "message":extra(json!({"role":"assistant",
                    "content":[extra(json!({"type":"text","text":"Hi."}))]})),
                "usage":extra(json!({"tokens":tokens}))})),
            vec![
                extra(json!({"type":"message-start","id":"native",
                    "delta":extra(json!({"message":extra(json!({"role":"assistant"}))}))})),
                json!({"type":"content-start","index":0,
                    "delta":{"message":{"content":extra(json!({"type":"text","text":""}))}}}),
                json!({"type":"content-delta","index":0,
                    "delta":{"message":{"content":extra(json!({"text":"Hi."}))}}}),
                extra(json!({"type":"content-end","index":0})),
                json!({"type":"message-end","delta":extra(
                    json!({"finish_reason":"COMPLETE","usage":{"tokens":tokens}}))}),
            ],
            vec!["$.message", "$.message.content[*]"],
        ),
        (
            CONVERSE,
            extra(json!({"stopReason":"tool_use","usage":converse_usage,
                "output":{"message":{"role":"assistant",
                    "content":[{"toolUse":with(tool_use.clone(), json!({"input":{}}))}]}}})),
            vec![
                json!({"messageStart":extra(json!({"role":"assistant"}))}),
                json!({"contentBlockStart":extra(
                    json!({"contentBlockIndex":0,"start":{"toolUse":tool_use}}))}),
                json!({"contentBlockDelta":block(json!({"toolUse":extra(json!({"input":"{}"}))}))}),
                json!({"contentBlockStop":{"contentBlockIndex":0}}),
                json!({"messageStop":extra(json!({"stopReason":"tool_use"}))}),
                json!({"metadata":{"metrics":extra(json!({"latencyMs":1})),"usage":converse_usage}}),
            ],
            vec!["$.output.message.content[*].toolUse"],
        ),
        (
            GEMINI,
            gemini.clone(),
            vec![gemini],
            vec![
                "$.candidates[*].content",
                "$.candidates[*].content.parts[*]",
                "$.candidates[*].content.parts[*].functionCall",
            ],
        ),
    ]
}

#[test]
fn a_part_of_geminis_own_tools_is_kept_whole_and_a_malformed_one_is_refused() {
    let wire = |part: &Value| {
        json!({"modelVersion":MODEL,"responseId":"native","candidates":[{"index":0,
            "finishReason":"STOP","content":{"role":"model","parts":[part,{"text":"Hi."}]}}]})
    };
    for (kind, part) in [
        (
            "executableCode",
            json!({"executableCode":{"language":"PYTHON","code":"print(1)","id":"code_1"},"thoughtSignature":"c2ln"}),
        ),
        (
            "codeExecutionResult",
            json!({"codeExecutionResult":{"outcome":"OUTCOME_OK","output":""}}),
        ),
        (
            "toolCall",
            json!({"toolCall":{"toolType":"URL_CONTEXT","id":"tool_1","args":{"urls":["https://example.com"]}}}),
        ),
        (
            "toolResponse",
            json!({"toolResponse":{"toolType":"SOMETHING_NEW","id":"tool_1","response":{}}}),
        ),
    ] {
        let wire = wire(&part);
        for response in [
            whole(GEMINI, &wire).unwrap(),
            streamed(GEMINI, std::slice::from_ref(&wire)).unwrap().1,
        ] {
            let item = &response["output"][0];
            assert_eq!(item["type"], "opaque", "{item}");
            assert_eq!(item["dialect"], "google.gemini");
            assert_eq!(item["nativeType"], kind);
            assert_eq!(item["data"], part);
            assert_eq!(response["output"][1]["content"][0]["text"], "Hi.");
        }
    }
    for part in [
        json!({"executableCode":{"code":"print(1)"}}),
        json!({"codeExecutionResult":{"outcome":""}}),
        json!({"toolCall":{"toolType":"URL_CONTEXT","args":"https://example.com"}}),
        json!({"toolResponse":{"toolType":"URL_CONTEXT"},"text":"Hi."}),
    ] {
        assert!(whole(GEMINI, &wire(&part)).is_err(), "{part}");
        assert!(streamed(GEMINI, &[wire(&part)]).is_err(), "{part}");
    }
}

#[test]
fn members_nobody_has_named_are_left_out_and_noted_inside_what_the_model_said() {
    for (dialect, wire, frames, paths) in answers() {
        for response in [
            whole(dialect, &wire).unwrap_or_else(|error| panic!("{dialect}: {error}")),
            streamed(dialect, &frames)
                .unwrap_or_else(|error| panic!("{dialect}: {error}"))
                .1,
        ] {
            let noted = &response["extensions"]["tokedex.answer"];
            let mut found: Vec<&str> = noted["unknown_members"]
                .as_array()
                .unwrap_or_else(|| panic!("{dialect}: {response}"))
                .iter()
                .map(|path| path.as_str().unwrap())
                .collect();
            found.sort_unstable();
            let mut expected: Vec<String> =
                paths.iter().map(|path| format!("{path}.x_new")).collect();
            expected.sort_unstable();
            assert_eq!(found, expected, "{dialect}");
            assert!(noted["undelivered_content"].is_null(), "{dialect}");
            assert!(!response.to_string().contains("\"added\""), "{dialect}");
        }
    }
}

#[test]
fn content_no_client_can_be_sent_is_kept_apart_from_what_nobody_has_named() {
    for (name, value) in [
        (
            "annotations",
            json!([{"type":"url_citation","url_citation":{"url":"https://a.test"}}]),
        ),
        (
            "audio",
            json!({"id":"audio_1","data":"c291bmQ=","transcript":"Hi."}),
        ),
        ("function_call", json!({"name":"lookup","arguments":"{}"})),
    ] {
        let said = with(
            json!({"role":"assistant","content":"Hi."}),
            json!({name:value}),
        );
        let wire = |field: &str| {
            json!({"id":"native","object":"chat.completion","created":1,"model":MODEL,
                "usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5},
                "choices":[with(json!({"index":0,"finish_reason":"stop"}), json!({field:said}))]})
        };
        for response in [
            whole(CHAT, &wire("message")).unwrap(),
            streamed(CHAT, &[wire("delta")]).unwrap().1,
        ] {
            assert_eq!(
                response["extensions"]["tokedex.answer"],
                json!({"undelivered_content":[format!("$.choices[*].message.{name}")]})
            );
            let chat = json!(encode_chat_response(&canonical(&response), MODEL).unwrap());
            assert!(!chat.to_string().contains("undelivered"), "{chat}");
        }
    }
}

#[test]
fn no_client_is_told_to_run_a_tool_it_is_not_given() {
    let chat = |field: &str, finish: &str| {
        json!({"id":"native","object":"chat.completion","created":1,"model":MODEL,
            "usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5},
            "choices":[{"index":0,"finish_reason":finish,field:{"role":"assistant","content":"Hi."}}]})
    };
    let mut responses = Vec::new();
    for finish in ["tool_calls", "function_call"] {
        responses.push(whole(CHAT, &chat("message", finish)).unwrap());
        responses.push(streamed(CHAT, &[chat("delta", finish)]).unwrap().1);
    }
    responses.push(
        whole(
            CONVERSE,
            &json!({"output":{"message":{"role":"assistant","content":[{"text":"Hi."}]}},
                "stopReason":"tool_use","usage":{"inputTokens":3,"outputTokens":2,"totalTokens":5}}),
        )
        .unwrap(),
    );
    responses.push(
        whole(
            COHERE,
            &json!({"id":"native","finish_reason":"TOOL_CALL",
                "message":{"role":"assistant","content":[{"type":"text","text":"Hi."}]},
                "usage":{"tokens":{"input_tokens":3,"output_tokens":2}}}),
        )
        .unwrap(),
    );
    for mut response in responses {
        // The engine leaves the provider's own word out for a client of another API.
        response["termination"] = json!({"reason":response["termination"]["reason"]});
        assert_eq!(response["termination"]["reason"], "tool_calls");
        let messages = json!(encode_messages_response(&canonical(&response), MODEL).unwrap());
        assert_eq!(messages["stop_reason"], "end_turn", "{response}");
        let chat = json!(encode_chat_response(&canonical(&response), MODEL).unwrap());
        assert_eq!(chat["choices"][0]["finish_reason"], "stop", "{response}");
    }
}
