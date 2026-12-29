//! A custom model on a catalogue provider: its API, key and provider id, as TypeScript serves it.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::{Value, json};
use tokedex::{
    Error, GatewayErrorKind, RequestOptions, Router, RouterCustomInput, RouterCustomModel,
    RouterCustomPrice, RouterCustomProtocol, StreamExt,
};
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

#[path = "../../tokedex-engine/tests/common/mod.rs"]
mod common;

const UPSTREAM: &str = "unlisted-upstream-model";
const GEMINI_SIGNATURE: &str = "U0lHTkVE";

#[derive(Default)]
struct Upstream {
    sent: Mutex<Vec<HttpRequest>>,
    failures: Mutex<BTreeMap<String, u16>>,
}

#[async_trait]
impl HttpTransport for Upstream {
    async fn send(
        &self,
        request: HttpRequest,
        _context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        if request.url.contains("oauth") {
            return Ok(HttpResponse::bytes(
                200,
                json!({"access_token":"fixture-token","expires_in":3600}).to_string(),
            ));
        }
        if let Some(status) = self
            .failures
            .lock()
            .unwrap()
            .get(&request.provider)
            .copied()
        {
            self.sent.lock().unwrap().push(request);
            return Ok(HttpResponse::bytes(
                status,
                if status == 404 {
                    r#"{"error":{"code":"model_not_found","message":"unknown model"}}"#
                } else {
                    r#"{"error":{"message":"fixture failure"}}"#
                },
            ));
        }
        if request.body["stream"] == true {
            let fixture: Value = serde_json::from_str(include_str!(
                "../../../../conformance/sdk-runtime/custom-endpoints.v1.json"
            ))
            .unwrap();
            let protocol = if request.url.ends_with("/messages") {
                "anthropic.messages"
            } else {
                "openai.chat-completions"
            };
            self.sent.lock().unwrap().push(request);
            return Ok(HttpResponse::bytes(
                200,
                fixture["responses"][protocol]["streamed"]["text"]
                    .as_str()
                    .unwrap()
                    .to_owned(),
            ));
        }
        let body = if request.url.ends_with(":generateContent") {
            let result_present = request.body["contents"]
                .as_array()
                .into_iter()
                .flatten()
                .flat_map(|content| content["parts"].as_array().into_iter().flatten())
                .any(|part| part.get("functionResponse").is_some());
            let parts = if request.body.get("tools").is_some()
                && request.body["tools"][0].get("googleSearch").is_none()
                && !result_present
            {
                let args = if request.body["tools"][0]["functionDeclarations"][0]["parametersJsonSchema"]["properties"].get("input").is_some() {
                    json!({"input":"line 1\nline 2"})
                } else { json!({"query":"example"}) };
                json!([{"functionCall":{"id":"native-call","name":"lookup","args":args},"thoughtSignature":GEMINI_SIGNATURE}])
            } else {
                json!([{"text":"hosted"}])
            };
            json!({"responseId":"fixture-response","candidates":[{"index":0,"content":{"role":"model","parts":parts},"finishReason":"STOP"}]})
        } else if request.url.ends_with("/converse") {
            json!({"output":{"message":{"role":"assistant","content":[{"text":"hosted"}]}},"stopReason":"end_turn",
                "usage":{"inputTokens":3,"outputTokens":2,"totalTokens":5},"metrics":{"latencyMs":1}})
        } else if request.url.ends_with("/responses") {
            json!({"id":"resp_hosted","object":"response","created_at":1,"model":request.body["model"],"status":"completed",
                "output":[{"type":"message","id":"msg_hosted","role":"assistant","status":"completed",
                    "content":[{"type":"output_text","text":"hosted","annotations":[]}]}],
                "usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}})
        } else if request.url.ends_with("/invoke") || request.url.ends_with("/messages") {
            json!({"id":"msg_hosted","type":"message","role":"assistant","model":"fixture-upstream","content":[{"type":"text","text":"hosted"}],
                "stop_reason":"end_turn","stop_sequence":null,"usage":{"input_tokens":3,"output_tokens":2}})
        } else {
            json!({"id":"chatcmpl-hosted","object":"chat.completion","created":1,"model":request.body["model"],
                "choices":[{"index":0,"message":{"role":"assistant","content":"hosted"},"finish_reason":"stop"}],
                "usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}})
        };
        self.sent.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(200, body.to_string()))
    }
}

/// A provider whose reviewed Chat API can host a custom model, its key name and origin.
fn hosting_provider() -> (String, String, String) {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let deployments = catalogue.compiled()["deployments"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let providers: BTreeSet<String> = deployments
        .iter()
        .filter(|deployment| {
            deployment["slots"].is_null() && deployment["nativeTransport"].is_null()
        })
        .filter_map(|deployment| deployment["providerId"].as_str().map(str::to_owned))
        .collect();
    for provider in providers {
        let model = RouterCustomModel::on_provider("team/hosted", &provider, UPSTREAM)
            .with_protocol(RouterCustomProtocol::ChatCompletions);
        if Router::builder()
            .credentials(Arc::new(|_| None))
            .custom_model(model)
            .build()
            .is_err()
        {
            continue;
        }
        let template: &Value = deployments
            .iter()
            .find(|deployment| {
                deployment["providerId"] == provider.as_str()
                    && deployment["slots"].is_null()
                    && deployment["operations"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|operation| {
                            operation["providerDialectId"] == "openai.chat-completions"
                        })
            })
            .unwrap();
        return (
            provider,
            template["credentialResolverRef"]["reference"]
                .as_str()
                .unwrap()
                .to_owned(),
            template["providerApiOrigin"].as_str().unwrap().to_owned(),
        );
    }
    panic!("no installed provider can host a custom model on Chat Completions");
}

/// A provider hosting Chat Completions and Messages, but not Responses.
fn chat() -> tokedex::wire::ChatCompletionsRequest {
    chat_model("team/hosted")
}

fn chat_model(model: &str) -> tokedex::wire::ChatCompletionsRequest {
    tokedex::wire::ChatCompletionsRequest::new(model, vec![tokedex::wire::Message::user("hi")])
}

fn chat_efforts<'a>(
    catalogue: &'a tokedex_catalogue::Catalogue,
    provider: &str,
) -> Option<&'a Value> {
    let reference = &catalogue.compiled()["deployments"]
        .as_array()?
        .iter()
        .find(|deployment| {
            deployment["providerId"] == provider
                && deployment["operations"]
                    .as_array()
                    .is_some_and(|operations| {
                        operations
                            .iter()
                            .any(|op| op["providerDialectId"] == "openai.chat-completions")
                    })
        })?["adapterManifestRef"];
    let registry = catalogue.registries();
    let parameter = registry["adapter"]["manifests"]
        .as_array()?
        .iter()
        .find(|manifest| {
            manifest["adapterId"] == reference["adapterId"]
                && manifest["adapterVersion"] == reference["adapterVersion"]
        })?["operations"]
        .as_array()?
        .iter()
        .find(|operation| operation["operationId"] == "chat.completions")?["behaviorCeiling"]
        .as_array()?
        .iter()
        .flat_map(|binding| {
            binding["parameterBindings"]
                .as_array()
                .into_iter()
                .flatten()
        })
        .find(|parameter| parameter["parameterId"] == "reasoning.effort")?;
    Some(
        &registry["behaviorContract"]["parameterDomains"]
            .as_array()?
            .iter()
            .find(|domain| domain["parameterDomainId"] == parameter["parameterDomainId"])?["domain"]
            ["values"],
    )
}

#[tokio::test]
async fn a_provider_hosted_model_is_served_by_its_provider_with_the_catalogue_key() {
    let (provider, key, origin) = hosting_provider();
    let upstream = Arc::new(Upstream::default());
    let credential = key.clone();
    let router = Router::builder()
        .credentials(Arc::new(move |name| {
            (name == credential).then(|| "provider-key".to_owned())
        }))
        .transport(upstream.clone())
        .custom_model(
            RouterCustomModel::on_provider("team/hosted", &provider, UPSTREAM)
                .with_protocol(RouterCustomProtocol::ChatCompletions),
        )
        .build()
        .unwrap();
    let pinned = router.with_options(RequestOptions::default().providers([provider.clone()]));
    let response = pinned.chat().completions().create(chat()).await.unwrap();
    assert_eq!(
        response.choices[0].message.content,
        Some(tokedex::wire::Content::Text("hosted".into()))
    );
    let elsewhere = router.with_options(RequestOptions::default().providers(["another-provider"]));
    match elsewhere.chat().completions().create(chat()).await {
        Err(Error::ProviderNotServed(refused)) => {
            assert_eq!(refused.providers, vec![provider.clone()])
        }
        other => panic!(
            "a pin that leaves the provider out is refused, naming it: {:?}",
            other.err()
        ),
    }
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert!(sent[0].url.starts_with(&origin), "{}", sent[0].url);
    assert_eq!(sent[0].provider, provider);
    assert_eq!(sent[0].body["model"], UPSTREAM);
    assert_eq!(
        sent[0].headers.get("authorization").map(String::as_str),
        Some("Bearer provider-key")
    );
}

#[tokio::test]
async fn provider_hosted_chat_forwards_named_effort_and_refuses_levels_outside_the_route() {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let available = json!(["low", "medium", "high"]);
    let upstream = Arc::new(Upstream::default());
    let (provider, router) = catalogue.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|deployment| {
            deployment["slots"].is_null() && deployment["nativeTransport"].is_null()
        })
        .filter_map(|deployment| deployment["providerId"].as_str())
        .filter(|provider| chat_efforts(catalogue, provider) == Some(&available))
        .find_map(|provider| {
            Router::builder()
                .credentials(Arc::new(|name: &str| {
                    (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "provider-key".to_owned())
                }))
                .transport(upstream.clone())
                .custom_model(
                    RouterCustomModel::on_provider("team/hosted", provider, UPSTREAM)
                        .with_protocol(RouterCustomProtocol::ChatCompletions),
                )
                .build()
                .ok()
                .map(|router| (provider, router))
        })
        .expect("an installed Chat adapter can forward low, medium and high");
    let responses = |effort| -> tokedex::wire::ResponsesRequest {
        serde_json::from_value(json!({
            "model":"team/hosted", "input":"hi", "reasoning":{"effort":effort},
        }))
        .unwrap()
    };
    let native: tokedex::wire::ChatCompletionsRequest = serde_json::from_value(json!({
        "model":"team/hosted", "messages":[{"role":"user", "content":"hi"}],
        "reasoning_effort":"medium",
    }))
    .unwrap();
    router
        .chat()
        .completions()
        .create(native.clone())
        .await
        .unwrap();
    router.responses().create(responses("high")).await.unwrap();
    let messages: tokedex::wire::MessagesRequest = serde_json::from_value(json!({
        "model":"team/hosted", "max_tokens":32,
        "messages":[{"role":"user", "content":"hi"}],
        "output_config":{"effort":"low"},
    }))
    .unwrap();
    router.messages().create(messages).await.unwrap();
    router.chat().completions().create(chat()).await.unwrap();
    for policy in [
        tokedex::FidelityPolicy::Strict,
        tokedex::FidelityPolicy::BestEffort,
    ] {
        let client = router.with_options(RequestOptions::default().fidelity(policy));
        for effort in ["none", "max"] {
            let error = client
                .responses()
                .create(responses(effort))
                .await
                .unwrap_err();
            let Error::Router(reason) = error else {
                panic!("expected typed reasoning refusal: {error:?}");
            };
            let RouterError::FidelityError(reason) = *reason else {
                panic!("expected a request fidelity error: {reason:?}");
            };
            assert_eq!(reason.phase, tokedex_core::errors::FidelityPhase::Request);
            assert_eq!(reason.issues[0].path, "$.reasoning.effort");
            assert_eq!(
                reason.issues[0].code.as_deref(),
                Some("reasoning-effort-value-unadmitted")
            );
            assert!(reason.to_string().contains("\"low\", \"medium\", \"high\""));
        }
    }
    let implicit = Router::builder()
        .providers([provider])
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "provider-key".to_owned())
        }))
        .transport(upstream.clone())
        .build()
        .unwrap()
        .with_options(RequestOptions::default().fidelity(tokedex::FidelityPolicy::Strict));
    let mut request = native;
    request.model = UPSTREAM.into();
    let error = implicit
        .chat()
        .completions()
        .create(request)
        .await
        .unwrap_err();
    assert!(
        matches!(&error, Error::Router(error) if matches!(error.as_ref(), RouterError::FidelityError(reason) if reason.issues.iter().any(|issue| issue.path == "$.reasoning.effort"))),
        "{error:?}"
    );
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(sent.len(), 4);
    assert_eq!(sent[0].body["reasoning_effort"], "medium");
    assert_eq!(sent[1].body["reasoning_effort"], "high");
    assert_eq!(sent[2].body["reasoning_effort"], "low");
    assert!(sent[3].body.get("reasoning_effort").is_none());
}

