//! A caller's provider order: the `x-tokedex-provider-order` header, the
//! `provider_order` call option and the Router's order for each model.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokedex::{
    BatchCallOptions, BatchClientError, BatchItem, BatchOperation, BatchSubmission, Error,
    GatewayErrorKind, GatewayOptions, RequestOptions, Router, RouterCustomModel, wire,
};
use tokedex_core::errors::{ConfigurationErrorSubkind, RouterError};
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

const ORDER: &str = "x-tokedex-provider-order";

struct MockHttp {
    requests: Mutex<Vec<HttpRequest>>,
    reply: Box<dyn Fn(&HttpRequest) -> HttpResponse + Send + Sync>,
}
#[async_trait]
impl HttpTransport for MockHttp {
    async fn send(
        &self,
        request: HttpRequest,
        _ctx: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let response = (self.reply)(&request);
        self.requests.lock().unwrap().push(request);
        Ok(response)
    }
}

fn mock(reply: impl Fn(&HttpRequest) -> HttpResponse + Send + Sync + 'static) -> Arc<MockHttp> {
    Arc::new(MockHttp {
        requests: Default::default(),
        reply: Box::new(reply),
    })
}

fn chat_completion() -> HttpResponse {
    let mut response = HttpResponse::bytes(
        200,
        json!({"id":"fixture","object":"chat.completion","created":0,"model":"invented/model","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}).to_string(),
    );
    response
        .headers
        .insert("content-type".into(), "application/json".into());
    response
}

fn chat(model: &str) -> wire::ChatCompletionsRequest {
    wire::ChatCompletionsRequest::new(model, vec![wire::Message::user("Hi")])
}

fn header(request: &HttpRequest) -> Option<&str> {
    request.headers.get(ORDER).map(String::as_str)
}

fn invalid_config<T>(result: Result<T, Error>) -> bool {
    matches!(
        result,
        Err(Error::Router(error)) if matches!(
            *error,
            RouterError::Configuration { subkind: ConfigurationErrorSubkind::InvalidConfig, .. }
        )
    )
}

/// The `invalid_request` refusal a gateway gives, naming the order header.
fn refused_naming_the_header<T>(result: &Result<T, Error>) -> bool {
    matches!(
        result,
        Err(Error::Routing(refused))
            if refused.kind == GatewayErrorKind::BadRequest
                && refused.code.as_deref() == Some("invalid_request")
                && refused.message.starts_with(ORDER)
    )
}

fn gateway(options: GatewayOptions, http: Arc<MockHttp>) -> Router {
    Router::new(GatewayOptions {
        transport: Some(http),
        ..options
    })
    .unwrap()
}

#[tokio::test]
async fn gateway_order_is_one_header_from_the_option_or_the_router_config() {
    let http = mock(|_| chat_completion());
    let mut options = GatewayOptions::new("https://gateway.invalid", "fixture-key")
        .provider_order("invented/ordered", ["gamma", "alpha"])
        .provider_order("invented/defaulted", ["beta"]);
    options.headers.insert(ORDER.into(), "delta".into());
    let router = gateway(options, http.clone());
    let calls = [
        ("invented/ordered", RequestOptions::default()),
        (
            "invented/ordered",
            RequestOptions::default().provider_order(["beta", "alpha", "beta"]),
        ),
        (
            "invented/ordered",
            RequestOptions::default()
                .provider_order(["beta", "alpha"])
                .headers([("X-Tokedex-Provider-Order".into(), "beta,alpha".into())]),
        ),
        (
            "invented/ordered",
            RequestOptions::default().headers([(ORDER.into(), "epsilon ,  zeta".into())]),
        ),
        ("invented/defaulted", RequestOptions::default()),
        ("invented/unordered", RequestOptions::default()),
    ];
    for (model, call) in calls {
        router
            .with_options(call)
            .chat()
            .completions()
            .create(chat(model))
            .await
            .unwrap();
    }
    let requests = http.requests.lock().unwrap();
    let sent: Vec<_> = requests.iter().map(header).collect();
    assert_eq!(
        sent,
        [
            Some("gamma, alpha"),
            Some("beta, alpha"),
            Some("beta, alpha"),
            // A call's own header alone goes as written, for the gateway to read.
            Some("epsilon ,  zeta"),
            Some("beta"),
            // A model without a Router order sends the default header as written.
            Some("delta"),
        ]
    );
}

/// Headers whose names differ only in case are one header, as repeated HTTP
/// header lines are: their values join with commas in the order they were set.
fn split_headers(lines: [(&str, &str); 2]) -> RequestOptions {
    RequestOptions::default().headers(
        lines
            .into_iter()
            .map(|(name, value)| (name.to_owned(), value.to_owned())),
    )
}

#[tokio::test]
async fn gateway_joins_order_headers_whose_names_differ_only_in_case() {
    let http = mock(|_| chat_completion());
    let mut options = GatewayOptions::new("https://gateway.invalid", "fixture-key");
    options.headers.insert(ORDER.into(), "delta".into());
    options
        .headers
        .insert("X-Tokedex-Provider-Order".into(), "epsilon".into());
    let router = gateway(options, http.clone());
    let calls = [
        RequestOptions::default(),
        split_headers([("X-Tokedex-Provider-Order", "beta"), (ORDER, "alpha")]),
        split_headers([("X-Tokedex-Provider-Order", "beta"), (ORDER, "alpha")])
            .provider_order(["beta", "alpha"]),
        split_headers([(ORDER, "alpha"), ("X-Tokedex-Provider-Order", "beta")]),
    ];
    for call in calls {
        router
            .with_options(call)
            .chat()
            .completions()
            .create(chat("invented/model"))
            .await
            .unwrap();
    }
    let requests = http.requests.lock().unwrap();
    let sent: Vec<_> = requests.iter().map(header).collect();
    assert_eq!(
        sent,
        [
            Some("delta, epsilon"),
            Some("beta, alpha"),
            Some("beta, alpha"),
            Some("alpha, beta"),
        ]
    );
}

#[tokio::test]
async fn gateway_refuses_a_malformed_or_disagreeing_order_before_sending() {
    let http = mock(|_| chat_completion());
    let router = gateway(
        GatewayOptions::new("https://gateway.invalid", "fixture-key"),
        http.clone(),
    );
    for options in [
        RequestOptions::default().provider_order(Vec::<String>::new()),
        RequestOptions::default().provider_order(["Not An Id"]),
        RequestOptions::default().provider_order([" alpha"]),
        RequestOptions::default()
            .provider_order(["alpha", "beta"])
            .headers([(ORDER.into(), "beta, alpha".into())]),
    ] {
        let refused = router
            .with_options(options)
            .chat()
            .completions()
            .create(chat("invented/model"))
            .await;
        assert!(invalid_config(refused));
    }
    assert!(http.requests.lock().unwrap().is_empty());
    for order in [Vec::new(), vec!["Not An Id"]] {
        let options = GatewayOptions::new("https://gateway.invalid", "fixture-key")
            .provider_order("invented/model", order);
        assert!(invalid_config(Router::new(options)));
    }
}

#[tokio::test]
async fn gateway_batch_create_sends_its_order_and_reads_do_not() {
    let http =
        mock(|_| HttpResponse::bytes(201, json!({"id":"fixture-job","native":{}}).to_string()));
    let router = gateway(
        GatewayOptions::new("https://gateway.invalid", "fixture-key")
            .provider_order("invented/batched", ["gamma"]),
        http.clone(),
    );
    let submission = |model: &str| BatchSubmission {
        model: model.into(),
        operation: BatchOperation::Messages,
        items: Vec::new(),
        client_dialect_id: None,
    };
    let ordered = BatchCallOptions {
        provider_order: Some(vec!["beta".into(), "alpha".into()]),
        ..Default::default()
    };
    let batches = router.batches();
    batches
        .create(&submission("invented/model"), ordered.clone())
        .await
        .unwrap();
    batches
        .create(&submission("invented/batched"), BatchCallOptions::default())
        .await
        .unwrap();
    batches.retrieve("fixture-job", ordered).await.unwrap();
    let requests = http.requests.lock().unwrap();
    let sent: Vec<_> = requests.iter().map(header).collect();
    assert_eq!(sent, [Some("beta, alpha"), Some("gamma"), None]);
}

#[tokio::test]
async fn gateway_reads_a_gemini_calls_model_from_its_path_for_the_router_order() {
    let http = mock(|_| {
        let mut response = HttpResponse::bytes(
            200,
            json!({"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"ready"}]},"finishReason":"STOP"}]}).to_string(),
        );
        response
            .headers
            .insert("content-type".into(), "application/json".into());
        response
    });
    let router = gateway(
        GatewayOptions::new("https://gateway.invalid", "fixture-key")
            .provider_order("invented/gemini", ["gamma", "alpha"]),
        http.clone(),
    );
    router
        .generate_content()
        .create(
            "invented/gemini",
            json!({"contents":[{"role":"user","parts":[{"text":"Hi"}]}]}),
        )
        .await
        .unwrap();
    let requests = http.requests.lock().unwrap();
    assert_eq!(header(&requests[0]), Some("gamma, alpha"));
}

fn corpus(path: &str) -> Value {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../conformance/parity");
    serde_json::from_str(&std::fs::read_to_string(root.join(path)).unwrap()).unwrap()
}

fn expand(node: &Value, shared: &Value) -> Value {
    match node {
        Value::Object(members) if members.len() == 1 && members.contains_key("$shared") => {
            expand(&shared[members["$shared"].as_str().unwrap()], shared)
        }
        Value::Object(members) => Value::Object(
            members
                .iter()
                .map(|(key, value)| (key.clone(), expand(value, shared)))
                .collect(),
        ),
        Value::Array(items) => {
            Value::Array(items.iter().map(|item| expand(item, shared)).collect())
        }
        other => other.clone(),
    }
}

/// The parity corpus's invented routing catalogue. Its ordered fixture Group
/// lists four providers, deepinfra first; its single-strategy one, the same four.
const ORDERED: &str = "fixture/one-attempt";
const SINGLE: &str = "fixture/first";

fn routing_authority() -> Value {
    let packed = corpus("authorities.v1.json");
    expand(
        &packed["authorities"]["differential-routing"],
        &packed["shared"],
    )
}

fn embedded(builder: tokedex::RouterBuilder) -> (Router, Arc<MockHttp>) {
    let http = mock(|_| chat_completion());
    let router = builder
        .authority(routing_authority())
        .credentials(Arc::new(|_: &str| {
            Some("obvious-offline-fixture-key".into())
        }))
        .transport(http.clone())
        .build()
        .unwrap();
    (router, http)
}

fn ask(model: &str) -> Value {
    json!({"model": model, "input": "Hi", "store": false})
}

fn providers(http: &MockHttp) -> Vec<String> {
    let mut requests = http.requests.lock().unwrap();
    requests.drain(..).map(|request| request.provider).collect()
}

#[tokio::test]
async fn embedded_order_serves_the_first_named_provider() {
    let (router, http) = embedded(Router::builder());
    router.responses().create(ask(ORDERED)).await.unwrap();
    assert_eq!(providers(&http), ["deepinfra"]);
    for options in [
        RequestOptions::default().provider_order(["coreweave", "baseten"]),
        RequestOptions::default().headers([(ORDER.into(), "coreweave, baseten".into())]),
    ] {
        router
            .with_options(options)
            .responses()
            .create(ask(ORDERED))
            .await
            .unwrap();
        assert_eq!(providers(&http), ["coreweave"]);
    }
    // A named provider the Group lacks is passed over, and the pin still narrows.
    router
        .with_options(
            RequestOptions::default()
                .provider_order(["kimi", "novita", "baseten"])
                .providers(["baseten", "deepinfra"]),
        )
        .responses()
        .create(ask(ORDERED))
        .await
        .unwrap();
    assert_eq!(providers(&http), ["baseten"]);
}

#[tokio::test]
async fn embedded_joins_provider_headers_whose_names_differ_only_in_case() {
    let (router, http) = embedded(Router::builder());
    // kimi is a provider here that does not serve the model, so a call that
    // reads only its first value goes to the Group's own first provider.
    let calls = [
        (
            RequestOptions::default().headers([(ORDER.into(), "kimi, coreweave".into())]),
            "coreweave",
        ),
        (
            split_headers([("X-Tokedex-Provider-Order", "kimi"), (ORDER, "coreweave")]),
            "coreweave",
        ),
        (
            split_headers([("X-Tokedex-Provider-Order", "kimi"), (ORDER, "coreweave")])
                .provider_order(["kimi", "coreweave"]),
            "coreweave",
        ),
        (
            split_headers([
                (ORDER, "baseten"),
                ("X-Tokedex-Provider-Order", "coreweave"),
            ]),
            "baseten",
        ),
        (
            split_headers([
                ("X-Tokedex-Provider", "kimi"),
                ("x-tokedex-provider", "coreweave"),
            ]),
            "coreweave",
        ),
    ];
    for (options, served) in calls {
        router
            .with_options(options)
            .responses()
            .create(ask(ORDERED))
            .await
            .unwrap();
        assert_eq!(providers(&http), [served]);
    }
}

#[tokio::test]
async fn embedded_router_order_applies_per_model_and_with_options_overrides_it() {
    let (router, http) = embedded(Router::builder().provider_order(ORDERED, ["novita"]));
    router.responses().create(ask(ORDERED)).await.unwrap();
    assert_eq!(providers(&http), ["novita"]);
    router
        .with_options(RequestOptions::default().provider_order(["baseten"]))
        .responses()
        .create(ask(ORDERED))
        .await
        .unwrap();
    assert_eq!(providers(&http), ["baseten"]);
    // Another model's calls keep their own order.
    router.responses().create(ask(SINGLE)).await.unwrap();
    assert_eq!(providers(&http), ["deepinfra"]);
    let refused = Router::builder()
        .authority(routing_authority())
        .provider_order(ORDERED, ["Not An Id"])
        .build();
    assert!(refused.is_err());
}

#[tokio::test]
async fn embedded_unknown_order_is_bad_request_naming_the_header() {
    let (router, http) = embedded(Router::builder());
    for options in [
        RequestOptions::default().provider_order(["zeta"]),
        // The order is checked before the pin.
        RequestOptions::default()
            .provider_order(["zeta"])
            .providers(["eta"]),
    ] {
        match router
            .with_options(options)
            .responses()
            .create(ask(ORDERED))
            .await
        {
            Err(Error::Routing(refused)) => {
                assert_eq!(refused.code.as_deref(), Some("invalid_request"));
                assert!(refused.message.starts_with(ORDER), "{}", refused.message);
            }
            other => panic!("expected an invalid_request refusal, got {other:?}"),
        }
    }
    let unknown = router
        .with_options(RequestOptions::default().provider_order(["zeta"]))
        .batches()
        .create(
            &BatchSubmission {
                model: ORDERED.into(),
                operation: BatchOperation::ChatCompletions,
                items: vec![BatchItem {
                    custom_id: "fixture-item".into(),
                    body: json!({"messages": []}),
                }],
                client_dialect_id: None,
            },
            BatchCallOptions {
                provider_order: Some(vec!["zeta".into()]),
                ..Default::default()
            },
        )
        .await;
    assert!(
        matches!(&unknown, Err(BatchClientError::Response { status: 400, code, .. }) if code.as_deref() == Some("invalid_request")),
        "{:?}",
        unknown.err()
    );
    assert!(http.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn embedded_custom_model_ignores_the_order_but_refuses_a_malformed_one() {
    let (router, http) = embedded(
        Router::builder()
            .custom_model(RouterCustomModel::new(
                "invented-custom",
                "https://custom.invalid/v1",
            ))
            .provider_order("invented-custom", ["zeta"]),
    );
    router
        .with_options(RequestOptions::default().provider_order(["eta"]))
        .chat()
        .completions()
        .create(chat("invented-custom"))
        .await
        .unwrap();
    assert_eq!(providers(&http), ["openai-compatible"]);
    // A header alone is read as a gateway reads it: a malformed one is the
    // `invalid_request` refusal naming the header.
    let refused = router
        .with_options(RequestOptions::default().headers([(ORDER.into(), "Not An Id".into())]))
        .chat()
        .completions()
        .create(chat("invented-custom"))
        .await;
    assert!(refused_naming_the_header(&refused), "{:?}", refused.err());
    assert!(http.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn embedded_malformed_order_header_is_bad_request_unless_beside_the_option() {
    let (router, http) = embedded(Router::builder());
    for value in ["Not An Id", "", "alpha,", "\u{a0}baseten"] {
        let refused = router
            .with_options(RequestOptions::default().headers([(ORDER.into(), value.into())]))
            .responses()
            .create(ask(ORDERED))
            .await;
        assert!(
            refused_naming_the_header(&refused),
            "{value:?}: {:?}",
            refused.err()
        );
    }
    // Beside the option, a malformed header or one naming a different order is
    // the caller's invalid configuration.
    for options in [
        RequestOptions::default()
            .provider_order(["baseten"])
            .headers([(ORDER.into(), "Not An Id".into())]),
        RequestOptions::default()
            .provider_order(["baseten", "coreweave"])
            .headers([(ORDER.into(), "coreweave, baseten".into())]),
    ] {
        let refused = router
            .with_options(options)
            .responses()
            .create(ask(ORDERED))
            .await;
        assert!(invalid_config(refused));
    }
    assert!(http.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn batch_create_refuses_a_malformed_order_as_an_invalid_configuration_in_both_modes() {
    let submission = BatchSubmission {
        model: ORDERED.into(),
        operation: BatchOperation::ChatCompletions,
        items: vec![BatchItem {
            custom_id: "fixture-item".into(),
            body: json!({"messages": [{"role": "user", "content": "Hi"}]}),
        }],
        client_dialect_id: None,
    };
    let (local, local_http) = embedded(Router::builder());
    let remote_http =
        mock(|_| HttpResponse::bytes(201, json!({"id":"fixture-job","native":{}}).to_string()));
    let remote = gateway(
        GatewayOptions::new("https://gateway.invalid", "fixture-key"),
        remote_http.clone(),
    );
    for order in [Vec::new(), vec!["Not An Id"], vec![" baseten"]] {
        let options = BatchCallOptions {
            provider_order: Some(order.iter().map(|id| (*id).to_owned()).collect()),
            ..Default::default()
        };
        for (mode, router) in [("embedded", &local), ("gateway", &remote)] {
            let refused = router.batches().create(&submission, options.clone()).await;
            assert!(
                matches!(
                    &refused,
                    Err(BatchClientError::Transport(error)) if matches!(
                        **error,
                        RouterError::Configuration { subkind: ConfigurationErrorSubkind::InvalidConfig, .. }
                    )
                ),
                "{mode} {order:?}: {:?}",
                refused.err()
            );
        }
    }
    assert!(local_http.requests.lock().unwrap().is_empty());
    assert!(remote_http.requests.lock().unwrap().is_empty());
}
