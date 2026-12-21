//! A Chat caller served by a Responses member, which takes no stop or seed.
use crate::config::{CallOptions, EngineOptions};
use crate::engine::CompiledEngine;
use crate::error::EngineError;
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{CanonicalResponseRequest, FidelityPolicy};
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

const MODEL: &str = "fixture-responses-member";
const ANSWER: &str = "one two END three";

fn answer() -> Value {
    json!({"id":"resp_native","object":"response","model":"fixture-upstream","created_at":1,"status":"completed",
        "output":[{"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":ANSWER,"annotations":[]}]}],
        "usage":{"input_tokens":2,"output_tokens":4,"total_tokens":6}})
}

fn events() -> Vec<Value> {
    let common = json!({"output_index":0,"item_id":"msg_1","content_index":0});
    let with = |fields: Value| {
        let mut event = common.clone();
        event
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        event
    };
    let body = answer();
    let item = body["output"][0].clone();
    let part = item["content"][0].clone();
    let mut events = vec![
        json!({"type":"response.created","sequence_number":0,"response":{"id":"resp_native","object":"response","model":"fixture-upstream","created_at":1,"status":"in_progress","output":[]}}),
        json!({"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":{"type":"message","id":"msg_1","role":"assistant","status":"in_progress","content":[]}}),
        with(
            json!({"type":"response.content_part.added","sequence_number":2,"part":{"type":"output_text","text":"","annotations":[]}}),
        ),
    ];
    for (index, delta) in ["one two E", "ND three"].into_iter().enumerate() {
        events.push(with(json!({"type":"response.output_text.delta","sequence_number":3 + index,"delta":delta,"logprobs":[]})));
    }
    events.extend([
        with(json!({"type":"response.output_text.done","sequence_number":5,"text":ANSWER,"logprobs":[]})),
        with(json!({"type":"response.content_part.done","sequence_number":6,"part":part})),
        json!({"type":"response.output_item.done","sequence_number":7,"output_index":0,"item":item}),
        json!({"type":"response.completed","sequence_number":8,"response":body}),
    ]);
    events
}

#[derive(Default)]
struct Replay(Mutex<Vec<HttpRequest>>);

#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let stream = request.body["stream"] == true;
        self.0.lock().unwrap().push(request);
        if !stream {
            return Ok(HttpResponse::bytes(200, answer().to_string()));
        }
        let body: String = events()
            .iter()
            .map(|event| {
                format!(
                    "event: {}\ndata: {event}\n\n",
                    event["type"].as_str().unwrap()
                )
            })
            .collect();
        let mut response = HttpResponse::bytes(200, body);
        response
            .headers
            .insert("content-type".into(), "text/event-stream".into());
        Ok(response)
    }
}

fn is_seed_decision(rule: &Value) -> bool {
    rule["when"]["semanticFeatureId"] == "operational.seed"
        && rule["when"]["canonicalPath"] == "$.seed"
        && rule["action"] == "omit"
}

fn engine(transport: Arc<dyn HttpTransport>) -> CompiledEngine {
    CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        })),
        transport: Some(transport),
        ..Default::default()
    })
    .unwrap()
}

fn seal(authority: &mut Value) {
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(tokedex_catalogue::content_digest(
        "compiled-provider-configuration.v1/content",
        &*authority,
    ));
}

fn reseal(engine: &mut CompiledEngine, edit: impl FnOnce(&mut Value)) {
    let catalogue = &engine.inner.catalogue;
    let mut authority = catalogue.compiled().clone();
    edit(&mut authority);
    seal(&mut authority);
    let fixture = catalogue.with_compiled(authority).unwrap();
    Arc::get_mut(&mut engine.inner).unwrap().catalogue = Arc::new(fixture);
}

