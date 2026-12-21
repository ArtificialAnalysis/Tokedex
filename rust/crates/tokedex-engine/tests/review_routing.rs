//! Public routing boundaries use installed facts and caller-owned policy narrowing.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::types::ChatRequest;
use tokedex_engine::EngineError as Error;
use tokedex_engine::GatewayErrorKind;
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::EngineOptions as RouterOptions;

#[derive(Default)]
struct Replay {
    calls: Mutex<Vec<HttpRequest>>,
    reject_first: bool,
}
#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        if self.reject_first && self.calls.lock().unwrap().is_empty() {
            self.calls.lock().unwrap().push(request);
            return Ok(HttpResponse::bytes(
                503,
                r#"{"error":{"message":"fixture outage"}}"#,
            ));
        }
        let streamed =
            request.body["stream"] == true || request.url.contains("streamGenerateContent");
        let (response, packets) = if request.provider == "anthropic"
            || request.headers.contains_key("anthropic-version")
        {
            let response = json!({"id":"fixture-native","type":"message","role":"assistant","content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}});
            let packets = vec![
                json!({"type":"message_start","message":{"id":"fixture-native","type":"message","role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}),
                json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ready"}}),
                json!({"type":"content_block_stop","index":0}),
                json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
                json!({"type":"message_stop"}),
            ];
            (response, packets)
        } else if request.body.get("input").is_some() {
            let response = json!({"id":"fixture-native","status":"completed","output":[{"type":"message","id":"fixture-message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ready","annotations":[]}]}]});
            let packets = vec![json!({"type":"response.completed","response":response})];
            (response, packets)
        } else {
            let response = json!({"id":"fixture-native","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]});
            let packets = vec![
                json!({"id":"fixture-native","choices":[{"index":0,"delta":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]}),
            ];
            (response, packets)
        };
        self.calls.lock().unwrap().push(request);
        let body = if streamed {
            packets
                .iter()
                .map(|packet| format!("data: {packet}\n\n"))
                .collect::<String>()
                + "data: [DONE]\n\n"
        } else {
            response.to_string()
        };
        Ok(HttpResponse::bytes(200, body))
    }
}
fn installed() -> Value {
    common::model_group_fixture(Catalogue::bundled().unwrap())
}
fn seal(mut authority: Value) -> Value {
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    authority
}
fn deployment<'a>(authority: &'a Value, group: &Value) -> &'a Value {
    authority["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|deployment| deployment["deploymentId"] == group["deploymentIds"][0])
        .unwrap()
}
fn ordered_cross_provider_group(authority: &mut Value) -> (String, String) {
    let groups = authority["deploymentGroups"].as_array().unwrap().clone();
    let provider = |authority: &Value, candidate: &Value| {
        let selected = groups
            .iter()
            .find(|g| g["groupId"] == candidate["groupId"])
            .unwrap();
        deployment(authority, selected)["providerId"].clone()
    };
    // Installed public groups rank their members, so the witness rebinds one to the
    // installed ordered strategy and leads with an OpenAI then an Anthropic candidate.
    let (index, lead) = authority["modelGroups"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .filter(|(_, group)| group["enabled"] == true)
        .find_map(|(index, group)| {
            let candidates = group["clientDialects"]
                .as_array()?
                .iter()
                .find(|cell| cell["clientDialectId"] == "openai.responses")?["candidates"]
                .as_array()?;
            let lead = ["openai", "anthropic"]
                .iter()
                .map(|wanted| {
                    candidates
                        .iter()
                        .find(|candidate| provider(authority, candidate) == *wanted)
                        .cloned()
                })
                .collect::<Option<Vec<_>>>()?;
            Some((index, lead))
        })
        .expect("installed fallback across provider dialects");
    let group = &mut authority["modelGroups"][index];
    common::adopt_installed_strategy(group, |strategy| {
        strategy["strategy"]["pipeline"] == json!([])
    });
    let candidates = group["clientDialects"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|cell| cell["clientDialectId"] == "openai.responses")
        .unwrap()["candidates"]
        .as_array_mut()
        .unwrap();
    candidates.retain(|candidate| !lead.contains(candidate));
    candidates.splice(0..0, lead.clone());
    let model = group["publicModelId"].as_str().unwrap().to_owned();
    let second = groups
        .iter()
        .find(|g| g["groupId"] == lead[1]["groupId"])
        .unwrap();
    (
        model,
        deployment(authority, second)["credentialResolverRef"]["reference"]
            .as_str()
            .unwrap()
            .into(),
    )
}
fn build_router(authority: Value, replay: Arc<Replay>, only_key: Option<String>) -> Router {
    Router::new(RouterOptions {
        authority: Some(seal(authority)),
        credentials: Some(Arc::new(move |key| {
            if only_key.as_ref().is_none_or(|only| only == key)
                && !key.ends_with("_WORKLOAD_IDENTITY")
            {
                Some("fixture-key".into())
            } else {
                None
            }
        })),
        transport: Some(replay),
        ..Default::default()
    })
    .unwrap()
}
fn request(model: &str, extra: Value) -> CanonicalResponseRequest {
    let mut request = json!({"model":model,"input":"question","store":false,"fidelity":"strict"});
    request
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    CanonicalResponseRequest::from_value(request).unwrap()
}
async fn execute(
    router: &Router,
    request: CanonicalResponseRequest,
    stream: bool,
) -> Result<(), Error> {
    if stream {
        let events = router
            .stream(request)
            .collect::<Vec<_>>()
            .await
            .into_iter()
            .collect::<Result<Vec<_>, _>>()?;
        assert!(
            events
                .iter()
                .any(|event| serde_json::to_value(event).unwrap()["type"] == "response.completed")
        );
    } else {
        router.respond(request).await?;
    }
    Ok(())
}
#[tokio::test]
async fn stream_skips_fidelity_incompatible_candidates_without_native_submission() {
    let mut authority = installed();
    let (model, _) = ordered_cross_provider_group(&mut authority);
    for group in authority["modelGroups"].as_array_mut().unwrap() {
        if group["publicModelId"] == model {
            group["maxRequestNativeAttempts"] = json!(1);
        }
    }
    common::narrow_authority(&mut authority, &[&model]);
    for stream in [false, true] {
        let replay = Arc::new(Replay::default());
        let router = build_router(authority.clone(), replay.clone(), None);
        execute(
            &router,
            request(
                &model,
                json!({"providerOptions":{"anthropic":{"betas":["fixture-beta"]}}}),
            ),
            stream,
        )
        .await
        .expect("later Anthropic candidate preserves the requested header");
        let calls = replay.calls.lock().unwrap();
        assert_eq!(
            calls.len(),
            1,
            "local admission does not dispatch an incompatible candidate"
        );
        assert_eq!(calls[0].provider, "anthropic");
        assert_eq!(calls[0].headers["anthropic-beta"], "fixture-beta");
    }
}
#[tokio::test]
async fn a_member_that_cannot_stream_is_passed_over_for_a_stream_and_refused_when_pinned() {
    let mut authority = installed();
    let streams = |deployment: &Value| {
        deployment["operations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|operation| {
                operation["effectiveBehaviorBindings"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|binding| {
                        binding["behaviorContractId"]
                            .as_str()
                            .unwrap()
                            .ends_with(".streaming.v1")
                    })
            })
    };
    // A Group that streams, with one member that serves the model only buffered
    // beside one that streams.
    let (model, buffered, streamed) = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|group| {
            group["clientDialectId"] == "openai.responses"
                && group["capabilities"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("streaming.lifecycle"))
        })
        .find_map(|group| {
            let members = group["deploymentIds"]
                .as_array()
                .unwrap()
                .iter()
                .map(|id| {
                    authority["deployments"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|deployment| deployment["deploymentId"] == *id)
                        .unwrap()
                })
                .collect::<Vec<_>>();
            let buffered = members.iter().find(|member| !streams(member))?;
            let streamed = members.iter().find(|member| streams(member))?;
            Some((
                group["publicModelId"].as_str().unwrap().to_owned(),
                (*buffered).clone(),
                (*streamed).clone(),
            ))
        })
        .expect("installed authority has a buffered-only member beside a streaming one");
    common::narrow_authority(&mut authority, &[&model]);
    let key = |member: &Value| {
        member["credentialResolverRef"]["reference"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let provider = |member: &Value| member["providerId"].as_str().unwrap().to_owned();
    let router = |keys: Vec<String>, replay: Arc<Replay>, providers: Option<Vec<String>>| {
        Router::new(RouterOptions {
            authority: Some(seal(authority.clone())),
            credentials: Some(Arc::new(move |name: &str| {
                keys.iter()
                    .any(|key| key == name)
                    .then(|| "fixture-key".into())
            })),
            transport: Some(replay),
            ..Default::default()
        })
        .unwrap()
        .with_options(tokedex_engine::CallOptions {
            providers,
            ..Default::default()
        })
    };
    let both = vec![key(&buffered), key(&streamed)];
    for stream in [false, true] {
        let replay = Arc::new(Replay::default());
        execute(
            &router(both.clone(), replay.clone(), None),
            request(&model, json!({})),
            stream,
        )
        .await
        .expect("a member that serves the delivery answers");
        let calls = replay.calls.lock().unwrap();
        assert_eq!(
            calls.len(),
            1,
            "the buffered-only member is never sent a stream"
        );
        if stream {
            assert_eq!(calls[0].provider, provider(&streamed));
        } else {
            assert!([provider(&buffered), provider(&streamed)].contains(&calls[0].provider));
        }
    }
    // Pinned to the buffered-only member, the stream gets that member's own refusal. With
    // only that member ready, it is refused too; nothing is sent either way.
    for (keys, providers, pinned) in [
        (both.clone(), Some(vec![provider(&buffered)]), true),
        (vec![key(&buffered)], None, false),
    ] {
        let replay = Arc::new(Replay::default());
        let error = execute(
            &router(keys, replay.clone(), providers),
            request(&model, json!({})),
            true,
        )
        .await
        .expect_err("no member that streams can serve the call");
        assert!(replay.calls.lock().unwrap().is_empty(), "{error:?}");
        if pinned {
            let Error::Router(error) = &error else {
                panic!("{error:?}")
            };
            let RouterError::FidelityError(error) = error.as_ref() else {
                panic!("{error:?}")
            };
            assert_eq!(
                error
                    .issues
                    .iter()
                    .map(|issue| (issue.path.as_str(), issue.feature.as_str()))
                    .collect::<Vec<_>>(),
                [("$.stream", "streaming.lifecycle")]
            );
        }
    }
}
#[tokio::test]
async fn missing_credentials_do_not_consume_the_only_native_attempt() {
    let mut authority = installed();
    let (model, key) = ordered_cross_provider_group(&mut authority);
    let group = authority["modelGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| group["publicModelId"] == model)
        .unwrap();
    group["maxRequestNativeAttempts"] = json!(1);
    common::narrow_authority(&mut authority, &[&model]);
    let replay = Arc::new(Replay::default());
    let router = build_router(authority, replay.clone(), Some(key));
    assert!(
        router.models().contains(&model),
        "the public model is available with the second candidate's key"
    );
    for stream in [false, true] {
        replay.calls.lock().unwrap().clear();
        execute(&router, request(&model, json!({})), stream)
            .await
            .expect("one ready candidate gets one native attempt");
        let calls = replay.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].provider, "anthropic");
    }
}
fn chat_request(model: &str, file: bool) -> ChatRequest {
    serde_json::from_value(json!({"model":model,"messages":[{"role":"user","content":if file {json!([{"type":"file","source":{"type":"base64","mediaType":"application/pdf","data":"JVBERi0xLjcKJSVFT0Y="}}])}else{json!("question")}}]})).unwrap()
}
#[tokio::test]
async fn public_chat_selects_hidden_file_helpers_only_through_enabled_capability_routes() {
    let mut authority = installed();
    let model = "fixture-routed-files";
    let (source, helper) = common::author_file_route(&mut authority, model, |_| true);
    let primary_model = deployment(&authority, &source)["upstreamModelId"].clone();
    let helper_model = deployment(&authority, &helper)["upstreamModelId"].clone();
    let helper_dialect =
        deployment(&authority, &helper)["operations"][0]["providerDialectId"].clone();
    common::narrow_authority(&mut authority, &[model]);
    let replay = Arc::new(Replay::default());
    let router = build_router(authority.clone(), replay.clone(), None);
    for stream in [false, true] {
        replay.calls.lock().unwrap().clear();
        if stream {
            router
                .chat_stream(chat_request(model, true))
                .collect::<Vec<_>>()
                .await
                .into_iter()
                .collect::<Result<Vec<_>, _>>()
                .expect("file follows the helper route");
        } else {
            router
                .chat_create(chat_request(model, true))
                .await
                .expect("file follows the helper route");
        }
        let calls = replay.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].body["model"], helper_model);
        assert_eq!(
            calls[0].body.get("input").is_some(),
            helper_dialect == "openai.responses"
        );
    }
    replay.calls.lock().unwrap().clear();
    router
        .chat_create(chat_request(model, false))
        .await
        .unwrap();
    assert_eq!(replay.calls.lock().unwrap()[0].body["model"], primary_model);
    let mut disabled_helper = authority.clone();
    for group in disabled_helper["deploymentGroups"].as_array_mut().unwrap() {
        if group["groupId"] == helper["groupId"] {
            group["enabled"] = json!(false);
        }
    }
    let replay = Arc::new(Replay::default());
    let router = build_router(disabled_helper, replay.clone(), None);
    for stream in [false, true] {
        let error = if stream {
            router
                .chat_stream(chat_request(model, true))
                .collect::<Vec<_>>()
                .await
                .into_iter()
                .collect::<Result<Vec<_>, _>>()
                .unwrap_err()
        } else {
            router
                .chat_create(chat_request(model, true))
                .await
                .unwrap_err()
        };
        assert!(
            matches!(error, Error::Router(error) if matches!(error.as_ref(), RouterError::FidelityError(_)))
        );
        assert!(
            replay.calls.lock().unwrap().is_empty(),
            "a disabled helper grants no file capability"
        );
    }
    for group in authority["deploymentGroups"].as_array_mut().unwrap() {
        if group["groupId"] == source["groupId"] {
            group["enabled"] = json!(false);
        }
    }
    let replay = Arc::new(Replay::default());
    let router = build_router(authority, replay.clone(), None);
    assert!(!router.models().iter().any(|entry| entry == model));
    for stream in [false, true] {
        let error = if stream {
            router
                .chat_stream(chat_request(model, true))
                .collect::<Vec<_>>()
                .await
                .into_iter()
                .collect::<Result<Vec<_>, _>>()
                .unwrap_err()
        } else {
            router
                .chat_create(chat_request(model, true))
                .await
                .unwrap_err()
        };
        assert!(matches!(error, Error::Gateway(error) if error.kind == GatewayErrorKind::NotFound));
        assert!(
            replay.calls.lock().unwrap().is_empty(),
            "a hidden Group is not a public fallback address"
        );
    }
}
#[tokio::test]
async fn compiled_output_ceiling_is_admitted_before_dispatch() {
    let mut authority = installed();
    let selected = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            let native = deployment(&authority, group);
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.responses"
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && native["providerId"] != "anthropic"
                // The replay double answers in OpenAI's shapes only.
                && group["operations"][0]["providerDialectId"]
                    .as_str()
                    .is_some_and(|dialect| dialect.starts_with("openai."))
                && native["limits"]["maxOutputTokens"].as_u64().is_some()
        })
        .expect("installed finite non-Anthropic output ceiling");
    let model = &selected["publicModelId"].as_str().unwrap().to_owned();
    let maximum = deployment(&authority, selected)["limits"]["maxOutputTokens"]
        .as_u64()
        .unwrap();
    common::narrow_authority(&mut authority, &[model]);
    for stream in [false, true] {
        let replay = Arc::new(Replay::default());
        let router = build_router(authority.clone(), replay.clone(), None);
        let error = execute(
            &router,
            request(model, json!({"maxOutputTokens":maximum + 1})),
            stream,
        )
        .await
        .unwrap_err();
        assert!(
            matches!(&error, Error::Router(error) if matches!(error.as_ref(),RouterError::FidelityError(error) if error.issues.iter().any(|issue| issue.path == "$.maxOutputTokens"))),
            "compiled ceiling must refuse, got {error:?}; native dispatches {}",
            replay.calls.lock().unwrap().len()
        );
        assert!(replay.calls.lock().unwrap().is_empty());
        for limit in [json!(maximum), json!(maximum - 1), Value::Null] {
            let extra = if limit.is_null() {
                json!({})
            } else {
                json!({"maxOutputTokens":limit})
            };
            execute(&router, request(model, extra), stream)
                .await
                .unwrap();
        }
        assert_eq!(
            replay.calls.lock().unwrap().len(),
            3,
            "equal, lower and absent ceilings remain valid"
        );
    }
}

