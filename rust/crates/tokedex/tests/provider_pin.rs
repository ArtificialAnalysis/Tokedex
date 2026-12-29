use async_trait::async_trait;
use serde_json::{Value, json};
#[path = "parity/fixtures.rs"]
mod fixtures;
use fixtures::{corpus, expand};
use std::sync::{Arc, Mutex};
use tokedex::{
    BatchCallOptions, BatchClientError, BatchItem, BatchOperation, BatchSubmission, Error,
    GatewayOptions, ProviderNotServed, RequestOptions, Router, RouterOptions, Served, wire,
};
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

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

fn gateway(http: Arc<MockHttp>) -> Router {
    let mut options = GatewayOptions::new("https://gateway.invalid", "fixture-key");
    options.transport = Some(http);
    Router::new(options).unwrap()
}

fn completion() -> HttpResponse {
    let mut response = HttpResponse::bytes(
        200,
        json!({"id":"fixture","object":"chat.completion","created":0,"model":"invented/model","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}).to_string(),
    );
    response.headers.extend([
        ("content-type".to_owned(), "application/json".to_owned()),
        ("x-tokedex-provider".to_owned(), "beta".to_owned()),
        ("x-tokedex-model".to_owned(), "beta-model".to_owned()),
        (
            "x-tokedex-deployment".to_owned(),
            "beta-deployment".to_owned(),
        ),
        (
            "x-tokedex-strategy".to_owned(),
            "routing.ordered.v1".to_owned(),
        ),
    ]);
    response
}

fn chat() -> wire::ChatCompletionsRequest {
    wire::ChatCompletionsRequest::new("invented/model", vec![wire::Message::user("Hi")])
}

fn header(request: &HttpRequest) -> Option<&str> {
    request
        .headers
        .get("x-tokedex-provider")
        .map(String::as_str)
}

#[tokio::test]
async fn gateway_pin_is_one_header_narrowed_by_the_calls_header() {
    let http = mock(|_| completion());
    let router = gateway(http.clone());
    let pinned = |options: RequestOptions| router.with_options(options);
    pinned(RequestOptions::default().providers(["beta", "alpha"]))
        .chat()
        .completions()
        .create(chat())
        .await
        .unwrap();
    pinned(
        RequestOptions::default()
            .providers(["beta", "alpha"])
            .headers([("x-tokedex-provider".into(), "alpha, gamma".into())]),
    )
    .chat()
    .completions()
    .create(chat())
    .await
    .unwrap();
    pinned(RequestOptions::default().headers([("X-Tokedex-Provider".into(), "gamma".into())]))
        .chat()
        .completions()
        .create(chat())
        .await
        .unwrap();
    let requests = http.requests.lock().unwrap();
    let sent: Vec<_> = requests.iter().map(header).collect();
    assert_eq!(sent, [Some("beta, alpha"), Some("alpha"), Some("gamma")]);
}

#[tokio::test]
async fn gateway_joins_pin_headers_whose_names_differ_only_in_case() {
    let http = mock(|_| completion());
    let router = gateway(http.clone());
    let split = |lines: [(&str, &str); 2]| {
        RequestOptions::default().headers(
            lines
                .into_iter()
                .map(|(name, value)| (name.to_owned(), value.to_owned())),
        )
    };
    for options in [
        split([
            ("X-Tokedex-Provider", "beta"),
            ("x-tokedex-provider", "alpha"),
        ]),
        split([
            ("X-Tokedex-Provider", "beta"),
            ("x-tokedex-provider", "alpha"),
        ])
        .providers(["beta", "gamma"]),
        split([
            ("x-tokedex-provider", "alpha"),
            ("X-Tokedex-Provider", "beta"),
        ]),
    ] {
        router
            .with_options(options)
            .chat()
            .completions()
            .create(chat())
            .await
            .unwrap();
    }
    let requests = http.requests.lock().unwrap();
    let sent: Vec<_> = requests.iter().map(header).collect();
    assert_eq!(
        sent,
        [Some("beta, alpha"), Some("beta"), Some("alpha, beta")]
    );
}

#[tokio::test]
async fn gateway_refuses_a_malformed_or_disjoint_pin_before_sending() {
    let http = mock(|_| completion());
    let router = gateway(http.clone());
    for options in [
        RequestOptions::default().providers(Vec::<String>::new()),
        RequestOptions::default().providers(["Not An Id"]),
        RequestOptions::default()
            .providers(["alpha"])
            .headers([("x-tokedex-provider".into(), "beta".into())]),
    ] {
        let refused = router
            .with_options(options)
            .chat()
            .completions()
            .create(chat())
            .await;
        assert!(refused.is_err());
    }
    assert!(http.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn gateway_on_served_hears_the_named_provider_and_not_a_refusal() {
    let served = Arc::new(Mutex::new(Vec::<Served>::new()));
    let heard = served.clone();
    let router = gateway(mock(|_| completion())).with_options(
        RequestOptions::default().on_served(move |value| heard.lock().unwrap().push(value.clone())),
    );
    router.chat().completions().create(chat()).await.unwrap();
    assert_eq!(
        served.lock().unwrap().as_slice(),
        [Served {
            provider: "beta".into(),
            upstream_model: "beta-model".into(),
            deployment: Some("beta-deployment".into()),
            strategy: Some("routing.ordered.v1".into()),
            api_selection: None,
        }]
    );
    let refused = gateway(mock(|_| {
        let mut response = HttpResponse::bytes(
            503,
            json!({"error":{"code":"provider_unavailable","message":"down"}}).to_string(),
        );
        response
            .headers
            .insert("x-tokedex-provider".into(), "beta".into());
        response
    }))
    .with_options(RequestOptions::default().on_served(|_| panic!("a refusal served")));
    assert!(refused.chat().completions().create(chat()).await.is_err());
}

#[tokio::test]
async fn gateway_refused_pin_is_provider_not_served_in_each_envelope() {
    let message = "gamma does not serve this model on this API. Providers that can serve it here: alpha, beta.";
    for body in [
        json!({"error":{"code":"provider_not_served","type":"invalid_request_error","param":"x-tokedex-provider","message":message,"providers":["alpha","beta"]}}),
        json!({"type":"error","error":{"code":"provider_not_served","type":"invalid_request_error","message":message,"providers":["alpha","beta"]}}),
        json!({"error":{"code":422,"status":"FAILED_PRECONDITION","message":message,"details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"PROVIDER_NOT_SERVED","domain":"tokedex","metadata":{"providers":"alpha,beta"}}]}}),
    ] {
        let body = body.to_string();
        let router = gateway(mock(move |_| HttpResponse::bytes(422, body.clone())))
            .with_options(RequestOptions::default().providers(["gamma"]));
        match router.chat().completions().create(chat()).await {
            Err(Error::ProviderNotServed(refused)) => assert_eq!(
                refused,
                ProviderNotServed {
                    message: message.into(),
                    requested: vec!["gamma".into()],
                    providers: vec!["alpha".into(), "beta".into()],
                }
            ),
            other => panic!("expected ProviderNotServed, got {other:?}"),
        }
    }
}

#[tokio::test]
async fn gateway_batch_create_sends_its_pin_and_reads_do_not() {
    let http =
        mock(|_| HttpResponse::bytes(201, json!({"id":"fixture-job","native":{}}).to_string()));
    let router = gateway(http.clone()).with_options(RequestOptions::default().providers(["beta"]));
    let submission = BatchSubmission {
        model: "invented/model".into(),
        operation: BatchOperation::Messages,
        items: Vec::new(),
        client_dialect_id: None,
    };
    router
        .batches()
        .create(&submission, BatchCallOptions::default())
        .await
        .unwrap();
    router
        .batches()
        .create(
            &submission,
            BatchCallOptions {
                providers: Some(vec!["alpha".into()]),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    router
        .batches()
        .retrieve("fixture-job", BatchCallOptions::default())
        .await
        .unwrap();
    let requests = http.requests.lock().unwrap();
    let sent: Vec<_> = requests.iter().map(header).collect();
    assert_eq!(sent, [Some("beta"), Some("alpha"), None]);
}

/// An embedded Router for one parity case, answering with its recorded upstream exchanges.
fn replay_case(case_id: &str) -> (Router, Value, Value) {
    let case = corpus(&format!("cases/{case_id}.json"));
    let golden = corpus(&format!("goldens/{case_id}.json"));
    let packed = corpus("authorities.v1.json");
    let authority = expand(
        &packed["authorities"][case["authority"].as_str().unwrap()],
        &packed["shared"],
    );
    let answers = Mutex::new(case["upstream"].as_array().unwrap().clone().into_iter());
    let http = mock(move |_| {
        let exchange = answers.lock().unwrap().next().expect("a recorded answer");
        let mut response = HttpResponse::bytes(
            exchange["status"].as_u64().unwrap_or(200) as u16,
            exchange["json"].to_string(),
        );
        response
            .headers
            .insert("content-type".into(), "application/json".into());
        response
    });
    let credentials: std::collections::BTreeMap<String, String> =
        serde_json::from_value(case["credentials"].clone()).unwrap();
    let router = Router::builder()
        .authority(authority)
        .credentials(Arc::new(move |name: &str| credentials.get(name).cloned()))
        .transport(http)
        .build()
        .unwrap();
    (router, case["steps"][0].clone(), golden)
}

fn embedded(case_id: &str) -> (Router, Value, Vec<String>, Value) {
    let (router, step, golden) = replay_case(case_id);
    let providers = step["providers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|id| id.as_str().unwrap().to_owned())
        .collect();
    (router, step["body"].clone(), providers, golden)
}

#[tokio::test]
async fn embedded_batch_creation_inherits_the_router_provider_list_unless_explicitly_overridden() {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let (group, deployment) = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "anthropic.messages"
        })
        .find_map(|group| {
            group["deploymentIds"]
                .as_array()?
                .iter()
                .filter_map(|id| catalogue.deployment(id.as_str()?))
                .find(|deployment| {
                    deployment["providerId"] == "anthropic"
                        && deployment["enabled"] == true
                        && deployment["nativeBatch"]["status"] == "supported"
                })
                .map(|deployment| (group, deployment))
        })
        .expect("a reviewed Anthropic Messages Batch Group");
    let credential = deployment["credentialResolverRef"]["reference"]
        .as_str()
        .unwrap();
    let http = mock(|_| {
        HttpResponse::bytes(
            200,
            r#"{"id":"fixture-batch","processing_status":"in_progress"}"#,
        )
    });
    let router = Router::new(RouterOptions {
        providers: Some(vec!["fireworks".into()]),
        credentials: Some(Arc::new(move |name| {
            (name == credential).then(|| "fixture-key".into())
        })),
        transport: Some(http.clone()),
        batch_receipt_secret: Some("fixture-receipt-secret".into()),
        ..Default::default()
    })
    .unwrap();
    let submission = BatchSubmission {
        model: group["publicModelId"].as_str().unwrap().to_owned(),
        operation: BatchOperation::Messages,
        items: vec![BatchItem {
            custom_id: "fixture-item".into(),
            body: json!({"max_tokens": 32, "messages": [{"role": "user", "content": "Hi"}]}),
        }],
        client_dialect_id: None,
    };

    let denied = router
        .batches()
        .create(&submission, BatchCallOptions::default())
        .await;
    assert!(
        http.requests.lock().unwrap().is_empty(),
        "Batch dispatched outside the Router default"
    );
    assert!(
        matches!(&denied, Err(BatchClientError::ProviderNotServed(refused)) if refused.requested == ["fireworks"] && refused.providers == ["anthropic"]),
        "{denied:?}"
    );

    let scoped = router.with_options(RequestOptions::default().providers(["anthropic"]));
    scoped
        .batches()
        .create(&submission, BatchCallOptions::default())
        .await
        .unwrap();
    let denied = scoped
        .batches()
        .create(
            &submission,
            BatchCallOptions {
                providers: Some(vec!["fireworks".into()]),
                ..Default::default()
            },
        )
        .await;
    assert!(
        matches!(&denied, Err(BatchClientError::ProviderNotServed(refused)) if refused.requested == ["fireworks"] && refused.providers == ["anthropic"]),
        "{denied:?}"
    );
    assert_eq!(http.requests.lock().unwrap().len(), 1);

    let created = router
        .batches()
        .create(
            &submission,
            BatchCallOptions {
                providers: Some(vec!["anthropic".into()]),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    router
        .batches()
        .retrieve(&created.id, BatchCallOptions::default())
        .await
        .unwrap();
    let requests = http.requests.lock().unwrap();
    assert_eq!(requests.len(), 3);
    assert!(
        requests
            .iter()
            .all(|request| request.provider == "anthropic")
    );
}

#[tokio::test]
async fn embedded_buffered_omissions_are_separate_from_admission() {
    for api in ["openai-chat-completions", "anthropic-messages"] {
        let (router, step, _) = replay_case(&format!("projection-report/{api}-buffered"));
        let steps = Arc::new(Mutex::new(Vec::<String>::new()));
        let admission = steps.clone();
        let projection = steps.clone();
        let options = RequestOptions {
            on_fidelity_decision: Some(Arc::new(move |_| {
                admission.lock().unwrap().push("admission".into())
            })),
            on_response_projection_report: Some(Arc::new(move |r| {
                projection
                    .lock()
                    .unwrap()
                    .extend(r.degradations.into_iter().map(|d| d.code));
            })),
            ..Default::default()
        };
        let router = router.with_options(options);
        if api == "anthropic-messages" {
            router
                .messages()
                .create(step["body"].clone())
                .await
                .unwrap();
        } else {
            router
                .chat()
                .completions()
                .create(step["body"].clone())
                .await
                .unwrap();
        }
        assert_eq!(
            steps.lock().unwrap().as_slice(),
            [
                "admission",
                "provider.degradation.response.encrypted_reasoning_omitted"
            ]
        );
    }
    let http = mock(|_| panic!("a local observer reached the gateway"));
    let router = gateway(http.clone()).with_options(RequestOptions {
        on_response_projection_report: Some(Arc::new(|_| panic!("unexpected callback"))),
        ..Default::default()
    });
    let error = router
        .chat()
        .completions()
        .create(chat())
        .await
        .unwrap_err();
    assert!(error.to_string().contains("response omissions"), "{error}");
    assert!(http.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn embedded_on_served_names_the_provider_the_pin_chose() {
    let (router, body, providers, _) = embedded(
        "model-groups/fixture-pinnable-pinned-to-one-provider-serves-there-messages-create",
    );
    let served = Arc::new(Mutex::new(Vec::<Served>::new()));
    let heard = served.clone();
    router
        .with_options(
            RequestOptions::default()
                .providers(providers.clone())
                .on_served(move |value| heard.lock().unwrap().push(value.clone())),
        )
        .messages()
        .create(body)
        .await
        .unwrap();
    let served = served.lock().unwrap();
    assert_eq!(served.len(), 1);
    assert_eq!(served[0].provider, providers[0]);
    assert!(served[0].deployment.is_some() && !served[0].upstream_model.is_empty());
}

#[tokio::test]
async fn embedded_refused_pin_is_provider_not_served_naming_providers_with_a_key() {
    let (router, body, providers, golden) = embedded(
        "model-groups/fixture-pinnable-pinned-to-a-provider-without-a-key-names-those-with-one-messages-create",
    );
    let expected = &golden["outcome"]["error"];
    match router
        .with_options(RequestOptions::default().providers(providers.clone()))
        .messages()
        .create(body)
        .await
    {
        Err(Error::ProviderNotServed(refused)) => {
            assert_eq!(refused.message, expected["message"]);
            assert_eq!(json!(refused.providers), expected["providers"]);
            assert_eq!(refused.requested, providers);
        }
        other => panic!("expected ProviderNotServed, got {other:?}"),
    }
}

#[tokio::test]
async fn gateway_batch_refused_pin_is_provider_not_served() {
    let router = gateway(mock(|_| {
        HttpResponse::bytes(
            422,
            json!({"error":{"code":"provider_not_served","param":"x-tokedex-provider","message":"gamma does not serve this model on this API.","providers":["alpha","beta"]}}).to_string(),
        )
    }));
    let submission = BatchSubmission {
        model: "invented/model".into(),
        operation: BatchOperation::Messages,
        items: Vec::new(),
        client_dialect_id: None,
    };
    let options = BatchCallOptions {
        providers: Some(vec!["gamma".into()]),
        ..Default::default()
    };
    match router.batches().create(&submission, options).await {
        Err(BatchClientError::ProviderNotServed(refused)) => {
            assert_eq!(refused.providers, ["alpha", "beta"]);
            assert_eq!(refused.requested, ["gamma"]);
        }
        other => panic!("expected ProviderNotServed, got {other:?}"),
    }
}

#[tokio::test]
async fn embedded_batch_pin_is_refused_as_any_other_calls_is() {
    let (router, body, providers, golden) = embedded(
        "model-groups/fixture-pinnable-pinned-to-a-provider-without-a-key-names-those-with-one-messages-create",
    );
    let submission = BatchSubmission {
        model: body["model"].as_str().unwrap().to_owned(),
        operation: BatchOperation::Messages,
        items: vec![BatchItem {
            custom_id: "fixture-item".into(),
            body,
        }],
        client_dialect_id: None,
    };
    let pinned = |providers: Vec<String>| BatchCallOptions {
        providers: Some(providers),
        ..Default::default()
    };
    match router
        .batches()
        .create(&submission, pinned(vec!["nowhere".into()]))
        .await
    {
        Err(BatchClientError::Response { status, code, .. }) => {
            assert_eq!((status, code.as_deref()), (400, Some("invalid_request")));
        }
        other => panic!("expected a 400 refusal, got {other:?}"),
    }
    match router
        .batches()
        .create(&submission, pinned(providers))
        .await
    {
        Err(BatchClientError::ProviderNotServed(refused)) => {
            assert_eq!(
                json!(refused.providers),
                golden["outcome"]["error"]["providers"]
            );
        }
        other => panic!("expected ProviderNotServed, got {other:?}"),
    }
    // A provider that serves the model but runs no Batch for it is refused as the pin, naming
    // the providers that can take the job, worded as the gateway words it.
    let no_batch = golden["outcome"]["error"]["providers"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .find(|provider| *provider != "deepinfra")
        .unwrap()
        .to_owned();
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    // Select a model where both providers serve Chat and just one has verified Batch.
    let (group, keys) = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| {
            g["enabled"] == true
                && g["clientDialectId"] == "anthropic.messages"
                && g["operations"][0]["providerDialectId"] == "openai.chat-completions"
        })
        .find_map(|g| {
            let members: Vec<_> = g["deploymentIds"]
                .as_array()?
                .iter()
                .filter_map(|id| catalogue.deployment(id.as_str()?))
                .filter(|d| d["enabled"] == true)
                .collect();
            let batch = members.iter().find(|d| {
                d["providerId"] == "deepinfra" && d["nativeBatch"]["status"] == "supported"
            })?;
            let other = members.iter().find(|d| {
                d["providerId"] == no_batch && d["nativeBatch"]["status"] != "supported"
            })?;
            Some((
                g,
                [batch, other].map(|d| {
                    d["credentialResolverRef"]["reference"]
                        .as_str()
                        .unwrap()
                        .to_owned()
                }),
            ))
        })
        .expect("a Chat model on a Batch provider and a provider without Batch");
    let batch_router = Router::builder()
        .credentials(Arc::new(move |name: &str| {
            keys.iter()
                .any(|key| key == name)
                .then(|| "fixture-key".to_owned())
        }))
        .transport(mock(|_| panic!("a refused Batch pin must not dispatch")))
        .build()
        .unwrap();
    let chat = BatchSubmission {
        model: group["publicModelId"].as_str().unwrap().to_owned(),
        operation: BatchOperation::ChatCompletions,
        items: vec![BatchItem {
            custom_id: "fixture-item".into(),
            body: json!({"messages": []}),
        }],
        client_dialect_id: Some("anthropic.messages".into()),
    };
    match batch_router
        .batches()
        .create(&chat, pinned(vec![no_batch.clone()]))
        .await
    {
        Err(BatchClientError::ProviderNotServed(refused)) => {
            assert_eq!(refused.providers, ["deepinfra"]);
            assert_eq!(
                refused.message,
                format!(
                    "None of the requested providers ({no_batch}) can serve this request. \
                     Providers that can serve it here: deepinfra."
                )
            );
        }
        other => panic!("expected ProviderNotServed, got {other:?}"),
    }
}
