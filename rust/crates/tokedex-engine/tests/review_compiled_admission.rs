//! Compiled admission preserves request custody and obeys cancellation before dispatch.
use futures::StreamExt;
mod common;
use async_trait::async_trait;
use common::FixtureEngine as Router;
use serde_json::{Value, json};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokedex_core::errors::FidelityPhase;
use tokedex_core::errors::NetworkErrorSubkind;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::ir::NativeRequestAssociation;
use tokedex_core::ir::issue_native_request_preservation_marker;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpMethod;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::CallOptions as RequestOptions;
use tokedex_engine::EngineError as Error;
use tokedex_engine::EngineOptions as RouterOptions;

use tokedex_catalogue::Catalogue;
use tokio::sync::Notify;

#[derive(Default)]
struct Recorded(Mutex<Vec<HttpRequest>>);
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let stream = request.body["stream"] == true;
        let responses = request.body.get("input").is_some();
        self.0.lock().unwrap().push(request);
        let response = if responses {
            json!({"id":"native-fixture","status":"completed","output":[{"type":"message","id":"message-fixture","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ready","annotations":[]}]}]})
        } else {
            json!({"id":"native-fixture","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"delta":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]})
        };
        Ok(HttpResponse::bytes(
            200,
            if stream {
                let event = if responses {
                    json!({"type":"response.completed","response":response})
                } else {
                    response
                };
                format!("data: {event}\n\ndata: [DONE]\n\n")
            } else {
                response.to_string()
            },
        ))
    }
}
fn inline_group() -> (Value, NativeRequestAssociation, String) {
    let c = Catalogue::bundled().unwrap();
    let definitions = c.registries()["behaviorContract"]["behaviorContracts"]
        .as_array()
        .unwrap();
    // URL-capable fallbacks may share this Group. Make only the inline reader ready.
    let reader = c.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|deployment| {
            deployment["enabled"] == true
                && deployment["credentialResolverRef"]["kind"] == "environment"
                && deployment["operations"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|operation| {
                        operation["providerDialectId"] == "openai.chat-completions"
                            && operation["effectiveBehaviorBindings"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .any(|binding| {
                                    definitions.iter().any(|definition| {
                                        definition["behaviorContractId"]
                                            == binding["behaviorContractId"]
                                            && definition["capabilityId"]
                                                == "input.image.inline-only"
                                    })
                                })
                    })
        })
        .expect("reviewed inline-only reader");
    let credential = &reader["credentialResolverRef"]["reference"];
    let group = c.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.chat-completions"
                && group["deploymentIds"].as_array().is_some_and(|ids| {
                    ids.contains(&reader["deploymentId"]) && ids.iter().all(|id| {
                        id == &reader["deploymentId"]
                            || c.deployment(id.as_str().unwrap()).unwrap()["credentialResolverRef"]
                                ["reference"]
                                != *credential
                    })
                })
        })
        .expect("reviewed same-dialect inline-only route");
    let association = NativeRequestAssociation {
        client_dialect_id: group["clientDialectId"].as_str().unwrap().into(),
        request_contract_id: group["projectionContract"]["requestContractId"]
            .as_str()
            .unwrap()
            .into(),
    };
    let mut authority = c.compiled().clone();
    authority["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|row| row["groupId"] == group["groupId"])
        .unwrap()["publicModelId"] = json!("fixture-preserved-inline");
    common::narrow_authority(&mut authority, &["fixture-preserved-inline"]);
    (
        authority,
        association,
        credential.as_str().unwrap().to_owned(),
    )
}
async fn respond(
    router: &Router,
    request: CanonicalResponseRequest,
    options: RequestOptions,
    stream: bool,
) -> Result<(), Error> {
    if stream {
        let mut events = router.with_options(options).stream(request);
        while let Some(event) = events.next().await {
            event?;
        }
    } else {
        router.with_options(options).respond(request).await?;
    }
    Ok(())
}
#[tokio::test]
async fn preservation_refuses_only_images_that_need_materialization() {
    let (authority, association, credential) = inline_group();
    for stream in [false, true] {
        for (source, accepted) in [
            (None, true),
            (
                Some(json!({"type":"base64","mediaType":"image/png","data":"iVBORw0KGgo="})),
                true,
            ),
            (
                Some(json!({"type":"url","url":"ms://fixture-provider-file"})),
                true,
            ),
            (
                Some(json!({"type":"url","url":"https://fixture.example/image.png"})),
                false,
            ),
        ] {
            let transport = Arc::new(Recorded::default());
            let key = credential.clone();
            let router = Router::new(RouterOptions {
                authority: Some(authority.clone()),
                credentials: Some(Arc::new(move |name: &str| {
                    (name == key).then(|| "obvious-fixture-key".into())
                })),
                transport: Some(transport.clone()),
                ..Default::default()
            })
            .unwrap();
            let input = source.map_or(json!("ordinary"), |source| json!([{"type":"message","role":"user","content":[{"type":"input_image","source":source}]}]));
            let mut request = CanonicalResponseRequest::from_value(json!({"model":"fixture-preserved-inline","input":input,"maxOutputTokens":128,"store":false,"fidelity":"strict","stream":stream})).unwrap();
            issue_native_request_preservation_marker(
                &mut request,
                association.clone(),
                "fixture-preserved-inline",
            );
            let original = serde_json::to_value(&request).unwrap();
            let result = respond(&router, request.clone(), Default::default(), stream).await;
            assert_eq!(
                result.is_ok(),
                accepted,
                "stream={stream}, input={input}: {result:?}"
            );
            assert_eq!(serde_json::to_value(request).unwrap(), original);
            let requests = transport.0.lock().unwrap();
            assert_eq!(requests.len(), usize::from(accepted));
            assert!(
                requests
                    .iter()
                    .all(|request| request.method == HttpMethod::Post)
            );
            if !accepted {
                let Error::Router(error) = result.unwrap_err() else {
                    panic!("expected fidelity refusal")
                };
                let error = *error;
                assert!(
                    matches!(error, RouterError::FidelityError(ref error) if error.phase == FidelityPhase::Request && error.issues.iter().any(|issue|issue.path=="$.nativePreservation"))
                );
            }
        }
    }
}
#[tokio::test]
async fn native_document_preservation_depends_on_the_selected_fetch_boundary() {
    let catalogue = Catalogue::bundled().unwrap();
    for dialect in ["openai.responses", "openai.chat-completions"] {
        let group = catalogue.compiled()["deploymentGroups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|group| {
                group["enabled"] == true
                    && group["addressable"] != false
                    && group["clientDialectId"] == dialect
                    && group["capabilities"]
                        .as_array()
                        .is_some_and(|capabilities| {
                            capabilities
                                .iter()
                                .any(|capability| capability == "input.file")
                        })
                    && group["deploymentIds"].as_array().is_some_and(|ids| {
                        !ids.is_empty()
                            && ids.iter().all(|id| {
                                catalogue.deployment(id.as_str().unwrap()).unwrap()["operations"][0]
                                    ["providerDialectId"]
                                    == dialect
                            })
                    })
            })
            .expect("same-dialect reviewed document Group");
        let mut authority = catalogue.compiled().clone();
        authority["deploymentGroups"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|row| row["groupId"] == group["groupId"])
            .unwrap()["publicModelId"] = json!("fixture-preserved-document");
        common::narrow_authority(&mut authority, &["fixture-preserved-document"]);
        for stream in [false, true] {
            let transport = Arc::new(Recorded::default());
            let router = Router::new(RouterOptions {
                authority: Some(authority.clone()),
                credentials: Some(Arc::new(|name: &str| {
                    (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "obvious-fixture-key".into())
                })),
                transport: Some(transport.clone()),
                ..Default::default()
            })
            .unwrap();
            let document_url = "https://fixture.example/document.pdf";
            let mut request = CanonicalResponseRequest::from_value(json!({"model":"fixture-preserved-document","input":[{"type":"message","role":"user","content":[{"type":"input_file","source":{"type":"url","mediaType":"application/pdf","url":document_url}}]}],"maxOutputTokens":128,"store":false,"fidelity":"strict","stream":stream})).unwrap();
            issue_native_request_preservation_marker(
                &mut request,
                NativeRequestAssociation {
                    client_dialect_id: dialect.into(),
                    request_contract_id: group["projectionContract"]["requestContractId"]
                        .as_str()
                        .unwrap()
                        .into(),
                },
                "fixture-preserved-document",
            );
            let original = serde_json::to_value(&request).unwrap();
            let result = respond(&router, request.clone(), Default::default(), stream).await;
            let accepts_url = dialect == "openai.responses";
            assert_eq!(
                result.is_ok(),
                accepts_url,
                "{dialect} stream={stream}: {result:?}"
            );
            assert_eq!(serde_json::to_value(request).unwrap(), original);
            let requests = transport.0.lock().unwrap();
            assert_eq!(requests.len(), usize::from(accepts_url));
            assert!(
                requests
                    .iter()
                    .all(|request| request.method == HttpMethod::Post)
            );
            if accepts_url {
                assert_eq!(
                    requests[0].body["input"][0]["content"][0],
                    json!({"type":"input_file","file_url":document_url})
                );
            } else {
                assert!(
                    matches!(result.unwrap_err(), Error::Router(error) if matches!(*error, RouterError::FidelityError(ref error) if error.phase==FidelityPhase::Request && error.issues.iter().any(|issue|issue.path=="$.nativePreservation")))
                );
            }
        }
    }
}

