//! A Router's identity sources: a principal is exchanged for a minted bearer.
//! Every upstream and token-endpoint call is answered here.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex::{Router, RouterCredentials, RouterIdentitySource, wire};
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

const OPENAI_TOKEN_ENDPOINT: &str = "https://auth.openai.com/oauth/token";
const ANTHROPIC_TOKEN_ENDPOINT: &str = "https://api.anthropic.com/v1/oauth/token";
const IDENTITY_TOKEN: &str = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJjaSJ9.synthetic-signature";
const PRINCIPAL: &str =
    r#"{"identityProviderId":"idp-fixture","serviceAccountId":"sa-fixture","source":"ci"}"#;

struct Provider {
    exchange_status: u16,
    // How Messages answers, when it refuses.
    messages_refusal: Option<(u16, Value)>,
    exchanges: Mutex<Vec<Value>>,
    upstream: Mutex<Vec<HttpRequest>>,
}

impl Provider {
    fn new(exchange_status: u16) -> Arc<Self> {
        Arc::new(Self {
            exchange_status,
            messages_refusal: None,
            exchanges: Mutex::default(),
            upstream: Mutex::default(),
        })
    }
    fn hosts_and_bearers(&self) -> Vec<(String, Option<String>)> {
        self.upstream
            .lock()
            .unwrap()
            .iter()
            .map(|request| {
                (
                    reqwest::Url::parse(&request.url)
                        .unwrap()
                        .host_str()
                        .unwrap()
                        .to_owned(),
                    request.headers.get("authorization").cloned(),
                )
            })
            .collect()
    }
}

#[async_trait]
impl HttpTransport for Provider {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let mut response = if request.url == OPENAI_TOKEN_ENDPOINT
            || request.url == ANTHROPIC_TOKEN_ENDPOINT
        {
            self.exchanges.lock().unwrap().push(request.body);
            if self.exchange_status != 200 {
                return Ok(HttpResponse::bytes(self.exchange_status, "{}"));
            }
            HttpResponse::bytes(
                200,
                json!({"access_token":"minted-sdk","token_type":"Bearer","expires_in":3600})
                    .to_string(),
            )
        } else if request.url == "https://api.anthropic.com/v1/messages" {
            self.upstream.lock().unwrap().push(request);
            if let Some((status, body)) = &self.messages_refusal {
                HttpResponse::bytes(*status, body.to_string())
            } else {
                HttpResponse::bytes(
                200,
                json!({"id":"msg_fixture","type":"message","role":"assistant","model":"fixture-upstream",
                    "content":[{"type":"text","text":"hosted"}],"stop_reason":"end_turn","stop_sequence":null,
                    "usage":{"input_tokens":3,"output_tokens":2}})
                    .to_string(),
                )
            }
        } else if request.body.get("input").is_some() {
            self.upstream.lock().unwrap().push(request);
            HttpResponse::bytes(
                200,
                json!({"id":"resp_fixture","object":"response","created_at":1,"model":"fixture-upstream","status":"completed",
                    "output":[{"type":"message","id":"msg_fixture","role":"assistant","status":"completed",
                        "content":[{"type":"output_text","text":"hosted","annotations":[]}]}],
                    "usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}})
                .to_string(),
            )
        } else {
            self.upstream.lock().unwrap().push(request);
            HttpResponse::bytes(
                200,
                json!({"id":"chatcmpl_fixture","object":"chat.completion","created":1,"model":"fixture-upstream",
                    "choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":"hosted"}}],
                    "usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}})
                .to_string(),
            )
        };
        response
            .headers
            .insert("content-type".into(), "application/json".into());
        Ok(response)
    }
}

fn identity_source(binding: &str, token: Option<&'static str>) -> RouterIdentitySource {
    RouterIdentitySource {
        binding: binding.into(),
        read: Arc::new(move || Box::pin(async move { token.map(str::to_owned) })),
    }
}

fn credentials(values: &'static [(&'static str, &'static str)]) -> RouterCredentials {
    Arc::new(move |name| {
        values
            .iter()
            .find(|(key, _)| *key == name)
            .map(|(_, value)| (*value).to_owned())
    })
}

fn request() -> wire::ChatCompletionsRequest {
    wire::ChatCompletionsRequest::new("fixture-unlisted", vec![wire::Message::user("hi")])
}

