//! The SDK Router matches the TypeScript reference wherever a caller can observe it.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU64, Ordering},
};
use tokedex_core::continuation::InMemoryContinuationLeaseStore;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::RequestContext;
use tokedex_core::run::RunOptions;
use tokedex_core::types::ChatRequest;
use tokedex_core::types::Message;
use tokedex_core::types::MessageContent;
use tokedex_engine::EngineError as Error;
use tokedex_engine::GatewayErrorKind;
#[path = "../../tokedex-engine/tests/common/mod.rs"]
mod common;
use common::FixtureEngine as Router;
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::CallOptions;
use tokedex_engine::ContinuationOptions as RouterContinuationOptions;
use tokedex_engine::CustomModel as RouterCustomModel;
use tokedex_engine::EngineOptions as RouterOptions;
use tokedex_engine::ResponseContinuationStore;
use tokedex_engine::StoredResponse;

const DAY_MS: u64 = 24 * 60 * 60 * 1000;

#[derive(schemars::JsonSchema, serde::Deserialize)]
struct Answer {
    #[allow(dead_code)]
    ready: bool,
}

#[derive(Default)]
struct RecordingStore {
    written: AtomicU64,
}
#[async_trait]
impl ResponseContinuationStore for RecordingStore {
    async fn get(&self, _id: &str, _now: u64) -> Option<StoredResponse> {
        None
    }
    async fn reserve(&self, _id: &str, _token: &str, _expires_at: u64, _now: u64) -> bool {
        true
    }
    async fn renew(&self, _id: &str, _token: &str, _expires_at: u64, _now: u64) -> bool {
        true
    }
    async fn release(&self, _id: &str, _token: &str) {}
    async fn put(
        &self,
        _id: &str,
        _response: StoredResponse,
        _now: u64,
    ) -> Result<(), tokedex_engine::ContinuationStoreError> {
        self.written.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

#[derive(Default)]
struct Upstream {
    requests: Mutex<Vec<HttpRequest>>,
}
#[async_trait]
impl HttpTransport for Upstream {
    async fn send(
        &self,
        request: HttpRequest,
        _context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let body = if request.url.ends_with("/responses") {
            json!({"id":"provider-1","object":"response","created_at":1,"model":request.model,"status":"completed","output":[{"type":"message","id":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":"hello","annotations":[]}]}],"usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}})
        } else {
            json!({"id":"provider-1","choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":"hello"}}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}})
        };
        self.requests.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(200, body.to_string().into_bytes()))
    }
}

fn custom(base_url: &str) -> RouterCustomModel {
    let mut model = RouterCustomModel::new("fixture-local", base_url);
    model.upstream_model = Some("wire-model".into());
    model
}
fn local_router(upstream: Arc<Upstream>, base_url: &str) -> Router {
    Router::new(RouterOptions {
        credentials: Some(Arc::new(|_| None)),
        custom_models: vec![custom(base_url)],
        transport: Some(upstream),
        ..Default::default()
    })
    .unwrap()
}
fn request(value: Value) -> CanonicalResponseRequest {
    CanonicalResponseRequest::from_value(value).unwrap()
}
fn chat_request(model: &str) -> ChatRequest {
    ChatRequest::builder()
        .model(model)
        .messages(vec![Message::User {
            content: MessageContent::Text("first".into()),
        }])
        .build()
}
fn is_missing_previous(error: Error) -> bool {
    matches!(error, Error::Gateway(error) if error.kind == GatewayErrorKind::PreviousResponseNotFound)
}

#[tokio::test]
async fn a_stored_turn_is_retained_for_a_day() {
    for (elapsed, resumes) in [(DAY_MS - 1, true), (DAY_MS + 1, false)] {
        let clock = Arc::new(AtomicU64::new(1_000));
        let time = clock.clone();
        let router = Router::new(RouterOptions {
            credentials: Some(Arc::new(|_| None)),
            custom_models: vec![custom("http://127.0.0.1:9")],
            transport: Some(Arc::new(Upstream::default())),
            now: Some(Arc::new(move || time.load(Ordering::SeqCst))),
            ..Default::default()
        })
        .unwrap();
        let first = router
            .respond(request(json!({"model":"fixture-local","input":"first"})))
            .await
            .unwrap();
        clock.fetch_add(elapsed, Ordering::SeqCst);
        let result = router
            .respond(request(
                json!({"model":"fixture-local","input":"next","previousResponseId":first.id}),
            ))
            .await;
        match (resumes, result) {
            (true, result) => {
                result.unwrap();
            }
            (false, result) => assert!(is_missing_previous(result.unwrap_err())),
        }
    }
}