/// The first installed `client` Group on OpenAI Responses, cut to one fitting member.
fn cut_to_member(
    authority: &mut Value,
    client: &str,
    fits: impl Fn(&Value) -> bool,
) -> (usize, Value) {
    let fits_member = |id: &Value, group: &Value| {
        authority["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|deployment| deployment["deploymentId"] == *id)
            .is_some_and(|deployment| {
                deployment["providerId"] == "openai"
                    && deployment["operations"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|operation| {
                            operation["operationId"] == group["operations"][0]["operationId"]
                                && fits(operation)
                        })
            })
    };
    let (index, member) = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .find_map(|(index, group)| {
            if group["enabled"] != true
                || group["clientDialectId"] != client
                || group["operations"][0]["providerDialectId"] != "openai.responses"
            {
                return None;
            }
            let id = group["deploymentIds"]
                .as_array()?
                .iter()
                .find(|id| fits_member(id, group))?;
            Some((index, id.clone()))
        })
        .expect("an installed Group on an OpenAI Responses member that fits");
    let group = &mut authority["deploymentGroups"][index];
    group["publicModelId"] = json!(MODEL);
    group["deploymentIds"] = json!([member]);
    (index, member)
}

fn member_operation<'a>(
    authority: &'a mut Value,
    member: &Value,
    operation_id: &Value,
) -> &'a mut Value {
    authority["deployments"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|deployment| deployment["deploymentId"] == *member)
        .unwrap()["operations"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|operation| operation["operationId"] == *operation_id)
        .unwrap()
}

/// An installed Chat Group cut to one Responses member that approves omitting a seed.
fn responses_member(
    replay: Arc<Replay>,
    edit: impl FnOnce(&mut Value, &mut Value),
) -> CompiledEngine {
    let mut engine = engine(replay);
    reseal(&mut engine, |authority| {
        let (index, member) = cut_to_member(authority, "openai.chat-completions", |operation| {
            operation["fidelityAdmission"]["degradationDecisions"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|rule| {
                    is_seed_decision(rule) && rule["clientDialectId"] == "openai.chat-completions"
                })
        });
        let operation_id =
            authority["deploymentGroups"][index]["operations"][0]["operationId"].clone();
        let mut group = authority["deploymentGroups"][index]["operations"][0].take();
        edit(
            member_operation(authority, &member, &operation_id),
            &mut group,
        );
        authority["deploymentGroups"][index]["operations"][0] = group;
    });
    engine
}

fn request(fields: Value) -> CanonicalResponseRequest {
    let mut value = json!({"model":MODEL,"input":"hello","maxOutputTokens":64});
    value
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    CanonicalResponseRequest::from_value(value).unwrap()
}

fn options(fidelity: FidelityPolicy) -> CallOptions {
    CallOptions {
        fidelity: Some(fidelity),
        ..Default::default()
    }
}

fn sent(replay: &Replay) -> Vec<Value> {
    replay
        .0
        .lock()
        .unwrap()
        .drain(..)
        .map(|request| request.body)
        .collect()
}

fn refusal(error: EngineError) -> tokedex_core::errors::FidelityError {
    let EngineError::Router(error) = error else {
        panic!("expected a router refusal, got {error:?}")
    };
    let RouterError::FidelityError(error) = *error else {
        panic!("expected a fidelity refusal, got {error:?}")
    };
    error
}

#[tokio::test]
async fn a_chat_caller_is_answered_up_to_its_stop_sequence_which_never_reaches_the_member() {
    let replay = Arc::new(Replay::default());
    let engine = responses_member(replay.clone(), |_, _| {});
    let stop = json!({"stop":["END"]});

    let (response, fidelity) = engine
        .respond_with_fidelity(request(stop.clone()), options(FidelityPolicy::Strict), true)
        .await
        .expect("the member serves the request");
    let response = serde_json::to_value(response).unwrap();
    assert_eq!(response["output"][0]["content"][0]["text"], "one two ");
    assert_eq!(
        response["termination"],
        json!({"reason":"stop","stopSequence":"END"})
    );
    assert!(fidelity.degradations.is_empty(), "{fidelity:?}");
    let messages = tokedex_codecs::public_wire::encode_messages_response(
        &serde_json::from_value(response).unwrap(),
        MODEL,
    )
    .unwrap();
    let messages = serde_json::to_value(messages).unwrap();
    assert_eq!(messages["stop_reason"], "stop_sequence");
    assert_eq!(messages["stop_sequence"], "END");

    let mut stream = engine.stream_with_fidelity(
        request(json!({"stop":["END"],"stream":true})),
        options(FidelityPolicy::Strict),
        true,
    );
    let mut events = Vec::new();
    while let Some(event) = stream.next().await {
        events.push(serde_json::to_value(event.expect("the stream is served").event).unwrap());
    }
    let text: String = events
        .iter()
        .filter(|event| event["type"] == "response.output_text.delta")
        .filter_map(|event| event["delta"].as_str())
        .collect();
    assert_eq!(text, "one two ");
    let terminal = events.last().unwrap();
    assert_eq!(terminal["type"], "response.completed");
    assert_eq!(
        terminal["response"]["termination"],
        json!({"reason":"stop","stopSequence":"END"})
    );
    assert_eq!(terminal["response"]["usage"]["outputTokens"], 4);

    let bodies = sent(&replay);
    assert_eq!(bodies.len(), 2);
    assert!(
        bodies.iter().all(|body| body.get("stop").is_none()),
        "{bodies:?}"
    );
}

