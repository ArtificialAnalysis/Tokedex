//! A streamed request on a Group that does not bind the streaming lifecycle
//! refuses before dispatch; the same Group still serves a buffered request.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
mod common;
use common::FixtureEngine as Router;
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
use tokedex_engine::EngineError as Error;
use tokedex_engine::EngineOptions as RouterOptions;
use tokedex_engine::GatewayErrorKind;

const MODEL: &str = "fixture-unstreamed-group";

#[derive(Default)]
struct Recorded(Mutex<Vec<Value>>);

#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.0.lock().unwrap().push(request.body);
        Ok(HttpResponse::bytes(
            200,
            json!({"id":"fixture","object":"chat.completion","created":1,"model":"fixture","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}).to_string(),
        ))
    }
}

/// An installed single-deployment Chat Group, renamed, with its streaming lifecycle unbound.
fn unstreamed_authority() -> (Value, String, String) {
    let catalogue = Catalogue::bundled().unwrap();
    let streaming: Vec<Value> = catalogue.registries()["behaviorContract"]["behaviorContracts"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|definition| definition["capabilityId"] == "streaming.lifecycle")
        .map(|definition| definition["behaviorContractId"].clone())
        .collect();
    let deployments = catalogue.compiled()["deployments"].as_array().unwrap();
    let group = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.chat-completions"
                && group["operation"]["providerDialectId"] == "openai.chat-completions"
                && group["capabilities"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|capability| capability == "streaming.lifecycle")
                && group["deploymentIds"].as_array().unwrap().len() == 1
                && deployments.iter().any(|deployment| {
                    deployment["deploymentId"] == group["deploymentIds"][0]
                        && deployment["credentialResolverRef"]["kind"] == "environment"
                        && deployment["slots"]
                            .as_object()
                            .is_none_or(|slots| slots.is_empty())
                })
        })
        .expect("an installed single-deployment Chat Group that binds streaming");
    let credential = deployments
        .iter()
        .find(|deployment| deployment["deploymentId"] == group["deploymentIds"][0])
        .unwrap()["credentialResolverRef"]["reference"]
        .as_str()
        .unwrap()
        .to_string();
    let group_id = group["groupId"].as_str().unwrap().to_string();
    let mut authority = catalogue.compiled().clone();
    let row = authority["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|row| row["groupId"] == group_id)
        .unwrap();
    row["publicModelId"] = json!(MODEL);
    row["capabilities"]
        .as_array_mut()
        .unwrap()
        .retain(|capability| capability != "streaming.lifecycle");
    row["operation"]["effectiveBehaviorBindings"]
        .as_array_mut()
        .unwrap()
        .retain(|binding| !streaming.contains(&binding["behaviorContractId"]));
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    (authority, credential, group_id)
}

#[tokio::test]
async fn a_streamed_request_on_a_group_without_streaming_refuses_before_dispatch() {
    let (authority, credential, group_id) = unstreamed_authority();
    let sent = Arc::new(Recorded::default());
    let router = Router::new(RouterOptions {
        authority: Some(authority),
        transport: Some(sent.clone()),
        credentials: Some(Arc::new(move |name| {
            (name == credential).then(|| "obvious-fixture-key".into())
        })),
        ..Default::default()
    })
    .unwrap();
    let request = || {
        CanonicalResponseRequest::from_value(json!({"model": MODEL, "input": "Reply ready."}))
            .unwrap()
    };

    let mut stream = router.stream(request());
    let error = stream
        .next()
        .await
        .expect("the stream yields its refusal")
        .expect_err("a Group without the streaming lifecycle refuses a streamed request");
    assert!(
        matches!(error, Error::Gateway(ref error) if error.kind == GatewayErrorKind::UnsupportedRequest),
        "{error}"
    );
    assert_eq!(
        error.to_string(),
        format!(
            "compiled public group: Group {group_id} does not admit requested behavior streaming.lifecycle"
        )
    );
    assert!(sent.0.lock().unwrap().is_empty(), "nothing was dispatched");

    router
        .respond(request())
        .await
        .expect("the buffered request is served");
    assert_eq!(sent.0.lock().unwrap().len(), 1);
}
