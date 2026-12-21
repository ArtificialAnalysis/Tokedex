//! Reviewed reasoning domains apply before native dispatch in both operation modes.
use futures::StreamExt;
mod common;
use async_trait::async_trait;
use common::FixtureEngine as Router;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::EngineOptions as RouterOptions;

use tokedex_catalogue::Catalogue;
struct Recorded(Mutex<Vec<Value>>);
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let stream = request.body["stream"] == true;
        self.0.lock().unwrap().push(request.body);
        let response = json!({"id":"native-fixture","status":"completed","output":[]});
        Ok(HttpResponse::bytes(
            200,
            if stream {
                format!(
                    "data: {}\n\n",
                    json!({"type":"response.completed","response":response})
                )
            } else {
                response.to_string()
            },
        ))
    }
}
#[tokio::test]
async fn context_domain_is_authoritative_for_buffered_and_streamed_requests() {
    let c = Catalogue::bundled().unwrap();
    let domains = c.registries()["behaviorContract"]["parameterDomains"]
        .as_array()
        .unwrap();
    let (group, reference) = c.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|group| {
            if group["enabled"] != true
                || group["addressable"] == false
                || group["clientDialectId"] != "openai.responses"
            {
                return None;
            }
            let binding = group["operations"][0]["effectiveBehaviorBindings"]
                .as_array()?
                .iter()
                .flat_map(|binding| {
                    binding["parameterBindings"]
                        .as_array()
                        .into_iter()
                        .flatten()
                })
                .find(|binding| {
                    binding["parameterId"] == "reasoning.context"
                        && domains.iter().any(|domain| {
                            domain["parameterDomainId"] == binding["parameterDomainId"]
                                && domain["domain"]["values"] == json!(["current_turn"])
                        })
                })?;
            assert_eq!(binding["parameterId"], "reasoning.context");
            let d = c.deployment(group["deploymentIds"][0].as_str()?)?;
            Some((
                group.clone(),
                d["credentialResolverRef"]["reference"].as_str()?.to_owned(),
            ))
        })
        .expect("reviewed context restriction");
    for stream in [false, true] {
        let http = Arc::new(Recorded(Mutex::new(vec![])));
        let reference = reference.clone();
        let router = Router::new(RouterOptions {
            transport: Some(http.clone()),
            credentials: Some(Arc::new(move |name| {
                (name == reference).then(|| "obvious-fixture-key".into())
            })),
            ..Default::default()
        })
        .unwrap();
        for (context, accepted) in [("current_turn", true), ("auto", false)] {
            let request=CanonicalResponseRequest::from_value(json!({"model":group["publicModelId"],"input":"ordinary","reasoning":{"context":context},"fidelity":"strict"})).unwrap();
            let ok = if stream {
                let mut events = router.stream(request);
                let mut ok = true;
                while let Some(event) = events.next().await {
                    if event.is_err() {
                        ok = false;
                        break;
                    }
                }
                ok
            } else {
                router.respond(request).await.is_ok()
            };
            assert_eq!(ok, accepted, "stream={stream},context={context}");
        }
        assert_eq!(http.0.lock().unwrap().len(), 1);
    }
}
