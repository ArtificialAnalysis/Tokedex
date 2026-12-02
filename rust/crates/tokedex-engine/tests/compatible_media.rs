//! Reviewed host conventions and deployment capabilities jointly admit native media.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::types::ChatRequest;
mod common;
use common::FixtureEngine as Router;
use tokedex_catalogue::Catalogue;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::EngineOptions as RouterOptions;
#[derive(Default)]
struct Recorded(Mutex<Vec<HttpRequest>>);
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.0.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(200,json!({"id":"native","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]}).to_string()))
    }
}
#[tokio::test]
async fn compiled_chat_media_uses_every_reviewed_wire_shape() {
    let catalogue = Catalogue::bundled().unwrap();
    let compiled = catalogue.compiled();
    let mut seen = std::collections::BTreeSet::new();
    for host in catalogue.facts()["openAiCompatibleHosts"]
        .as_array()
        .unwrap()
    {
        for medium in ["audio", "video"] {
            let Some(shape) = host["mediaInput"][medium].as_str() else {
                continue;
            };
            let capability = format!("input.{medium}");
            let group =
                compiled["deploymentGroups"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|group| {
                        group["enabled"] == true
                            && group["addressable"] != false
                            && group["clientDialectId"] == "openai.chat-completions"
                            && group["capabilities"]
                                .as_array()
                                .is_some_and(|caps| caps.contains(&json!(capability)))
                            && group["deploymentIds"].as_array().unwrap().iter().any(|id| {
                                compiled["deployments"].as_array().unwrap().iter().any(
                                    |deployment| {
                                        deployment["deploymentId"] == *id
                                            && deployment["providerId"] == host["providerId"]
                                    },
                                )
                            })
                    });
            let Some(group) = group else { continue };
            for part_type in [medium, "file"] {
                let references = compiled["deployments"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|deployment| deployment["providerId"] == host["providerId"])
                    .filter_map(|deployment| {
                        deployment["credentialResolverRef"]["reference"]
                            .as_str()
                            .map(str::to_owned)
                    })
                    .collect::<std::collections::BTreeSet<_>>();
                let recorded = Arc::new(Recorded::default());
                let router = Router::new(RouterOptions {
                    credentials: Some(Arc::new(move |reference| {
                        references.contains(reference).then(|| "fixture-key".into())
                    })),
                    transport: Some(recorded.clone()),
                    ..Default::default()
                })
                .unwrap();
                let mime = if medium == "audio" {
                    "audio/wav"
                } else {
                    "video/mp4"
                };
                let request:ChatRequest=serde_json::from_value(json!({"model":group["publicModelId"],"maxOutputTokens":128,"messages":[{"role":"user","content":[{"type":part_type,"source":{"type":"base64","mediaType":mime,"data":"AQID"}}]}]})).unwrap();
                router.chat_create(request).await.unwrap_or_else(|error| {
                    panic!("{} {medium}/{shape}: {error:?}", host["providerId"])
                });
                let recorded = recorded.0.lock().unwrap();
                assert_eq!(recorded.len(), 1);
                let part = &recorded[0].body["messages"][0]["content"][0];
                let expected: Value = match shape {
                    "input-audio" => {
                        json!({"type":"input_audio","input_audio":{"data":"AQID","format":"wav"}})
                    }
                    "input-audio-data-url" => {
                        json!({"type":"input_audio","input_audio":{"data":"data:audio/wav;base64,AQID"}})
                    }
                    "audio-url" => {
                        json!({"type":"audio_url","audio_url":{"url":"data:audio/wav;base64,AQID"}})
                    }
                    "video-url" => {
                        json!({"type":"video_url","video_url":{"url":"data:video/mp4;base64,AQID"}})
                    }
                    other => panic!("unimplemented reviewed carrier: {other}"),
                };
                assert_eq!(*part, expected, "{} {medium}/{shape}", host["providerId"]);
                seen.insert(shape);
            }
        }
    }
    let expected = catalogue.facts()["openAiCompatibleHosts"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|host| {
            ["audio", "video"]
                .into_iter()
                .filter_map(|medium| host["mediaInput"][medium].as_str())
        })
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(
        seen, expected,
        "every reviewed carrier has public runtime evidence"
    );
}