#[tokio::test]
async fn hosted_chat_models_inherit_reviewed_azure_cloudflare_and_databricks_accounts() {
    for (provider, credential, setting, configured, endpoint) in [
        (
            "azure",
            "AZURE_API_KEY",
            "AZURE_RESOURCE_NAME",
            "fixture-resource",
            "https://fixture-resource.services.ai.azure.com/openai/v1/chat/completions",
        ),
        (
            "cloudflare",
            "CLOUDFLARE_WORKERS_AI_API_KEY",
            "CLOUDFLARE_WORKERS_AI_ACCOUNT_ID",
            "12345678901234567890123456789012",
            "https://api.cloudflare.com/client/v4/accounts/12345678901234567890123456789012/ai/v1/chat/completions",
        ),
        (
            "databricks",
            "DATABRICKS_API_KEY",
            "DATABRICKS_WORKSPACE",
            "fixture-workspace",
            "https://fixture-workspace.cloud.databricks.com/ai-gateway/mlflow/v1/chat/completions",
        ),
    ] {
        let upstream = Arc::new(Upstream::default());
        let router = Router::builder()
            .credentials(Arc::new(move |name| {
                if name == credential {
                    Some("fixture-key".into())
                } else {
                    (name == setting).then(|| configured.into())
                }
            }))
            .transport(upstream.clone())
            .custom_model(
                RouterCustomModel::on_provider("team/hosted", provider, UPSTREAM)
                    .with_protocol(RouterCustomProtocol::ChatCompletions),
            )
            .build()
            .unwrap();

        router.chat().completions().create(chat()).await.unwrap();
        let sent = upstream.sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].url, endpoint);
        assert_eq!(sent[0].provider, provider);
        assert_eq!(sent[0].body["model"], UPSTREAM);
        assert_eq!(sent[0].headers["authorization"], "Bearer fixture-key");
    }
}

#[tokio::test]
async fn hosted_gemini_uses_its_reviewed_key_and_encodes_the_declared_model_as_one_segment() {
    let upstream = Arc::new(Upstream::default());
    let router = Router::builder()
        .credentials(Arc::new(|name| {
            (name == "GEMINI_API_KEY").then(|| "fixture-key".into())
        }))
        .transport(upstream.clone())
        .custom_model(RouterCustomModel::on_provider(
            "team/hosted",
            "google",
            "team/model:revision",
        ))
        .build()
        .unwrap();

    router
        .generate_content()
        .create(
            "team/hosted",
            json!({"contents":[{"role":"user","parts":[{"text":"Hi"}]}]}),
        )
        .await
        .unwrap();
    let gemini_request = |thinking| {
        json!({
            "contents":[{"role":"user","parts":[{"text":"Hi"}]}],
            "generationConfig":{"thinkingConfig":thinking},
        })
    };
    for thinking in [
        json!({"thinkingBudget":1024,"includeThoughts":false}),
        json!({"includeThoughts":true}),
    ] {
        router
            .generate_content()
            .create("team/hosted", gemini_request(thinking))
            .await
            .unwrap();
    }
    assert!(
        router
            .generate_content()
            .create(
                "team/hosted",
                gemini_request(json!({"thinkingLevel":"low"}))
            )
            .await
            .is_err()
    );
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(sent.len(), 3);
    assert_eq!(
        sent[0].url,
        "https://generativelanguage.googleapis.com/v1beta/models/team%2Fmodel%3Arevision:generateContent"
    );
    assert_eq!(sent[0].headers["x-goog-api-key"], "fixture-key");
    assert!(sent[0].body.get("model").is_none());
    assert!(
        sent[0].body["generationConfig"]
            .get("thinkingConfig")
            .is_none()
    );
    assert_eq!(
        sent[1].body["generationConfig"]["thinkingConfig"],
        json!({"thinkingBudget":1024,"includeThoughts":false})
    );
    assert_eq!(
        sent[2].body["generationConfig"]["thinkingConfig"],
        json!({"includeThoughts":true})
    );
}

#[tokio::test]
async fn hosted_gemini_replays_an_opaque_signed_tool_call_through_chat() {
    let upstream = Arc::new(Upstream::default());
    let (alternative, other_key, _) = hosting_provider();
    let router = Router::builder()
        .credentials(Arc::new(move |name| {
            (name == "GEMINI_API_KEY" || name == other_key).then(|| "fixture-key".into())
        }))
        .transport(upstream.clone())
        .custom_model(
            RouterCustomModel::on_provider("team/hosted", &alternative, "alternate-upstream")
                .with_protocol(RouterCustomProtocol::ChatCompletions),
        )
        .custom_model_with_price(
            RouterCustomModel::on_provider("team/hosted", "google", UPSTREAM),
            RouterCustomPrice::Free,
        )
        .build()
        .unwrap();
    let user = json!({"role":"user","content":"look up example"});
    let request = |messages| -> tokedex::wire::ChatCompletionsRequest {
        serde_json::from_value(json!({"model":"team/hosted","messages":messages,"tools":[
            {"type":"function","function":{"name":"lookup","parameters":{"type":"object","properties":{"query":{"type":"string"}}}}}
        ]})).unwrap()
    };
    let first = router
        .chat()
        .completions()
        .create(request(vec![user.clone()]))
        .await
        .unwrap();
    let first = serde_json::to_value(first).unwrap();
    let call = &first["choices"][0]["message"]["tool_calls"][0];
    let public_id = call["id"].as_str().expect("a public tool call");
    assert!(public_id.starts_with("tokedex_public_tool_"));
    assert!(!first.to_string().contains(GEMINI_SIGNATURE));
    let follow_up = || {
        request(vec![
            user.clone(),
            json!({"role":"assistant","content":null,"tool_calls":[call]}),
            json!({"role":"tool","tool_call_id":public_id,"content":"finished"}),
        ])
    };
    let wrong_pin = router.with_options(RequestOptions::default().providers([alternative.clone()]));
    assert!(matches!(
        wrong_pin.chat().completions().create(follow_up()).await,
        Err(Error::ProviderNotServed(_))
    ));
    router
        .with_options(RequestOptions::default().provider_order([alternative]))
        .chat()
        .completions()
        .create(follow_up())
        .await
        .unwrap();
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[1].provider, "google");
    let native = sent[1].body.to_string();
    assert!(native.contains(GEMINI_SIGNATURE));
    assert!(!native.contains(public_id));
}

#[tokio::test]
async fn hosted_gemini_restores_custom_tool_input_and_its_owned_result_through_chat() {
    let (options, codes) =
        observed(RequestOptions::default().fidelity(tokedex::FidelityPolicy::BestEffort));
    let upstream = Arc::new(Upstream::default());
    let router = Router::builder()
        .credentials(Arc::new(|name| {
            (name == "GEMINI_API_KEY").then(|| "fixture-key".into())
        }))
        .transport(upstream.clone())
        .custom_model(RouterCustomModel::on_provider(
            "team/hosted",
            "google",
            UPSTREAM,
        ))
        .build()
        .unwrap()
        .with_options(options);
    let user = json!({"role":"user","content":"look up example"});
    let request = |messages| -> tokedex::wire::ChatCompletionsRequest {
        serde_json::from_value(json!({"model":"team/hosted","messages":messages,
            "tools":[{"type":"custom","custom":{"name":"lookup"}}]}))
        .unwrap()
    };
    let first = router
        .chat()
        .completions()
        .create(request(vec![user.clone()]))
        .await
        .unwrap();
    let first = serde_json::to_value(first).unwrap();
    let call = &first["choices"][0]["message"]["tool_calls"][0];
    let public = call["id"].as_str().unwrap();
    assert!(public.starts_with("tokedex_public_tool_"));
    assert_eq!(call["custom"]["input"], "line 1\nline 2");
    let resume = |turn: &Value| {
        request(vec![
            user.clone(),
            json!({"role":"assistant","content":null,"tool_calls":[turn]}),
            json!({"role":"tool","tool_call_id":public,"content":"found"}),
        ])
    };
    let mut edited = call.clone();
    edited["custom"]["input"] = json!("edited");
    assert!(
        router
            .chat()
            .completions()
            .create(resume(&edited))
            .await
            .is_err()
    );
    assert_eq!(upstream.sent.lock().unwrap().len(), 1);
    router
        .chat()
        .completions()
        .create(resume(call))
        .await
        .unwrap();
    let requests = upstream.sent.lock().unwrap();
    assert_eq!(requests.len(), 2);
    let second = requests[1].body.to_string();
    assert!(!second.contains(public));
    assert!(
        second.contains("native-call")
            && second.contains("c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=")
            && !second.contains(GEMINI_SIGNATURE)
            && second.contains("found")
    );
    assert!(
        codes
            .lock()
            .unwrap()
            .iter()
            .any(|code| code.contains("provider.degradation.google.thought_signature_substituted"))
    );
}

fn bedrock_credentials(name: &str) -> Option<String> {
    match name {
        "AWS_BEDROCK_REGION" => Some("us-west-2".into()),
        "AWS_BEDROCK_ACCESS_KEY_ID" => Some("FIXTUREACCESSID".into()),
        "AWS_BEDROCK_SECRET_ACCESS_KEY" => Some("fixture-secret".into()),
        _ => None,
    }
}

#[tokio::test]
async fn hosted_bedrock_mantle_and_invoke_sign_their_own_reviewed_transports() {
    let transport = Arc::new(Upstream::default());
    let caller = |protocol| {
        Router::builder()
            .credentials(Arc::new(bedrock_credentials))
            .transport(transport.clone())
            .custom_model(
                RouterCustomModel::on_provider(
                    "team/hosted",
                    "amazon-bedrock",
                    "custom/model:revision",
                )
                .with_protocol(protocol),
            )
            .build()
            .unwrap()
    };
    let mantle = caller(RouterCustomProtocol::ChatCompletions);
    mantle.chat().completions().create(chat()).await.unwrap();
    let invoke = caller(RouterCustomProtocol::Messages {
        api_version: "2023-06-01".into(),
        max_output_tokens: 64,
    });
    invoke.messages().create(json!({"model":"team/hosted","max_tokens":32,"messages":[{"role":"user","content":"Hi"}]})).await.unwrap();
    let sent = transport.sent.lock().unwrap();
    assert_eq!(sent.len(), 2);
    assert_eq!(
        sent[0].url,
        "https://bedrock-mantle.us-west-2.api.aws/v1/chat/completions"
    );
    assert_eq!(sent[0].body["model"], "custom/model:revision");
    assert!(sent[0].headers["authorization"].contains("/us-west-2/bedrock-mantle/aws4_request"));
    assert_eq!(
        sent[1].url,
        "https://bedrock-runtime.us-west-2.amazonaws.com/model/custom%2Fmodel%3Arevision/invoke"
    );
    assert!(sent[1].body.get("model").is_none());
    assert_eq!(sent[1].body["anthropic_version"], "bedrock-2023-05-31");
    assert!(sent[1].headers["authorization"].contains("/us-west-2/bedrock/aws4_request"));
}

