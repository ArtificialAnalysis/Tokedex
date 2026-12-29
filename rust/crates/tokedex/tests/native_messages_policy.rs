//! Provider-managed native policy admission and exact-prefix continuation custody.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, OnceLock},
};
use tokedex::Router;
use tokedex::RouterOptions;
use tokedex::wire;
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;

#[path = "../../tokedex-engine/tests/common/mod.rs"]
mod common;

/// The richest Group on `dialect` that serves `deployment`, preferring one
/// that serves it alone (`alone` admits no other). A fixture copies it as
/// shipped: other hosts the Group spans need a tenant slot the fixture
/// credentials never resolve (`fixture_credentials`), so they stay unready and
/// a host joining the Group never changes where the fixture dispatches.
fn serving_group(
    groups: &[Value],
    dialect: &str,
    deployment: &Value,
    alone: bool,
) -> Option<Value> {
    let serving = |g: &&Value| {
        g["clientDialectId"] == dialect
            && g["deploymentIds"]
                .as_array()
                .unwrap()
                .contains(&deployment["deploymentId"])
    };
    let bindings = |g: &&Value| {
        g["operations"][0]["effectiveBehaviorBindings"]
            .as_array()
            .unwrap()
            .len()
    };
    let single = |g: &&Value| g["deploymentIds"].as_array().unwrap().len() == 1;
    let alone_group = groups
        .iter()
        .filter(serving)
        .filter(single)
        .max_by_key(bindings);
    if alone {
        return alone_group.cloned();
    }
    alone_group
        .or_else(|| groups.iter().filter(serving).max_by_key(bindings))
        .cloned()
}

/// Every tenant-slot reference the bundled catalogue names: a host that needs
/// a slot (a cloud region, project or resource) is unready without one.
fn slot_references() -> &'static std::collections::BTreeSet<String> {
    static REFERENCES: OnceLock<std::collections::BTreeSet<String>> = OnceLock::new();
    REFERENCES.get_or_init(|| {
        Catalogue::bundled().unwrap().compiled()["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|d| d["slotResolverRefs"].as_object())
            .flat_map(|refs| refs.values())
            .filter_map(|reference| reference["reference"].as_str().map(str::to_owned))
            .collect()
    })
}

/// A key for every credential and no tenant slot, so only a Group's
/// slot-free members serve.
fn fixture_credentials() -> Option<tokedex::RouterCredentials> {
    Some(Arc::new(|reference: &str| {
        (!slot_references().contains(reference) && !reference.ends_with("_WORKLOAD_IDENTITY"))
            .then(|| "fixture-key".into())
    }))
}

