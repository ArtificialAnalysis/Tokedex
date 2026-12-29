//! What a hosted item or tool holds belongs to whoever made it, so it keeps its spelling.
use serde_json::{Value, json};
use tokedex_codecs::canonical::{MessagesThinkingOrigin, NativePolicy, encode_request};
use tokedex_codecs::public_wire::decode_responses_request;

const MODEL: &str = "fixture-model";

fn policy(provider: &str, dialect: &str) -> NativePolicy {
    NativePolicy {
        provider: provider.into(),
        dialect: dialect.into(),
        model: MODEL.into(),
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
        chat_wire: None,
    }
}

fn openai() -> NativePolicy {
    policy("openai", "openai.responses")
}

fn anthropic() -> NativePolicy {
    policy("anthropic", "anthropic.messages")
}

/// Names no API defines, in every spelling a caller may have chosen.
fn own() -> Value {
    json!({"userName": 1, "user_name": 2, "fixture_fieldName": 3, "HOME": "/", "X-Header": [{"innerName": {"deepName": true}}]})
}

fn items() -> Vec<Value> {
    let own = own();
    let schema = json!({"type":"object","properties":own});
    vec![
        json!({"type":"web_search_call","id":"ws_1","status":"completed","action":{"type":"search","query":"q","sources":[own]}}),
        json!({"type":"file_search_call","id":"fs_1","status":"searching","queries":["q"],"results":[{"file_id":"file_1","attributes":own}]}),
        json!({"type":"computer_call","id":"cu_1","status":"completed","call_id":"call_1","action":own,"pending_safety_checks":[own]}),
        json!({"type":"code_interpreter_call","id":"ci_1","status":"failed","container_id":"cntr_1","code":"1","outputs":[own]}),
        json!({"type":"mcp_list_tools","id":"mcpl_1","server_label":"db","tools":[{"name":"find","input_schema":schema}]}),
        json!({"type":"mcp_approval_response","id":"mcpr_1","approval_request_id":"mcpa_1","approve":true}),
        json!({"type":"local_shell_call","id":"ls_1","call_id":"call_2","status":"completed","action":{"type":"exec","command":["ls"],"env":own}}),
        json!({"type":"shell_call","id":"sh_1","call_id":"call_3","status":"completed","action":own,"environment":own,"caller":own,"created_by":"user_1"}),
        json!({"type":"shell_call_output","id":"sho_1","call_id":"call_3","status":"completed","output":[own],"max_output_length":5,"caller":own}),
        json!({"type":"apply_patch_call","id":"ap_1","call_id":"call_4","status":"completed","operation":own}),
        json!({"type":"tool_search_call","id":"ts_1","call_id":"call_5","status":"completed","execution":"client","arguments":own}),
        json!({"type":"tool_search_output","id":"tso_1","call_id":"call_5","status":"completed","execution":"client","tools":[{"type":"function","name":"find","parameters":schema}]}),
        json!({"type":"tool_search_output","id":"tso_2","call_id":null,"status":"completed","execution":"server","tools":[{"type":"function","name":"find","parameters":schema}]}),
        json!({"type":"web_search_call","id":"ws_2","status":"completed","action":{"type":"search","query":"q"},"fixture_fieldName":own}),
        json!({"type":"compaction_trigger","userName":1,"user_name":2,"X-Header":own}),
    ]
}

/// The body a Responses provider gets for what a Responses client sent.
fn sent(fields: &Value, fidelity: &str) -> Value {
    let mut body = json!({"model": MODEL, "input": "Hi"});
    for (key, value) in fields.as_object().unwrap() {
        body[key] = value.clone();
    }
    let mut request = json!(decode_responses_request(&body).unwrap());
    request["fidelity"] = json!(fidelity);
    encode_request(&request, &openai()).unwrap()
}

#[test]
fn a_replayed_item_keeps_the_names_inside_it() {
    let mut history = vec![json!({"type":"message","role":"user","content":"Hi"})];
    history.extend(items());
    for fidelity in ["strict", "best_effort"] {
        for field in ["input", "instructions"] {
            let body = sent(&json!({ field: history }), fidelity);
            let input = body["input"].as_array().unwrap();
            assert!(input.len() >= history.len(), "{fidelity} {field}");
            for (sent, item) in input.iter().zip(&history) {
                assert_eq!(sent, item, "{fidelity} {field}");
            }
        }
    }
}