#[tokio::test]
async fn hosted_bedrock_converse_signs_the_reviewed_model_path_and_lists_only_responses() {
    let upstream = Arc::new(Upstream::default());
    let router = Router::builder()
        .credentials(Arc::new(bedrock_credentials))
        .transport(upstream.clone())
        .custom_model(
            RouterCustomModel::on_provider(
                "team/hosted",
                "amazon-bedrock",
                "custom/model:revision",
            )
            .with_protocol(RouterCustomProtocol::BedrockConverse),
        )
        .build()
        .unwrap();

    let rows = router.models().list().await.unwrap();
    assert_eq!(
        rows.iter()
            .filter(|row| row.id == "team/hosted")
            .map(|row| row.client_dialect_id.as_str())
            .collect::<Vec<_>>(),
        ["openai.responses"]
    );
    let request = tokedex::wire::ResponsesRequest::new("team/hosted", "Hi");
    router.responses().create(request).await.unwrap();
    assert!(router.chat().completions().create(chat()).await.is_err());
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(
        sent[0].url,
        "https://bedrock-runtime.us-west-2.amazonaws.com/model/custom%2Fmodel%3Arevision/converse"
    );
    assert!(sent[0].headers["authorization"].starts_with("AWS4-HMAC-SHA256 "));
    assert!(sent[0].headers["authorization"].contains("/us-west-2/bedrock/aws4_request"));
    assert!(sent[0].body.get("model").is_none());
}

#[test]
fn a_provider_hosted_model_takes_no_key_and_needs_a_provider_that_can_host_it() {
    let mut keyed = RouterCustomModel::on_provider("team/hosted", "no-such-provider", UPSTREAM);
    keyed.api_key = Some("inline".into());
    for model in [
        keyed,
        RouterCustomModel::on_provider("team/hosted", "no-such-provider", UPSTREAM),
    ] {
        assert!(
            Router::builder()
                .credentials(Arc::new(|_| None))
                .custom_model(model)
                .build()
                .is_err()
        );
    }
}

#[test]
fn a_hosted_only_protocol_cannot_borrow_a_server_url() {
    for protocol in [
        RouterCustomProtocol::GoogleGenerateContent,
        RouterCustomProtocol::BedrockConverse,
    ] {
        assert!(
            Router::builder()
                .credentials(Arc::new(|_| None))
                .custom_model(
                    RouterCustomModel::new("team/hosted", "https://synthetic.invalid")
                        .with_protocol(protocol)
                )
                .build()
                .is_err()
        );
    }
}

#[test]
fn a_provider_hosted_model_defaults_to_its_providers_only_api() {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let providers: BTreeSet<String> = catalogue.compiled()["deployments"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|deployment| deployment["providerId"].as_str().map(str::to_owned))
        .collect();
    let (mut defaulted, mut asked) = (0, 0);
    for provider in providers {
        match Router::builder()
            .credentials(Arc::new(|_| None))
            .custom_model(RouterCustomModel::on_provider(
                "team/hosted",
                &provider,
                UPSTREAM,
            ))
            .build()
        {
            Ok(_) => defaulted += 1,
            Err(error) if error.to_string().contains("choose the protocol") => asked += 1,
            Err(_) => {}
        }
    }
    assert!(
        defaulted > 0 && asked == 0,
        "{defaulted} defaulted, {asked} asked"
    );
}

#[derive(Default)]
struct MessagesUpstream {
    tool_turn: bool,
    sent: Mutex<Vec<Value>>,
}

#[async_trait]
impl HttpTransport for MessagesUpstream {
    async fn send(
        &self,
        request: HttpRequest,
        _context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let model = request.body["model"].clone();
        self.sent.lock().unwrap().push(request.body);
        Ok(HttpResponse::bytes(
            200,
            json!({"id":"msg_hosted","type":"message","role":"assistant","model":model,
                "content":if self.tool_turn {json!([{"type":"thinking","thinking":"private","signature":"opaque"},{"type":"tool_use","id":"lookup-id","name":"lookup","input":{}}])}else{json!([{"type":"text","text":"seen"}])},"stop_reason":if self.tool_turn {"tool_use"}else{"end_turn"},"stop_sequence":null,
                "usage":{"input_tokens":3,"output_tokens":1}})
            .to_string(),
        ))
    }
}

fn hosted_messages_fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../../conformance/sdk-runtime/hosted-messages.v1.json"
    ))
    .unwrap()
}

fn hosted_messages(provider: &str) -> RouterCustomModel {
    RouterCustomModel::on_provider("team/hosted", provider, UPSTREAM).with_protocol(
        RouterCustomProtocol::Messages {
            api_version: "2023-06-01".into(),
            max_output_tokens: 64,
        },
    )
}

