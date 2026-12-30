//! A Responses namespace tool reaches a target with no namespace as function
//! tools named `<namespace>__<tool>` where the Group reviews it, as TypeScript's
//! `tool-families.test.ts` ('preserves literal tool-family admission outcomes',
//! 'replays historical tool namespaces without making their tools callable in
//! the current turn') and `app.test.ts` ('aa/xai sends custom and namespace
//! tools as functions at best effort, maps the call back, and refuses them
//! under strict') do. Python's
//! `test_namespaced_history_requires_approval_and_reports_each_flattened_item`
//! rewrites the same history.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_codecs::public_wire::{decode_responses_request, encode_responses_response};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{FidelityDegradation, FidelityIssue, FidelityPolicy};
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
use tokedex_engine::{CallOptions, CompiledEngine, EngineError, EngineOptions};

const RESPONSES: &str = "openai.responses";
const CROSSED: &str = "fixture-crossed";
const SAME_PROTOCOL: &str = "fixture-same-protocol";
const NATIVE: &str = "fixture-native";

/// Every provider answers with a call to the flattened tool.
struct Recorded(Mutex<Vec<Value>>);

#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let chat = request.url.contains("/chat/completions");
        if chat && request.body["stream"] == true {
            let chunk = |choices: Value, usage: Value| {
                let chunk = json!({"id":"chatcmpl_fixture","object":"chat.completion.chunk","created":1,
                    "model":"fixture","choices":choices,"usage":usage});
                format!("data: {chunk}\n\n")
            };
            let call = json!([{"index":0,"id":"call_1","type":"function",
                "function":{"name":"workspace__lookup","arguments":"{}"}}]);
            let wire = [
                chunk(
                    json!([{"index":0,"delta":{"role":"assistant","tool_calls":call},"finish_reason":null}]),
                    Value::Null,
                ),
                chunk(
                    json!([{"index":0,"delta":{},"finish_reason":"tool_calls"}]),
                    Value::Null,
                ),
                chunk(
                    json!([]),
                    json!({"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}),
                ),
                "data: [DONE]\n\n".into(),
            ]
            .concat();
            self.0.lock().unwrap().push(request.body);
            return Ok(HttpResponse::bytes(200, wire));
        }
        let response = if chat {
            json!({"id":"chatcmpl_fixture","object":"chat.completion","created":1,"model":"fixture",
                "choices":[{"index":0,"finish_reason":"tool_calls","message":{"role":"assistant","content":null,
                    "tool_calls":[{"id":"call_1","type":"function","function":{"name":"workspace__lookup","arguments":"{}"}}]}}],
                "usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}})
        } else {
            json!({"id":"resp_fixture","object":"response","model":"fixture","status":"completed",
                "output":[{"id":"fc_1","type":"function_call","status":"completed","call_id":"call_1",
                    "name":"workspace__lookup","arguments":"{}"}],
                "usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}})
        };
        self.0.lock().unwrap().push(request.body);
        Ok(HttpResponse::bytes(200, response.to_string()))
    }
}

fn namespace_decision(group: &Value) -> Option<&Value> {
    group["operations"][0]["fidelityAdmission"]["degradationDecisions"]
        .as_array()?
        .iter()
        .find(|rule| {
            rule["when"]["semanticFeatureId"] == "operational.tool-namespace"
                && rule["when"]["canonicalPath"] == "$.tools"
        })
}

/// Bundled Responses Groups chosen by property and renamed: one crossing to
/// Chat Completions, one speaking Responses that reviews flattening, and one
/// that declares namespaces natively.
fn engine() -> (CompiledEngine, Arc<Recorded>, String) {
    let mut authority = Catalogue::bundled().unwrap().compiled().clone();
    let groups = authority["deploymentGroups"].as_array().unwrap();
    // Hosts the fixture's one key signs in to; Bedrock signs its requests.
    let keyed = |group: &Value| {
        authority["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| {
                row["deploymentId"] == group["deploymentIds"][0]
                    && row["providerId"] != "amazon-bedrock"
            })
    };
    let find = |provider_dialect: &str, reviewed: bool| {
        // A flattened namespace reaches the target as function tools.
        let capability = if reviewed {
            "tools.function-roundtrip"
        } else {
            "tools.namespace"
        };
        groups
            .iter()
            .position(|group| {
                let modes = &group["operations"][0]["fidelityAdmission"]["requestModes"];
                group["enabled"] == true
                    && group["clientDialectId"] == RESPONSES
                    && group["operations"][0]["providerDialectId"] == provider_dialect
                    && group["deploymentIds"].as_array().unwrap().len() == 1
                    && keyed(group)
                    && modes.as_array().unwrap().contains(&json!("strict"))
                    && namespace_decision(group).is_some() == reviewed
                    && group["capabilities"]
                        .as_array()
                        .unwrap()
                        .contains(&json!(capability))
            })
            .unwrap()
    };
    let crossed = find("openai.chat-completions", true);
    let same_protocol = find(RESPONSES, true);
    let native = find(RESPONSES, false);
    let code = namespace_decision(&groups[crossed]).unwrap()["resultContract"]["reportCode"]
        .as_str()
        .unwrap()
        .to_owned();
    for (index, model) in [
        (crossed, CROSSED),
        (same_protocol, SAME_PROTOCOL),
        (native, NATIVE),
    ] {
        authority["deploymentGroups"][index]["publicModelId"] = json!(model);
    }
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    let recorded = Arc::new(Recorded(Mutex::new(vec![])));
    let engine = CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        transport: Some(recorded.clone()),
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "obvious-fixture-key".into())
        })),
        ..Default::default()
    })
    .unwrap();
    (engine, recorded, code)
}