fn recording_continuation(store: Arc<RecordingStore>) -> RouterContinuationOptions {
    RouterContinuationOptions {
        store: Some(store),
        lease_store: Some(Arc::new(InMemoryContinuationLeaseStore::new(Arc::new(
            || 1_000,
        )))),
        owner_key: Some("fixture-owner".into()),
        ..Default::default()
    }
}

#[tokio::test]
async fn chat_on_the_chat_dialect_stores_no_turn() {
    let store = Arc::new(RecordingStore::default());
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|_| None)),
        custom_models: vec![custom("http://127.0.0.1:9")],
        transport: Some(Arc::new(Upstream::default())),
        continuation: recording_continuation(store.clone()),
        now: Some(Arc::new(|| 1_000)),
        ..Default::default()
    })
    .unwrap();
    router
        .chat_create(chat_request("fixture-local"))
        .await
        .unwrap();
    assert_eq!(store.written.load(Ordering::SeqCst), 0);
    router
        .respond(request(json!({"model":"fixture-local","input":"next"})))
        .await
        .unwrap();
    assert_eq!(store.written.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_custom_server_named_by_its_v1_url_is_the_same_server() {
    for base_url in [
        "http://127.0.0.1:9",
        "http://127.0.0.1:9/",
        "http://127.0.0.1:9/v1",
        "http://127.0.0.1:9/v1/",
    ] {
        let upstream = Arc::new(Upstream::default());
        local_router(upstream.clone(), base_url)
            .respond(request(json!({"model":"fixture-local","input":"hi"})))
            .await
            .unwrap();
        assert_eq!(
            upstream.requests.lock().unwrap()[0].url,
            "http://127.0.0.1:9/v1/chat/completions",
            "{base_url}"
        );
    }
}

#[tokio::test]
async fn a_custom_server_named_v1_keeps_its_prefix() {
    let upstream = Arc::new(Upstream::default());
    local_router(upstream.clone(), "http://v1")
        .respond(request(json!({"model":"fixture-local","input":"hi"})))
        .await
        .unwrap();
    assert_eq!(
        upstream.requests.lock().unwrap()[0].url,
        "http://v1/v1/chat/completions"
    );
}

#[tokio::test]
async fn routers_naming_one_server_two_ways_share_its_stored_turns() {
    let store = tokedex::router::create_in_memory_response_continuation_store();
    let leases: Arc<dyn tokedex_core::continuation::ContinuationLeaseStore> =
        Arc::new(InMemoryContinuationLeaseStore::new(Arc::new(|| 1_000)));
    let router = |base_url: &str| {
        Router::new(RouterOptions {
            credentials: Some(Arc::new(|_| None)),
            custom_models: vec![custom(base_url)],
            transport: Some(Arc::new(Upstream::default())),
            continuation: RouterContinuationOptions {
                store: Some(store.clone()),
                lease_store: Some(leases.clone()),
                owner_key: Some("fixture-owner".into()),
                ..Default::default()
            },
            now: Some(Arc::new(|| 1_000)),
            ..Default::default()
        })
        .unwrap()
    };
    let first = router("http://127.0.0.1:9/v1")
        .respond(request(json!({"model":"fixture-local","input":"first"})))
        .await
        .unwrap();
    router("http://127.0.0.1:9")
        .respond(request(
            json!({"model":"fixture-local","input":"next","previousResponseId":first.id}),
        ))
        .await
        .unwrap();
}

#[tokio::test]
async fn a_custom_model_admits_no_media_input() {
    for part in [
        json!({"type":"input_image","source":{"type":"url","url":"https://fixture.invalid/a.png"}}),
        json!({"type":"input_file","source":{"type":"url","url":"https://fixture.invalid/a.pdf","mediaType":"application/pdf"}}),
    ] {
        let upstream = Arc::new(Upstream::default());
        let result = local_router(upstream.clone(), "http://127.0.0.1:9")
            .respond(request(json!({"model":"fixture-local","input":[{"type":"message","role":"user","content":[part]}]})))
            .await;
        assert!(result.is_err());
        assert!(upstream.requests.lock().unwrap().is_empty());
    }
}

#[test]
fn a_custom_id_cannot_shadow_a_model_group() {
    let mut authority = common::model_group_fixture(Catalogue::bundled().unwrap());
    authority["modelGroups"][0]["publicModelId"] = json!("fixture-model-group");
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    let mut custom = RouterCustomModel::new("fixture-model-group", "http://127.0.0.1:9");
    custom.listed = false;
    let error = Router::new(RouterOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(|_| None)),
        custom_models: vec![custom],
        transport: Some(Arc::new(Upstream::default())),
        ..Default::default()
    })
    .err()
    .expect("the ModelGroup id is already served");
    assert!(
        error.to_string().contains("already served"),
        "unexpected refusal: {error}"
    );
}