#[test]
fn messages_providers_offer_their_reviewed_native_apis_at_the_compatible_origin() {
    let catalogue = Catalogue::bundled().unwrap();
    let active: Vec<_> = catalogue.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|d| d["enabled"] == true)
        .collect();
    let serves = |d: &Value, dialect: &str| {
        d["operations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|op| op["providerDialectId"] == dialect)
    };
    let providers: BTreeSet<_> = active
        .iter()
        .filter(|d| serves(d, "anthropic.messages"))
        .map(|d| d["providerId"].as_str().unwrap())
        .collect();
    assert!(!providers.is_empty());
    for provider in providers {
        let origin = catalogue.facts()["openAiCompatibleHosts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["providerId"] == provider)
            .map(|row| &row["origin"]);
        for (dialect, protocol) in [
            (
                "openai.chat-completions",
                RouterCustomProtocol::ChatCompletions,
            ),
            ("openai.responses", RouterCustomProtocol::Responses),
            (
                "anthropic.messages",
                RouterCustomProtocol::Messages {
                    api_version: "2023-06-01".into(),
                    max_output_tokens: 64,
                },
            ),
        ] {
            let expected = active.iter().any(|d| {
                d["providerId"] == provider
                    && (dialect == "anthropic.messages"
                        || origin.is_none_or(|o| *o == d["providerApiOrigin"]))
                    && serves(d, dialect)
            });
            let result = Router::builder()
                .credentials(Arc::new(|_| None))
                .custom_model(
                    RouterCustomModel::on_provider("team/hosted", provider, UPSTREAM)
                        .with_protocol(protocol),
                )
                .build();
            if expected {
                result.unwrap();
            } else {
                assert!(
                    result
                        .err()
                        .unwrap()
                        .to_string()
                        .contains("cannot serve a custom model on"),
                    "{provider} {dialect}"
                );
            }
        }
    }
}

#[tokio::test]
async fn a_messages_only_member_without_a_limit_does_not_block_a_pinned_chat_member() {
    let catalogue = Catalogue::bundled().unwrap();
    let deployments = catalogue.compiled()["deployments"].as_array().unwrap();
    let provider = deployments
        .iter()
        .filter(|d| d["enabled"] == true && d["slots"].is_null())
        .find(|d| {
            d["operations"]
                .as_array()
                .unwrap()
                .iter()
                .any(|op| op["providerDialectId"] == "anthropic.messages")
                && !deployments.iter().any(|other| {
                    other["providerId"] == d["providerId"]
                        && other["enabled"] == true
                        && other["operations"].as_array().unwrap().iter().any(|op| {
                            matches!(
                                op["providerDialectId"].as_str(),
                                Some("openai.responses" | "openai.chat-completions")
                            )
                        })
                })
        })
        .expect("a Messages-only provider")["providerId"]
        .as_str()
        .unwrap();
    let (chat_host, _, _) = hosting_provider();
    let upstream = Arc::new(Upstream::default());
    let router = Router::builder()
        .credentials(Arc::new(|_| Some("fixture-key".into())))
        .custom_model(RouterCustomModel::on_provider(
            "team/hosted",
            provider,
            UPSTREAM,
        ))
        .custom_model(
            RouterCustomModel::on_provider("team/hosted", &chat_host, UPSTREAM)
                .with_protocol(RouterCustomProtocol::ChatCompletions),
        )
        .transport(upstream.clone())
        .build()
        .unwrap();
    router
        .with_options(RequestOptions::default().providers([chat_host.clone()]))
        .chat()
        .completions()
        .create(chat())
        .await
        .unwrap();
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert!(sent[0].url.ends_with("/chat/completions"));
}

#[tokio::test]
async fn a_pinned_declaration_keeps_history_on_its_uncapped_api() {
    let catalogue = Catalogue::bundled().unwrap();
    let host = |key: &str| {
        catalogue.compiled()["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| {
                item["enabled"] == true && item["credentialResolverRef"]["reference"] == key
            })
            .unwrap()["providerId"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let responses = host("AZURE_API_KEY");
    let chat = host("DEEPINFRA_API_KEY");
    for (provider, endpoint) in [(&responses, "/responses"), (&chat, "/chat/completions")] {
        let upstream = Arc::new(Upstream::default());
        let router = Router::builder()
            .credentials(Arc::new(|name: &str| match name {
                "AZURE_RESOURCE_NAME" => Some("fixture-resource".into()),
                "AZURE_API_KEY" | "DEEPINFRA_API_KEY" => Some("fixture-key".into()),
                _ => None,
            }))
            .custom_model(RouterCustomModel::on_provider(
                "team/hosted",
                &responses,
                UPSTREAM,
            ))
            .custom_model(RouterCustomModel::on_provider(
                "team/hosted",
                &chat,
                UPSTREAM,
            ))
            .transport(upstream.clone())
            .build()
            .unwrap()
            .with_options(RequestOptions::default().providers([provider.clone()]));
        let first = router.responses().create(serde_json::from_value::<tokedex::wire::ResponsesRequest>(
            json!({"model":"team/hosted","input":"remember this","max_output_tokens":64,"store":true})
        ).unwrap()).await.unwrap();
        router.responses().create(serde_json::from_value::<tokedex::wire::ResponsesRequest>(
            json!({"model":"team/hosted","input":"continue","previous_response_id":first.id})
        ).unwrap()).await.unwrap();
        let sent = upstream.sent.lock().unwrap();
        assert_eq!(sent.len(), 2);
        assert!(sent.iter().all(|call| call.provider == *provider));
        assert!(sent[0].url.ends_with("/messages"));
        assert!(sent[1].url.ends_with(endpoint));
        assert!(sent[1].body.to_string().contains("remember this"));
        assert!(sent[1].body.get("previous_response_id").is_none());
    }
}

#[tokio::test]
async fn bearer_messages_tool_history_uses_chat_only_for_passthrough() {
    let catalogue = Catalogue::bundled().unwrap();
    let active: Vec<_> = catalogue.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|d| d["enabled"] == true && d["slots"].is_null())
        .collect();
    let messages = active
        .iter()
        .find(|d| {
            d["operations"].as_array().unwrap().iter().any(|op| {
                op["providerDialectId"] == "anthropic.messages"
                    && op["authProfileId"].as_str().unwrap().ends_with(".bearer")
            })
        })
        .unwrap();
    let provider = messages["providerId"].as_str().unwrap();
    let upstream = Arc::new(Upstream::default());
    let router = Router::builder()
        .credentials(Arc::new(|_| Some("fixture-key".into())))
        .custom_model(RouterCustomModel::on_provider(
            "team/hosted",
            provider,
            UPSTREAM,
        ))
        .custom_model(
            RouterCustomModel::on_provider("team/ceiling", provider, UPSTREAM).with_protocol(
                RouterCustomProtocol::Messages {
                    api_version: "2023-06-01".into(),
                    max_output_tokens: 9000,
                },
            ),
        )
        .transport(upstream.clone())
        .build()
        .unwrap();
    let observed = Arc::new(Mutex::new(Vec::new()));
    let served = observed.clone();
    let caller = router.with_options(
        RequestOptions::default()
            .on_served(move |event| served.lock().unwrap().push(event.clone())),
    );
    caller
        .chat()
        .completions()
        .create(
            serde_json::from_value::<tokedex::wire::ChatCompletionsRequest>(json!({
                "model":"team/hosted","messages":[{"role":"user","content":"hi"}],"max_tokens":8000
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    caller.chat().completions().create(chat()).await.unwrap();
    caller
        .chat()
        .completions()
        .create(chat_model("team/ceiling"))
        .await
        .unwrap();
    {
        let calls = upstream.sent.lock().unwrap();
        assert!(calls[0].url.ends_with("/messages"));
        assert_eq!(calls[0].body["max_tokens"], 8000);
        assert!(calls[1].url.ends_with("/chat/completions"));
        assert!(calls[1].body.get("max_tokens").is_none());
        assert_eq!(
            observed.lock().unwrap()[1].api_selection.as_deref(),
            Some("openai.chat-completions because Messages requires an output limit")
        );
        assert_eq!(calls[2].body["max_tokens"], 9000);
    }
    let host = upstream.sent.lock().unwrap()[2].provider.clone();
    upstream.failures.lock().unwrap().insert(host, 404);
    let error = caller
        .chat()
        .completions()
        .create(chat_model("team/ceiling"))
        .await
        .unwrap_err()
        .to_string();
    assert!(
        error.contains("anthropic.messages") && error.contains("with_protocol"),
        "{error}"
    );
    assert_eq!(upstream.sent.lock().unwrap().len(), 4);
    upstream.failures.lock().unwrap().clear();
    let first = caller.responses().create(serde_json::from_value::<tokedex::wire::ResponsesRequest>(
        json!({"model":"team/hosted","input":"remember this","max_output_tokens":64,"store":true})
    ).unwrap()).await.unwrap();
    caller.responses().create(serde_json::from_value::<tokedex::wire::ResponsesRequest>(
        json!({"model":"team/hosted","input":"continue","previous_response_id":first.id,"max_output_tokens":null})
    ).unwrap()).await.unwrap();
    {
        let sent = upstream.sent.lock().unwrap();
        let last = sent.last().unwrap();
        assert!(last.url.ends_with("/chat/completions"));
        assert!(last.body["messages"].to_string().contains("remember this"));
        assert!(
            observed
                .lock()
                .unwrap()
                .last()
                .unwrap()
                .api_selection
                .is_some()
        );
    }
    for declared in [true, false] {
        let protocol = if declared {
            "anthropic.messages"
        } else {
            "openai.chat-completions"
        };
        let target = active
            .iter()
            .find(|d| {
                d["providerId"] == provider
                    && d["operations"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|op| op["providerDialectId"] == protocol)
            })
            .unwrap();
        let key = target["credentialResolverRef"]["reference"]
            .as_str()
            .unwrap()
            .to_owned();
        let upstream = Arc::new(Upstream::default());
        let mut builder = Router::builder()
            .transport(upstream.clone())
            .credentials(Arc::new(move |name: &str| {
                (name == key).then(|| "fixture-key".into())
            }));
        if declared {
            builder = builder.custom_model(hosted_messages(provider));
        }
        let router = builder.build().unwrap();
        let caller = router.with_options(RequestOptions::default().providers([provider]));
        let mut body = hosted_messages_fixture()["followUp"].clone();
        body["model"] = json!("team/hosted");
        let request =
            || serde_json::from_value::<tokedex::wire::MessagesRequest>(body.clone()).unwrap();
        caller.messages().create(request()).await.unwrap();
        let mut stream = caller.messages().stream(request());
        let mut received = false;
        while let Some(event) = stream.next().await {
            event.unwrap();
            received = true;
        }
        assert!(received);
        let sent = upstream.sent.lock().unwrap();
        assert_eq!(sent.len(), 2);
        for call in sent.iter() {
            assert!(call.url.starts_with(&format!(
                "{}/",
                target["providerApiOrigin"].as_str().unwrap()
            )));
            assert!(call.url.ends_with(if declared {
                "/messages"
            } else {
                "/chat/completions"
            }));
            assert_eq!(call.headers["authorization"], "Bearer fixture-key");
            assert!(!call.headers.contains_key("x-api-key"));
            assert_eq!(
                call.body["model"],
                if declared { UPSTREAM } else { "team/hosted" }
            );
            assert!(call.body["tools"].to_string().contains("lookup"));
            assert!(call.body["messages"].to_string().contains("found"));
        }
    }
}

#[tokio::test]
async fn hosted_messages_forwards_adaptive_and_schema_despite_reviewed_losses() {
    let catalogue = Catalogue::bundled().unwrap();
    let mut hosts = BTreeMap::<&str, Vec<(&Value, &Value)>>::new();
    for deployment in catalogue.compiled()["deployments"].as_array().unwrap() {
        if deployment["enabled"] != true || !deployment["slots"].is_null() {
            continue;
        }
        for op in deployment["operations"].as_array().unwrap() {
            if op["providerDialectId"] == "anthropic.messages" {
                hosts
                    .entry(deployment["providerId"].as_str().unwrap())
                    .or_default()
                    .push((deployment, op));
            }
        }
    }
    let schema = hosted_messages_fixture()["schema"].clone();
    let format = json!({"type":"json_schema","schema":schema});
    let messages = json!([{"role":"user","content":"hi"}]);
    let mut covered = BTreeSet::new();
    for (provider, siblings) in hosts {
        let shared = |id: &str| {
            siblings.iter().all(|(_, op)| {
                op["fidelityAdmission"]["degradationDecisions"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|rule| rule["degradationId"] == id)
            })
        };
        let adaptive = shared("approximate-adaptive-thinking-manual-budget");
        let schema_loss = shared("forward-unhonoured-json-schema");
        let budget = shared("forward-unhonoured-thinking-budget");
        if !adaptive && !schema_loss && !budget {
            continue;
        }
        let upstream = Arc::new(MessagesUpstream::default());
        let model = hosted_messages(provider).with_protocol(RouterCustomProtocol::Messages {
            api_version: "2023-06-01".into(),
            max_output_tokens: 4096,
        });
        let router = Router::builder()
            .transport(upstream.clone())
            .credentials(Arc::new(|_| Some("fixture-key".into())))
            .custom_model(model)
            .build()
            .unwrap();
        let (options, codes) =
            observed(RequestOptions::default().fidelity(tokedex::FidelityPolicy::BestEffort));
        let client = router.with_options(options);
        if budget {
            let thinking = json!({"type":"enabled","budget_tokens":1024});
            for policy in [
                tokedex::FidelityPolicy::BestEffort,
                tokedex::FidelityPolicy::Strict,
            ] {
                let (options, losses) = observed(RequestOptions::default().fidelity(policy));
                let client = router.with_options(options);
                for requested in [true, false] {
                    let mut request = json!({
                        "model":"team/hosted","max_tokens":4096,"messages":messages
                    });
                    if requested {
                        request["thinking"] = thinking.clone();
                    }
                    client
                        .messages()
                        .create(
                            serde_json::from_value::<tokedex::wire::MessagesRequest>(request)
                                .unwrap(),
                        )
                        .await
                        .unwrap();
                    let sent = upstream.sent.lock().unwrap().pop().unwrap();
                    assert_eq!(
                        sent.get("thinking"),
                        requested.then_some(&thinking),
                        "{provider}"
                    );
                }
                assert!(losses.lock().unwrap().is_empty(), "{provider}");
            }
            covered.insert("manual");
        }
        if adaptive {
            for policy in [
                tokedex::FidelityPolicy::BestEffort,
                tokedex::FidelityPolicy::Strict,
            ] {
                let (options, losses) = observed(RequestOptions::default().fidelity(policy));
                router.with_options(options).messages().create(serde_json::from_value::<tokedex::wire::MessagesRequest>(json!({
                    "model":"team/hosted","max_tokens":4096,"messages":messages,"thinking":{"type":"adaptive"}
                })).unwrap()).await.unwrap();
                assert_eq!(
                    upstream.sent.lock().unwrap().pop().unwrap()["thinking"],
                    json!({"type":"adaptive"}),
                    "{provider}"
                );
                assert!(losses.lock().unwrap().is_empty(), "{provider}");
            }
            covered.insert("adaptive");
        }
        if schema_loss {
            client.messages().create(serde_json::from_value::<tokedex::wire::MessagesRequest>(json!({
                "model":"team/hosted","max_tokens":64,"messages":messages,"output_config":{"format":format}
            })).unwrap()).await.unwrap();
            client.chat().completions().create(serde_json::from_value::<tokedex::wire::ChatCompletionsRequest>(json!({
                "model":"team/hosted","messages":messages,"response_format":{"type":"json_schema","json_schema":{"name":"result","schema":schema,"strict":true}}
            })).unwrap()).await.unwrap();
            client.responses().create(serde_json::from_value::<tokedex::wire::ResponsesRequest>(json!({
                "model":"team/hosted","input":"hi","store":false,"text":{"format":{"type":"json_schema","name":"result","schema":schema,"strict":true}}
            })).unwrap()).await.unwrap();
            let sent = upstream.sent.lock().unwrap();
            assert_eq!(sent.len(), 3);
            for call in sent.iter() {
                assert_eq!(
                    call["output_config"],
                    json!({"format":format}),
                    "{provider}"
                );
            }
            covered.insert(
                if siblings[0].1["authProfileId"]
                    .as_str()
                    .unwrap()
                    .ends_with(".bearer")
                {
                    "bearer"
                } else {
                    "api-key"
                },
            );
        }
        assert!(codes.lock().unwrap().is_empty(), "{provider}");
    }
    assert_eq!(
        covered,
        BTreeSet::from(["adaptive", "manual", "bearer", "api-key"])
    );
}

fn can_host_messages(provider: &str) -> bool {
    Router::builder()
        .credentials(Arc::new(|_| None))
        .custom_model(hosted_messages(provider))
        .build()
        .is_ok()
}

/// A Messages host that accepts x-api-key, also eligible for passthrough.
fn messages_hosting_provider() -> String {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let providers: BTreeSet<String> = catalogue.compiled()["deployments"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|deployment| {
            deployment["slots"].is_null()
                && deployment["nativeTransport"].is_null()
                && deployment["operations"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|op| {
                        op["providerDialectId"] == "anthropic.messages"
                            && catalogue.facts()["staticAuthProfiles"]
                                [op["authProfileId"].as_str().unwrap()]["header"]
                                == "x-api-key"
                    })
        })
        .filter_map(|deployment| deployment["providerId"].as_str().map(str::to_owned))
        .collect();
    providers
        .into_iter()
        .find(|provider| can_host_messages(provider))
        .expect("an installed provider can host a custom model on Messages")
}

#[tokio::test]
async fn provider_hosted_messages_forwards_adaptive_effort_and_explicit_off() {
    let provider = messages_hosting_provider();
    let upstream = Arc::new(MessagesUpstream::default());
    let router = Router::builder()
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "provider-key".to_owned())
        }))
        .transport(upstream.clone())
        .custom_model(
            hosted_messages(&provider).with_protocol(RouterCustomProtocol::Messages {
                api_version: "2023-06-01".into(),
                max_output_tokens: 2048,
            }),
        )
        .build()
        .unwrap();
    let mut request = json!({
        "model":"team/hosted", "max_tokens":32,
        "messages":[{"role":"user", "content":"hi"}],
        "thinking":{"type":"adaptive"},
        "output_config":{"effort":"high"},
    });
    router
        .messages()
        .create(serde_json::from_value::<tokedex::wire::MessagesRequest>(request.clone()).unwrap())
        .await
        .unwrap();
    request.as_object_mut().unwrap().remove("output_config");
    router
        .messages()
        .create(serde_json::from_value::<tokedex::wire::MessagesRequest>(request.clone()).unwrap())
        .await
        .unwrap();
    request["max_tokens"] = json!(2048);
    request["thinking"] = json!({"type":"enabled", "budget_tokens":1024});
    router
        .messages()
        .create(serde_json::from_value::<tokedex::wire::MessagesRequest>(request.clone()).unwrap())
        .await
        .unwrap();
    request["thinking"] = json!({"type":"disabled"});
    router
        .messages()
        .create(serde_json::from_value::<tokedex::wire::MessagesRequest>(request).unwrap())
        .await
        .unwrap();
    let translated: tokedex::wire::ResponsesRequest = serde_json::from_value(json!({
        "model":"team/hosted", "input":"hi", "max_output_tokens":2048, "store":false,
        "reasoning":{"mode":"manual", "budget_tokens":1024},
    }))
    .unwrap();
    router.responses().create(translated).await.unwrap();
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(sent[0]["thinking"], json!({"type": "adaptive"}));
    assert_eq!(sent[0]["output_config"], json!({"effort": "high"}));
    assert_eq!(sent[1]["thinking"], json!({"type": "adaptive"}));
    assert!(sent[1].get("output_config").is_none());
    assert_eq!(
        sent[2]["thinking"],
        json!({"type":"enabled", "budget_tokens":1024})
    );
    assert_eq!(sent[3]["thinking"], json!({"type": "disabled"}));
    assert_eq!(
        sent[4]["thinking"],
        json!({"type":"enabled", "budget_tokens":1024})
    );
}

#[tokio::test]
async fn a_provider_hosted_messages_model_takes_only_the_media_it_declares() {
    let provider = messages_hosting_provider();
    let request = || -> tokedex::wire::MessagesRequest {
        serde_json::from_value(json!({"model":"team/hosted","max_tokens":32,"messages":[{"role":"user","content":[
            {"type":"image","source":{"type":"base64","media_type":"image/png","data":"iVBORw0KGgo="}},
            {"type":"text","text":"describe"}]}]}))
        .unwrap()
    };
    for declared in [true, false] {
        let upstream = Arc::new(MessagesUpstream::default());
        let model = if declared {
            hosted_messages(&provider).with_inputs([RouterCustomInput::Image])
        } else {
            hosted_messages(&provider)
        };
        let router = Router::builder()
            .credentials(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "provider-key".to_owned())
            }))
            .transport(upstream.clone())
            .custom_model(model)
            .build()
            .unwrap();
        let result = router.messages().create(request()).await;
        let sent = upstream.sent.lock().unwrap();
        if declared {
            result.unwrap();
            assert_eq!(sent[0]["messages"][0]["content"][0]["type"], "image");
        } else {
            assert!(result.is_err());
            assert!(sent.is_empty(), "refused before dispatch");
        }
    }
}