struct Dropped(Arc<AtomicUsize>);
impl Drop for Dropped {
    fn drop(&mut self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}
#[tokio::test]
async fn cancellation_drops_pending_admission_and_never_advances_to_another_candidate() {
    let c = Catalogue::bundled().unwrap();
    let group = c.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.chat-completions"
                // The recorded reply is a Chat Completions one.
                && group["operations"][0]["providerDialectId"] == "openai.chat-completions"
                && group["deploymentIds"]
                    .as_array()
                    .is_some_and(|ids| ids.len() > 1)
        })
        .expect("reviewed multi-candidate Group");
    let mut authority = c.compiled().clone();
    authority["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|row| row["groupId"] == group["groupId"])
        .unwrap()["publicModelId"] = json!("fixture-pending-admission");
    common::narrow_authority(&mut authority, &["fixture-pending-admission"]);
    for stream in [false, true] {
        let transport = Arc::new(Recorded::default());
        let router = Router::new(RouterOptions {
            authority: Some(authority.clone()),
            credentials: Some(Arc::new(|name: &str| {
                (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "obvious-fixture-key".into())
            })),
            transport: Some(transport.clone()),
            ..Default::default()
        })
        .unwrap();
        let entered = Arc::new(Notify::new());
        let admissions = Arc::new(AtomicUsize::new(0));
        let dropped = Arc::new(AtomicUsize::new(0));
        let notify = entered.clone();
        let calls = admissions.clone();
        let guard = dropped.clone();
        let options = RequestOptions {
            admit_fidelity: Some(Arc::new(move |_| {
                let notify = notify.clone();
                let calls = calls.clone();
                let guard = guard.clone();
                Box::pin(async move {
                    let _dropped = Dropped(guard);
                    calls.fetch_add(1, Ordering::SeqCst);
                    notify.notify_one();
                    std::future::pending().await
                })
            })),
            ..Default::default()
        };
        let cancel = options.context.cancel.clone();
        let active_router = router.clone();
        let request = CanonicalResponseRequest::new("fixture-pending-admission", "ordinary");
        let mut task =
            tokio::spawn(async move { respond(&active_router, request, options, stream).await });
        tokio::time::timeout(Duration::from_secs(3), entered.notified())
            .await
            .expect("admission entered");
        cancel.cancel();
        let outcome = tokio::time::timeout(Duration::from_secs(1), &mut task).await;
        if outcome.is_err() {
            task.abort();
            let _ = task.await;
        }
        let error = outcome
            .expect("cancellation must interrupt pending admission")
            .expect("call task completed")
            .unwrap_err();
        let Error::Router(error) = error else {
            panic!("expected cancellation")
        };
        let error = *error;
        assert!(
            matches!(
                error,
                RouterError::Network {
                    subkind: NetworkErrorSubkind::Abort,
                    ..
                }
            ),
            "{error:?}"
        );
        assert_eq!(admissions.load(Ordering::SeqCst), 1);
        assert_eq!(dropped.load(Ordering::SeqCst), 1);
        assert!(transport.0.lock().unwrap().is_empty());
        respond(
            &router,
            CanonicalResponseRequest::new("fixture-pending-admission", "ordinary"),
            Default::default(),
            stream,
        )
        .await
        .expect("fresh call can use the same Router after cancellation");
        assert_eq!(transport.0.lock().unwrap().len(), 1);
    }
}
#[tokio::test]
async fn a_group_without_history_admission_refuses_a_message_list_before_dispatch() {
    let catalogue = Catalogue::bundled().unwrap();
    let mut authority = catalogue.compiled().clone();
    let group = authority["deploymentGroups"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.chat-completions"
                && group["operations"][0]["providerDialectId"] == "openai.chat-completions"
                && group["deploymentIds"].as_array().unwrap().len() == 1
        })
        .expect("a same-dialect Chat Group");
    group["publicModelId"] = json!("fixture-without-history");
    group["capabilities"]
        .as_array_mut()
        .unwrap()
        .retain(|capability| capability != "conversation.history");
    common::narrow_authority(&mut authority, &["fixture-without-history"]);
    for stream in [false, true] {
        for (input, accepted) in [
            (json!("ordinary"), true),
            (
                json!([{"type":"message","role":"user","content":"ordinary"}]),
                false,
            ),
        ] {
            let transport = Arc::new(Recorded::default());
            let router = Router::new(RouterOptions {
                authority: Some(authority.clone()),
                credentials: Some(Arc::new(|name: &str| {
                    (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "obvious-fixture-key".into())
                })),
                transport: Some(transport.clone()),
                ..Default::default()
            })
            .unwrap();
            let request = CanonicalResponseRequest::from_value(
                json!({"model":"fixture-without-history","input":input,"stream":stream}),
            )
            .unwrap();
            let result = respond(&router, request, Default::default(), stream).await;
            assert_eq!(
                result.is_ok(),
                accepted,
                "stream={stream}, input={input}: {result:?}"
            );
            assert_eq!(transport.0.lock().unwrap().len(), usize::from(accepted));
            if let Err(error) = result {
                assert!(
                    error.to_string().contains("conversation.history"),
                    "{error}"
                );
            }
        }
    }
}