#[test]
fn explicit_authority_refuses_both_reserved_row_types() {
    let bundled = Catalogue::bundled().unwrap();
    let authority = common::model_group_fixture(bundled);
    let options = |authority| RouterOptions {
        authority: Some(authority),
        credentials: Some(Arc::new(|_| None)),
        transport: Some(Arc::new(Upstream::default())),
        ..Default::default()
    };
    assert!(Router::new(options(authority.clone())).is_ok());
    for field in ["deploymentGroups", "modelGroups"] {
        let mut reserved = authority.clone();
        reserved[field][0]["publicModelId"] = json!("aa/explicit-probe");
        reserved.as_object_mut().unwrap().remove("contentDigest");
        reserved["contentDigest"] = json!(content_digest(
            "compiled-provider-configuration.v1/content",
            &reserved
        ));
        let error = Router::new(options(reserved)).err().unwrap();
        assert!(
            error.to_string().contains("reserved router address"),
            "{error}"
        );
    }
}

#[test]
fn models_lists_groups_then_model_groups_then_custom_models_in_declared_order() {
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
        custom_models: vec![
            RouterCustomModel::new("fixture-zz", "http://127.0.0.1:9"),
            RouterCustomModel::new("fixture-aa", "http://127.0.0.1:9"),
        ],
        transport: Some(Arc::new(Upstream::default())),
        ..Default::default()
    })
    .unwrap();
    let listed = router.models();
    assert_eq!(listed[listed.len() - 2..], ["fixture-zz", "fixture-aa"]);
    let catalogue = &listed[..listed.len() - 2];
    let mut positions: Vec<_> = Catalogue::bundled()
        .unwrap()
        .model_groups()
        .iter()
        .filter_map(|group| group["publicModelId"].as_str())
        .filter_map(|model| catalogue.iter().position(|listed| listed == model))
        .collect();
    positions.sort_unstable();
    assert!(!positions.is_empty(), "the catalogue lists a ModelGroup");
    let first = catalogue.len() - positions.len();
    assert_eq!(positions, (first..catalogue.len()).collect::<Vec<_>>());
}

#[tokio::test]
async fn structured_and_runs_keep_the_kind_of_a_gateway_refusal() {
    use tokedex::{Error, Router};

    let router = Router::new(RouterOptions {
        transport: Some(Arc::new(Upstream::default())),
        ..Default::default()
    })
    .unwrap();
    let structured = router
        .responses()
        .parse::<Answer>(tokedex::wire::ResponsesRequest::new(
            "fixture-not-served",
            "hello",
        ))
        .await
        .err()
        .expect("the model is not served");

    let runs = tokedex::run_tools(
        &router,
        tokedex::RunRequest::new("fixture-not-served", "hello").options(RunOptions::default()),
    )
    .await
    .expect_err("the model is not served");
    for error in [structured, runs] {
        assert!(
            matches!(error, Error::Routing(ref refusal) if refusal.kind == GatewayErrorKind::NotFound),
            "{error}"
        );
    }
}

#[tokio::test]
async fn chat_landing_on_the_responses_dialect_stores_its_turn() {
    let compiled = Catalogue::bundled().unwrap().compiled().clone();
    let model = compiled["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "openai.responses"
                && group["operation"]["providerDialectId"] == "openai.responses"
                && group["operation"]["continuationPolicyId"] == "preserve-provider-state"
        })
        .and_then(|group| group["publicModelId"].as_str())
        .expect("the catalogue serves a Responses model that keeps provider state");
    let store = Arc::new(RecordingStore::default());
    let upstream = Arc::new(Upstream::default());
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|_| Some("fixture-key".into()))),
        transport: Some(upstream.clone()),
        continuation: recording_continuation(store.clone()),
        now: Some(Arc::new(|| 1_000)),
        ..Default::default()
    })
    .unwrap()
    .with_options(CallOptions {
        client_dialect: Some("openai.responses".into()),
        ..Default::default()
    });
    router.chat_create(chat_request(model)).await.unwrap();
    let requests = upstream.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert!(requests[0].url.ends_with("/responses"));
    assert_eq!(store.written.load(Ordering::SeqCst), 1);
}