#[derive(Default)]
struct ResponsesUpstream {
    sent: Mutex<Vec<Value>>,
}

#[async_trait]
impl HttpTransport for ResponsesUpstream {
    async fn send(
        &self,
        request: HttpRequest,
        _context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let model = request.body["model"].clone();
        let turn = {
            let mut sent = self.sent.lock().unwrap();
            sent.push(request.body);
            sent.len()
        };
        Ok(HttpResponse::bytes(
            200,
            json!({"id":format!("resp_hosted_{turn}"),"object":"response","model":model,"status":"completed",
                "output":[{"id":format!("msg_hosted_{turn}"),"type":"message","role":"assistant","status":"completed",
                    "content":[{"type":"output_text","text":format!("turn {turn}"),"annotations":[]}]}],
                "usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}})
            .to_string(),
        ))
    }
}

#[tokio::test]
async fn hosted_responses_forwards_reviewed_summary_and_context_without_adding_effort() {
    let upstream = Arc::new(ResponsesUpstream::default());
    let router = Router::builder()
        .credentials(Arc::new(|name| {
            (name == "OPENAI_API_KEY").then(|| "fixture-key".into())
        }))
        .transport(upstream.clone())
        .custom_model(
            RouterCustomModel::on_provider("team/hosted", "openai", UPSTREAM)
                .with_protocol(RouterCustomProtocol::Responses),
        )
        .build()
        .unwrap();
    let request: tokedex::wire::ResponsesRequest = serde_json::from_value(json!({
        "model":"team/hosted","input":"hi","store":false,
        "reasoning":{"summary":"concise", "context":"all_turns"},
    }))
    .unwrap();
    router.responses().create(request).await.unwrap();
    for streaming in [false, true] {
        let request: tokedex::wire::ResponsesRequest = serde_json::from_value(json!({
            "model":"team/hosted", "input":"hi", "store":false,
            "reasoning":{"effort":"low", "vendor_hint":"fixture"},
        }))
        .unwrap();
        let error = if streaming {
            router
                .responses()
                .stream(request)
                .next()
                .await
                .unwrap()
                .err()
        } else {
            router.responses().create(request).await.err()
        };
        let sent = upstream.sent.lock().unwrap();
        assert_eq!(
            sent.len(),
            1,
            "outbound reasoning: {}",
            sent.last().unwrap()["reasoning"]
        );
        let error = error.expect("the custom route refuses extra reasoning fields");
        assert!(
            error.to_string().contains("$.reasoning.extensions"),
            "{error}"
        );
    }
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(
        sent[0]["reasoning"],
        json!({"summary":"concise", "context":"all_turns"})
    );
}

#[tokio::test]
async fn a_provider_hosted_model_continues_a_stored_conversation_under_its_provider_account() {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let hosted = |provider: &str| {
        RouterCustomModel::on_provider("team/hosted", provider, UPSTREAM)
            .with_protocol(RouterCustomProtocol::Responses)
    };
    let provider = catalogue.compiled()["deployments"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|deployment| deployment["providerId"].as_str().map(str::to_owned))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .find(|provider| {
            Router::builder()
                .credentials(Arc::new(|_| None))
                .custom_model(hosted(provider))
                .build()
                .is_ok()
        })
        .expect("an installed provider can host a custom model on Responses");
    let upstream = Arc::new(ResponsesUpstream::default());
    let router = Router::builder()
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "provider-key".to_owned())
        }))
        .transport(upstream.clone())
        .custom_model(hosted(&provider))
        .build()
        .unwrap();
    let first: tokedex::wire::ResponsesRequest =
        serde_json::from_value(json!({"model":"team/hosted","input":"first"})).unwrap();
    let first = router.responses().create(first).await.unwrap();
    let follow: tokedex::wire::ResponsesRequest = serde_json::from_value(
        json!({"model":"team/hosted","input":"second","previous_response_id":first.id}),
    )
    .unwrap();
    router.responses().create(follow).await.unwrap();
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(sent.len(), 2);
    // The Router sends the stored turn as history, never a provider continuation handle.
    assert!(sent[1].get("previous_response_id").is_none());
    assert!(sent[1]["input"].to_string().contains("first"));
}

/// A provider whose reviewed Chat API can host a custom model and whose every Chat
/// deployment approves dropping a Messages client's request metadata and a Responses
/// client's unbound reasoning effort, so the losses its API shares include both.
fn translating_chat_provider() -> String {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let deployments = catalogue.compiled()["deployments"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let approves = |operation: &Value, degradation: &str, client: &str| {
        operation["fidelityAdmission"]["degradationDecisions"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|decision| {
                decision["degradationId"] == degradation && decision["clientDialectId"] == client
            })
    };
    let providers: BTreeSet<String> = deployments
        .iter()
        .filter_map(|deployment| deployment["providerId"].as_str().map(str::to_owned))
        .collect();
    providers
        .into_iter()
        .find(|provider| {
            if chat_efforts(catalogue, provider).is_some() {
                return false;
            }
            let chat: Vec<&Value> = deployments
                .iter()
                .filter(|deployment| {
                    deployment["providerId"] == provider.as_str()
                        && deployment["slots"].is_null()
                        && deployment["nativeTransport"].is_null()
                })
                .flat_map(|deployment| deployment["operations"].as_array().into_iter().flatten())
                .filter(|operation| operation["providerDialectId"] == "openai.chat-completions")
                .collect();
            !chat.is_empty()
                && chat.iter().all(|operation| {
                    approves(operation, "drop-request-metadata", "anthropic.messages")
                        && approves(
                            operation,
                            "drop-unbound-reasoning-effort",
                            "openai.responses",
                        )
                })
                && Router::builder()
                    .credentials(Arc::new(|_| None))
                    .custom_model(
                        RouterCustomModel::on_provider("team/hosted", provider, UPSTREAM)
                            .with_protocol(RouterCustomProtocol::ChatCompletions),
                    )
                    .build()
                    .is_ok()
        })
        .expect("an installed Chat provider shares the metadata and reasoning losses")
}

/// The reported codes of every decision a call admits.
fn observed(options: RequestOptions) -> (RequestOptions, Arc<Mutex<Vec<String>>>) {
    let codes = Arc::new(Mutex::new(Vec::new()));
    let seen = codes.clone();
    let options = RequestOptions {
        on_fidelity_decision: Some(Arc::new(move |decision: tokedex::FidelityDecision| {
            seen.lock().unwrap().extend(
                decision
                    .degradations
                    .iter()
                    .map(|loss| serde_json::to_value(&loss.code).unwrap().to_string()),
            );
        })),
        ..options
    };
    (options, codes)
}

#[tokio::test]
async fn a_passthrough_model_uses_the_reviewed_provider_and_keeps_the_upstream_id_verbatim() {
    let (provider, credential, origin) = hosting_provider();
    let upstream_id = "passthrough/Accounts/project/model%2F Variant@latest";
    let model = upstream_id;
    let upstream = Arc::new(Upstream::default());
    let router = Router::builder()
        .credentials(Arc::new(move |name| {
            (name == credential).then(|| "provider-key".into())
        }))
        .transport(upstream.clone())
        .build()
        .unwrap();
    let observed = Arc::new(Mutex::new(Vec::new()));
    let served = observed.clone();
    let pinned = router.with_options(
        RequestOptions::default()
            .providers([provider.clone()])
            .on_served(move |observed| served.lock().unwrap().push(observed.clone())),
    );
    let response = pinned
        .chat()
        .completions()
        .create(chat_model(model))
        .await
        .unwrap();
    assert_eq!(response.model, model);
    assert_eq!(observed.lock().unwrap()[0].provider, provider);
    assert_eq!(observed.lock().unwrap()[0].upstream_model, upstream_id);
    assert!(
        router
            .models()
            .list()
            .await
            .unwrap()
            .iter()
            .all(|row| row.id != model)
    );

    let missing_scope = router.chat().completions().create(chat_model(model)).await;
    assert!(
        matches!(missing_scope, Err(Error::Routing(refused)) if refused.kind == GatewayErrorKind::NotFound)
    );
    let unkeyed = Router::builder()
        .providers([&provider])
        .credentials(Arc::new(|_| None))
        .transport(upstream.clone())
        .build()
        .unwrap();
    assert!(
        unkeyed
            .chat()
            .completions()
            .create(chat_model(model))
            .await
            .is_err()
    );
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert!(sent[0].url.starts_with(&origin));
    assert_eq!(sent[0].provider, provider);
    assert_eq!(sent[0].body["model"], upstream_id);
    assert_eq!(sent[0].headers["authorization"], "Bearer provider-key");
}

#[tokio::test]
async fn an_unknown_reserved_router_id_is_never_sent_to_a_provider() {
    let upstream = Arc::new(Upstream::default());
    let router = Router::builder()
        .providers(["fireworks"])
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        }))
        .transport(upstream.clone())
        .build()
        .unwrap();
    router
        .chat()
        .completions()
        .create(chat_model(UPSTREAM))
        .await
        .unwrap();

    let reserved = router
        .chat()
        .completions()
        .create(chat_model("aa/fixture-unlisted-router"))
        .await;
    let requests = upstream.sent.lock().unwrap();
    assert_eq!(
        requests.len(),
        1,
        "the reserved router ID reached the provider"
    );
    assert!(
        matches!(reserved, Err(Error::Routing(refused)) if refused.kind == GatewayErrorKind::NotFound)
    );
}

#[tokio::test]
async fn unlisted_routing_uses_default_override_header_and_failover_order() {
    let upstream = Arc::new(Upstream::default());
    let router = Router::builder()
        .providers(["fireworks", "deepinfra", "baseten"])
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        }))
        .transport(upstream.clone())
        .build()
        .unwrap();
    upstream
        .failures
        .lock()
        .unwrap()
        .insert("fireworks".into(), 503);
    router
        .chat()
        .completions()
        .create(chat_model(UPSTREAM))
        .await
        .unwrap();

    router
        .with_options(RequestOptions::default().provider_order(["baseten"]))
        .chat()
        .completions()
        .create(chat_model(UPSTREAM))
        .await
        .unwrap();
    router
        .with_options(RequestOptions::default().providers(["openai"]))
        .chat()
        .completions()
        .create(chat_model(UPSTREAM))
        .await
        .unwrap();
    router
        .with_options(
            RequestOptions::default()
                .headers([("x-tokedex-provider".into(), "baseten, deepinfra".into())]),
        )
        .chat()
        .completions()
        .create(chat_model(UPSTREAM))
        .await
        .unwrap();
    let header_only = Router::builder()
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        }))
        .transport(upstream.clone())
        .build()
        .unwrap()
        .with_options(
            RequestOptions::default()
                .headers([("x-tokedex-provider".into(), "baseten, deepinfra".into())]),
        );
    header_only
        .chat()
        .completions()
        .create(chat_model(UPSTREAM))
        .await
        .unwrap();
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(
        sent.iter()
            .map(|request| request.provider.as_str())
            .collect::<Vec<_>>(),
        [
            "fireworks",
            "deepinfra",
            "baseten",
            "openai",
            "deepinfra",
            "baseten"
        ]
    );
    assert!(sent.iter().all(|request| request.body["model"] == UPSTREAM));
}