async fn content(router: &Router) -> Value {
    let response = router.chat().completions().create(request()).await.unwrap();
    serde_json::to_value(&response).unwrap()["choices"][0]["message"]["content"].clone()
}

#[tokio::test]
async fn a_router_with_an_identity_source_exchanges_the_principal_and_sends_the_minted_bearer_without_one_it_never_does()
 {
    let minting = Provider::new(200);
    let router = Router::builder()
        .providers(["openai"])
        .credentials(credentials(&[("OPENAI_WORKLOAD_IDENTITY", PRINCIPAL)]))
        .transport(minting.clone())
        .identity_source(
            "ci",
            identity_source("OPENAI_WORKLOAD_IDENTITY", Some(IDENTITY_TOKEN)),
        )
        .build()
        .unwrap();
    assert_eq!(content(&router).await, "hosted");
    assert_eq!(
        *minting.exchanges.lock().unwrap(),
        [json!({
            "grant_type": "urn:ietf:params:oauth:grant-type:token-exchange", "subject_token": IDENTITY_TOKEN,
            "subject_token_type": "urn:ietf:params:oauth:token-type:jwt", "identity_provider_id": "idp-fixture", "service_account_id": "sa-fixture",
        })]
    );
    assert_eq!(
        minting.hosts_and_bearers(),
        [(
            "api.openai.com".to_owned(),
            Some("Bearer minted-sdk".to_owned())
        )]
    );

    // Not ready: a host that does not mint, a source bound to another binding.
    let plain = Provider::new(200);
    for (case, source) in [
        ("a host that does not mint", None),
        (
            "a source bound to another binding",
            Some("ANTHROPIC_WORKLOAD_IDENTITY"),
        ),
    ] {
        let mut builder = Router::builder()
            .providers(["openai"])
            .credentials(credentials(&[("OPENAI_WORKLOAD_IDENTITY", PRINCIPAL)]))
            .transport(plain.clone());
        if let Some(binding) = source {
            builder = builder.identity_source("ci", identity_source(binding, Some(IDENTITY_TOKEN)));
        }
        let error = builder
            .build()
            .unwrap()
            .chat()
            .completions()
            .create(request())
            .await
            .unwrap_err();
        assert!(
            error.to_string().contains("no ready provider key"),
            "{case}: {error}"
        );
    }
    assert_eq!(
        (
            plain.exchanges.lock().unwrap().len(),
            plain.upstream.lock().unwrap().len()
        ),
        (0, 0)
    );
}

#[tokio::test]
async fn a_key_beside_a_principal_is_ignored_and_never_sent_even_when_the_principal_fails() {
    for (case, exchange_status, sent) in [
        ("a principal that mints", 200, vec!["Bearer minted-sdk"]),
        ("a principal the token endpoint refuses", 401, vec![]),
    ] {
        let provider = Provider::new(exchange_status);
        let router = Router::builder()
            .providers(["openai"])
            .credentials(credentials(&[
                ("OPENAI_WORKLOAD_IDENTITY", PRINCIPAL),
                ("OPENAI_API_KEY", "sk-fixture"),
            ]))
            .transport(provider.clone())
            .identity_source(
                "ci",
                identity_source("OPENAI_WORKLOAD_IDENTITY", Some(IDENTITY_TOKEN)),
            )
            .build()
            .unwrap();
        let result = router.chat().completions().create(request()).await;
        assert_eq!(result.is_ok(), !sent.is_empty(), "{case}");
        let bearers: Vec<Option<String>> = provider
            .hosts_and_bearers()
            .into_iter()
            .map(|(_, bearer)| bearer)
            .collect();
        assert_eq!(
            bearers,
            sent.iter()
                .map(|bearer| Some((*bearer).to_owned()))
                .collect::<Vec<_>>(),
            "{case}"
        );
        assert_eq!(provider.exchanges.lock().unwrap().len(), 1, "{case}");
    }
}