fn construction_error(options: RouterOptions) -> Error {
    Router::new(RouterOptions {
        credentials: Some(Arc::new(|_| None)),
        transport: Some(Arc::new(Upstream::default())),
        ..options
    })
    .err()
    .expect("construction refuses")
}
fn is_configuration(error: &Error) -> bool {
    matches!(error, Error::Gateway(error) if error.kind == GatewayErrorKind::Configuration)
}

#[test]
fn a_custom_id_is_refused_when_blank_reserved_shadowing_or_repeated() {
    let served = Catalogue::bundled().unwrap().compiled()["deploymentGroups"][0]["publicModelId"]
        .as_str()
        .unwrap()
        .to_owned();
    for model in ["", "   ", "aa/fixture", "fixture-dup", served.as_str()] {
        let error = construction_error(RouterOptions {
            custom_models: vec![
                RouterCustomModel::new("fixture-dup", "http://127.0.0.1:9"),
                RouterCustomModel::new(model, "http://127.0.0.1:9"),
            ],
            ..Default::default()
        });
        assert!(is_configuration(&error), "{model}: {error}");
    }
}

#[test]
fn a_custom_base_url_must_be_a_plain_http_server() {
    for base_url in [
        "ftp://127.0.0.1:9",
        "http://user:secret@127.0.0.1:9",
        "http://127.0.0.1:9?key=value",
        "http://127.0.0.1:9#fragment",
        "not a url",
    ] {
        let error = construction_error(RouterOptions {
            custom_models: vec![RouterCustomModel::new("fixture-local", base_url)],
            ..Default::default()
        });
        assert!(is_configuration(&error), "{base_url}: {error}");
    }
}

#[tokio::test]
async fn an_unlisted_custom_model_stays_callable() {
    let mut hidden = RouterCustomModel::new("fixture-hidden", "http://127.0.0.1:9");
    hidden.listed = false;
    let upstream = Arc::new(Upstream::default());
    let router = Router::new(RouterOptions {
        credentials: Some(Arc::new(|_| None)),
        custom_models: vec![hidden],
        transport: Some(upstream.clone()),
        ..Default::default()
    })
    .unwrap();
    assert!(router.models().is_empty());
    router
        .respond(request(json!({"model":"fixture-hidden","input":"hello"})))
        .await
        .unwrap();
    assert_eq!(upstream.requests.lock().unwrap().len(), 1);
}

#[test]
fn shared_continuation_options_are_refused_when_incomplete() {
    let store = || -> Arc<dyn ResponseContinuationStore> { Arc::new(RecordingStore::default()) };
    let leases = || -> Arc<dyn tokedex_core::continuation::ContinuationLeaseStore> {
        Arc::new(InMemoryContinuationLeaseStore::new(Arc::new(|| 1_000)))
    };
    for continuation in [
        RouterContinuationOptions {
            store: Some(store()),
            owner_key: Some("owner".into()),
            ..Default::default()
        },
        RouterContinuationOptions {
            lease_store: Some(leases()),
            owner_key: Some("owner".into()),
            ..Default::default()
        },
        RouterContinuationOptions {
            store: Some(store()),
            lease_store: Some(leases()),
            ..Default::default()
        },
        RouterContinuationOptions {
            store: Some(store()),
            lease_store: Some(leases()),
            owner_key: Some(String::new()),
            ..Default::default()
        },
    ] {
        let error = construction_error(RouterOptions {
            continuation,
            ..Default::default()
        });
        assert!(is_configuration(&error), "{error}");
    }
}

#[tokio::test]
async fn a_blank_model_refuses_before_dispatch() {
    let upstream = Arc::new(Upstream::default());
    let router = local_router(upstream.clone(), "http://127.0.0.1:9");
    let whitespace = router
        .respond(request(json!({"model":"   ","input":"hello"})))
        .await;
    assert!(is_configuration(&whitespace.unwrap_err()));
    assert!(CanonicalResponseRequest::from_value(json!({"model":"","input":"hello"})).is_err());
    assert!(upstream.requests.lock().unwrap().is_empty());
}