#[tokio::test]
async fn unlisted_failover_honors_the_visit_budget_including_a_generic_404() {
    let upstream = Arc::new(Upstream::default());
    let router = Router::builder()
        .providers(["fireworks", "deepinfra", "baseten"])
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        }))
        .transport(upstream.clone())
        .build()
        .unwrap();
    for first_status in [503, 404] {
        upstream.failures.lock().unwrap().extend([
            ("fireworks".into(), first_status),
            ("deepinfra".into(), 429),
        ]);
        let error = router
            .chat()
            .completions()
            .create(chat_model(UPSTREAM))
            .await
            .unwrap_err();
        assert!(
            matches!(&error, Error::Router(error) if matches!(error.as_ref(), RouterError::Provider { status_code: Some(429), .. })),
            "{error:?}"
        );
        let mut sent = upstream.sent.lock().unwrap();
        assert_eq!(
            sent.iter()
                .map(|request| request.provider.as_str())
                .collect::<Vec<_>>(),
            ["fireworks", "deepinfra"]
        );
        sent.clear();
    }
}

#[tokio::test]
async fn unlisted_continuation_keeps_its_serving_deployment_after_provider_reorder() {
    let upstream = Arc::new(Upstream::default());
    let router = Router::builder()
        .providers(["fireworks", "deepinfra"])
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        }))
        .transport(upstream.clone())
        .build()
        .unwrap();
    let first = router
        .responses()
        .create(tokedex::wire::ResponsesRequest::new(UPSTREAM, "first turn"))
        .await
        .unwrap();
    let continued = || -> tokedex::wire::ResponsesRequest {
        serde_json::from_value(
            json!({"model": UPSTREAM, "input": "second turn", "previous_response_id": first.id}),
        )
        .unwrap()
    };
    router
        .with_options(RequestOptions::default().providers(["deepinfra", "fireworks"]))
        .responses()
        .create(continued())
        .await
        .unwrap();
    let error = router
        .with_options(RequestOptions::default().providers(["deepinfra"]))
        .responses()
        .create(continued())
        .await
        .unwrap_err();
    assert!(
        matches!(&error, Error::Routing(refused) if refused.kind == GatewayErrorKind::PreviousResponseNotFound),
        "{error:?}"
    );
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(sent.len(), 2);
    assert!(sent.iter().all(
        |request| request.provider == "fireworks" && request.url.ends_with("/chat/completions")
    ));
    assert!(sent[1].body["messages"].to_string().contains("first turn"));
}

#[tokio::test]
async fn unlisted_follow_ups_make_one_attempt_per_provider_and_stored_turns_stay_bound() {
    let upstream = Arc::new(Upstream::default());
    let router = Router::new(tokedex::RouterOptions {
        providers: Some(vec!["fireworks".into(), "deepinfra".into()]),
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        })),
        transport: Some(upstream.clone()),
        sleep: Some(Arc::new(|_| Box::pin(async {}))),
        ..Default::default()
    })
    .unwrap();
    let first = router
        .responses()
        .create(tokedex::wire::ResponsesRequest::new(UPSTREAM, "first turn"))
        .await
        .unwrap();
    upstream
        .failures
        .lock()
        .unwrap()
        .insert("fireworks".into(), 503);

    let history: tokedex::wire::ChatCompletionsRequest = serde_json::from_value(json!({
        "model": UPSTREAM, "messages": [
            {"role": "user", "content": "first turn"},
            {"role": "assistant", "content": "reply"},
            {"role": "user", "content": "second turn"}
        ]
    }))
    .unwrap();
    router.chat().completions().create(history).await.unwrap();

    let previous: tokedex::wire::ResponsesRequest = serde_json::from_value(json!({
        "model": UPSTREAM, "input": "second turn", "previous_response_id": first.id
    }))
    .unwrap();
    let failure = router.responses().create(previous).await.unwrap_err();
    assert!(
        matches!(&failure, Error::Router(error) if matches!(error.as_ref(), RouterError::Provider { status_code: Some(503), .. })),
        "{failure:?}"
    );
    assert_eq!(
        upstream
            .sent
            .lock()
            .unwrap()
            .iter()
            .map(|request| request.provider.as_str())
            .collect::<Vec<_>>(),
        ["fireworks", "fireworks", "deepinfra", "fireworks"]
    );
}

#[tokio::test]
async fn implicit_passthrough_stays_on_the_reviewed_static_key_apis() {
    let (provider, _, _) = hosting_provider();
    let upstream = Arc::new(Upstream::default());
    let router = Router::builder()
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        }))
        .transport(upstream.clone())
        .build()
        .unwrap();
    for unreviewed in ["azure", "amazon-bedrock", "google"] {
        let error = router
            .with_options(RequestOptions::default().providers([unreviewed]))
            .chat()
            .completions()
            .create(chat_model(UPSTREAM))
            .await
            .unwrap_err();
        assert!(
            matches!(&error, Error::Routing(refused) if refused.kind == GatewayErrorKind::NotFound),
            "{unreviewed}: {error:?}"
        );
    }
    let scoped = router.with_options(RequestOptions::default().providers([provider]));
    let mut gemini = scoped.generate_content().stream(
        UPSTREAM,
        json!({"contents":[{"role":"user","parts":[{"text":"Hi"}]}]}),
    );
    assert!(
        matches!(gemini.next().await, Some(Err(Error::Routing(refused))) if refused.kind == GatewayErrorKind::NotFound)
    );
    assert!(upstream.sent.lock().unwrap().is_empty());
}

#[tokio::test]
async fn passthrough_prefers_an_eligible_native_api_and_validates_raw_ids() {
    let provider = translating_chat_provider();
    let upstream = Arc::new(Upstream::default());
    let router = Router::builder()
        .providers([&provider])
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "provider-key".into())
        }))
        .transport(upstream.clone())
        .build()
        .unwrap();
    router
        .chat()
        .completions()
        .create(chat_model(UPSTREAM))
        .await
        .unwrap();
    router
        .responses()
        .create(tokedex::wire::ResponsesRequest::new(UPSTREAM, "hi"))
        .await
        .unwrap();
    for malformed in [
        " model",
        "model\u{85}",
        "\u{feff}model",
        "model\u{feff}",
        &"🦀".repeat(257),
    ] {
        let error = router
            .chat()
            .completions()
            .create(chat_model(malformed))
            .await
            .unwrap_err();
        assert!(
            matches!(&error, Error::Routing(refused) if refused.kind == GatewayErrorKind::BadRequest),
            "{malformed:?}: {error:?}"
        );
    }
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(sent.len(), 2);
    for request in sent.iter() {
        assert_eq!(request.provider, provider);
        assert!(request.url.ends_with("/chat/completions"));
    }
}

#[tokio::test]
async fn a_passthrough_model_uses_the_provider_hosted_fidelity_rules() {
    let provider = translating_chat_provider();
    let model = UPSTREAM;
    let upstream = Arc::new(Upstream::default());
    let router = Router::builder()
        .providers([&provider])
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "provider-key".to_owned())
        }))
        .transport(upstream.clone())
        .build()
        .unwrap();
    let request: tokedex::wire::MessagesRequest = serde_json::from_value(json!({
        "model": model, "max_tokens": 32, "metadata":{"user_id":"fixture-user"},
        "messages":[{"role":"user","content":"hi"}]
    }))
    .unwrap();
    let (options, codes) = observed(RequestOptions::default());
    let answer = router
        .with_options(options)
        .messages()
        .create(request.clone())
        .await
        .unwrap();
    assert_eq!(answer.model, model);
    assert!(
        codes
            .lock()
            .unwrap()
            .iter()
            .any(|code| code.contains("request_metadata_omitted"))
    );
    let strict =
        router.with_options(RequestOptions::default().fidelity(tokedex::FidelityPolicy::Strict));
    assert!(strict.messages().create(request).await.is_err());
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert!(sent[0].url.ends_with("/chat/completions"));
    assert_eq!(sent[0].body["model"], UPSTREAM);
    assert!(sent[0].body.get("metadata").is_none());
}

#[tokio::test]
async fn passthrough_messages_defaults_omitted_wire_limits_without_capping_explicit_limits() {
    let provider = messages_hosting_provider();
    let model = UPSTREAM;
    let upstream = Arc::new(MessagesUpstream::default());
    let router = Router::builder()
        .providers([&provider])
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "provider-key".into())
        }))
        .transport(upstream.clone())
        .build()
        .unwrap();
    let defaults = Arc::new(Mutex::new(Vec::new()));
    let notices = defaults.clone();
    let router = router.with_options(RequestOptions {
        on_fidelity_decision: Some(Arc::new(move |decision: tokedex::FidelityDecision| {
            notices.lock().unwrap().extend(
                decision
                    .issues
                    .into_iter()
                    .flatten()
                    .filter(|issue| {
                        issue.code.as_deref() == Some("provider.max_output_tokens.provider_default")
                    })
                    .filter_map(|issue| issue.reason),
            );
        })),
        ..RequestOptions::default()
    });
    router
        .chat()
        .completions()
        .create(chat_model(model))
        .await
        .unwrap();
    let request: tokedex::wire::MessagesRequest = serde_json::from_value(json!({
        "model": model, "max_tokens": 5000, "messages":[{"role":"user","content":"hi"}]
    }))
    .unwrap();
    let count = router
        .messages()
        .count_tokens(request.clone())
        .await
        .unwrap();
    assert!(count.estimated);
    assert!(count.input_tokens > 0);
    router.messages().create(request).await.unwrap();
    let first = router
        .responses()
        .create(tokedex::wire::ResponsesRequest::new(model, "first turn"))
        .await
        .unwrap();
    let follow: tokedex::wire::ResponsesRequest = serde_json::from_value(json!({
        "model": model, "max_output_tokens": 6000, "input": "second turn", "previous_response_id": first.id
    })).unwrap();
    router.responses().create(follow).await.unwrap();
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(sent.len(), 4);
    assert_eq!(sent[0]["max_tokens"], 4096);
    assert_eq!(sent[1]["max_tokens"], 5000);
    assert_eq!(sent[2]["max_tokens"], 4096);
    assert_eq!(sent[3]["max_tokens"], 6000);
    assert!(sent[3]["messages"].to_string().contains("first turn"));
    assert!(sent.iter().all(|body| body["model"] == UPSTREAM));
    let defaults = defaults.lock().unwrap();
    assert_eq!(defaults.len(), 2);
    assert!(
        defaults
            .iter()
            .all(|reason| reason.contains("4096-token passthrough default"))
    );
}

fn seal_authority(mut authority: Value) -> Value {
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    authority
}

#[tokio::test]
async fn declared_and_dormant_authority_addresses_take_precedence_over_unlisted_routing() {
    let (provider, _, _) = hosting_provider();
    let model = "passthrough/test-provider/dormant";
    let upstream = Arc::new(Upstream::default());
    let router = || {
        Router::builder()
            .providers([&provider])
            .credentials(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "provider-key".into())
            }))
            .transport(upstream.clone())
    };
    let catalogue = Catalogue::bundled().unwrap();
    let compiled = common::model_group_fixture(catalogue);
    let installed_claim = catalogue
        .model_groups()
        .iter()
        .filter_map(|group| group["publicModelId"].as_str())
        .find(|id| id.starts_with("aa/"))
        .expect("an installed router outside the fixture's authority");
    let error = router()
        .authority(compiled.clone())
        .build()
        .unwrap()
        .chat()
        .completions()
        .create(chat_model(installed_claim))
        .await
        .unwrap_err();
    assert!(
        matches!(&error, Error::Routing(refused) if refused.kind == GatewayErrorKind::NotFound)
    );
    for field in ["deploymentGroups", "modelGroups"] {
        let mut authority = compiled.clone();
        authority[field][0]["publicModelId"] = json!(model);
        authority[field][0]["enabled"] = json!(false);
        let error = router()
            .authority(seal_authority(authority))
            .build()
            .unwrap()
            .chat()
            .completions()
            .create(chat_model(model))
            .await
            .unwrap_err();
        assert!(
            matches!(&error, Error::Routing(refused) if refused.kind == GatewayErrorKind::NotFound),
            "{error:?}"
        );
    }
    assert!(upstream.sent.lock().unwrap().is_empty());
    router()
        .custom_model(
            RouterCustomModel::on_provider(model, &provider, UPSTREAM)
                .with_protocol(RouterCustomProtocol::ChatCompletions),
        )
        .build()
        .unwrap()
        .chat()
        .completions()
        .create(chat_model(model))
        .await
        .unwrap();
    assert_eq!(upstream.sent.lock().unwrap()[0].body["model"], UPSTREAM);
}