#[tokio::test]
async fn a_seed_is_omitted_and_reported_at_best_effort_and_refused_under_strict() {
    let replay = Arc::new(Replay::default());
    let engine = responses_member(replay.clone(), |_, _| {});

    let (_, fidelity) = engine
        .respond_with_fidelity(
            request(json!({"seed":7})),
            options(FidelityPolicy::BestEffort),
            true,
        )
        .await
        .expect("best effort serves the request without its seed");
    let loss = fidelity
        .degradations
        .iter()
        .find(|loss| loss.path == "$.seed")
        .expect("the omitted seed is reported");
    assert_eq!(loss.code, "provider.degradation.request.seed_omitted");
    assert_eq!(loss.feature, "seed");
    assert_eq!(json!(loss.action), "omit");
    let bodies = sent(&replay);
    assert_eq!(bodies.len(), 1);
    assert!(bodies[0].get("seed").is_none(), "{bodies:?}");

    let error = engine
        .respond_with_fidelity(
            request(json!({"seed":7})),
            options(FidelityPolicy::Strict),
            true,
        )
        .await
        .expect_err("strict refuses a seed the member has no field for");
    let error = refusal(error);
    assert!(
        error.issues.iter().any(|issue| issue.path == "$.seed"
            && issue.code.as_deref() == Some("provider.parameter.unsupported")),
        "{error:?}"
    );
    assert!(sent(&replay).is_empty());
}

#[tokio::test]
async fn a_chat_caller_keeps_nothing_upstream_while_a_responses_caller_keeps_its_own_store() {
    let replay = Arc::new(Replay::default());
    let mut engine = engine(replay.clone());
    reseal(&mut engine, |authority| {
        cut_to_member(authority, "openai.chat-completions", |_| true);
        cut_to_member(authority, "openai.responses", |_| true);
    });
    let neutral = options(FidelityPolicy::Strict);
    let native = CallOptions {
        client_dialect: Some("openai.chat-completions".into()),
        ..neutral.clone()
    };

    for options in [&neutral, &native] {
        engine
            .respond_with_fidelity(request(json!({})), options.clone(), true)
            .await
            .expect("the member serves the Chat call");
        let mut stream =
            engine.stream_with_fidelity(request(json!({"stream":true})), options.clone(), true);
        while let Some(event) = stream.next().await {
            event.expect("the stream is served");
        }
        let bodies = sent(&replay);
        assert_eq!(bodies.len(), 2);
        assert!(
            bodies.iter().all(|body| body["store"] == false),
            "{bodies:?}"
        );
    }

    for store in [None, Some(false), Some(true)] {
        let fields = store.map_or_else(|| json!({}), |store| json!({"store":store}));
        engine
            .respond_with_fidelity(request(fields), neutral.clone(), false)
            .await
            .expect("the member serves the Responses call");
        let bodies = sent(&replay);
        assert_eq!(bodies.len(), 1);
        assert_eq!(bodies[0].get("store").and_then(Value::as_bool), store);
    }
}

