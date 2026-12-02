use async_trait::async_trait;
use serde_json::json;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokedex_core::canonical_continuation::ResponseContinuationOptions;
use tokedex_core::canonical_continuation::UnleasedToolCalls;
use tokedex_core::canonical_execution::ResponseCallOptions;
use tokedex_core::canonical_execution::respond;
use tokedex_core::canonical_execution::response_continuation_target;
use tokedex_core::continuation::create_in_memory_continuation_lease_store;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::RequestContext;
use tokedex_core::router::Route;
use tokedex_core::router::RouterConfig;
use tokedex_core::router::create_router;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_openai::OpenAiOptions;

struct Recorded(AtomicUsize);
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let turn = self.0.fetch_add(1, Ordering::SeqCst);
        if request.url.ends_with("/chat/completions") {
            return Ok(HttpResponse::bytes(200, serde_json::to_vec(&json!({"id":"native-chat","model":"invented-model","choices":[{"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}})).unwrap()));
        }
        let output = if turn == 0 {
            json!([{"type":"function_call","id":"function-native","call_id":"call-fixture","name":"lookup","arguments":"{}"}])
        } else {
            json!([{"type":"message","id":"message-native","role":"assistant","content":[{"type":"output_text","text":"ready","annotations":[]}]}])
        };
        Ok(HttpResponse::bytes(200, serde_json::to_vec(&json!({
            "id":format!("native-{turn}"),"model":"invented-model","status":"completed","output":output,
            "usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}
        })).unwrap()))
    }
}

struct SelectSecond(Arc<Mutex<Vec<Option<usize>>>>);
#[async_trait]
impl tokedex_core::hooks::Hook for SelectSecond {
    async fn on_route_select(
        &self,
        routes: &[Route],
        _: &tokedex_core::types::ChatRequest,
        _: &tokedex_core::hooks::HookCtx,
    ) -> Result<Option<Route>, RouterError> {
        Ok(Some(routes[1].clone()))
    }
    async fn on_pre_submit(
        &self,
        request: tokedex_core::types::ChatRequest,
        context: &tokedex_core::hooks::HookCtx,
    ) -> Result<tokedex_core::types::ChatRequest, RouterError> {
        self.0.lock().unwrap().push(context.route_index);
        Ok(request)
    }
}

#[tokio::test]
async fn flat_hook_route_index_tracks_the_authored_identity() {
    let transport = Arc::new(Recorded(AtomicUsize::new(0)));
    let left = route("deployment-a", transport);
    let mut right = left.clone();
    right.deployment_id = Some("deployment-b".into());
    let observed = Arc::new(Mutex::new(vec![]));
    let router = create_router(RouterConfig {
        routes: vec![left, right],
        hooks: vec![Arc::new(SelectSecond(observed.clone()))],
        ..Default::default()
    })
    .unwrap();
    let response = tokedex_core::chat::chat(&router, "ready", Default::default())
        .await
        .unwrap();
    assert_eq!(response.text, "ready");
    assert_eq!(*observed.lock().unwrap(), vec![Some(1)]);
}

fn route(id: &str, transport: Arc<Recorded>) -> Route {
    let mut options = OpenAiOptions::new("obvious-fixture-key");
    options.transport = Some(transport);
    Route {
        provider: Arc::new(tokedex_openai::openai(options).unwrap()),
        model: "invented-model".into(),
        deployment_id: Some(id.into()),
        tags: None,
    }
}

#[test]
fn public_route_identity_requires_unique_nonempty_authored_ids() {
    let transport = Arc::new(Recorded(AtomicUsize::new(0)));
    for ids in [vec![" "], vec!["deployment-a", "deployment-a"]] {
        assert!(
            create_router(RouterConfig {
                routes: ids
                    .into_iter()
                    .map(|id| route(id, transport.clone()))
                    .collect(),
                ..Default::default()
            })
            .is_err()
        );
    }
    let left = route("deployment-a", transport.clone());
    let right = route("deployment-b", transport);
    assert_eq!(
        response_continuation_target(&left)["originDeploymentId"],
        "deployment-a"
    );
    assert_ne!(
        response_continuation_target(&left),
        response_continuation_target(&right)
    );
}

#[tokio::test]
async fn route_policy_cannot_duplicate_or_replace_a_registered_deployment_identity() {
    for duplicate in [true, false] {
        let transport = Arc::new(Recorded(AtomicUsize::new(0)));
        let registered = route("deployment-a", transport.clone());
        let router = create_router(RouterConfig {
            routes: vec![registered.clone()],
            ..Default::default()
        })
        .unwrap();
        let mut changed = registered.clone();
        changed.deployment_id = Some("not-registered".into());
        let chosen = if duplicate {
            vec![registered.clone(), registered]
        } else {
            vec![changed]
        };
        let result = respond(
            &router,
            CanonicalResponseRequest::new("public-fixture", "ready"),
            ResponseCallOptions {
                route_policy: Some(Arc::new(move |_, _| Ok(chosen.clone()))),
                ..Default::default()
            },
        )
        .await;
        assert!(
            result.is_err(),
            "route policy cannot manufacture an extra attempt"
        );
        assert_eq!(transport.0.load(Ordering::SeqCst), 0);
    }
}

#[tokio::test]
async fn shared_tool_affinity_uses_authored_route_identity_when_routes_are_reordered() {
    let unused = Arc::new(Recorded(AtomicUsize::new(0)));
    let served = Arc::new(Recorded(AtomicUsize::new(0)));
    let left = route("deployment-a", unused.clone());
    let right = route("deployment-b", served.clone());
    let first = create_router(RouterConfig {
        routes: vec![right.clone(), left.clone()],
        ..Default::default()
    })
    .unwrap();
    let second = create_router(RouterConfig {
        routes: vec![left, right],
        ..Default::default()
    })
    .unwrap();
    let options = ResponseCallOptions {
        continuation: Some(ResponseContinuationOptions {
            store: create_in_memory_continuation_lease_store(),
            owner_key: "owner-fixture".into(),
            public_model_group: "public-fixture".into(),
            lookup_references: None,
            lease_ttl_ms: None,
            now: None,
            random_uuid: None,
            unleased_tool_calls: UnleasedToolCalls::Refuse,
            on_unleased_tool_calls_served: None,
            tool_call_loss_point: false,
        }),
        ..Default::default()
    };
    respond(
        &first,
        CanonicalResponseRequest::new("public-fixture", "look up"),
        options.clone(),
    )
    .await
    .unwrap();
    let request=CanonicalResponseRequest::from_value(json!({"model":"public-fixture","input":[{"type":"function_call_output","callId":"call-fixture","output":"done"}]})).unwrap();
    let result = respond(&second, request, options).await.unwrap();
    assert_eq!(
        result.responses[0].status,
        tokedex_core::ir::ResponseStatus::Completed
    );
    assert_eq!(unused.0.load(Ordering::SeqCst), 0);
    assert_eq!(served.0.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn public_continuation_uses_the_callers_lease_id_generator() {
    let transport = Arc::new(Recorded(AtomicUsize::new(0)));
    let router = create_router(RouterConfig {
        routes: vec![route("deployment-fixture", transport)],
        ..Default::default()
    })
    .unwrap();
    let store = create_in_memory_continuation_lease_store();
    let options = ResponseCallOptions {
        continuation: Some(ResponseContinuationOptions {
            store: store.clone(),
            owner_key: "owner-fixture".into(),
            public_model_group: "public-fixture".into(),
            lookup_references: None,
            lease_ttl_ms: None,
            now: None,
            random_uuid: Some(Arc::new(|| "caller-issued-lease".into())),
            unleased_tool_calls: UnleasedToolCalls::Refuse,
            on_unleased_tool_calls_served: None,
            tool_call_loss_point: false,
        }),
        ..Default::default()
    };
    respond(
        &router,
        CanonicalResponseRequest::new("public-fixture", "look up"),
        options,
    )
    .await
    .unwrap();
    let followup = CanonicalResponseRequest::from_value(json!({"model":"public-fixture","input":[{"type":"function_call_output","callId":"call-fixture","output":"done"}]})).unwrap();
    let references = tokedex_core::ir::continuation_lookup_references(&followup);
    let leases = store
        .resolve(tokedex_core::ir::continuation_lookup(
            "owner-fixture",
            "public-fixture",
            &references,
        ))
        .await
        .unwrap();
    assert_eq!(leases.len(), 1);
    assert_eq!(leases[0].lease_id, "caller-issued-lease");
}