#[tokio::test]
async fn passthrough_cannot_shadow_reviewed_models_or_restore_disabled_provider_deployments() {
    let (provider, _, _) = hosting_provider();
    let catalogue = Catalogue::bundled().unwrap();
    let reviewed = catalogue.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|deployment| deployment["providerId"] == provider)
        .unwrap()["upstreamModelId"]
        .as_str()
        .unwrap();
    let upstream = Arc::new(Upstream::default());
    let router = || {
        Router::builder()
            .providers([&provider])
            .credentials(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "provider-key".into())
            }))
            .transport(upstream.clone())
    };
    let model = reviewed;
    let error = router()
        .build()
        .unwrap()
        .chat()
        .completions()
        .create(chat_model(model))
        .await
        .unwrap_err();
    assert!(
        matches!(&error, Error::Routing(refused) if refused.kind == GatewayErrorKind::NotFound)
    );
    assert!(error.to_string().contains("already serves"), "{error}");

    let mut narrowed = common::model_group_fixture(catalogue);
    for deployment in narrowed["deployments"].as_array_mut().unwrap() {
        if deployment["providerId"] == provider {
            deployment["enabled"] = json!(false);
        }
    }
    let model = UPSTREAM;
    let error = router()
        .authority(seal_authority(narrowed))
        .build()
        .unwrap()
        .chat()
        .completions()
        .create(chat_model(model))
        .await
        .unwrap_err();
    assert!(
        matches!(&error, Error::Routing(refused) if refused.kind == GatewayErrorKind::NotFound)
    );
    assert!(
        error.to_string().contains("no eligible reviewed API"),
        "{error}"
    );
    assert!(upstream.sent.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_provider_hosted_chat_model_answers_messages_and_responses_clients_through_its_chat_api()
{
    let provider = translating_chat_provider();
    let upstream = Arc::new(Upstream::default());
    let router = Router::builder()
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "provider-key".to_owned())
        }))
        .transport(upstream.clone())
        .custom_model(
            RouterCustomModel::on_provider("team/hosted", &provider, UPSTREAM)
                .with_protocol(RouterCustomProtocol::ChatCompletions),
        )
        .build()
        .unwrap();
    let messages = || -> tokedex::wire::MessagesRequest {
        serde_json::from_value(json!({"model":"team/hosted","max_tokens":32,
            "metadata":{"user_id":"fixture-user"},"messages":[{"role":"user","content":"hi"}]}))
        .unwrap()
    };
    let responses = || -> tokedex::wire::ResponsesRequest {
        serde_json::from_value(
            json!({"model":"team/hosted","input":"hi","reasoning":{"effort":"high"}}),
        )
        .unwrap()
    };

    // At its default best effort, each translated call takes only its shared loss.
    let (options, codes) = observed(RequestOptions::default());
    let lenient = router.with_options(options);
    let answer = lenient.messages().create(messages()).await.unwrap();
    assert_eq!(answer.model, "team/hosted");
    let answer = lenient.responses().create(responses()).await.unwrap();
    assert_eq!(answer.model, "team/hosted");
    {
        let sent = upstream.sent.lock().unwrap();
        assert_eq!(sent.len(), 2);
        for request in sent.iter() {
            assert!(
                request.url.ends_with("/chat/completions"),
                "{}",
                request.url
            );
            assert_eq!(request.provider, provider);
            assert_eq!(request.body["model"], UPSTREAM);
            assert!(request.body.get("metadata").is_none(), "{}", request.body);
            assert!(
                request.body.get("reasoning_effort").is_none(),
                "{}",
                request.body
            );
        }
    }
    let codes = codes.lock().unwrap().clone();
    assert!(
        codes
            .iter()
            .any(|code| code.contains("request_metadata_omitted"))
            && codes
                .iter()
                .any(|code| code.contains("reasoning_effort_omitted")),
        "{codes:?}"
    );

    // Strict takes no loss, so each is refused before any upstream call.
    let strict =
        router.with_options(RequestOptions::default().fidelity(tokedex::FidelityPolicy::Strict));
    assert!(strict.messages().create(messages()).await.is_err());
    assert!(strict.responses().create(responses()).await.is_err());
    assert_eq!(
        upstream.sent.lock().unwrap().len(),
        2,
        "refused before dispatch"
    );
}

#[tokio::test]
async fn a_hosted_messages_model_takes_a_chat_custom_tool_unless_the_caller_is_strict() {
    let mut approvals: BTreeMap<String, BTreeSet<bool>> = BTreeMap::new();
    let catalogue = Catalogue::bundled().unwrap();
    let rows = |value: &Value| value.as_array().cloned().unwrap_or_default();
    for deployment in rows(&catalogue.compiled()["deployments"]) {
        for operation in rows(&deployment["operations"]) {
            if operation["providerDialectId"] != "anthropic.messages" {
                continue;
            }
            let provider = deployment["providerId"].as_str().unwrap().to_owned();
            approvals.entry(provider).or_default().extend(
                rows(&operation["fidelityAdmission"]["degradationDecisions"])
                    .iter()
                    .filter(|decision| {
                        decision["clientDialectId"] == "openai.chat-completions"
                            && decision["when"]["semanticFeatureId"] == "operational.custom-tool"
                    })
                    .map(|decision| decision["defaultEligible"] != false),
            );
        }
    }
    let providers: Vec<_> = approvals
        .into_iter()
        .filter(|(provider, forms)| forms.len() == 2 && can_host_messages(provider))
        .map(|(provider, _)| provider)
        .collect();
    assert!(!providers.is_empty());
    let tools = json!([{"type":"custom","custom":{"name":"patch"}}]);
    let history = json!([{"role":"user","content":"Apply it."},
        {"role":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"custom","custom":{"name":"patch","input":"a patch"}}]},
        {"role":"tool","tool_call_id":"call_1","content":"applied"},{"role":"user","content":"Now the next one."}]);
    let turns = [
        json!({"model":"team/hosted","messages":[{"role":"user","content":"Apply it."}],"tools":tools}),
        json!({"model":"team/hosted","messages":history,"tools":tools}),
        json!({"model":"team/hosted","messages":history}),
    ];
    for provider in providers {
        let upstream = Arc::new(MessagesUpstream::default());
        let router = Router::builder()
            .credentials(Arc::new(|name: &str| {
                bedrock_credentials(name).or_else(|| {
                    (!name.starts_with("AWS_") && !name.ends_with("_WORKLOAD_IDENTITY"))
                        .then(|| "provider-key".to_owned())
                })
            }))
            .transport(upstream.clone())
            .custom_model(hosted_messages(&provider))
            .build()
            .unwrap();
        for turn in &turns {
            for fidelity in [
                None,
                Some(tokedex::FidelityPolicy::BestEffort),
                Some(tokedex::FidelityPolicy::Strict),
            ] {
                let strict = fidelity == Some(tokedex::FidelityPolicy::Strict);
                let (options, codes) = observed(RequestOptions {
                    fidelity,
                    ..Default::default()
                });
                let request: tokedex::wire::ChatCompletionsRequest =
                    serde_json::from_value(turn.clone()).unwrap();
                let outcome = router
                    .with_options(options)
                    .chat()
                    .completions()
                    .create(request)
                    .await;
                let calls = std::mem::take(&mut *upstream.sent.lock().unwrap()).len();
                assert_eq!(outcome.is_ok(), !strict, "{provider} {turn}");
                assert_eq!(calls, usize::from(!strict), "{provider} {turn}");
                if !strict {
                    assert_eq!(
                        *codes.lock().unwrap(),
                        ["\"provider.degradation.anthropic.custom_tool_as_string_function\""],
                        "{provider} {turn}"
                    );
                }
            }
        }
    }
}

#[tokio::test]
async fn a_provider_hosted_messages_model_answers_a_chat_client_with_its_declared_maximum() {
    let provider = messages_hosting_provider();
    let upstream = Arc::new(MessagesUpstream::default());
    let router = Router::builder()
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "provider-key".to_owned())
        }))
        .transport(upstream.clone())
        .custom_model(hosted_messages(&provider))
        .build()
        .unwrap();
    let response = router.chat().completions().create(chat()).await.unwrap();
    assert_eq!(
        response.choices[0].message.content,
        Some(tokedex::wire::Content::Text("seen".into()))
    );
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["model"], UPSTREAM);
    assert_eq!(sent[0]["max_tokens"], 64);
    assert_eq!(sent[0]["messages"][0]["role"], "user");
}

#[tokio::test]
async fn a_provider_hosted_model_is_listed_on_every_client_api_and_a_server_model_on_its_own() {
    let (provider, _, _) = hosting_provider();
    let router = Router::builder()
        .credentials(Arc::new(|_| None))
        .custom_model(
            RouterCustomModel::on_provider("team/hosted", &provider, UPSTREAM)
                .with_protocol(RouterCustomProtocol::ChatCompletions),
        )
        .custom_model(
            RouterCustomModel::new("team/server", "https://synthetic.invalid/v1")
                .with_protocol(RouterCustomProtocol::Responses),
        )
        .build()
        .unwrap();
    let rows = router.models().list().await.unwrap();
    let dialects = |id: &str| -> Vec<String> {
        rows.iter()
            .filter(|row| row.id == id)
            .map(|row| row.client_dialect_id.clone())
            .collect()
    };
    // Its own API first, then the others it is translated from.
    assert_eq!(
        dialects("team/hosted"),
        [
            "openai.chat-completions",
            "openai.responses",
            "anthropic.messages"
        ]
    );
    assert_eq!(dialects("team/server"), ["openai.responses"]);
}

#[tokio::test]
async fn a_hosted_group_orders_and_pins_providers_across_native_apis() {
    let first = translating_chat_provider();
    let second = messages_hosting_provider();
    assert_ne!(first, second);
    let upstream = Arc::new(Upstream::default());
    let router = Router::builder()
        .providers([&second, &first])
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "provider-key".into())
        }))
        .transport(upstream.clone())
        .custom_model(hosted_messages(&second))
        .custom_model_with_price(
            RouterCustomModel::on_provider("team/hosted", &first, "hosted-chat-member")
                .with_protocol(RouterCustomProtocol::ChatCompletions),
            RouterCustomPrice::tokens("0.2", "0.3"),
        )
        .build()
        .unwrap();
    let refused = router
        .with_options(RequestOptions::default().providers(["nowhere"]))
        .chat()
        .completions()
        .create(chat())
        .await
        .unwrap_err();
    assert!(
        matches!(&refused, Error::Routing(error) if error.kind == GatewayErrorKind::BadRequest
            && error.code.as_deref() == Some("invalid_request")),
        "expected an invalid provider pin, got {refused:?}"
    );
    assert!(upstream.sent.lock().unwrap().is_empty());

    let dialects = router
        .models()
        .list()
        .await
        .unwrap()
        .into_iter()
        .filter(|row| row.id == "team/hosted")
        .map(|row| row.client_dialect_id)
        .collect::<Vec<_>>();
    assert_eq!(
        dialects,
        [
            "openai.chat-completions",
            "openai.responses",
            "anthropic.messages"
        ]
    );
    router.chat().completions().create(chat()).await.unwrap();
    router
        .with_options(RequestOptions::default().provider_order([second.clone()]))
        .chat()
        .completions()
        .create(chat())
        .await
        .unwrap();
    router
        .with_options(
            RequestOptions::default()
                .provider_order([second.clone()])
                .providers([first.clone()]),
        )
        .chat()
        .completions()
        .create(chat())
        .await
        .unwrap();

    let messages = || -> tokedex::wire::MessagesRequest {
        serde_json::from_value(json!({"model":"team/hosted","max_tokens":32,
            "metadata":{"user_id":"fixture-user"},"messages":[{"role":"user","content":"hi"}]}))
        .unwrap()
    };
    let strict =
        router.with_options(RequestOptions::default().fidelity(tokedex::FidelityPolicy::Strict));
    strict.messages().create(messages()).await.unwrap();

    upstream.failures.lock().unwrap().insert(first.clone(), 429);
    let lenient = router
        .with_options(RequestOptions::default().fidelity(tokedex::FidelityPolicy::BestEffort));
    lenient.messages().create(messages()).await.unwrap();
    assert!(
        lenient
            .with_options(
                RequestOptions::default()
                    .providers([first.clone()])
                    .fidelity(tokedex::FidelityPolicy::BestEffort)
            )
            .messages()
            .create(messages())
            .await
            .is_err()
    );
    {
        let sent = upstream.sent.lock().unwrap();
        assert_eq!(
            sent.iter()
                .map(|call| call.provider.as_str())
                .collect::<Vec<_>>(),
            [&first, &second, &first, &second, &first, &second, &first]
        );
        assert!(sent[4].body.get("metadata").is_none());
        assert_eq!(sent[5].body["metadata"], json!({"user_id":"fixture-user"}));
    }
    upstream.failures.lock().unwrap().insert(first.clone(), 404);
    router.chat().completions().create(chat()).await.unwrap();
    {
        let sent = upstream.sent.lock().unwrap();
        assert_eq!(sent[7].provider, first);
        assert_eq!(sent[8].provider, second);
    }
    upstream.failures.lock().unwrap().insert(first.clone(), 400);
    assert!(router.chat().completions().create(chat()).await.is_err());
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(
        sent.len(),
        10,
        "a nonretryable failure does not try the other provider"
    );
    assert_eq!(sent[9].provider, first);
}