#[tokio::test]
async fn canonical_history_keeps_store_true_local_and_replays_the_saved_turn() {
    let replay = Arc::new(Replay::default());
    let mut engine = engine(replay.clone());
    reseal(&mut engine, |authority| {
        let (index, member) = cut_to_member(authority, "openai.responses", |_| true);
        let group = &mut authority["deploymentGroups"][index];
        group["continuationPolicyId"] = json!("canonical-history");
        let operation_id = group["operations"][0]["operationId"].clone();
        member_operation(authority, &member, &operation_id)["continuationPolicyId"] =
            json!("canonical-history");
    });
    let options = options(FidelityPolicy::Strict);
    let (first, _) = engine
        .respond_with_fidelity(request(json!({"store":true})), options.clone(), false)
        .await
        .unwrap();
    let bodies = sent(&replay);
    assert_eq!(bodies.len(), 1);
    assert!(bodies[0].get("store").is_none());

    let follow = request(json!({"previousResponseId":first.id,"input":"Continue.","store":false}));
    engine
        .respond_with_fidelity(follow, options, false)
        .await
        .unwrap();
    let bodies = sent(&replay);
    assert_eq!(bodies.len(), 1);
    assert_eq!(bodies[0]["store"], false);
    assert!(bodies[0].get("previous_response_id").is_none());
    assert_eq!(bodies[0]["input"][0]["content"], "hello");
    assert_eq!(bodies[0]["input"][1]["role"], "assistant");
    assert_eq!(bodies[0]["input"][2]["content"], "Continue.");
}

fn classified(binding: &Value) -> bool {
    binding["behaviorContractId"].as_str().is_some_and(|id| {
        [
            "tools.named-function-choice",
            "tools.required-choice",
            "tools.parallel-calls-disabled",
            "output.json-object",
            "output.json-schema",
        ]
        .iter()
        .any(|control| id == format!("chat.{control}") || id == format!("responses.{control}"))
    })
}

/// The installed binding of a classified Responses control.
fn responses_binding(contract: &str) -> Value {
    let engine = CompiledEngine::new(EngineOptions::default()).unwrap();
    engine.inner.catalogue.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|deployment| deployment["operations"].as_array().unwrap())
        .flat_map(|operation| operation["effectiveBehaviorBindings"].as_array().unwrap())
        .find(|binding| binding["behaviorContractId"] == contract)
        .cloned()
        .expect("an installed binding of the classified Responses control")
}

fn bind(operation: &mut Value, bindings: &[Value]) {
    let rows = operation["effectiveBehaviorBindings"]
        .as_array_mut()
        .unwrap();
    rows.retain(|binding| !classified(binding));
    rows.extend(bindings.iter().cloned());
}

#[tokio::test]
async fn a_responses_route_binding_a_classified_control_holds_callers_controls_to_its_bindings() {
    let required = responses_binding("responses.tools.required-choice");
    let schema = json!({"text":{"format":{"type":"json_schema","name":"answer","schema":{"type":"object","properties":{},"additionalProperties":false},"strict":true}}});

    let replay = Arc::new(Replay::default());
    let engine = responses_member(replay.clone(), |member, group| {
        bind(member, std::slice::from_ref(&required));
        bind(group, std::slice::from_ref(&required));
    });
    let error = engine
        .respond_with_fidelity(
            request(schema.clone()),
            options(FidelityPolicy::BestEffort),
            true,
        )
        .await
        .expect_err("a route binding a classified control refuses one it does not bind");
    assert!(
        matches!(&error, EngineError::Router(router)
            if matches!(router.as_ref(), RouterError::FidelityError(refusal)
                if refusal.issues.iter().any(|issue| issue.feature == "output.json-schema"))),
        "{error:?}"
    );
    assert!(sent(&replay).is_empty());

    // A Responses member binding no classified control is not held to the Group's.
    let replay = Arc::new(Replay::default());
    let engine = responses_member(replay.clone(), |member, group| {
        bind(member, &[]);
        bind(group, std::slice::from_ref(&required));
    });
    let tool =
        json!({"type":"function","name":"lookup","parameters":{"type":"object","properties":{}}});
    engine
        .respond_with_fidelity(
            request(json!({"tools":[tool],"toolChoice":"required"})),
            options(FidelityPolicy::Strict),
            true,
        )
        .await
        .expect("the member serves the control unbound");
    let bodies = sent(&replay);
    assert_eq!(bodies.len(), 1);
    assert_eq!(bodies[0]["tool_choice"], "required");
}