fn namespace(name: &str, tools: Value) -> Value {
    json!({"type":"namespace","name":name,"description":"Fixture tools.","tools":tools})
}

fn function(name: &str) -> Value {
    json!({"type":"function","name":name,"parameters":{"type":"object"}})
}

fn user(text: &str) -> Value {
    json!({"type":"message","role":"user","content":text})
}

/// The public Responses response's output, with the decision it was admitted under.
async fn send(
    engine: &CompiledEngine,
    model: &str,
    policy: FidelityPolicy,
    tools: Option<Value>,
    input: Value,
) -> Result<(Vec<Value>, Vec<FidelityDegradation>), EngineError> {
    let mut body = json!({"model":model,"store":false,"input":input});
    if let Some(tools) = tools {
        body["tools"] = tools;
    }
    let mut request = decode_responses_request(&body).unwrap();
    request.fidelity = Some(policy);
    let (response, decision) = engine
        .respond_with_fidelity(request, CallOptions::default(), false)
        .await?;
    let wire = serde_json::to_value(encode_responses_response(&response, model).unwrap()).unwrap();
    let output = wire["output"].as_array().unwrap().clone();
    Ok((output, decision.degradations))
}

fn refusal(error: EngineError) -> Vec<FidelityIssue> {
    let EngineError::Router(router) = &error else {
        panic!("expected a fidelity refusal, got {error:?}");
    };
    let RouterError::FidelityError(refused) = router.as_ref() else {
        panic!("expected a fidelity refusal, got {error:?}");
    };
    refused.issues.clone()
}

fn flattened(code: &str) -> Value {
    json!({"code":code,"path":"$.tools","feature":"tool namespace","action":"approximate",
        "source":"tool namespace","target":"name_prefixed_function_tools",
        "reason":"The target declares no tool namespace, so each nested tool keeps its identity in a prefixed name."})
}