#[tokio::test]
async fn a_stored_response_cannot_pin_a_deployment_outside_the_members_provider_limit() {
    use tokedex_engine::{
        ContinuationOptions, InMemoryResponseContinuationStore, ResponseContinuationStore,
        StoredResponse,
    };
    let mut authority = installed();
    let (model, _) = ordered_cross_provider_group(&mut authority);
    let mg = authority["modelGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["publicModelId"] == model)
        .unwrap();
    let first = &mg["clientDialects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|cell| cell["clientDialectId"] == "openai.responses")
        .unwrap()["candidates"][0];
    let group = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["groupId"] == first["groupId"])
        .unwrap();
    let denied = deployment(&authority, group)["deploymentId"]
        .as_str()
        .unwrap()
        .to_owned();
    let member_id = first["modelId"].clone();
    let mg = authority["modelGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|g| g["publicModelId"] == model)
        .unwrap();
    let member = mg["models"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|m| m["modelId"] == member_id)
        .unwrap();
    member["providers"] = json!([]);
    common::narrow_authority(&mut authority, &[&model]);
    let authority = seal(authority);
    let store = Arc::new(InMemoryResponseContinuationStore::default());
    store
        .put(
            "resp_fixture",
            StoredResponse {
                owner_key: "fixture-owner".into(),
                model: model.clone(),
                deployment_id: denied,
                history: vec![],
                response: json!({"output":[]}),
                expires_at: u64::MAX,
                authority_digest: authority["contentDigest"].as_str().unwrap().into(),
                account_digest: "fixture-account".into(),
                continuation_policy: "canonical-history".into(),
                compiled_authority: None,
            },
            0,
        )
        .await
        .unwrap();
    let replay = Arc::new(Replay::default());
    let router = Router::new(RouterOptions {
        authority: Some(authority),
        transport: Some(replay.clone()),
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        })),
        continuation: ContinuationOptions {
            store: Some(store),
            lease_store: Some(Arc::new(
                tokedex_core::continuation::InMemoryContinuationLeaseStore::default(),
            )),
            owner_key: Some("fixture-owner".into()),
            ..Default::default()
        },
        ..Default::default()
    })
    .unwrap();
    for stream in [false, true] {
        let error = execute(
            &router,
            request(&model, json!({"previousResponseId":"resp_fixture"})),
            stream,
        )
        .await
        .unwrap_err();
        assert!(
            matches!(error, Error::Router(e) if matches!(e.as_ref(),RouterError::FidelityError(f) if f.issues.iter().any(|i|i.code.as_deref()==Some("router.provider.confined"))))
        );
        assert!(
            replay.calls.lock().unwrap().is_empty(),
            "a permitted sibling cannot replace the pin"
        );
    }
}