const SUMMARY: &str = "behavior.openai.responses.reasoning-summary.v1";

/// Answers only a request that names a reasoning summary; refuses any other as unavailable.
#[derive(Default)]
struct NeedsSummary(Mutex<Vec<Value>>);

#[async_trait]
impl HttpTransport for NeedsSummary {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let summarized = request.body.pointer("/reasoning/summary").is_some();
        self.0.lock().unwrap().push(request.body);
        Ok(if summarized {
            HttpResponse::bytes(200, answer().to_string())
        } else {
            let error = json!({"error":{"type":"server_error","message":"upstream unavailable"}});
            HttpResponse::bytes(503, error.to_string())
        })
    }
}

/// Whether an operation's own summary binding admits each of `levels`.
fn admits_summaries(authority: &Value, levels: &[&str]) -> impl Fn(&Value) -> bool + use<> {
    let domains = json!({"parameterDomainDefinitions": authority["parameterDomainDefinitions"]});
    let levels: Vec<String> = levels.iter().map(|level| (*level).into()).collect();
    move |operation| {
        levels
            .iter()
            .all(|level| crate::catalogue::admits_default_summary(&domains, operation, level))
    }
}

/// An effort the member's own effort binding admits, other than none.
fn effort_level(authority: &Value, operation: &Value) -> Value {
    let domains = authority["parameterDomainDefinitions"].as_array().unwrap();
    operation["effectiveBehaviorBindings"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|binding| binding["parameterBindings"].as_array().unwrap())
        .filter(|parameter| parameter["parameterId"] == "reasoning.effort")
        .find_map(|parameter| {
            domains
                .iter()
                .find(|domain| domain["parameterDomainId"] == parameter["parameterDomainId"])?
                ["domain"]["values"]
                .as_array()?
                .iter()
                .find(|value| *value != "none")
                .cloned()
        })
        .expect("the member binds a reasoning effort")
}

fn ordered_strategy(engine: &CompiledEngine) -> Value {
    engine.inner.catalogue.registries()["routingStrategy"]["strategies"]
        .as_array()
        .unwrap()
        .iter()
        .find(|strategy| {
            strategy["routingStrategyId"] == "routing.ordered.v1"
                && strategy["maximumNativeAttempts"]
                    .as_u64()
                    .is_some_and(|maximum| maximum >= 2)
        })
        .cloned()
        .expect("an installed ordered strategy with a second attempt")
}