#[derive(Clone)]
struct Authority {
    value: Value,
    primary: String,
    target: String,
}
fn authority() -> Authority {
    static VALUE: OnceLock<Authority> = OnceLock::new();
    VALUE
        .get_or_init(|| {
            let mut value = Catalogue::bundled().unwrap().compiled().clone();
            let definitions = value["behaviorContractDefinitions"].as_array().unwrap();
            let named = definitions
                .iter()
                .find(|row| row["capabilityId"] == "routing.provider-managed-fallback.named")
                .unwrap()["behaviorContractId"]
                .clone();
            let deployments = value["deployments"].as_array().unwrap().clone();
            let primary = deployments
                .iter()
                .find(|d| {
                    d["enabled"] == true
                        && d["operations"].as_array().unwrap().iter().any(|o| {
                            o["providerDialectId"] == "anthropic.messages"
                                && o["effectiveBehaviorBindings"]
                                    .as_array()
                                    .unwrap()
                                    .iter()
                                    .any(|b| b["behaviorContractId"] == named)
                        })
                })
                .unwrap()
                .clone();
            let binding = primary["operations"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|o| o["effectiveBehaviorBindings"].as_array().unwrap())
                .find(|b| b["behaviorContractId"] == named)
                .unwrap();
            let domain = &binding["parameterBindings"][0]["parameterDomainId"];
            let allowed = &value["parameterDomainDefinitions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|d| &d["parameterDomainId"] == domain)
                .unwrap()["domain"]["values"];
            let target = deployments
                .iter()
                .find(|d| {
                    d["enabled"] == true
                        && allowed.as_array().unwrap().contains(&d["modelId"])
                        && d["providerTenantId"] == primary["providerTenantId"]
                        && d["credentialResolverRef"] == primary["credentialResolverRef"]
                })
                .unwrap()
                .clone();
            for (name, deployment) in [
                ("fixture-policy-primary", &primary),
                ("fixture-policy-target", &target),
            ] {
                let groups = value["deploymentGroups"].as_array().unwrap();
                let mut group = serving_group(groups, "anthropic.messages", deployment, false)
                    .expect("an installed Messages Group serves the policy deployment");
                group["groupId"] = json!(name);
                group["publicModelId"] = json!(name);
                group["discovery"] = json!({"listed":true});
                value["deploymentGroups"]
                    .as_array_mut()
                    .unwrap()
                    .push(group);
            }
            let dialects = [
                "openai.chat-completions",
                "anthropic.messages",
                "openai.responses",
            ];
            // One Gemini API deployment that a replayed GenerateContent Group
            // serves on every client dialect, served alone there.
            let google_groups: Vec<_> = {
                let groups = value["deploymentGroups"].as_array().unwrap();
                let replayed = |alone: bool| {
                    move |deployment: &Value| {
                        dialects
                            .iter()
                            .map(|dialect| {
                                serving_group(groups, dialect, deployment, alone).filter(|group| {
                                    group["enabled"] == true
                                        && group["operations"][0]["replayContractId"]
                                            == "google.generate-content.replay.v1"
                                })
                            })
                            .collect::<Option<Vec<_>>>()
                    }
                };
                let gemini = || {
                    deployments
                        .iter()
                        .filter(|d| d["enabled"] == true && d["slotResolverRefs"].is_null())
                };
                gemini()
                    .find_map(replayed(true))
                    .or_else(|| gemini().find_map(replayed(false)))
                    .expect("an installed Gemini deployment is replayed on every client dialect")
            };
            let google_groups: Vec<_> = google_groups
                .into_iter()
                .zip(dialects)
                .map(|(mut group, dialect)| {
                    group["groupId"] = json!(format!("fixture-google-{dialect}"));
                    group["publicModelId"] = json!("fixture-google");
                    group["discovery"] = json!({"listed":true});
                    group
                })
                .collect();
            value["deploymentGroups"]
                .as_array_mut()
                .unwrap()
                .extend(google_groups);
            value.as_object_mut().unwrap().remove("contentDigest");
            value["contentDigest"] = json!(content_digest(
                "compiled-provider-configuration.v1/content",
                &value
            ));
            Authority {
                value,
                primary: primary["upstreamModelId"].as_str().unwrap().into(),
                target: target["upstreamModelId"].as_str().unwrap().into(),
            }
        })
        .clone()
}
#[derive(Default)]
struct Transport {
    replies: Mutex<VecDeque<String>>,
    requests: Mutex<Vec<HttpRequest>>,
}
#[async_trait]
impl HttpTransport for Transport {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.requests.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(
            200,
            self.replies
                .lock()
                .unwrap()
                .pop_front()
                .expect("a test may not dispatch beyond its supplied replies"),
        ))
    }
}
/// The authority narrowed to `fixture-google`, for the tests that call it
/// alone. A provider-managed fallback finds its targets among every Group, so
/// the policy tests keep the whole authority.
fn google_authority() -> Value {
    static VALUE: OnceLock<Value> = OnceLock::new();
    VALUE
        .get_or_init(|| {
            let mut value = authority().value;
            common::narrow_authority(&mut value, &["fixture-google"]);
            value
        })
        .clone()
}
fn router(replies: Vec<String>) -> (Router, Arc<Transport>, Authority) {
    let authority = authority();
    let (router, transport) = router_on(authority.value.clone(), replies);
    (router, transport, authority)
}
fn router_on(authority: Value, replies: Vec<String>) -> (Router, Arc<Transport>) {
    let transport = Arc::new(Transport {
        replies: Mutex::new(replies.into()),
        ..Default::default()
    });
    let router = Router::new(RouterOptions {
        authority: Some(authority),
        credentials: fixture_credentials(),
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap();
    (router, transport)
}
fn request_value(extra: Value) -> Value {
    let mut value = json!({"model":"fixture-policy-primary","messages":[{"role":"user","content":"hello"}],"max_tokens":128});
    value
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    value
}
fn request(extra: Value) -> wire::MessagesRequest {
    serde_json::from_value(request_value(extra)).unwrap()
}
fn boundary(data: &Authority) -> Value {
    json!({"type":"fallback","from":{"model":data.primary},"to":{"model":data.target},"trigger":{"type":"refusal","category":"general_harms"}})
}
fn response(model: &str, content: Value) -> Value {
    let tool = content
        .as_array()
        .unwrap()
        .iter()
        .any(|b| b["type"] == "tool_use");
    json!({"id":"msg-fixture","type":"message","role":"assistant","model":model,"content":content,"stop_reason":if tool{"tool_use"}else{"end_turn"},"stop_sequence":null,"usage":{"input_tokens":2,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}})
}
fn frames(value: &Value) -> Vec<Value> {
    let mut start = value.clone();
    start["content"] = json!([]);
    start["stop_reason"] = Value::Null;
    start["usage"]["output_tokens"] = json!(0);
    let mut frames = vec![json!({"type":"message_start","message":start})];
    for (index, block) in value["content"].as_array().unwrap().iter().enumerate() {
        let mut start = block.clone();
        if block["type"] == "tool_use" {
            start["input"] = json!({});
        }
        frames.push(json!({"type":"content_block_start","index":index,"content_block":start}));
        if block["type"] == "tool_use" {
            frames.push(json!({"type":"content_block_delta","index":index,"delta":{"type":"input_json_delta","partial_json":block["input"].to_string()}}));
        }
        frames.push(json!({"type":"content_block_stop","index":index}));
    }
    frames.push(json!({"type":"message_delta","delta":{"stop_reason":value["stop_reason"],"stop_sequence":null},"usage":value["usage"]}));
    frames.push(json!({"type":"message_stop"}));
    frames
}
fn sse(frames: &[Value]) -> String {
    frames
        .iter()
        .map(|v| format!("event: {}\ndata: {v}\n\n", v["type"].as_str().unwrap()))
        .collect()
}
async fn execute(
    router: &Router,
    input: wire::MessagesRequest,
    stream: bool,
) -> Result<Value, tokedex::Error> {
    if stream {
        Ok(json!(
            router
                .messages()
                .stream(input)
                .collect::<Vec<_>>()
                .await
                .into_iter()
                .collect::<Result<Vec<_>, _>>()?
        ))
    } else {
        Ok(json!(router.messages().create(input).await?))
    }
}
#[tokio::test]
async fn delegated_native_output_and_owned_tool_replay_keep_the_primary_dispatch() {
    for stream in [false, true] {
        let data = authority();
        let content = json!([boundary(&data),{"type":"tool_use","id":"call-fixture","name":"echo","input":{"value":"hello"}}]);
        let first = response(&data.target, content.clone());
        let final_response = response(&data.primary, json!([{"type":"text","text":"done"}]));
        let (router, transport, _) = router(vec![
            if stream {
                sse(&frames(&first))
            } else {
                first.to_string()
            },
            final_response.to_string(),
        ]);
        let first_result=execute(&router,request(json!({"fallbacks":[{"model":data.target}],"tools":[{"name":"echo","input_schema":{"type":"object"}}]})),stream).await.unwrap();
        if stream {
            assert_eq!(first_result[0]["message"]["model"], data.target);
            assert_eq!(
                first_result.as_array().unwrap().last().unwrap()["type"],
                "message_stop"
            );
        } else {
            assert_eq!(first_result["model"], data.target);
            assert_eq!(first_result["content"], content);
        }
        let followup = request(
            json!({"fallbacks":"default","tools":[{"name":"echo","input_schema":{"type":"object"}}],"messages":[{"role":"user","content":"hello"},{"role":"assistant","content":content},{"role":"user","content":[{"type":"tool_result","tool_use_id":"call-fixture","content":"result"}]}]}),
        );
        router.messages().create(followup).await.unwrap();
        let requests = transport.requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        for request in requests.iter() {
            assert_eq!(request.body["model"], data.primary);
            assert!(request.headers["anthropic-beta"].contains("server-side-fallback-2026-07-01"));
        }
    }
}
#[tokio::test]
async fn a_delegated_turn_keeps_an_interrupted_call_open_and_only_a_cut_short_one_can_continue() {
    for (reason, continues) in [("max_tokens", true), ("schema_enforcement_failed", false)] {
        let data = authority();
        let call = json!([{"type":"tool_use","id":"call-fixture","name":"echo","input":{"value":"hello"}}]);
        let mut first = response(&data.primary, call.clone());
        first["stop_reason"] = json!(reason);
        let mut sent = frames(&first);
        let ending = sent.len() - 2;
        sent.splice(ending..ending, [
            json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call-interrupted","name":"echo","input":{}}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{"}}),
        ]);
        let mut replies = vec![sse(&sent)];
        if continues {
            replies
                .push(response(&data.primary, json!([{"type":"text","text":"done"}])).to_string());
        }
        let (router, transport, _) = router(replies);
        let tools = json!([{"name":"echo","input_schema":{"type":"object"}}]);
        let events = execute(
            &router,
            request(json!({"fallbacks":"default","tools":tools})),
            true,
        )
        .await
        .unwrap();
        let received = events.as_array().unwrap();
        assert_eq!(received.len(), sent.len(), "{reason}");
        assert_eq!(
            received[1..],
            sent[1..],
            "{reason}: the provider's own events"
        );
        let followup = request(
            json!({"fallbacks":"default","tools":tools,"messages":[{"role":"user","content":"hello"},{"role":"assistant","content":call},{"role":"user","content":[{"type":"tool_result","tool_use_id":"call-fixture","content":"result"}]}]}),
        );
        assert_eq!(
            router.messages().create(followup).await.is_ok(),
            continues,
            "{reason}"
        );
        assert_eq!(
            transport.requests.lock().unwrap().len(),
            1 + usize::from(continues)
        );
    }
}
#[tokio::test]
async fn native_custody_refuses_changed_prefix_or_foreign_credit_history() {
    let data = authority();
    let content = json!([{"type":"tool_use","id":"call-fixture","name":"echo","input":{}}]);
    let first = response(&data.primary, content.clone());
    let (router, transport, _) = router(vec![first.to_string()]);
    router.messages().create(request(json!({"fallbacks":"default","tools":[{"name":"echo","input_schema":{"type":"object"}}]}))).await.unwrap();
    for credit in [false, true] {
        let policy = if credit {
            json!({"fallback_credit_token":"fixture-credit"})
        } else {
            json!({"fallbacks":"default"})
        };
        let mut body = json!({"tools":[{"name":"echo","input_schema":{"type":"object"}}],"messages":[{"role":"user","content":"changed-prefix"},{"role":"assistant","content":content},{"role":"user","content":[{"type":"tool_result","tool_use_id":"unowned-fixture-call","content":"result"}]}]});
        body.as_object_mut()
            .unwrap()
            .extend(policy.as_object().unwrap().clone());
        assert!(router.messages().create(request(body)).await.is_err());
    }
    assert_eq!(transport.requests.lock().unwrap().len(), 1);
}
/// A default fallback serves a model the request does not name, so no reviewed
/// fact says its host ends just the answer at a stop, and the Router cannot cut
/// a reply the provider delegates: the stop is refused before dispatch.
#[tokio::test]
async fn a_default_fallback_refuses_stop_sequences_before_dispatch() {
    for stream in [false, true] {
        let (router, transport, _) = router(vec![]);
        let error = execute(
            &router,
            request(json!({ "stop_sequences": ["END"], "fallbacks": "default" })),
            stream,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(error.contains("provider-managed fallback"), "{error}");
        assert!(transport.requests.lock().unwrap().is_empty());
    }
}
#[tokio::test]
async fn native_policy_refuses_invalid_controls_before_dispatch() {
    let data = authority();
    let (router, transport, _) = router(vec![]);
    let malformed = json!({"fallbacks":[{"model":data.target,"thinking":{"type":"enabled"}}]});
    assert!(
        serde_json::from_value::<wire::MessagesRequest>(request_value(malformed)).is_err(),
        "enabled thinking without its required budget must refuse during deserialization"
    );
    for extra in [
        json!({"fallbacks":[{"model":"unreviewed-fixture"}]}),
        json!({"fallbacks":[{"model":data.target,"max_tokens":null}]}),
        json!({"fallbacks":[{"model":data.target,"thinking":{"type":"enabled","budget_tokens":1024},"max_tokens":1024}]}),
        json!({"fallbacks":"default","fallback_credit_token":"fixture-credit"}),
        json!({"messages":[{"role":"user","content":"hello","output_config":{"effort":"low"}}]}),
    ] {
        assert!(
            router
                .messages()
                .create(request(extra.clone()))
                .await
                .is_err(),
            "{extra}"
        );
    }
    assert!(transport.requests.lock().unwrap().is_empty());
}
#[tokio::test]
async fn native_observation_rejects_an_answer_without_usage() {
    let data = authority();
    for usage in [None, Some(Value::Null), Some(json!({}))] {
        let without = |mut value: Value| {
            match &usage {
                None => drop(value.as_object_mut().unwrap().shift_remove("usage")),
                Some(usage) => value["usage"] = usage.clone(),
            }
            value
        };
        let whole = response(&data.primary, json!([{"type":"text","text":"hello"}]));
        let mut streamed = frames(&whole);
        let ends = streamed.len() - 2;
        streamed[ends] = without(streamed[ends].clone());
        for (stream, reply) in [(false, without(whole).to_string()), (true, sse(&streamed))] {
            let (router, _, _) = router(vec![reply]);
            let answer = execute(&router, request(json!({"fallbacks":"default"})), stream).await;
            assert!(answer.is_err(), "{usage:?} streamed: {stream}: {answer:?}");
        }
    }
}
#[tokio::test]
async fn native_observation_rejects_unobserved_usage_and_forged_boundaries() {
    let data = authority();
    for stream in [false, true] {
        for bad_usage in [false, true] {
            let mut value = response(
                &data.target,
                json!([boundary(&data),{"type":"text","text":"hello"}]),
            );
            if bad_usage {
                value["usage"]["iterations"] = json!([{"type":"fallback_message","model":"unowned-fixture-model","input_tokens":1,"output_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}]);
            } else {
                value["content"][0]["from"]["model"] = json!("unowned-fixture-model");
            }
            let (router, transport, _) = router(vec![if stream {
                sse(&frames(&value))
            } else {
                value.to_string()
            }]);
            assert!(
                execute(&router, request(json!({"fallbacks":"default"})), stream)
                    .await
                    .is_err()
            );
            assert_eq!(transport.requests.lock().unwrap().len(), 1);
        }
    }
}

fn google_reply(tool: bool, stream: bool) -> String {
    let parts = if tool {
        json!([{"functionCall":{"name":"lookup","args":{"key":"value"}},"thoughtSignature":"U0lHTkVE"},
               {"text":"","thoughtSignature":"Q0xPU0U="}])
    } else {
        json!([{"text":"done"}])
    };
    let body = json!({"responseId":"fixture-native-response","candidates":[{"index":0,"content":{"role":"model","parts":parts},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5}});
    if stream {
        format!("data: {body}\n\n")
    } else {
        body.to_string()
    }
}
fn google_request(messages: bool) -> Value {
    let mut value = json!({"model":"fixture-google","messages":[{"role":"user","content":"lookup"}],"max_tokens":128});
    let schema = json!({"type":"object","properties":{"key":{"type":"string"},"optional":{"type":"boolean","default":false}},"required":["key"]});
    value["tools"] = if messages {
        json!([{"name":"lookup","input_schema":schema}])
    } else {
        json!([{"type":"function","function":{"name":"lookup","parameters":schema}}])
    };
    value
}
async fn google_call(
    router: &Router,
    request: Value,
    messages: bool,
    stream: bool,
) -> Result<Vec<Value>, tokedex::Error> {
    if messages {
        let request: wire::MessagesRequest = serde_json::from_value(request).unwrap();
        if stream {
            router
                .messages()
                .stream(request)
                .map(|r| r.map(|v| serde_json::to_value(v).unwrap()))
                .collect::<Vec<_>>()
                .await
                .into_iter()
                .collect()
        } else {
            Ok(vec![
                serde_json::to_value(router.messages().create(request).await?).unwrap(),
            ])
        }
    } else {
        let request: wire::ChatCompletionsRequest = serde_json::from_value(request).unwrap();
        if stream {
            router
                .chat()
                .completions()
                .stream(request)
                .map(|r| r.map(|v| serde_json::to_value(v).unwrap()))
                .collect::<Vec<_>>()
                .await
                .into_iter()
                .collect()
        } else {
            Ok(vec![
                serde_json::to_value(router.chat().completions().create(request).await?).unwrap(),
            ])
        }
    }
}
fn find_public_handle(value: &Value) -> Option<&str> {
    match value {
        Value::String(s) if s.starts_with("tokedex_public_tool_") => Some(s),
        Value::Object(m) => m.values().find_map(find_public_handle),
        Value::Array(a) => a.iter().find_map(find_public_handle),
        _ => None,
    }
}
#[tokio::test]
async fn google_signed_replay_expires_at_the_shorter_of_storage_and_operation_retention() {
    use tokedex_core::continuation::{
        ContinuationLeaseLookup, ContinuationLeaseStore, ContinuationLookupKey,
    };
    let authority = google_authority();
    let reviewed = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["publicModelId"] == "fixture-google"
                && group["clientDialectId"] == "openai.chat-completions"
        })
        .unwrap()["operations"][0]["replayRetentionMs"]
        .as_u64()
        .unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    for ttl in [reviewed / 2, reviewed * 2] {
        let store = tokedex::router::create_in_memory_response_continuation_store();
        let leases =
            Arc::new(tokedex_core::continuation::InMemoryContinuationLeaseStore::default());
        let router = Router::new(RouterOptions {
            authority: Some(authority.clone()),
            transport: Some(Arc::new(Transport {
                replies: Mutex::new(vec![google_reply(true, false)].into()),
                ..Default::default()
            })),
            credentials: fixture_credentials(),
            now: Some(Arc::new(move || now)),
            continuation: tokedex::RouterContinuationOptions {
                store: Some(store.clone()),
                lease_store: Some(leases.clone()),
                owner_key: Some("owner".into()),
                ttl_ms: Some(ttl),
            },
            ..Default::default()
        })
        .unwrap();
        let reply = google_call(&router, google_request(false), false, false)
            .await
            .unwrap();
        let handle = find_public_handle(&reply[0]).unwrap();
        let id = handle
            .strip_prefix("tokedex_public_tool_")
            .unwrap()
            .rsplit_once('_')
            .unwrap()
            .0;
        let record = store.get(id, now).await.unwrap();
        assert_eq!(record.expires_at, now + ttl.min(reviewed));
        let resolved = leases
            .resolve(ContinuationLeaseLookup {
                owner_key: "owner".into(),
                public_model_group: "fixture-google".into(),
                keys: vec![ContinuationLookupKey::ToolCall {
                    call_id: record.response["calls"][0]["nativeCallId"]
                        .as_str()
                        .unwrap()
                        .into(),
                }],
            })
            .await
            .unwrap();
        assert_eq!(resolved[0].expires_at, record.expires_at);
    }
}

#[tokio::test]
async fn signed_tool_custody_restores_across_clients_and_refuses_foreign_or_changed_echoes() {
    for messages in [false, true] {
        for stream in [false, true] {
            let transport = Arc::new(Transport {
                replies: Mutex::new(
                    vec![google_reply(true, stream), google_reply(false, stream)].into(),
                ),
                ..Default::default()
            });
            let store = tokedex::router::create_in_memory_response_continuation_store();
            let leases =
                Arc::new(tokedex_core::continuation::InMemoryContinuationLeaseStore::default());
            let make = |owner: &str| {
                Router::new(RouterOptions {
                    authority: Some(google_authority()),
                    transport: Some(transport.clone()),
                    credentials: fixture_credentials(),
                    continuation: tokedex::RouterContinuationOptions {
                        store: Some(store.clone()),
                        lease_store: Some(leases.clone()),
                        owner_key: Some(owner.into()),
                        ..Default::default()
                    },
                    ..Default::default()
                })
                .unwrap()
            };
            let router = make("fixture-owner");
            let foreign = make("foreign-owner");
            let resumed = make("fixture-owner");
            let first = google_call(&router, google_request(messages), messages, stream)
                .await
                .unwrap();
            let public = json!(first);
            let handle = find_public_handle(&public).unwrap().to_owned();
            assert!(!public.to_string().contains("U0lHTkVE"));
            assert!(!public.to_string().contains("Q0xPU0U="));
            let mut followup = google_request(messages);
            let args = json!({"key":"value","optional":false});
            let echo = if messages {
                json!({"role":"assistant","content":[{"type":"tool_use","id":handle,"name":"lookup","input":args}]})
            } else {
                json!({"role":"assistant","content":null,"tool_calls":[{"id":handle,"type":"function","function":{"name":"lookup","arguments":args.to_string()}}]})
            };
            let result = if messages {
                json!({"role":"user","content":[{"type":"tool_result","tool_use_id":handle,"content":"answer"}]})
            } else {
                json!({"role":"tool","tool_call_id":handle,"content":"answer"})
            };
            followup["messages"]
                .as_array_mut()
                .unwrap()
                .extend([echo, result]);
            assert!(
                google_call(&foreign, followup.clone(), messages, false)
                    .await
                    .is_err()
            );
            let mut changed = followup.clone();
            changed["messages"][0]["content"] = json!("changed prefix");
            let strict = resumed.with_options(
                tokedex::RequestOptions::default()
                    .fidelity(tokedex_core::ir::FidelityPolicy::Strict),
            );
            assert!(
                google_call(&strict, changed, messages, false)
                    .await
                    .is_err()
            );
            let mut changed = followup.clone();
            if messages {
                changed["messages"][1]["content"][0]["input"]["key"] = json!("tampered");
            } else {
                changed["messages"][1]["tool_calls"][0]["function"]["arguments"] =
                    json!("{\"key\":\"tampered\"}");
            }
            assert!(
                google_call(&resumed, changed, messages, false)
                    .await
                    .is_err()
            );
            let id = handle
                .strip_prefix("tokedex_public_tool_")
                .unwrap()
                .rsplit_once('_')
                .unwrap()
                .0;
            let mut hidden = wire::ResponsesRequest::new("fixture-google", "probe");
            hidden.previous_response_id = tokedex_core::ir::Presence::Value(id.into());
            assert!(resumed.responses().create(hidden).await.is_err());
            assert_eq!(transport.requests.lock().unwrap().len(), 1);
            google_call(&resumed, followup, messages, stream)
                .await
                .unwrap();
            let requests = transport.requests.lock().unwrap();
            assert_eq!(requests.len(), 2);
            let wire = requests[1].body.to_string();
            assert!(wire.contains("U0lHTkVE"));
            assert!(!wire.contains(&handle));
            let parts = &requests[1].body["contents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|message| message["role"] == "model")
                .unwrap()["parts"];
            assert_eq!(parts[0]["functionCall"]["args"], json!({"key":"value"}));
            assert_eq!(parts[0]["thoughtSignature"], "U0lHTkVE");
            assert_eq!(parts[1], json!({"text":"","thoughtSignature":"Q0xPU0U="}));
            assert_eq!(parts.as_array().unwrap().len(), 2);
        }
    }
}

/// A caching client marks the newest messages each turn and no older one. Gemini takes no mark, so
/// each turn reports it, and the signed history is still found.
#[tokio::test]
async fn signed_tool_custody_is_kept_by_a_caller_that_moves_its_cache_marks_and_names_its_turns() {
    for messages in [false, true] {
        let transport = Arc::new(Transport {
            replies: Mutex::new((0..4).map(|_| google_reply(true, false)).collect()),
            ..Default::default()
        });
        let told = Arc::new(Mutex::new(Vec::new()));
        let observed = told.clone();
        let router = Router::new(RouterOptions {
            authority: Some(google_authority()),
            transport: Some(transport.clone()),
            credentials: fixture_credentials(),
            continuation: tokedex::RouterContinuationOptions {
                owner_key: Some("fixture-owner".into()),
                ..Default::default()
            },
            ..Default::default()
        })
        .unwrap()
        .with_options(tokedex::RequestOptions {
            on_fidelity_decision: Some(Arc::new(move |decision| {
                observed.lock().unwrap().push(json!(decision).to_string());
            })),
            ..Default::default()
        });
        let mark = json!({"type":"ephemeral"});
        let mut history = vec![json!({"role":"user","content":[{"type":"text","text":"lookup"}]})];
        for turn in 1..=3 {
            let mut asked = google_request(messages);
            asked["messages"] = json!(history);
            let last = history.len() - 1;
            for message in &mut asked["messages"].as_array_mut().unwrap()[last.saturating_sub(1)..]
            {
                if messages {
                    message["content"][0]["cache_control"] = mark.clone();
                } else {
                    message["cache_control"] = mark.clone();
                }
            }
            let reply = google_call(&router, asked, messages, false).await.unwrap();
            let heard = told.lock().unwrap().last().unwrap().clone();
            assert!(
                heard.contains("cache_control_omitted"),
                "messages={messages} turn {turn}"
            );
            assert_eq!(
                heard.contains("message_name_omitted"),
                !messages && turn > 1,
                "messages={messages} turn {turn}"
            );
            let sent = transport.requests.lock().unwrap()[turn - 1]
                .body
                .to_string();
            assert_eq!(sent.matches("U0lHTkVE").count(), turn - 1, "{sent}");
            let handle = find_public_handle(&reply[0]).unwrap();
            let args = json!({"key":"value","optional":false});
            history.extend(if messages {
                [
                    json!({"role":"assistant","content":[{"type":"tool_use","id":handle,"name":"lookup","input":args}]}),
                    json!({"role":"user","content":[{"type":"tool_result","tool_use_id":handle,"content":"answer"}]}),
                ]
            } else {
                [
                    json!({"role":"assistant","name":"helper","content":null,"tool_calls":[{"id":handle,"type":"function","function":{"name":"lookup","arguments":args.to_string()}}]}),
                    json!({"role":"tool","tool_call_id":handle,"name":"lookup","content":"answer"}),
                ]
            });
        }
        let strict = router.with_options(tokedex::RequestOptions {
            fidelity: Some(tokedex::FidelityPolicy::Strict),
            ..Default::default()
        });
        let mut asked = google_request(messages);
        if !messages {
            asked["messages"] = json!(history);
            assert!(
                google_call(&strict, asked.clone(), messages, false)
                    .await
                    .is_err()
            );
            assert_eq!(transport.requests.lock().unwrap().len(), 3);
        }
        for message in &mut history {
            if message["role"] == "assistant" {
                message.as_object_mut().unwrap().remove("name");
            }
        }
        asked["messages"] = json!(history);
        google_call(&strict, asked, messages, false).await.unwrap();
        let sent = transport.requests.lock().unwrap()[3].body.to_string();
        assert_eq!(sent.matches("U0lHTkVE").count(), 3, "{sent}");
    }
}

#[tokio::test]
async fn signed_tool_custody_restores_late_parallel_results_and_rejects_duplicates() {
    fn calls(keys: &[&str]) -> String {
        let parts:Vec<_>=keys.iter().map(|key|json!({"functionCall":{"id":format!("native-{key}"),"name":"lookup","args":{"key":key}},"thoughtSignature":format!("signature-{key}")})).collect();
        json!({"responseId":"fixture-response","candidates":[{"index":0,"content":{"role":"model","parts":parts},"finishReason":"STOP"}]}).to_string()
    }
    let (router, transport) = router_on(
        google_authority(),
        vec![
            calls(&["a", "b"]),
            calls(&["c"]),
            google_reply(false, false),
        ],
    );
    let mut request = google_request(false);
    let first = google_call(&router, request.clone(), false, false)
        .await
        .unwrap();
    let first_calls = first[0]["choices"][0]["message"]["tool_calls"].clone();
    let a = first_calls[0]["id"].clone();
    let b = first_calls[1]["id"].clone();
    request["messages"].as_array_mut().unwrap().extend([
        json!({"role":"assistant","content":null,"tool_calls":first_calls}),
        json!({"role":"tool","tool_call_id":a,"content":"answer-a"}),
    ]);
    let second = google_call(&router, request.clone(), false, false)
        .await
        .unwrap();
    let second_calls = second[0]["choices"][0]["message"]["tool_calls"].clone();
    let c = second_calls[0]["id"].clone();
    request["messages"].as_array_mut().unwrap().extend([
        json!({"role":"assistant","content":null,"tool_calls":second_calls}),
        json!({"role":"tool","tool_call_id":b,"content":"answer-b"}),
        json!({"role":"tool","tool_call_id":c,"content":"answer-c"}),
    ]);
    let mut duplicate = request.clone();
    duplicate["messages"]
        .as_array_mut()
        .unwrap()
        .push(json!({"role":"tool","tool_call_id":a,"content":"answer-a"}));
    assert!(google_call(&router, duplicate, false, false).await.is_err());
    assert_eq!(transport.requests.lock().unwrap().len(), 2);
    google_call(&router, request, false, false).await.unwrap();
    let sent = transport.requests.lock().unwrap();
    let body = sent[2].body.to_string();
    for key in ["a", "b", "c"] {
        assert!(body.contains(&format!("signature-{key}")));
    }
    assert!(!body.contains("tokedex_public_tool_"));
    assert_eq!(body.matches("answer-a").count(), 1);
}

struct FailedCustodyStore {
    inner: Arc<dyn tokedex::router::ResponseContinuationStore>,
    deny_reservation: bool,
}
#[async_trait]
impl tokedex::router::ResponseContinuationStore for FailedCustodyStore {
    async fn get(&self, id: &str, now: u64) -> Option<tokedex::router::StoredResponse> {
        self.inner.get(id, now).await
    }
    async fn reserve(&self, id: &str, token: &str, expires: u64, now: u64) -> bool {
        !self.deny_reservation && self.inner.reserve(id, token, expires, now).await
    }
    async fn renew(&self, id: &str, token: &str, expires: u64, now: u64) -> bool {
        self.inner.renew(id, token, expires, now).await
    }
    async fn release(&self, id: &str, token: &str) {
        self.inner.release(id, token).await;
    }
    async fn put(
        &self,
        _: &str,
        _: tokedex::router::StoredResponse,
        _: u64,
    ) -> Result<(), tokedex::ContinuationStoreError> {
        Err(tokedex::ContinuationStoreError::Unavailable(Box::new(
            std::io::Error::other("fixture storage outage"),
        )))
    }
}
#[tokio::test]
async fn signed_tool_custody_reservation_and_commit_failures_never_publish_success() {
    for deny_reservation in [false, true] {
        for stream in [false, true] {
            let transport = Arc::new(Transport {
                replies: Mutex::new(vec![google_reply(true, stream)].into()),
                ..Default::default()
            });
            let router = Router::new(RouterOptions {
                authority: Some(google_authority()),
                credentials: fixture_credentials(),
                transport: Some(transport.clone()),
                continuation: tokedex::RouterContinuationOptions {
                    owner_key: Some("fixture-owner".into()),
                    store: Some(Arc::new(FailedCustodyStore {
                        inner: tokedex::router::create_in_memory_response_continuation_store(),
                        deny_reservation,
                    })),
                    lease_store: Some(Arc::new(
                        tokedex_core::continuation::InMemoryContinuationLeaseStore::default(),
                    )),
                    ..Default::default()
                },
                ..Default::default()
            })
            .unwrap();
            if stream {
                let events = router
                    .chat()
                    .completions()
                    .stream(
                        serde_json::from_value::<wire::ChatCompletionsRequest>(google_request(
                            false,
                        ))
                        .unwrap(),
                    )
                    .collect::<Vec<_>>()
                    .await;
                assert_eq!(events.len(), 1);
                assert!(events[0].is_err());
            } else {
                assert!(
                    google_call(&router, google_request(false), false, false)
                        .await
                        .is_err()
                );
            }
            assert_eq!(
                transport.requests.lock().unwrap().len(),
                usize::from(!deny_reservation)
            );
        }
    }
}

#[tokio::test]
async fn signed_tool_custody_best_effort_rewrites_only_the_preceding_prefix() {
    let (router, transport) = router_on(
        google_authority(),
        vec![google_reply(true, false), google_reply(false, false)],
    );
    let mut request = google_request(false);
    let first = google_call(&router, request.clone(), false, false)
        .await
        .unwrap();
    let calls = first[0]["choices"][0]["message"]["tool_calls"].clone();
    let id = calls[0]["id"].clone();
    request["messages"][0]["content"] = json!("rewritten prefix");
    request["messages"].as_array_mut().unwrap().extend([
        json!({"role":"assistant","content":null,"tool_calls":calls}),
        json!({"role":"tool","tool_call_id":id,"content":"answer"}),
    ]);
    let strict = router.with_options(
        tokedex::RequestOptions::default().fidelity(tokedex_core::ir::FidelityPolicy::Strict),
    );
    assert!(
        google_call(&strict, request.clone(), false, false)
            .await
            .is_err()
    );
    let best_effort = router.with_options(
        tokedex::RequestOptions::default().fidelity(tokedex_core::ir::FidelityPolicy::BestEffort),
    );
    let mut changed = request.clone();
    changed["messages"][1]["tool_calls"][0]["function"]["name"] = json!("different");
    assert!(
        google_call(&best_effort, changed, false, false)
            .await
            .is_err()
    );
    assert_eq!(transport.requests.lock().unwrap().len(), 1);
    google_call(&router, request, false, false).await.unwrap();
    let sent = transport.requests.lock().unwrap();
    let body = sent[1].body.to_string();
    assert!(body.contains("rewritten prefix"));
    assert!(!body.contains("U0lHTkVE"));
    assert!(body.contains("c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I="));
}

#[tokio::test]
async fn a_group_without_custody_reads_another_groups_tool_handle_as_a_plain_call_id() {
    let transport = Arc::new(Transport {
        replies: Mutex::new(
            vec![
                google_reply(true, false),
                response("fixture", json!([{"type":"text","text":"done"}])).to_string(),
            ]
            .into(),
        ),
        ..Default::default()
    });
    let router = Router::new(RouterOptions {
        authority: Some(authority().value),
        transport: Some(transport.clone()),
        credentials: fixture_credentials(),
        continuation: tokedex::RouterContinuationOptions {
            store: Some(tokedex::router::create_in_memory_response_continuation_store()),
            lease_store: Some(Arc::new(
                tokedex_core::continuation::InMemoryContinuationLeaseStore::default(),
            )),
            owner_key: Some("fixture-owner".into()),
            ..Default::default()
        },
        ..Default::default()
    })
    .unwrap();
    let first = google_call(&router, google_request(true), true, false)
        .await
        .unwrap();
    let public = json!(first);
    let handle = find_public_handle(&public).unwrap().to_owned();
    // The client switches from Gemini to a native Claude Group, which holds no custody.
    let mut followup = google_request(true);
    followup["model"] = json!("fixture-policy-primary");
    followup["messages"].as_array_mut().unwrap().extend([
        json!({"role":"assistant","content":[{"type":"tool_use","id":handle,"name":"lookup","input":{"key":"value"}}]}),
        json!({"role":"user","content":[{"type":"tool_result","tool_use_id":handle,"content":"answer"}]}),
    ]);
    google_call(&router, followup, true, false).await.unwrap();
    let requests = transport.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[1].body["messages"][1]["content"][0]["id"], handle);
}