#[tokio::test]
async fn an_over_limit_member_does_not_spend_the_only_native_attempt() {
    let mut authority = installed();
    let (model, _) = ordered_cross_provider_group(&mut authority);
    let groups = authority["deploymentGroups"].as_array().unwrap();
    let model_group = authority["modelGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| group["publicModelId"] == model)
        .unwrap();
    let cell = model_group["clientDialects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|cell| cell["clientDialectId"] == "openai.responses")
        .unwrap();
    let finite_group = groups
        .iter()
        .find(|group| group["groupId"] == cell["candidates"][1]["groupId"])
        .unwrap();
    let maximum = deployment(&authority, finite_group)["limits"]["maxOutputTokens"]
        .as_u64()
        .unwrap();
    let first_group = groups
        .iter()
        .find(|group| group["groupId"] == cell["candidates"][0]["groupId"])
        .unwrap();
    let expected_model = deployment(&authority, first_group)["upstreamModelId"].clone();
    assert!(
        deployment(&authority, first_group)["limits"]["maxOutputTokens"]
            .as_u64()
            .is_none_or(|limit| limit > maximum)
    );
    let group = authority["modelGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| group["publicModelId"] == model)
        .unwrap();
    group["maxRequestNativeAttempts"] = json!(1);
    let cell = group["clientDialects"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|cell| cell["clientDialectId"] == "openai.responses")
        .unwrap();
    cell["candidates"].as_array_mut().unwrap().swap(0, 1);
    common::narrow_authority(&mut authority, &[&model]);
    for stream in [false, true] {
        let replay = Arc::new(Replay::default());
        let router = build_router(authority.clone(), replay.clone(), None);
        execute(
            &router,
            request(&model, json!({"maxOutputTokens":maximum + 1})),
            stream,
        )
        .await
        .unwrap();
        let calls = replay.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].body["model"], expected_model);
    }
}

#[tokio::test]
async fn a_stored_file_route_can_continue_through_its_enabled_public_source() {
    let mut authority = installed();
    let model = "fixture-routed-files";
    let catalogue = Catalogue::bundled().unwrap();
    // The continuation replays the stored file only from canonical history.
    common::author_file_route(&mut authority, model, |helper| {
        helper["deploymentIds"]
            .as_array()
            .unwrap()
            .iter()
            .all(|id| {
                catalogue
                    .deployment(id.as_str().unwrap())
                    .is_some_and(|deployment| {
                        deployment["operations"][0]["continuationPolicyId"] == "canonical-history"
                    })
            })
    });
    common::narrow_authority(&mut authority, &[model]);
    for stream in [false, true] {
        let replay = Arc::new(Replay::default());
        let router = build_router(authority.clone(), replay.clone(), None);
        let first = router.respond(CanonicalResponseRequest::from_value(json!({"model":model,"input":[{"type":"message","role":"user","content":[{"type":"input_file","source":{"type":"base64","mediaType":"application/pdf","data":"JVBERi0xLjcKJSVFT0Y="}}]}],"fidelity":"strict"})).unwrap()).await.unwrap();
        execute(
            &router,
            request(model, json!({"previousResponseId":first.id})),
            stream,
        )
        .await
        .expect("the stored helper remains reachable through its admitted public source");
        let calls = replay.calls.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert!(
            calls[1].body.get("input").is_some(),
            "continuation keeps the native Responses target"
        );
        assert!(
            calls[1].body.to_string().contains("JVBERi0xLjcKJSVFT0Y="),
            "canonical history preserves the earlier file"
        );
    }
}

// The ordered strategy's follow-up retries are not combined with
// cross-group fallback, so a Group that has both is refused when installed.
#[test]
fn a_group_with_follow_up_retries_and_cross_group_fallback_is_refused() {
    let mut authority = installed();
    let groups = authority["deploymentGroups"].as_array_mut().unwrap();
    let root = groups
        .iter()
        .position(|g| !g["routingStrategy"]["followUpRetry"].is_null())
        .expect("an ordered Group that retries follow-ups");
    let target = groups
        .iter()
        .find(|g| g["groupId"] != groups[root]["groupId"])
        .unwrap()
        .clone();
    let budget = groups[root]["totalNativeAttemptCeiling"].as_u64().unwrap()
        + target["totalNativeAttemptCeiling"].as_u64().unwrap();
    groups[root]["routing"]["maxRequestNativeAttempts"] = json!(budget);
    groups[root]["routing"]["fallbackRules"] = json!([
        {"failureClassId":"provider-unavailable", "fallbackGroupIds":[target["groupId"]]}
    ]);
    let refused = Router::new(RouterOptions {
        authority: Some(seal(authority)),
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        })),
        ..Default::default()
    })
    .err()
    .expect("follow-up retries beside cross-group fallback are refused");
    assert!(
        refused.to_string().contains("follow-up retries"),
        "{refused}"
    );
}