/// A Chat Group defaulting to a detailed summary, whose first member binds no summary.
fn summary_group(authority: &mut Value, ordered: Value) {
    let fits = admits_summaries(authority, &["detailed"]);
    let (index, member) = cut_to_member(authority, "openai.chat-completions", fits);
    let mut silent = authority["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|deployment| deployment["deploymentId"] == member)
        .unwrap()
        .clone();
    silent["deploymentId"] = json!("fixture-silent");
    for operation in silent["operations"].as_array_mut().unwrap() {
        operation["effectiveBehaviorBindings"]
            .as_array_mut()
            .unwrap()
            .retain(|binding| binding["behaviorContractId"] != SUMMARY);
    }
    authority["deployments"]
        .as_array_mut()
        .unwrap()
        .push(silent);
    let group = &mut authority["deploymentGroups"][index];
    group["defaultReasoningSummary"] = json!("detailed");
    group["deploymentIds"] = json!(["fixture-silent", member]);
    group["routingStrategy"] = ordered;
    group["totalNativeAttemptCeiling"] = json!(2);
    group["routing"]["maxTotalNativeAttempts"] = json!(2);
    group["routing"]["withinGroupRetryableFailureClasses"] = json!(["provider-unavailable"]);
}

#[tokio::test]
async fn a_groups_default_reasoning_summary_reaches_each_member_whose_route_admits_it_and_no_other()
{
    let upstream = Arc::new(NeedsSummary::default());
    let mut engine = engine(upstream.clone());
    let ordered = ordered_strategy(&engine);
    reseal(&mut engine, |authority| {
        summary_group(authority, ordered);
    });

    engine
        .respond_with_fidelity(request(json!({})), CallOptions::default(), true)
        .await
        .expect("the member that admits the summary serves the request");
    let summaries: Vec<_> = upstream
        .0
        .lock()
        .unwrap()
        .iter()
        .map(|body| body.pointer("/reasoning/summary").cloned())
        .collect();
    assert_eq!(summaries, [None, Some(json!("detailed"))]);
}

#[tokio::test]
async fn the_callers_own_reasoning_summary_wins_over_the_groups_default_even_when_null() {
    let replay = Arc::new(Replay::default());
    let mut engine = engine(replay.clone());
    let mut effort = Value::Null;
    reseal(&mut engine, |authority| {
        let fits = admits_summaries(authority, &["auto", "detailed"]);
        let (index, member) = cut_to_member(authority, "openai.responses", fits);
        let operation_id =
            authority["deploymentGroups"][index]["operations"][0]["operationId"].clone();
        let operation = member_operation(authority, &member, &operation_id).clone();
        effort = effort_level(authority, &operation);
        authority["deploymentGroups"][index]["defaultReasoningSummary"] = json!("detailed");
    });

    // A null summary counts as the caller's choice only beside another control.
    for fields in [
        json!({}),
        json!({"reasoning":{"summary":"auto"}}),
        json!({"reasoning":{"effort":effort,"summary":null}}),
    ] {
        engine
            .respond_with_fidelity(request(fields), options(FidelityPolicy::Strict), false)
            .await
            .expect("the member serves the request");
    }
    let summaries: Vec<_> = sent(&replay)
        .iter()
        .map(|body| body.pointer("/reasoning/summary").cloned())
        .collect();
    assert_eq!(
        summaries,
        [
            Some(json!("detailed")),
            Some(json!("auto")),
            Some(Value::Null)
        ]
    );
}

/// The member operations of an installed Group, as its operation selects them.
fn group_members<'a>(authority: &'a Value, group: &Value) -> Vec<&'a Value> {
    group["deploymentIds"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|id| {
            authority["deployments"]
                .as_array()
                .unwrap()
                .iter()
                .find(|deployment| deployment["deploymentId"] == *id)
        })
        .flat_map(|deployment| deployment["operations"].as_array().unwrap())
        .filter(|operation| operation["operationId"] == group["operations"][0]["operationId"])
        .collect()
}

/// An installed Group defaulting to `level`, chosen by whether a member admits it.
fn with_default(authority: &Value, level: &str, admitted: bool) -> Value {
    let mut authority = authority.clone();
    let fits = admits_summaries(&authority, &["detailed"]);
    let index = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .position(|group| {
            group["enabled"] == true
                && group["clientDialectId"] == "openai.chat-completions"
                && group_members(&authority, group)
                    .iter()
                    .any(|operation| fits(operation))
                    == admitted
        })
        .expect("an installed Chat Group of that kind");
    authority["deploymentGroups"][index]["defaultReasoningSummary"] = json!(level);
    seal(&mut authority);
    authority
}

#[test]
fn a_group_default_reasoning_summary_must_be_a_level_some_member_admits() {
    let installed = CompiledEngine::new(EngineOptions::default())
        .unwrap()
        .inner
        .catalogue
        .compiled()
        .clone();
    crate::catalogue::validate_catalogue(with_default(&installed, "detailed", true))
        .expect("a default a member admits is valid");

    let error = crate::catalogue::validate_catalogue(with_default(&installed, "detailed", false))
        .expect_err("a default no member admits is refused");
    assert!(
        error.to_string().contains("admitted by no member"),
        "{error:?}"
    );

    let error = crate::catalogue::validate_catalogue(with_default(&installed, "verbose", true))
        .expect_err("a default that is no summary level is refused");
    assert!(
        error.to_string().contains("not a summary level"),
        "{error:?}"
    );
}