#[test]
fn a_tool_keeps_the_names_inside_it() {
    let own = own();
    let tools = json!([
        {"type":"web_search","search_context_size":"low","user_location":own,"filters":own},
        {"type":"file_search","vector_store_ids":["vs_1"],"max_num_results":3,"ranking_options":own,"filters":own},
        {"type":"mcp","server_label":"db","server_url":"https://mcp.example","allowed_tools":own,"require_approval":{"never":own},"fixture_fieldName":own},
        {"type":"code_interpreter","container":{"type":"auto","file_ids":["file_1"]}},
        {"type":"image_generation","output_format":"png","input_image_mask":{"file_id":"file_1"}},
        {"type":"custom","name":"patch","format":own}
    ]);
    for fidelity in ["strict", "best_effort"] {
        let body = sent(&json!({ "tools": tools }), fidelity);
        assert_eq!(body["tools"], tools, "{fidelity}");
    }
}

#[test]
fn an_item_goes_without_the_id_the_router_gave_it_for_another_provider() {
    let action = json!({"type":"search","query":"q"});
    let item = |id: &str, extra: Value| {
        let mut item = json!({"type":"web_search_call","assistantMessageId":"a1","id":id,"status":"completed","action":action});
        item.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        item
    };
    let request = json!({"model":MODEL,"input":[
        item("ws_router", json!({"idSource":"router"})),
        item("ws_1", json!({"extensions":{"openai.responses":{"fixture_extra":own()}}}))
    ]});
    let body = encode_request(&request, &openai()).unwrap();
    assert_eq!(
        body["input"],
        json!([
            {"type":"web_search_call","status":"completed","action":action},
            {"type":"web_search_call","id":"ws_1","status":"completed","action":action,"fixture_extra":own()}
        ])
    );
}

#[test]
fn a_raw_field_cannot_replace_one_of_an_item_s_own() {
    let request = json!({"model":MODEL,"input":[{"type":"web_search_call","assistantMessageId":"a1","id":"ws_1",
        "status":"completed","action":{"type":"search","query":"q"},
        "extensions":{"openai.responses":{"action":{"type":"search","query":"other"}}}}]});
    let refusal = encode_request(&request, &openai()).unwrap_err().to_string();
    assert!(
        refusal.contains("$.input[0].extensions.openai.responses.action"),
        "{refusal}"
    );
}

#[test]
fn a_caller_s_own_openai_settings_keep_the_names_inside_them() {
    let body = encode_request(
        &json!({"model":MODEL,"input":"Hi","providerOptions":{"openai":{"moderation":own(),"safetyIdentifier":"user_1"}}}),
        &openai(),
    )
    .unwrap();
    assert_eq!(body["moderation"], own());
    assert_eq!(body["safety_identifier"], "user_1");
}

#[test]
fn a_caller_s_own_messages_settings_keep_the_names_inside_them() {
    let own = own();
    let format = json!({"type":"json_schema","schema":{"type":"object","properties":own}});
    let request = json!({"model":MODEL,"input":"Hi","maxOutputTokens":16,
        "providerOptions":{
            "anthropic":{"outputConfig":{"format":format,"taskBudget":own}},
            "other":{"anthropic":{"fixtureOption":own}}
        },
        "contextManagement":[{"type":"fixture_edit","clearAtLeast":own,"fixture_fieldName":1}],
        "extensions":{"anthropic.messages":{"fixtureExtension":own,"fixture_fieldName":own}}});
    let body = encode_request(&request, &anthropic()).unwrap();
    assert_eq!(
        body["output_config"],
        json!({"format":format,"task_budget":own})
    );
    assert_eq!(body["fixture_option"], own);
    assert_eq!(body["fixture_extension"], own);
    assert_eq!(body["fixture_fieldName"], own);
    assert_eq!(
        body["context_management"],
        json!({"edits":[{"type":"fixture_edit","clear_at_least":own,"fixture_fieldName":1}]})
    );
}

#[test]
fn a_raw_messages_setting_cannot_replace_one_the_request_makes() {
    let format = json!({"type":"json_schema","name":"answer","schema":{"type":"object","properties":{},"additionalProperties":false}});
    for (fields, path) in [
        (
            json!({"text":{"format":format},"providerOptions":{"anthropic":{"outputConfig":{"format":{"type":"json_schema","schema":own()}}}}}),
            "$.providerOptions.anthropic.outputConfig.format",
        ),
        (
            json!({"providerOptions":{"other":{"anthropic":{"maxTokens":1}}}}),
            "$.providerOptions",
        ),
        (
            json!({"extensions":{"anthropic.messages":{"maxTokens":1}}}),
            "max_tokens",
        ),
    ] {
        let mut request = json!({"model":MODEL,"input":"Hi","maxOutputTokens":16});
        request
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        let refusal = encode_request(&request, &anthropic())
            .unwrap_err()
            .to_string();
        assert!(refusal.contains(path), "{refusal}");
    }
}