#[tokio::test]
async fn shared_fallback_charges_only_dispatched_attempts_within_the_request_limit() {
    let mut authority = installed();
    let (model, _) = ordered_cross_provider_group(&mut authority);
    let mut primary = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            g["enabled"] == true
                && g["clientDialectId"] == "openai.responses"
                && g["operations"][0]["providerDialectId"] == "openai.chat-completions"
                && g["deploymentIds"].as_array().is_some_and(|ids| {
                    ids.len() >= 3
                        && ids.iter().take(3).all(|id| {
                            authority["deployments"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .any(|d| {
                                    d["deploymentId"] == *id
                                        && d["enabled"] == true
                                        && d["slots"].is_null()
                                        && d["nativeTransport"].is_null()
                                        && d["credentialResolverRef"]["kind"] == "environment"
                                })
                        })
                })
        })
        .expect("three ready HTTP endpoints to split across a primary and shared helper")
        .clone();
    let ids = primary["deploymentIds"].as_array().unwrap().clone();
    let providers: Vec<_> = ids
        .iter()
        .take(3)
        .map(|id| {
            authority["deployments"]
                .as_array()
                .unwrap()
                .iter()
                .find(|d| d["deploymentId"] == *id)
                .unwrap()["providerId"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    assert_ne!(providers[1], providers[0]);
    assert_ne!(providers[1], providers[2]);
    primary["publicModelId"] = json!("fixture-primary");
    primary["groupId"] = json!("fixture-shared-primary");
    primary["deploymentIds"] = json!(&ids[..3]);
    primary["totalNativeAttemptCeiling"] = json!(1);
    primary["routing"]["maxTotalNativeAttempts"] = json!(1);
    // One attempt per Group under the single strategy: the ordered one's
    // follow-up retries are not combined with cross-group fallback.
    primary["routingStrategy"] = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["routingStrategy"]["routingStrategyId"] == "routing.single.v1")
        .expect("the installed single strategy")["routingStrategy"]
        .clone();
    let mut helper = primary.clone();
    helper["publicModelId"] = json!("fixture-helper");
    helper["groupId"] = json!("fixture-shared-helper");
    helper["deploymentIds"]
        .as_array_mut()
        .unwrap()
        .rotate_left(1);
    primary["routing"]["maxRequestNativeAttempts"] = json!(2);
    primary["routing"]["fallbackRules"] = json!([
        {"failureClassId":"timeout", "fallbackGroupIds":[helper["groupId"]]},
        {"failureClassId":"provider-unavailable", "fallbackGroupIds":[helper["groupId"]]}
    ]);
    let model_group = authority["modelGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| group["publicModelId"] == model)
        .unwrap();
    // A second authored candidate contributes capacity, but its providers are denied.
    let (mut spare, spare_group) = model_group["models"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|candidate| {
            let group = candidate["deploymentGroups"]
                .as_array()?
                .iter()
                .find(|group| group["clientDialectId"] == primary["clientDialectId"])?
                .clone();
            Some((candidate.clone(), group))
        })
        .expect("an authored candidate on the primary's client dialect");
    spare["providers"] = json!([]);
    spare["deploymentGroups"] = json!([spare_group]);
    model_group["models"] = json!([{
        "modelId":primary["canonicalModelId"],
        "providers":[providers[0], providers[2]],
        "deploymentGroups":[{"clientDialectId":primary["clientDialectId"], "groupId":primary["groupId"]}]
    }, spare]);
    model_group["clientDialects"] = json!([{
        "clientDialectId":primary["clientDialectId"],
        "candidates":[{"groupId":primary["groupId"], "modelId":primary["canonicalModelId"]},
                      {"groupId":spare_group["groupId"], "modelId":spare["modelId"]}]
    }]);
    authority["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .extend([primary, helper]);
    common::narrow_authority(&mut authority, &[&model]);

    for request_limit in [2, 1] {
        let mut compiled = authority.clone();
        let model_group = compiled["modelGroups"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|g| g["publicModelId"] == model)
            .unwrap();
        model_group["maxRequestNativeAttempts"] = json!(request_limit);
        for stream in [false, true] {
            let transport = Arc::new(Replay {
                reject_first: true,
                ..Replay::default()
            });
            let router = build_router(compiled.clone(), transport.clone(), None);
            let result = execute(&router, request(&model, json!({})), stream).await;
            if request_limit == 2 {
                result.expect("503 reaches the shared helper through the second declared rule");
            } else {
                assert!(
                    matches!(result, Err(Error::Router(error)) if matches!(error.as_ref(),
                        RouterError::Provider { status_code: Some(503), .. }
                    ))
                );
            }
            let requests = transport.calls.lock().unwrap();
            let calls: Vec<_> = requests.iter().map(|r| r.provider.as_str()).collect();
            let expected = [providers[0].as_str(), providers[2].as_str()];
            assert_eq!(
                calls,
                expected[..request_limit],
                "request limit {request_limit}, streaming {stream}"
            );
        }
    }
}