fn sent_call_names(body: &Value) -> Vec<String> {
    body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|message| {
            message["tool_calls"]
                .as_array()
                .cloned()
                .unwrap_or_default()
        })
        .map(|call| call["function"]["name"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test]
async fn best_effort_sends_namespace_tools_as_prefixed_functions_in_place() {
    let (engine, recorded, code) = engine();
    let mut lookup = function("lookup");
    lookup["description"] = json!("Look up a record.");
    let tools = json!([
        function("before"),
        namespace("workspace", json!([lookup, function("search")])),
        function("after"),
    ]);
    // The client may echo a call by namespace and name, or by the name it was given.
    let input = json!([
        user("Find it."),
        {"type":"function_call","call_id":"call_a","namespace":"workspace","name":"lookup","arguments":"{}"},
        {"type":"function_call_output","call_id":"call_a","namespace":"workspace","name":"lookup","output":"found"},
        {"type":"function_call","call_id":"call_b","namespace":"workspace","name":"workspace__search","arguments":"{}"},
        {"type":"function_call_output","call_id":"call_b","output":"none"},
        user("Again."),
    ]);
    let (output, degradations) = send(
        &engine,
        CROSSED,
        FidelityPolicy::BestEffort,
        Some(tools),
        input,
    )
    .await
    .unwrap();

    let sent = recorded.0.lock().unwrap()[0].clone();
    let declared: Vec<_> = sent["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        declared,
        ["before", "workspace__lookup", "workspace__search", "after"]
    );
    assert_eq!(
        sent["tools"][1]["function"]["description"],
        "Look up a record."
    );
    assert_eq!(
        sent_call_names(&sent),
        ["workspace__lookup", "workspace__search"]
    );
    assert!(!sent.to_string().contains("namespace"), "{sent}");
    assert_eq!(
        serde_json::to_value(&degradations).unwrap(),
        json!([flattened(&code)])
    );
    // The provider's call reaches the client in the name the provider was given.
    assert_eq!(output[0]["type"], "function_call");
    assert_eq!(output[0]["name"], "workspace__lookup");
    assert!(output[0].get("namespace").is_none());
}

#[tokio::test]
async fn a_streamed_call_reaches_the_client_in_the_flattened_name() {
    let (engine, recorded, code) = engine();
    let body = json!({"model":CROSSED,"store":false,"stream":true,"input":[user("Find it.")],
        "tools":[namespace("workspace", json!([function("lookup")]))]});
    let mut request = decode_responses_request(&body).unwrap();
    request.fidelity = Some(FidelityPolicy::BestEffort);
    let mut events = engine.stream_with_fidelity(request, CallOptions::default(), false);
    let mut served = Vec::new();
    while let Some(event) = events.next().await {
        served.push(event.unwrap());
    }

    let sent = recorded.0.lock().unwrap()[0].clone();
    assert_eq!(sent["tools"][0]["function"]["name"], "workspace__lookup");
    let streamed = serde_json::to_string(
        &served
            .iter()
            .map(|served| &served.event)
            .collect::<Vec<_>>(),
    )
    .unwrap();
    assert!(streamed.contains("\"workspace__lookup\""), "{streamed}");
    assert!(!streamed.contains("namespace"), "{streamed}");
    assert_eq!(
        serde_json::to_value(&served.last().unwrap().fidelity.degradations).unwrap(),
        json!([flattened(&code)])
    );
}

#[tokio::test]
async fn strict_refuses_a_namespace_tool_before_dispatch_naming_the_caller_tool() {
    let (engine, recorded, _) = engine();
    for model in [CROSSED, SAME_PROTOCOL] {
        let tools = json!([
            function("before"),
            namespace("workspace", json!([function("lookup")]))
        ]);
        let error = send(
            &engine,
            model,
            FidelityPolicy::Strict,
            Some(tools),
            json!([user("Find it.")]),
        )
        .await
        .unwrap_err();
        let issues = refusal(error);
        assert_eq!(issues.len(), 1, "{model}: {issues:?}");
        assert_eq!(
            issues[0].code.as_deref(),
            Some("tool-requires-best-effort"),
            "{model}"
        );
        assert_eq!(issues[0].path, "$.tools[1]", "{model}");
    }
    assert!(recorded.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_same_protocol_target_flattens_only_where_its_group_reviews_it() {
    let (engine, recorded, _) = engine();
    let tools = json!([namespace("workspace", json!([function("lookup")]))]);
    let input = json!([
        user("Find it."),
        {"type":"function_call","call_id":"call_a","namespace":"workspace","name":"lookup","arguments":"{}"},
        {"type":"function_call_output","call_id":"call_a","output":"found"},
    ]);

    let (_, degradations) = send(
        &engine,
        SAME_PROTOCOL,
        FidelityPolicy::BestEffort,
        Some(tools.clone()),
        input.clone(),
    )
    .await
    .unwrap();
    let sent = recorded.0.lock().unwrap()[0].clone();
    assert_eq!(
        sent["tools"],
        json!([{"type":"function","name":"workspace__lookup","parameters":{"type":"object"}}])
    );
    assert_eq!(
        sent["input"][1],
        json!({"type":"function_call","call_id":"call_a","name":"workspace__lookup","arguments":"{}"})
    );
    assert_eq!(degradations.len(), 1);
    assert_eq!(
        degradations[0].target.as_deref(),
        Some("name_prefixed_function_tools")
    );

    let (_, degradations) = send(
        &engine,
        NATIVE,
        FidelityPolicy::BestEffort,
        Some(tools.clone()),
        input,
    )
    .await
    .unwrap();
    let sent = recorded.0.lock().unwrap()[1].clone();
    assert_eq!(sent["tools"][0]["type"], "namespace");
    assert_eq!(sent["tools"][0]["tools"][0]["name"], "lookup");
    assert_eq!(sent["input"][1]["namespace"], "workspace");
    assert!(
        degradations.iter().all(|loss| loss.path != "$.tools"),
        "{degradations:?}"
    );
}

#[tokio::test]
async fn replayed_namespace_declarations_are_dropped_and_their_calls_keep_prefixed_names() {
    let (engine, recorded, code) = engine();
    let input = json!([
        user("First."),
        {"type":"additional_tools","role":"developer","tools":[namespace("previous", json!([function("wait")]))]},
        {"type":"function_call","call_id":"call_old","namespace":"previous","name":"wait","arguments":"{}"},
        {"type":"function_call_output","call_id":"call_old","output":"done"},
        user("Continue."),
    ]);

    let (_, degradations) = send(
        &engine,
        CROSSED,
        FidelityPolicy::BestEffort,
        None,
        input.clone(),
    )
    .await
    .unwrap();
    let sent = recorded.0.lock().unwrap()[0].clone();
    assert!(sent.get("tools").is_none(), "{sent}");
    assert_eq!(sent_call_names(&sent), ["previous__wait"]);
    assert_eq!(
        serde_json::to_value(&degradations).unwrap(),
        json!([{"code":code,"path":"$.input[1].tools","relatedPaths":["$.tools"],
            "feature":"replayed tool namespaces","action":"approximate","source":"replayed tool namespaces",
            "target":"name_prefixed_tool_history",
            "reason":"The target has no declaration carrier in replayed turns, so historical calls keep prefixed names and only current tools can be called."}])
    );

    send(&engine, CROSSED, FidelityPolicy::Strict, None, input)
        .await
        .unwrap_err();
    assert_eq!(
        recorded.0.lock().unwrap().len(),
        1,
        "strict refuses before dispatch"
    );
}

#[tokio::test]
async fn a_namespace_the_target_cannot_flatten_is_refused() {
    let (engine, recorded, _) = engine();
    let custom = json!({"type":"custom","name":"exec"});
    for (tools, input, path) in [
        (
            json!([
                namespace("workspace", json!([function("lookup")])),
                function("workspace__lookup")
            ]),
            json!([user("Find it.")]),
            "$.tools",
        ),
        (
            json!([function("before"), namespace("workspace", json!([custom]))]),
            json!([user("Find it.")]),
            "$.tools[1]",
        ),
    ] {
        let error = send(
            &engine,
            CROSSED,
            FidelityPolicy::BestEffort,
            Some(tools),
            input,
        )
        .await
        .unwrap_err();
        let issues = refusal(error);
        assert_eq!(
            issues
                .iter()
                .map(|issue| issue.path.as_str())
                .collect::<Vec<_>>(),
            [path]
        );
    }
    assert!(recorded.0.lock().unwrap().is_empty());
}

/// A turn that offers a tool no longer still has its calls in the history.
#[tokio::test]
async fn a_past_call_to_a_tool_no_longer_declared_is_sent_as_text() {
    for (past, texts) in [
        (
            json!([
                user("Find it."),
                {"type":"function_call","call_id":"call_a","namespace":"workspace","name":"lookup","arguments":"{}"},
                {"type":"function_call_output","call_id":"call_a","output":"found"},
            ]),
            [
                "Tool call call_a (workspace.lookup): {}",
                "Tool result call_a: found",
            ],
        ),
        (
            json!([
                user("Find it."),
                {"type":"web_search_call","id":"ws_1","status":"completed","action":{"type":"search","query":"news"}},
                user("Next."),
            ]),
            ["Web search", "news"],
        ),
    ] {
        let tools = || Some(json!([function("after")]));
        let (engine, recorded, _) = engine();
        let (_, degradations) = send(
            &engine,
            CROSSED,
            FidelityPolicy::BestEffort,
            tools(),
            past.clone(),
        )
        .await
        .unwrap();
        let codes: Vec<_> = degradations.iter().map(|loss| loss.code.as_str()).collect();
        assert_eq!(
            codes,
            ["provider.degradation.openai.conversation_detail_omitted"]
        );
        let sent = json!(recorded.0.lock().unwrap()[0]).to_string();
        for text in texts {
            assert!(sent.contains(text), "{sent}");
        }

        send(&engine, CROSSED, FidelityPolicy::Strict, tools(), past)
            .await
            .unwrap_err();
        assert_eq!(recorded.0.lock().unwrap().len(), 1);
    }
}