#[tokio::test]
async fn a_hosted_group_validates_prices_and_keeps_unlisted_routes_callable() {
    let (first, _, _) = hosting_provider();
    let second = messages_hosting_provider();
    assert_ne!(first, second);
    let mut primary = RouterCustomModel::on_provider("team/hosted", &first, UPSTREAM)
        .with_protocol(RouterCustomProtocol::ChatCompletions);
    let mut other = hosted_messages(&second);
    assert!(
        Router::builder()
            .custom_model(primary.clone())
            .custom_model(primary.clone())
            .build()
            .is_err()
    );
    assert!(
        Router::builder()
            .custom_model(primary.clone())
            .custom_model(RouterCustomModel::new(
                "team/hosted",
                "https://fixture.invalid"
            ))
            .build()
            .is_err()
    );
    primary.listed = false;
    assert!(
        Router::builder()
            .custom_model(primary.clone())
            .custom_model(other.clone())
            .build()
            .is_err()
    );
    for invalid in ["0", "01", "1e-5", "-0.2", "0.0000001", "10000000"] {
        assert!(
            Router::builder()
                .custom_model_with_price(primary.clone(), RouterCustomPrice::tokens(invalid, "0"))
                .build()
                .is_err()
        );
    }
    other.listed = false;
    let transport = Arc::new(Upstream::default());
    let router = Router::builder()
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "provider-key".into())
        }))
        .transport(transport.clone())
        .custom_model_with_price(primary, RouterCustomPrice::tokens("0.100001", "0"))
        .custom_model_with_price(other, RouterCustomPrice::tokens("0", "0.300004"))
        .build()
        .unwrap();
    assert!(
        !router
            .models()
            .list()
            .await
            .unwrap()
            .iter()
            .any(|row| row.id == "team/hosted")
    );
    router.chat().completions().create(chat()).await.unwrap();
    assert_eq!(
        transport.sent.lock().unwrap()[0].provider,
        first,
        "the exact 3:1 blend picks the lower weighted price"
    );
}

#[tokio::test]
async fn unlisted_fine_tune_stays_with_its_provider_on_model_not_found() {
    struct Missing(Mutex<Vec<String>>, &'static str);
    #[async_trait]
    impl HttpTransport for Missing {
        async fn send(
            &self,
            request: HttpRequest,
            _: RequestContext,
        ) -> Result<HttpResponse, RouterError> {
            self.0.lock().unwrap().push(request.provider);
            Ok(HttpResponse::bytes(404, self.1))
        }
    }
    for body in [
        "",
        r#"{"error":{"code":"model_not_found","message":"The model `ft:fixture:owner:id` does not exist"}}"#,
    ] {
        for stream in [false, true] {
            let upstream = Arc::new(Missing(Mutex::default(), body));
            let router = Router::builder()
                .providers(["fireworks", "deepinfra"])
                .credentials(Arc::new(|name: &str| {
                    (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
                }))
                .transport(upstream.clone())
                .build()
                .unwrap();
            let request = chat_model("ft:fixture:owner:id");
            let api = router.chat().completions();
            if stream {
                assert!(api.stream(request).next().await.unwrap().is_err());
            } else {
                assert!(api.create(request).await.is_err());
            }
            assert_eq!(*upstream.0.lock().unwrap(), ["fireworks"]);
        }
    }
}

#[tokio::test]
async fn declared_messages_replays_its_own_tool_turn_and_drops_foreign_state() {
    let upstream = Arc::new(MessagesUpstream {
        tool_turn: true,
        ..Default::default()
    });
    let router = Router::builder()
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture".into())
        }))
        .transport(upstream.clone())
        .custom_model(hosted_messages(&messages_hosting_provider()))
        .build()
        .unwrap();
    let mut body = json!({"model":"team/hosted","max_tokens":64,"messages":[{"role":"user","content":"lookup"}]});
    let request =
        |b: &Value| serde_json::from_value::<tokedex::wire::MessagesRequest>(b.clone()).unwrap();
    let first = json!(router.messages().create(request(&body)).await.unwrap());
    assert!(
        first["content"][0]["signature"]
            .as_str()
            .unwrap()
            .starts_with("tokedex.messages-thinking.v1:")
    );
    body["messages"].as_array_mut().unwrap().extend([json!({"role":"assistant","content":first["content"]}),json!({"role":"user","content":[{"type":"tool_result","tool_use_id":"lookup-id","content":"found"}]})]);
    router.messages().create(request(&body)).await.unwrap();
    assert_eq!(
        upstream.sent.lock().unwrap()[1]["messages"][1]["content"][0]["signature"],
        "opaque"
    );
    body["messages"][1]["content"][0]["signature"] = json!("unknown");
    let losses = Arc::new(Mutex::new(Vec::new()));
    let reported = losses.clone();
    router
        .with_options(RequestOptions {
            on_fidelity_decision: Some(Arc::new(move |decision: tokedex::FidelityDecision| {
                reported.lock().unwrap().extend(
                    decision
                        .degradations
                        .into_iter()
                        .map(|loss| (loss.code, loss.reason)),
                );
            })),
            ..Default::default()
        })
        .messages()
        .create(request(&body))
        .await
        .unwrap();
    assert_eq!(
        json!(*losses.lock().unwrap()),
        json!([[
            "provider.degradation.anthropic.foreign_reasoning_state_dropped",
            "The item carries reasoning state another provider or model produced, which this target cannot read or replay."
        ]])
    );
    let sent = upstream.sent.lock().unwrap();
    assert_eq!(
        sent[2]["messages"][1]["content"],
        json!([first["content"][1]])
    );
    assert_eq!(sent[2]["messages"][2], body["messages"][2]);
}

#[tokio::test]
async fn custom_search_dispatch_and_reports() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use tokedex::FidelityPolicy;
    let matrix: Value = serde_json::from_str(include_str!(
        "../../../../conformance/sdk-runtime/custom-search.v1.json"
    ))
    .unwrap();
    let key = STANDARD.encode(include_bytes!(
        "../../tokedex-engine/tests/fixtures/oauth-test-key.der"
    ));
    let account = json!({"type":"service_account", "client_email":"robot@fixture.invalid","private_key_id":"fixture","private_key":format!("-----BEGIN PRIVATE KEY-----\n{key}\n-----END PRIVATE KEY-----")}).to_string();
    for route in matrix["routes"].as_array().unwrap() {
        let provider = route["provider"].as_str().unwrap();
        let mock = Arc::new(Upstream::default());
        let account = account.clone();
        let mut builder = Router::builder()
            .transport(mock.clone())
            .credentials(Arc::new(move |name: &str| match name {
                "VERTEX_SERVICE_ACCOUNT_JSON" => Some(account.clone()),
                _ if name.contains("WORKLOAD") => None,
                _ => Some("fixture-key".into()),
            }));
        if route["scope"] != "passthrough" {
            let model = RouterCustomModel::on_provider("team/hosted", provider, UPSTREAM);
            builder = builder.custom_model(match route["protocol"].as_str() {
                Some("anthropic.messages") => model.with_protocol(RouterCustomProtocol::Messages {
                    api_version: "2023-06-01".into(),
                    max_output_tokens: 128,
                }),
                Some("google.generate-content") => {
                    model.with_protocol(RouterCustomProtocol::GoogleGenerateContent)
                }
                Some("openai.responses") => model.with_protocol(RouterCustomProtocol::Responses),
                Some("openai.chat-completions") => {
                    model.with_protocol(RouterCustomProtocol::ChatCompletions)
                }
                None => model,
                _ => panic!("unexpected protocol"),
            });
        }
        let router = builder.build().unwrap();
        for row in route["cases"].as_array().unwrap() {
            let name = row["request"].as_str().unwrap();
            let downgraded = name.starts_with("search2026");
            for policy in [
                None,
                Some(FidelityPolicy::BestEffort),
                Some(FidelityPolicy::Strict),
            ] {
                let reports = Arc::new(Mutex::new(Vec::new()));
                let captured = reports.clone();
                let mut options = RequestOptions {
                    on_fidelity_decision: Some(Arc::new(
                        move |decision: tokedex::FidelityDecision| {
                            if downgraded {
                                assert!(
                                    decision.degradations[0]
                                        .reason
                                        .contains("dynamic filtering")
                                );
                            }
                            captured
                                .lock()
                                .unwrap()
                                .extend(decision.degradations.into_iter().map(|d| d.code))
                        },
                    )),
                    ..RequestOptions::default().providers([provider])
                };
                if let Some(mode) = policy {
                    options = options.fidelity(mode);
                }
                let client = router.with_options(options);
                let mut body = matrix["requests"][name].clone();
                if name != "gemini" {
                    body["model"] = json!("team/hosted");
                }
                let result = match name {
                    "chat" => client
                        .chat()
                        .completions()
                        .create(
                            serde_json::from_value::<tokedex::wire::ChatCompletionsRequest>(body)
                                .unwrap(),
                        )
                        .await
                        .map(|_| ()),
                    "search" | "search20260209" | "search20260318" => client
                        .messages()
                        .create(
                            serde_json::from_value::<tokedex::wire::MessagesRequest>(body).unwrap(),
                        )
                        .await
                        .map(|_| ()),
                    "gemini" => client
                        .generate_content()
                        .create("team/hosted", body)
                        .await
                        .map(|_| ()),
                    _ => client
                        .responses()
                        .create(
                            serde_json::from_value::<tokedex::wire::ResponsesRequest>(body)
                                .unwrap(),
                        )
                        .await
                        .map(|_| ()),
                };
                let sent = std::mem::take(&mut *mock.sent.lock().unwrap());
                let reports = json!(*reports.lock().unwrap());
                let label = format!("{provider} {} {name} {policy:?}", route["scope"]);
                if row["endpoint"].is_null() || policy == Some(FidelityPolicy::Strict) {
                    assert!(result.is_err() && sent.is_empty(), "{label}");
                    assert_eq!(reports, json!([]), "{label}");
                } else {
                    result.unwrap_or_else(|err| panic!("{label}: {err}"));
                    assert_eq!(sent.len(), 1, "{label}");
                    assert!(
                        sent[0].url.ends_with(row["endpoint"].as_str().unwrap()),
                        "{label}"
                    );
                    assert_eq!(sent[0].body["tools"], row["tools"], "{label}");
                    assert!(sent[0].body.get("web_search_options").is_none());
                    assert_eq!(reports, row["reports"], "{label}");
                }
            }
        }
    }
}
