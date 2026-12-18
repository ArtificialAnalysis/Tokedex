//! A Router's identity sources: a principal is exchanged for a minted bearer.
//! Every upstream and token-endpoint call is answered here.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex::{
    Router, RouterCredentials, RouterCustomModel, RouterCustomProtocol, RouterIdentitySource, wire,
};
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

// The Foundry resource and its Entra token endpoint, each call recorded.
#[derive(Default)]
struct Foundry {
    exchanges: Mutex<Vec<(String, Value)>>,
    upstream: Mutex<Vec<HttpRequest>>,
}

#[async_trait]
impl HttpTransport for Foundry {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let body = if request
            .url
            .starts_with("https://login.microsoftonline.com/")
        {
            // Parsed as a query, by the URL parser this crate already has.
            let mut form = reqwest::Url::parse("https://form.invalid/").unwrap();
            form.set_query(request.body.as_str());
            let fields: serde_json::Map<String, Value> = form
                .query_pairs()
                .map(|(name, value)| (name.into_owned(), json!(value)))
                .collect();
            self.exchanges
                .lock()
                .unwrap()
                .push((request.url, Value::Object(fields)));
            json!({"access_token":"entra-minted-sdk","token_type":"Bearer","expires_in":3600})
        } else if request.url.ends_with("/messages") {
            self.upstream.lock().unwrap().push(request);
            json!({"id":"msg_fixture","type":"message","role":"assistant","model":"fixture-upstream",
                "content":[{"type":"text","text":"hosted"}],"stop_reason":"end_turn","stop_sequence":null,
                "usage":{"input_tokens":3,"output_tokens":2}})
        } else {
            self.upstream.lock().unwrap().push(request);
            json!({"id":"resp_fixture","object":"response","created_at":1,"model":"fixture-upstream","status":"completed",
                "output":[{"type":"message","id":"msg_fixture","role":"assistant","status":"completed",
                    "content":[{"type":"output_text","text":"hosted","annotations":[]}]}],
                "usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}})
        };
        let mut response = HttpResponse::bytes(200, body.to_string());
        response
            .headers
            .insert("content-type".into(), "application/json".into());
        Ok(response)
    }
}

#[tokio::test]
async fn an_azure_principal_mints_one_entra_token_that_responses_and_messages_on_the_foundry_resource_both_send_as_the_only_bearer()
 {
    const TENANT_ID: &str = "00000000-0000-4000-8000-00000000aaaa";
    const CLIENT_ID: &str = "00000000-0000-4000-8000-00000000cccc";
    let foundry = Arc::new(Foundry::default());
    let read = Arc::new(Mutex::new(Vec::<String>::new()));
    let credentials: RouterCredentials = {
        let read = read.clone();
        Arc::new(move |name| {
            read.lock().unwrap().push(name.to_owned());
            match name {
                "AZURE_WORKLOAD_IDENTITY" => Some(
                    json!({"tenantId": TENANT_ID, "clientId": CLIENT_ID, "source": "ci"})
                        .to_string(),
                ),
                "AZURE_RESOURCE_NAME" => Some("fixture-resource".to_owned()),
                // Beside a principal, the key is never read.
                "AZURE_API_KEY" => Some("azure-key-fixture".to_owned()),
                _ => None,
            }
        })
    };
    // Two deployments on the Foundry resource: one on its OpenAI route, one on its Anthropic route.
    let router = Router::builder()
        .providers(["azure"])
        .credentials(credentials)
        .transport(foundry.clone())
        .custom_model(
            RouterCustomModel::on_provider("team/azure-responses", "azure", "fixture-deployment")
                .with_protocol(RouterCustomProtocol::Responses),
        )
        .custom_model(
            RouterCustomModel::on_provider("team/azure-messages", "azure", "fixture-claude")
                .with_protocol(RouterCustomProtocol::Messages {
                    api_version: "2023-06-01".into(),
                    max_output_tokens: 1024,
                }),
        )
        .identity_source(
            "ci",
            identity_source("AZURE_WORKLOAD_IDENTITY", Some(IDENTITY_TOKEN)),
        )
        .build()
        .unwrap();
    let responses: wire::ResponsesRequest =
        serde_json::from_value(json!({"model": "team/azure-responses", "input": "hi"})).unwrap();
    router.responses().create(responses).await.unwrap();
    let messages: wire::MessagesRequest = serde_json::from_value(json!({
        "model": "team/azure-messages", "max_tokens": 16,
        "messages": [{"role": "user", "content": "hi"}],
    }))
    .unwrap();
    router.messages().create(messages).await.unwrap();
    assert_eq!(
        *foundry.exchanges.lock().unwrap(),
        [(
            format!("https://login.microsoftonline.com/{TENANT_ID}/oauth2/v2.0/token"),
            json!({
                "client_id": CLIENT_ID, "scope": "https://ai.azure.com/.default", "grant_type": "client_credentials",
                "client_assertion_type": "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", "client_assertion": IDENTITY_TOKEN,
            })
        )]
    );
    let upstream = foundry.upstream.lock().unwrap();
    let hosts: Vec<String> = upstream
        .iter()
        .map(|request| {
            reqwest::Url::parse(&request.url)
                .unwrap()
                .host_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    assert_eq!(hosts, ["fixture-resource.services.ai.azure.com"; 2]);
    for request in upstream.iter() {
        let headers = &request.headers;
        assert_eq!(headers["authorization"], "Bearer entra-minted-sdk");
        assert!(!headers.contains_key("api-key"), "{headers:?}");
        assert!(!headers.contains_key("x-api-key"), "{headers:?}");
    }
    assert!(
        !read
            .lock()
            .unwrap()
            .iter()
            .any(|name| name == "AZURE_API_KEY"),
        "the key beside a principal was read"
    );
}

#[derive(Default)]
struct Bedrock(Mutex<Vec<HttpRequest>>);

#[async_trait]
impl HttpTransport for Bedrock {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let url = request.url.clone();
        self.0.lock().unwrap().push(request);
        if url == "https://sts.us-west-2.amazonaws.com/" {
            return Ok(HttpResponse::bytes(
                200,
                concat!(
                    "<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult>",
                    "<Credentials><AccessKeyId>FIXTURETEMP</AccessKeyId><SecretAccessKey>fixture-secret</SecretAccessKey>",
                    "<SessionToken>fixture-session</SessionToken><Expiration>2099-01-01T01:00:00Z</Expiration>",
                    "</Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>"
                ),
            ));
        }
        let body = if url.ends_with("/converse") {
            json!({"output":{"message":{"role":"assistant","content":[{"text":"hosted"}]}},"stopReason":"end_turn",
                "usage":{"inputTokens":3,"outputTokens":2,"totalTokens":5},"metrics":{"latencyMs":1}})
        } else if url.ends_with("/responses") {
            json!({"id":"resp_hosted","object":"response","created_at":1,"model":"fixture","status":"completed",
                "output":[{"type":"message","id":"msg_hosted","role":"assistant","status":"completed",
                    "content":[{"type":"output_text","text":"hosted","annotations":[]}]}],
                "usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}})
        } else if url.ends_with("/invoke") {
            json!({"id":"msg_hosted","type":"message","role":"assistant","model":"fixture","content":[{"type":"text","text":"hosted"}],
                "stop_reason":"end_turn","stop_sequence":null,"usage":{"input_tokens":3,"output_tokens":2}})
        } else {
            json!({"id":"chatcmpl-hosted","object":"chat.completion","created":1,"model":"fixture",
                "choices":[{"index":0,"message":{"role":"assistant","content":"hosted"},"finish_reason":"stop"}],
                "usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}})
        };
        Ok(HttpResponse::bytes(200, body.to_string()))
    }
}

fn bedrock_router(
    transport: Arc<Bedrock>,
    region: &'static str,
    principal: bool,
    reads: Arc<Mutex<Vec<String>>>,
) -> Router {
    let source_reads = reads.clone();
    let model = |name, protocol| {
        RouterCustomModel::on_provider(name, "amazon-bedrock", "fixture").with_protocol(protocol)
    };
    Router::builder()
        .providers(["amazon-bedrock"])
        .credentials(Arc::new(move |name| match name {
            "AWS_BEDROCK_REGION" => Some(region.to_owned()),
            "AWS_BEDROCK_WORKLOAD_IDENTITY" => principal.then(|| {
                json!({"source":"ci","roleArn":"arn:aws:iam::000000000000:role/fixture"})
                    .to_string()
            }),
            "AWS_BEDROCK_ACCESS_KEY_ID"
            | "AWS_BEDROCK_SECRET_ACCESS_KEY"
            | "AWS_BEDROCK_SESSION_TOKEN"
            | "AWS_BEDROCK_API_KEY" => {
                reads.lock().unwrap().push(name.to_owned());
                Some("FIXTURESTATIC".to_owned())
            }
            _ => None,
        }))
        .transport(transport)
        .custom_model(model("team/mantle", RouterCustomProtocol::ChatCompletions))
        .custom_model(model(
            "team/invoke",
            RouterCustomProtocol::Messages {
                api_version: "2023-06-01".into(),
                max_output_tokens: 1024,
            },
        ))
        .custom_model(model(
            "team/converse",
            RouterCustomProtocol::BedrockConverse,
        ))
        .identity_source(
            "ci",
            RouterIdentitySource {
                binding: "AWS_BEDROCK_WORKLOAD_IDENTITY".into(),
                read: Arc::new(move || {
                    source_reads.lock().unwrap().push("source".into());
                    Box::pin(async { Some(IDENTITY_TOKEN.to_owned()) })
                }),
            },
        )
        .build()
        .unwrap()
}

#[tokio::test]
async fn bedrock_native_routes_share_a_regional_session_without_reading_static_credentials() {
    let transport = Arc::new(Bedrock::default());
    let reads = Arc::new(Mutex::new(Vec::new()));
    let router = bedrock_router(transport.clone(), "us-west-2", true, reads.clone());
    router
        .chat()
        .completions()
        .create(wire::ChatCompletionsRequest::new(
            "team/mantle",
            vec![wire::Message::user("hi")],
        ))
        .await
        .unwrap();
    router.messages().create(json!({"model":"team/invoke","max_tokens":16,"messages":[{"role":"user","content":"hi"}]})).await.unwrap();
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let compiled = catalogue.compiled();
    let runtime = compiled["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| {
            d["enabled"] == true
                && d["trustedImplementationId"] == "amazon-bedrock-runtime.responses"
        })
        .unwrap();
    let group = compiled["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            g["enabled"] == true
                && g["clientDialectId"] == "openai.responses"
                && g["deploymentIds"]
                    .as_array()
                    .unwrap()
                    .contains(&runtime["deploymentId"])
        })
        .unwrap();
    for model in ["team/converse", group["publicModelId"].as_str().unwrap()] {
        router
            .responses()
            .create(wire::ResponsesRequest::new(model, "hi"))
            .await
            .unwrap();
    }
    assert_eq!(*reads.lock().unwrap(), ["source"]);
    let calls = transport.0.lock().unwrap();
    assert_eq!(calls.len(), 5);
    assert_eq!(calls[0].url, "https://sts.us-west-2.amazonaws.com/");
    assert!(!calls[0].headers.contains_key("authorization"));
    assert!(calls[0].body.as_str().unwrap().contains(IDENTITY_TOKEN));
    for (call, path) in calls[1..].iter().zip([
        "/v1/chat/completions",
        "/model/fixture/invoke",
        "/model/fixture/converse",
        "/openai/v1/responses",
    ]) {
        assert!(call.url.ends_with(path));
        let service = if call.url.contains("mantle") {
            "bedrock-mantle"
        } else {
            "bedrock"
        };
        assert!(call.headers["authorization"].contains("Credential=FIXTURETEMP/"));
        assert!(
            call.headers["authorization"].contains(&format!("/us-west-2/{service}/aws4_request"))
        );
        assert_eq!(call.headers["x-amz-security-token"], "fixture-session");
    }
}

#[tokio::test]
async fn a_legacy_region_still_signs_statically_but_never_reads_an_assertion() {
    let transport = Arc::new(Bedrock::default());
    let reads = Arc::new(Mutex::new(Vec::new()));
    for principal in [false, true] {
        reads.lock().unwrap().clear();
        let router = bedrock_router(transport.clone(), "us-gov-west-1", principal, reads.clone());
        let request =
            wire::ChatCompletionsRequest::new("team/mantle", vec![wire::Message::user("hi")]);
        assert_eq!(
            router.chat().completions().create(request).await.is_err(),
            principal
        );
    }
    assert!(reads.lock().unwrap().is_empty());
    let calls = transport.0.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert!(calls[0].headers["authorization"].contains("Credential=FIXTURESTATIC/"));
}

struct Vertex {
    denied: bool,
    requests: Mutex<Vec<HttpRequest>>,
}

#[async_trait]
impl HttpTransport for Vertex {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let url = request.url.clone();
        self.requests.lock().unwrap().push(request);
        let body = if url == "https://sts.googleapis.com/v1/token" {
            json!({"access_token":"fixture-intermediate","token_type":"Bearer","expires_in":3600})
        } else if url.starts_with("https://iamcredentials.googleapis.com/") {
            if self.denied {
                return Ok(HttpResponse::bytes(
                    403,
                    r#"{"error":"fixture-intermediate"}"#,
                ));
            }
            json!({"accessToken":"fixture-final","expireTime":"2026-01-01T01:00:00Z"})
        } else {
            json!({"candidates":[{"content":{"role":"model","parts":[{"text":"ready"}]},"finishReason":"STOP","index":0}],
                "usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":1,"totalTokenCount":2}})
        };
        Ok(HttpResponse::bytes(200, body.to_string()))
    }
}

#[tokio::test]
async fn vertex_impersonation_never_uses_the_intermediate_bearer_or_key_for_inference() {
    for denied in [false, true] {
        let stub = Arc::new(Vertex {
            denied,
            requests: Mutex::default(),
        });
        let credentials: RouterCredentials = Arc::new(|name| match name {
            "VERTEX_WORKLOAD_IDENTITY" => Some(
                json!({"source":"ci","projectNumber":"12345","poolId":"pool","providerId":"issuer",
                "serviceAccountEmail":"fixture-project@appspot.gserviceaccount.com"})
                .to_string(),
            ),
            "VERTEX_PROJECT" => Some("fixture-project".to_owned()),
            "VERTEX_SERVICE_ACCOUNT_JSON" => panic!("unexpected key read"),
            _ => None,
        });
        let router = Router::builder()
            .providers(["vertex"])
            .clock(Arc::new(|| 1_767_225_600_000))
            .credentials(credentials)
            .transport(stub.clone())
            .custom_model(
                RouterCustomModel::on_provider("team/vertex", "vertex", "fixture-gemini")
                    .with_protocol(RouterCustomProtocol::GoogleGenerateContent),
            )
            .identity_source(
                "ci",
                identity_source("VERTEX_WORKLOAD_IDENTITY", Some(IDENTITY_TOKEN)),
            )
            .build()
            .unwrap();
        let call: wire::ChatCompletionsRequest = serde_json::from_value(
            json!({"model":"team/vertex","messages":[{"role":"user","content":"hi"}]}),
        )
        .unwrap();
        let result = router.chat().completions().create(call).await;
        if denied {
            let error = result.unwrap_err();
            assert!(!format!("{error} {error:?}").contains("fixture-intermediate"));
        } else {
            result.unwrap();
        }
        let sent = stub.requests.lock().unwrap();
        assert_eq!(sent.len(), if denied { 2 } else { 3 });
        assert_eq!(sent[0].url, "https://sts.googleapis.com/v1/token");
        assert!(!sent[0].headers.contains_key("authorization"));
        assert_eq!(
            sent[1].url,
            "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/fixture-project%40appspot.gserviceaccount.com:generateAccessToken"
        );
        assert_eq!(
            sent[1].headers["authorization"],
            "Bearer fixture-intermediate"
        );
        if !denied {
            assert_eq!(
                sent[2].url,
                "https://aiplatform.googleapis.com/v1/projects/fixture-project/locations/global/publishers/google/models/fixture-gemini:generateContent"
            );
            assert_eq!(sent[2].headers["authorization"], "Bearer fixture-final");
        }
    }
}