#[tokio::test]
async fn an_identity_source_that_yields_no_token_or_a_failing_token_endpoint_moves_the_request_to_the_next_provider()
 {
    for (failure, exchange_status, token, class) in [
        (
            "an unreadable source",
            200,
            None,
            json!({"subkind": "Authentication", "credentialFault": true}),
        ),
        (
            "a token endpoint answering 503",
            503,
            Some(IDENTITY_TOKEN),
            json!({"subkind": "ServiceUnavailable", "credentialFault": null}),
        ),
    ] {
        let stub = Provider::new(exchange_status);
        let router = Router::builder()
            .providers(["openai", "groq"])
            .credentials(credentials(&[
                ("OPENAI_WORKLOAD_IDENTITY", PRINCIPAL),
                ("GROQ_API_KEY", "gsk-fixture"),
            ]))
            .transport(stub.clone())
            .identity_source("ci", identity_source("OPENAI_WORKLOAD_IDENTITY", token))
            .build()
            .unwrap();
        assert_eq!(content(&router).await, "hosted", "{failure}");
        assert_eq!(
            stub.hosts_and_bearers(),
            [(
                "api.groq.com".to_owned(),
                Some("Bearer gsk-fixture".to_owned())
            )],
            "{failure}"
        );
        // Alone, the provider fails with the class a Group moves on.
        let alone = Router::builder()
            .providers(["openai"])
            .credentials(credentials(&[("OPENAI_WORKLOAD_IDENTITY", PRINCIPAL)]))
            .transport(Provider::new(exchange_status))
            .identity_source("ci", identity_source("OPENAI_WORKLOAD_IDENTITY", token))
            .build()
            .unwrap();
        let error = alone
            .chat()
            .completions()
            .create(request())
            .await
            .unwrap_err();
        let data = match &error {
            tokedex::Error::Router(error) => serde_json::to_value(error.to_data()).unwrap(),
            other => panic!("{failure}: {other:?}"),
        };
        assert_eq!(
            (&data["kind"], &data["subkind"], data.get("credentialFault")),
            (
                &json!("Provider"),
                &class["subkind"],
                class
                    .get("credentialFault")
                    .filter(|fault| !fault.is_null())
            ),
            "{failure}: {data}"
        );
    }
}

#[tokio::test]
async fn an_anthropic_principal_reaches_messages_as_the_only_bearer_with_the_oauth_beta() {
    let stub = Provider::new(200);
    let router = Router::builder()
        .providers(["anthropic"])
        .credentials(credentials(&[(
            "ANTHROPIC_WORKLOAD_IDENTITY",
            r#"{"organizationId":"org-fixture","federationRuleId":"fdrl_fixture","source":"ci"}"#,
        )]))
        .transport(stub.clone())
        .identity_source(
            "ci",
            identity_source("ANTHROPIC_WORKLOAD_IDENTITY", Some(IDENTITY_TOKEN)),
        )
        .build()
        .unwrap();
    assert_eq!(content(&router).await, "hosted");
    assert_eq!(stub.exchanges.lock().unwrap().len(), 1);
    let upstream = stub.upstream.lock().unwrap();
    assert_eq!(upstream.len(), 1);
    let headers = &upstream[0].headers;
    assert_eq!(headers["authorization"], "Bearer minted-sdk");
    assert!(!headers.contains_key("x-api-key"), "{headers:?}");
    assert!(
        headers["anthropic-beta"]
            .split(',')
            .any(|beta| beta == "oauth-2025-04-20"),
        "{headers:?}"
    );
}

#[tokio::test]
async fn an_upstream_refusal_that_names_the_oauth_beta_shows_it_unredacted() {
    let stub = Arc::new(Provider {
        messages_refusal: Some((
            400,
            json!({"type": "error", "error": {"type": "invalid_request_error", "message": "unexpected beta oauth-2025-04-20"}}),
        )),
        ..Arc::into_inner(Provider::new(200)).unwrap()
    });
    let router = Router::builder()
        .providers(["anthropic"])
        .credentials(credentials(&[(
            "ANTHROPIC_WORKLOAD_IDENTITY",
            r#"{"organizationId":"org-fixture","federationRuleId":"fdrl_fixture","source":"ci"}"#,
        )]))
        .transport(stub.clone())
        .identity_source(
            "ci",
            identity_source("ANTHROPIC_WORKLOAD_IDENTITY", Some(IDENTITY_TOKEN)),
        )
        .build()
        .unwrap();
    let error = router
        .chat()
        .completions()
        .create(request())
        .await
        .unwrap_err();
    let shown = format!("{error} {error:?}");
    assert!(
        shown.contains("unexpected beta oauth-2025-04-20"),
        "{shown}"
    );
    assert!(!shown.contains("minted-sdk"), "{shown}");
}
