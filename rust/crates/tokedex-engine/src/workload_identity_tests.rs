//! The minter reproduces the shared workload identity vector, and keeps the
//! behaviour the vector does not script.
use super::*;
use crate::config::IdentityTokenRead;
use async_trait::async_trait;
use futures::future::BoxFuture;
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicU64, Ordering};
use tokedex_core::errors::{NetworkErrorSubkind, ProviderErrorSubkind};
use tokedex_core::transport::{HttpRequest, HttpResponse};

fn vector() -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../conformance/vectors/workload-identity/minting.json");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("conformance: cannot read {}: {error}", path.display()));
    serde_json::from_str(&text).expect("vector json")
}

fn exchange_named(name: &str) -> Exchange {
    [
        Exchange::OpenAiTokenExchange,
        Exchange::AnthropicJwtBearer,
        Exchange::EntraClientAssertion,
        Exchange::AwsWebIdentity,
        Exchange::GoogleSts,
    ]
    .into_iter()
    .find(|exchange| exchange.name() == name)
    .unwrap_or_else(|| panic!("unknown exchange {name}"))
}

fn binding_named(name: &str) -> &'static Binding {
    &BINDINGS
        .iter()
        .find(|(implementation, _)| *implementation == name)
        .expect("a reviewed binding")
        .1
}

fn strings(value: &Value) -> BTreeMap<String, String> {
    value
        .as_object()
        .unwrap()
        .iter()
        .map(|(name, value)| (name.clone(), value.as_str().unwrap().to_owned()))
        .collect()
}

type Respond = Box<dyn FnMut(usize, &Value) -> Result<HttpResponse, RouterError> + Send>;

/// A token endpoint: records each exchange and answers it with `respond(n, body)`, n counting from 1.
struct Issuer {
    endpoint: String,
    posts: Mutex<Option<std::collections::VecDeque<Value>>>,
    exchanges: Mutex<Vec<Value>>,
    respond: Mutex<Respond>,
}

impl Issuer {
    fn new(endpoint: impl Into<String>, respond: Respond) -> Arc<Self> {
        Arc::new(Self {
            endpoint: endpoint.into(),
            posts: Mutex::default(),
            exchanges: Mutex::default(),
            respond: Mutex::new(respond),
        })
    }
    fn bodies(&self) -> Vec<Value> {
        self.exchanges
            .lock()
            .unwrap()
            .iter()
            .map(|exchange| exchange["body"].clone())
            .collect()
    }
}

#[async_trait]
impl HttpTransport for Issuer {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        assert_eq!(request.method, tokedex_core::transport::HttpMethod::Post);
        // A form body is recorded as its fields, in order.
        let body = if request.headers.get("content-type").map(String::as_str)
            == Some("application/x-www-form-urlencoded")
        {
            let form = request.body.as_str().expect("a form body is text");
            Value::Object(
                url::form_urlencoded::parse(form.as_bytes())
                    .map(|(name, value)| (name.into_owned(), json!(value)))
                    .collect(),
            )
        } else {
            request.body
        };
        if let Some(posts) = self.posts.lock().unwrap().as_mut() {
            let post = posts.pop_front().expect("unexpected exchange");
            assert_eq!(request.url, post["url"]);
            assert_eq!(request.headers, strings(&post["headers"]));
            assert_eq!(body, post["body"]);
            return status_with(
                u16::try_from(post["issuerStatus"].as_u64().unwrap()).unwrap(),
                post["issuerBody"].as_str().unwrap(),
            );
        }
        assert_eq!(request.url, self.endpoint);
        let n = {
            let mut exchanges = self.exchanges.lock().unwrap();
            exchanges.push(json!({"headers": request.headers, "body": body}));
            exchanges.len()
        };
        (self.respond.lock().unwrap())(n, &body)
    }
}

fn json_response(body: &Value) -> Result<HttpResponse, RouterError> {
    Ok(HttpResponse::bytes(200, body.to_string()))
}

fn status(code: u16) -> Result<HttpResponse, RouterError> {
    status_with(code, r#"{"error":"fixture"}"#)
}

fn status_with(code: u16, body: &str) -> Result<HttpResponse, RouterError> {
    let mut response = HttpResponse::bytes(code, body.to_owned());
    response
        .headers
        .insert("content-type".into(), "application/json".into());
    Ok(response)
}

fn connection_reset() -> Result<HttpResponse, RouterError> {
    Err(RouterError::Network {
        subkind: NetworkErrorSubkind::Other,
        provider: "fixture".into(),
        model: String::new(),
        admitted_fidelity: None,
        message: "connection reset".into(),
        source: None,
    })
}

fn source(
    binding: &str,
    read: impl Fn() -> Option<String> + Send + Sync + 'static,
) -> IdentitySource {
    let read = Arc::new(read);
    IdentitySource {
        binding: binding.to_owned(),
        read: Arc::new(move || {
            let read = read.clone();
            Box::pin(async move { read() })
        }),
    }
}

fn credential_fault(error: &RouterError) -> bool {
    refused_as(error, ProviderErrorSubkind::Authentication, true)
}

fn refused_as(error: &RouterError, expected: ProviderErrorSubkind, fault: bool) -> bool {
    matches!(
        error,
        RouterError::Provider {
            subkind,
            credential_fault,
            ..
        } if *subkind == expected && *credential_fault == fault
    )
}

#[test]
fn the_reviewed_bindings_are_the_vectors() {
    let bindings: Map<String, Value> = BINDINGS
        .iter()
        .map(|(implementation, binding)| {
            let mut row = json!({
                "providerId": binding.provider_id,
                "origin": binding.origin,
                "exchange": binding.federation.exchange().name(),
                "tokenEndpoint": binding.token_endpoint,
                "reference": binding.reference,
            });
            if let Federation::AnthropicJwtBearer { anthropic_beta } = binding.federation {
                row["anthropicBeta"] = json!(anthropic_beta);
            }
            if let Federation::GoogleSts { global_origin, .. } = binding.federation {
                row["globalOrigin"] = json!(global_origin);
            }
            if let Some(scope) = binding.federation.scope() {
                row["scope"] = json!(scope);
            }
            ((*implementation).to_owned(), row)
        })
        .collect();
    assert_eq!(Value::Object(bindings), vector()["bindings"]);
}

#[test]
fn principals_parse_as_the_vector_says() {
    let vector = vector();
    let cases = vector["principals"].as_array().expect("principals");
    assert!(cases.len() >= 9, "the vector lost its principal cases");
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let exchange = exchange_named(case["exchange"].as_str().unwrap());
        let parsed = parse_principal(exchange, case["text"].as_str().unwrap());
        let expected = &case["expected"];
        match (parsed, expected.get("refused")) {
            (Err(refused), Some(expected)) => assert_eq!(refused, *expected, "{name}"),
            (Ok(principal), None) => {
                assert_eq!(principal.exchange, exchange, "{name}");
                assert_eq!(principal.source, expected["source"], "{name}");
                let ids: Map<String, Value> = principal
                    .ids
                    .iter()
                    .map(|(field, id)| ((*field).to_owned(), json!(id)))
                    .collect();
                assert_eq!(Value::Object(ids), expected["ids"], "{name}");
            }
            (parsed, _) => panic!("{name}: {:?}", parsed.map(|p| p.source)),
        }
    }
}

// What the vector's mock issuer is told to do for the current step.
#[derive(Default)]
struct StepIssuer {
    status: Option<u16>,
    body: Option<String>,
    network: bool,
}

#[tokio::test]
async fn every_script_mints_as_the_vector_says() {
    let vector = vector();
    let scripts = vector["scripts"].as_array().expect("scripts");
    assert!(scripts.len() >= 2, "the vector lost its scripts");
    for script in scripts {
        let name = script["name"].as_str().unwrap();
        let binding = binding_named(script["binding"].as_str().unwrap());
        // The resolved origin is the binding's, with any `{resource}` filled.
        let origin = script["origin"].as_str().unwrap();
        let (before, after) = binding
            .origin
            .split_once("{resource}")
            .or_else(|| binding.origin.split_once("{region}"))
            .unwrap_or((binding.origin, ""));
        assert!(
            origin.len() > before.len() + after.len()
                && origin.starts_with(before)
                && origin.ends_with(after)
                || origin == binding.origin
                || matches!(binding.federation, Federation::GoogleSts { global_origin, .. }
                    if origin == global_origin.replace("{project}", "fixture-project")),
            "{name}: origin {origin}"
        );
        let clock = Arc::new(AtomicU64::new(script["startMs"].as_u64().unwrap()));
        let token = Arc::new(Mutex::new(String::new()));
        let step_issuer = Arc::new(Mutex::new(StepIssuer::default()));
        let prefix = script["tokenPrefix"].as_str().unwrap().to_owned();
        let issuer = Issuer::new(script["tokenUrl"].as_str().unwrap(), {
            let (clock, step_issuer, prefix) = (clock.clone(), step_issuer.clone(), prefix.clone());
            let single_use = script["singleUse"] == true;
            let expires_in = script["expiresIn"].as_u64().unwrap();
            let mut accepted = BTreeSet::new();
            Box::new(move |n, body| {
                let assertion = body
                    .get("subject_token")
                    .or_else(|| body.get("assertion"))
                    .or_else(|| body.get("client_assertion"))
                    .and_then(Value::as_str)
                    .expect("the token request carries an identity token")
                    .to_owned();
                let step = step_issuer.lock().unwrap();
                if step.network {
                    return connection_reset();
                }
                if let Some(code) = step.status {
                    return status_with(
                        code,
                        step.body.as_deref().unwrap_or(r#"{"error":"fixture"}"#),
                    );
                }
                if single_use && accepted.contains(&assertion) {
                    return status(401);
                }
                accepted.insert(assertion);
                let mut answer = json!({"access_token": format!("{prefix}{n}"), "token_type": "Bearer", "expires_in": expires_in});
                if binding.federation.exchange() == Exchange::OpenAiTokenExchange {
                    answer["expires_at"] = json!(clock.load(Ordering::SeqCst) / 1000 + expires_in);
                }
                json_response(&answer)
            })
        });
        // How long each source read takes on the clock during the current step.
        let read_ms = Arc::new(AtomicU64::new(0));
        let start = || {
            let (read, read_clock, read_ms) = (token.clone(), clock.clone(), read_ms.clone());
            let now = clock.clone();
            Minter::new(
                BTreeMap::from([(
                    "pod".to_owned(),
                    source(binding.reference, move || {
                        read_clock.fetch_add(read_ms.load(Ordering::SeqCst), Ordering::SeqCst);
                        Some(read.lock().unwrap().clone())
                    }),
                )]),
                issuer.clone(),
                Arc::new(move || now.load(Ordering::SeqCst)),
            )
        };
        let mut minter = start();
        let principal = script["principal"].as_str().unwrap();
        let secrets: Vec<String> = serde_json::from_str::<Map<String, Value>>(principal)
            .unwrap()
            .values()
            .map(|value| value.as_str().unwrap().to_owned())
            .chain(std::iter::once(prefix.clone()))
            .chain(
                script["steps"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(|step| step["token"].as_str().map(str::to_owned)),
            )
            .collect();
        let steps = script["steps"].as_array().unwrap();
        assert!(!steps.is_empty(), "{name}: the vector lost its steps");
        for (index, step) in steps.iter().enumerate() {
            let label = format!("{name}: step {index}");
            clock.fetch_add(step["advanceMs"].as_u64().unwrap(), Ordering::SeqCst);
            if let Some(next) = step["token"].as_str() {
                next.clone_into(&mut token.lock().unwrap());
            }
            if step["restart"] == true {
                minter = start();
            }
            read_ms.store(step["readMs"].as_u64().unwrap_or(0), Ordering::SeqCst);
            *step_issuer.lock().unwrap() = StepIssuer {
                status: step["issuerStatus"]
                    .as_u64()
                    .map(|code| u16::try_from(code).unwrap()),
                body: step["issuerBody"].as_str().map(str::to_owned),
                network: match step.get("issuerFailure").map(Value::as_str) {
                    None => false,
                    Some(Some("network")) => true,
                    Some(other) => panic!("{label}: unknown issuerFailure {other:?}"),
                },
            };
            *issuer.posts.lock().unwrap() = step["posts"]
                .as_array()
                .map(|posts| posts.iter().cloned().collect());
            let before = issuer.exchanges.lock().unwrap().len();
            let mut headers = strings(&script["requestHeaders"]);
            let result = if binding.federation == Federation::AwsWebIdentity {
                let region = crate::aws_sts::region(binding, origin).unwrap();
                minter
                    .aws(
                        binding,
                        ["tenant", "default", "KEY", "KEY"],
                        principal,
                        &region,
                        &RequestContext::default(),
                        &mut Vec::new(),
                    )
                    .await
                    .map(|credentials| {
                        headers = crate::aws_sigv4::sign_aws_request(
                            &credentials,
                            &region,
                            script["profile"]["service"].as_str().unwrap(),
                            "POST",
                            &format!("{origin}/v1/fixture"),
                            &headers,
                            b"{}",
                            clock.load(Ordering::SeqCst),
                        )
                        .unwrap()
                        .0;
                        true
                    })
            } else {
                authorize(
                    Some(&minter),
                    Authorization {
                        binding,
                        scope: ["tenant", "default", "KEY", "KEY"],
                        principal: Some(principal.to_owned()),
                        profile_header: script["profile"]["header"].as_str().unwrap(),
                    },
                    &mut headers,
                    &RequestContext::default(),
                    &mut Vec::new(),
                )
                .await
            };
            match step["refused"].as_str() {
                None => {
                    let minted = result.unwrap_or_else(|error| panic!("{label}: {error:?}"));
                    assert!(minted, "{label}");
                    assert_eq!(headers, strings(&step["sent"]), "{label}");
                }
                Some(refusal) => {
                    let (subkind, fault) = match refusal {
                        "credential-fault" => (ProviderErrorSubkind::Authentication, true),
                        "service-unavailable" => (ProviderErrorSubkind::ServiceUnavailable, false),
                        "malformed" => (ProviderErrorSubkind::ServerError, false),
                        "rate-limit" => (ProviderErrorSubkind::RateLimit, false),
                        other => panic!("{label}: unknown refusal {other}"),
                    };
                    let error = result.expect_err(&label);
                    assert!(refused_as(&error, subkind, fault), "{label}: {error:?}");
                    let shown = format!("{error} {error:?}");
                    for secret in &secrets {
                        assert!(!shown.contains(secret.as_str()), "{label}: {shown}");
                    }
                }
            }
            minter.settled().await;
            assert!(
                issuer
                    .posts
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_none_or(|posts| posts.is_empty()),
                "{label}: missing exchange"
            );
            let exchanges = issuer.exchanges.lock().unwrap();
            assert!(
                exchanges.len() <= before + 1,
                "{label}: one exchange per step"
            );
            let exchange = exchanges.get(before).cloned().unwrap_or(Value::Null);
            assert_eq!(exchange, step["exchange"], "{label}: exchange");
        }
    }
}

const OPENAI_PRINCIPAL: &str =
    r#"{"identityProviderId":"idp-fixture","serviceAccountId":"sa-fixture","source":"pod"}"#;

// Synthetic JWT-shaped identity tokens.
fn jwt(n: u32) -> String {
    format!("eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJwb2QifQ.sig-{n}")
}

fn hour(n: usize, now: u64) -> Result<HttpResponse, RouterError> {
    json_response(
        &json!({"access_token": format!("minted-{n}"), "token_type": "Bearer", "expires_in": 3600, "expires_at": now / 1000 + 3600}),
    )
}

/// One OpenAI minter over the source `pod`, on a clock the test moves.
struct Harness {
    clock: Arc<AtomicU64>,
    issuer: Arc<Issuer>,
    minter: Minter,
}

impl Harness {
    fn openai(
        read: impl Fn() -> Option<String> + Send + Sync + 'static,
        respond: impl FnMut(usize, u64) -> Result<HttpResponse, RouterError> + Send + 'static,
    ) -> Self {
        let clock = Arc::new(AtomicU64::new(1_000_000_000_000));
        let mut respond = respond;
        let issuer = Issuer::new(BINDINGS[0].1.token_endpoint, {
            let clock = clock.clone();
            Box::new(move |n, _| respond(n, clock.load(Ordering::SeqCst)))
        });
        let now = clock.clone();
        let minter = Minter::new(
            BTreeMap::from([("pod".to_owned(), source(BINDINGS[0].1.reference, read))]),
            issuer.clone(),
            Arc::new(move || now.load(Ordering::SeqCst)),
        );
        Self {
            clock,
            issuer,
            minter,
        }
    }
    fn advance(&self, ms: u64) {
        self.clock.fetch_add(ms, Ordering::SeqCst);
    }
    async fn send(
        &self,
        minter: Option<&Minter>,
        principal: &str,
        sensitive: &mut Vec<String>,
    ) -> Result<BTreeMap<String, String>, RouterError> {
        let mut headers = BTreeMap::from([
            ("authorization".to_owned(), "caller".to_owned()),
            ("content-type".to_owned(), "application/json".to_owned()),
        ]);
        authorize(
            minter,
            Authorization {
                binding: &BINDINGS[0].1,
                scope: [
                    "tenant",
                    "openai-default",
                    "OPENAI_API_KEY",
                    "OPENAI_API_KEY",
                ],
                principal: Some(principal.to_owned()),
                profile_header: "authorization",
            },
            &mut headers,
            &RequestContext::default(),
            sensitive,
        )
        .await?;
        Ok(headers)
    }
    async fn bearer(&self, principal: &str) -> String {
        let headers = self
            .send(Some(&self.minter), principal, &mut Vec::new())
            .await
            .unwrap();
        headers["authorization"].clone()
    }
}

#[tokio::test]
async fn the_principal_the_identity_token_and_the_minted_token_are_registered_as_sensitive() {
    let h = Harness::openai(|| Some(jwt(1)), hour);
    let mut sensitive = Vec::new();
    let headers = h
        .send(Some(&h.minter), OPENAI_PRINCIPAL, &mut sensitive)
        .await
        .unwrap();
    assert_eq!(headers["authorization"], "Bearer minted-1");
    for secret in ["minted-1", OPENAI_PRINCIPAL, jwt(1).as_str()] {
        assert!(sensitive.iter().any(|value| value == secret), "{secret}");
    }
}

#[tokio::test(start_paused = true)]
async fn one_deadline_bounds_the_source_read_and_the_exchange_and_a_source_that_answers_late_is_never_exchanged()
 {
    let clock = Arc::new(AtomicU64::new(1_000_000_000_000));
    let issuer = Issuer::new(
        BINDINGS[0].1.token_endpoint,
        Box::new(|n, _| hour(n, 1_000_000_000_000)),
    );
    let read: IdentityTokenRead = Arc::new(|| -> BoxFuture<'static, Option<String>> {
        Box::pin(async {
            tokio::time::sleep(Duration::from_secs(31)).await;
            Some(jwt(1))
        })
    });
    let now = clock.clone();
    let minter = Minter::new(
        BTreeMap::from([(
            "pod".to_owned(),
            IdentitySource {
                binding: BINDINGS[0].1.reference.to_owned(),
                read,
            },
        )]),
        issuer.clone(),
        Arc::new(move || now.load(Ordering::SeqCst)),
    );
    let started = tokio::time::Instant::now();
    let error = minter
        .token(
            &BINDINGS[0].1,
            ["tenant", "default", "KEY", "KEY"],
            OPENAI_PRINCIPAL,
            &RequestContext::default(),
            &mut Vec::new(),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(
            error,
            RouterError::Network {
                subkind: NetworkErrorSubkind::Timeout,
                ..
            }
        ),
        "{error:?}"
    );
    assert_eq!(started.elapsed(), Duration::from_secs(30));
    tokio::time::sleep(Duration::from_secs(5)).await;
    minter.settled().await;
    assert!(issuer.exchanges.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_token_lives_no_longer_than_the_earlier_of_its_two_expiries_and_an_openai_token_at_most_an_hour()
 {
    // expires_in, expires_at (seconds after sending), and how long the token is served.
    for (expires_in, expires_at, served_ms) in [
        (7200, 36_000, 3_570_000),
        (1800, 36_000, 1_770_000),
        (7200, 1800, 1_770_000),
    ] {
        let h = Harness::openai(
            || Some(jwt(1)),
            move |n, now| {
                json_response(
                    &json!({"access_token": format!("minted-{n}"), "token_type": "Bearer", "expires_in": expires_in, "expires_at": now / 1000 + expires_at}),
                )
            },
        );
        assert_eq!(h.bearer(OPENAI_PRINCIPAL).await, "Bearer minted-1");
        h.advance(served_ms - 1);
        assert_eq!(h.bearer(OPENAI_PRINCIPAL).await, "Bearer minted-1");
        h.minter.settled().await;
        h.advance(1);
        assert_eq!(
            h.bearer(OPENAI_PRINCIPAL).await,
            "Bearer minted-2",
            "{expires_in} {expires_at}"
        );
    }
}

#[tokio::test]
async fn concurrent_requests_share_one_exchange() {
    let h = Harness::openai(|| Some(jwt(1)), hour);
    let all = futures::future::join_all((0..3).map(|_| h.bearer(OPENAI_PRINCIPAL))).await;
    assert_eq!(all, ["Bearer minted-1"; 3]);
    assert_eq!(h.issuer.exchanges.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn the_key_is_used_without_a_principal_and_a_principal_with_an_unbound_source_or_on_a_host_that_does_not_mint_is_refused_before_any_exchange()
 {
    let h = Harness::openai(|| Some(jwt(1)), hour);
    let context = RequestContext::default();
    for unset in [None, Some(String::new())] {
        let mut headers = BTreeMap::from([("authorization".to_owned(), "caller".to_owned())]);
        let minted = authorize(
            Some(&h.minter),
            Authorization {
                binding: &BINDINGS[0].1,
                scope: ["tenant", "default", "KEY", "KEY"],
                principal: unset,
                profile_header: "authorization",
            },
            &mut headers,
            &context,
            &mut Vec::new(),
        )
        .await
        .unwrap();
        assert!(!minted);
        assert_eq!(headers["authorization"], "caller");
    }
    let unbound =
        r#"{"identityProviderId":"idp-fixture","serviceAccountId":"sa-fixture","source":"other"}"#;
    for (minter, principal, refusal) in [
        // Whitespace is a principal that is set, refused as invalid: it never makes way for the key.
        (
            Some(&h.minter),
            " ",
            "the workload identity principal is not one JSON object",
        ),
        (
            Some(&h.minter),
            unbound,
            "workload identity source other is not bound to OPENAI_WORKLOAD_IDENTITY",
        ),
        (
            None,
            OPENAI_PRINCIPAL,
            "request authorization kind workload-identity is not installed on this host",
        ),
    ] {
        match h.send(minter, principal, &mut Vec::new()).await {
            Err(RouterError::Configuration { message, .. }) => assert_eq!(message, refusal),
            other => panic!("{refusal}: {:?}", other.map_err(|error| error.to_string())),
        }
    }
    assert!(h.issuer.exchanges.lock().unwrap().is_empty());
}

#[test]
fn readiness_admits_a_principal_only_when_it_parses_and_names_a_source_bound_to_its_binding() {
    let minter = Minter::new(
        BTreeMap::from([(
            "pod".to_owned(),
            source(BINDINGS[0].1.reference, || Some(jwt(1))),
        )]),
        Issuer::new(BINDINGS[0].1.token_endpoint, Box::new(|n, _| hour(n, 0))),
        Arc::new(|| 0),
    );
    let openai = &BINDINGS[0].1;
    assert!(minter.admits(openai, OPENAI_PRINCIPAL));
    assert!(!minter.admits(
        openai,
        r#"{"identityProviderId":"idp-fixture","serviceAccountId":"sa-fixture","source":"other"}"#
    ));
    assert!(!minter.admits(openai, r#"{"source":"pod"}"#));
    assert!(!minter.admits(
        &BINDINGS[1].1,
        r#"{"organizationId":"org-fixture","federationRuleId":"fdrl_fixture","source":"pod"}"#
    ));
}

#[test]
fn only_a_first_party_implementation_of_its_own_provider_at_its_reviewed_origin_mints() {
    let engine =
        crate::engine::CompiledEngine::new(crate::config::EngineOptions::default()).unwrap();
    let minting: BTreeSet<(String, String, String)> =
        engine.inner.catalogue.compiled()["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|deployment| binding_of(deployment).is_some())
            .map(|deployment| {
                let field = |name: &str| deployment[name].as_str().unwrap_or("").to_owned();
                (
                    field("trustedImplementationId"),
                    field("providerId"),
                    field("providerApiOrigin"),
                )
            })
            .collect();
    let reviewed: BTreeSet<(String, String, String)> = BINDINGS
        .iter()
        .filter(|(implementation, _)| *implementation != "anthropic.vertex") // Fixture only.
        .map(|(implementation, binding)| {
            (
                (*implementation).to_owned(),
                binding.provider_id.to_owned(),
                match binding.federation {
                    Federation::GoogleSts { global_origin, .. } => global_origin,
                    _ => binding.origin,
                }
                .to_owned(),
            )
        })
        .collect();
    // Runtime Chat has a reviewed template but no shipped deployment.
    let runtime_chat = (
        "amazon-bedrock-runtime.chat-completions".to_owned(),
        "amazon-bedrock".to_owned(),
        "https://bedrock-runtime.{region}.amazonaws.com/openai".to_owned(),
    );
    assert!(!minting.contains(&runtime_chat));
    let mut expected = minting;
    expected.insert(runtime_chat);
    assert_eq!(expected, reviewed);
    for (implementation, binding) in BINDINGS {
        if let Federation::GoogleSts { global_origin, .. } = binding.federation {
            for origin in [binding.origin, global_origin] {
                let deployment = json!({
                    "trustedImplementationId": implementation,
                    "providerId": "vertex",
                    "providerApiOrigin": origin.replace(".googleapis.com", ".example.invalid"),
                });
                assert!(binding_of(&deployment).is_none());
            }
        }
    }
    let first_party = json!({"trustedImplementationId": "openai.direct", "providerId": "openai", "providerApiOrigin": "https://api.openai.com"});
    for (field, other) in [
        ("trustedImplementationId", "openai.compatible"),
        ("providerId", "minimax"),
        ("providerApiOrigin", "https://api.openai.com.example"),
    ] {
        let mut deployment = first_party.clone();
        deployment[field] = json!(other);
        assert!(binding_of(&deployment).is_none(), "{field}");
    }
}

#[tokio::test]
async fn a_principals_client_id_is_sent_as_client_id() {
    let h = Harness::openai(|| Some(jwt(1)), hour);
    h.bearer(r#"{"identityProviderId":"idp-fixture","serviceAccountId":"sa-fixture","clientId":"client-fixture","source":"pod"}"#)
        .await;
    assert_eq!(h.issuer.bodies()[0]["client_id"], "client-fixture");
}

#[tokio::test]
async fn anthropic_spent_identity_tokens_are_kept_until_they_expire_and_a_source_with_too_many_unexpired_ones_fails_closed()
 {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let clock = Arc::new(AtomicU64::new(1_000_000_000_000));
    let file = Arc::new(Mutex::new(String::new()));
    let issuer = Issuer::new(
        BINDINGS[1].1.token_endpoint,
        Box::new(|n, _| {
            json_response(
                &json!({"access_token": format!("sk-ant-oat01-minted-{n}"), "token_type": "Bearer", "expires_in": 1200}),
            )
        }),
    );
    let (read, now) = (file.clone(), clock.clone());
    let minter = Minter::new(
        BTreeMap::from([(
            "pod".to_owned(),
            source(BINDINGS[1].1.reference, move || {
                Some(read.lock().unwrap().clone())
            }),
        )]),
        issuer.clone(),
        Arc::new(move || now.load(Ordering::SeqCst)),
    );
    let expiring = |n: u32| {
        let exp = clock.load(Ordering::SeqCst) / 1000 + 600;
        let payload =
            URL_SAFE_NO_PAD.encode(json!({"sub": format!("pod-{n}"), "exp": exp}).to_string());
        format!("eyJhbGciOiJSUzI1NiJ9.{payload}.sig-{n}")
    };
    // Each principal is its own cache entry, so each exchanges the file's current token.
    let send = |n: u32| {
        let principal = format!(
            r#"{{"organizationId":"org-{n}","federationRuleId":"fdrl_fixture","source":"pod"}}"#
        );
        let minter = minter.clone();
        async move {
            minter
                .token(
                    &BINDINGS[1].1,
                    [
                        "tenant",
                        "default",
                        "ANTHROPIC_API_KEY",
                        "ANTHROPIC_API_KEY",
                    ],
                    &principal,
                    &RequestContext::default(),
                    &mut Vec::new(),
                )
                .await
        }
    };
    for n in 1..=64 {
        *file.lock().unwrap() = expiring(n);
        send(n).await.unwrap();
    }
    *file.lock().unwrap() = expiring(65);
    assert!(matches!(
        send(65).await,
        Err(RouterError::Configuration { .. })
    ));
    assert_eq!(issuer.exchanges.lock().unwrap().len(), 64);
    // Once the spent tokens expire (with five minutes for the issuer's clock), they are forgotten.
    clock.fetch_add(900_001, Ordering::SeqCst);
    *file.lock().unwrap() = expiring(66);
    send(65).await.unwrap();
    assert_eq!(issuer.exchanges.lock().unwrap().len(), 65);
}

fn openai_minter(
    clock: &Arc<AtomicU64>,
    issuer: Arc<Issuer>,
    read: impl Fn() -> Option<String> + Send + Sync + 'static,
) -> Minter {
    let now = clock.clone();
    Minter::new(
        BTreeMap::from([("pod".to_owned(), source(BINDINGS[0].1.reference, read))]),
        issuer,
        Arc::new(move || now.load(Ordering::SeqCst)),
    )
}

async fn openai_token(minter: &Minter) -> Result<String, RouterError> {
    minter
        .token(
            &BINDINGS[0].1,
            ["tenant", "default", "KEY", "KEY"],
            OPENAI_PRINCIPAL,
            &RequestContext::default(),
            &mut Vec::new(),
        )
        .await
}

#[tokio::test]
async fn a_refresh_that_ends_without_an_outcome_fails_as_an_unavailable_source_and_is_tried_again_ten_seconds_later()
 {
    let reads = Arc::new(AtomicU64::new(0));
    let counted = reads.clone();
    let h = Harness::openai(
        move || {
            assert!(
                counted.fetch_add(1, Ordering::SeqCst) > 0,
                "the fixture source panics on its first read"
            );
            Some(jwt(1))
        },
        hour,
    );
    for wait_ms in [0, 9_999] {
        h.advance(wait_ms);
        let error = h
            .send(Some(&h.minter), OPENAI_PRINCIPAL, &mut Vec::new())
            .await
            .unwrap_err();
        assert!(credential_fault(&error), "after {wait_ms} ms: {error:?}");
        h.minter.settled().await;
    }
    assert_eq!(reads.load(Ordering::SeqCst), 1);
    h.advance(1);
    assert_eq!(h.bearer(OPENAI_PRINCIPAL).await, "Bearer minted-1");
}

#[tokio::test]
async fn a_failed_exchange_is_tried_again_ten_seconds_after_it_was_sent_however_long_it_took() {
    let clock = Arc::new(AtomicU64::new(1_000_000_000_000));
    let answering = clock.clone();
    let issuer = Issuer::new(
        BINDINGS[0].1.token_endpoint,
        Box::new(move |n, _| {
            if n == 1 {
                answering.fetch_add(5_000, Ordering::SeqCst);
                return status(503);
            }
            hour(n, answering.load(Ordering::SeqCst))
        }),
    );
    let minter = openai_minter(&clock, issuer.clone(), || Some(jwt(1)));
    assert!(openai_token(&minter).await.is_err());
    // 9.999 s after the failed exchange was sent, 4.999 s after it was answered.
    clock.fetch_add(4_999, Ordering::SeqCst);
    assert!(openai_token(&minter).await.is_err());
    assert_eq!(issuer.exchanges.lock().unwrap().len(), 1);
    clock.fetch_add(1, Ordering::SeqCst);
    assert_eq!(openai_token(&minter).await.unwrap(), "minted-2");
}

#[tokio::test]
async fn a_source_that_answers_at_the_deadline_is_never_exchanged() {
    let clock = Arc::new(AtomicU64::new(1_000_000_000_000));
    let issuer = Issuer::new(BINDINGS[0].1.token_endpoint, Box::new(|n, _| hour(n, 0)));
    let reading = clock.clone();
    let minter = openai_minter(&clock, issuer.clone(), move || {
        reading.fetch_add(30_000, Ordering::SeqCst);
        Some(jwt(1))
    });
    let error = openai_token(&minter).await.unwrap_err();
    assert!(
        matches!(
            error,
            RouterError::Network {
                subkind: NetworkErrorSubkind::Timeout,
                ..
            }
        ),
        "{error:?}"
    );
    assert!(issuer.exchanges.lock().unwrap().is_empty());
}

#[test]
fn a_refresh_dropped_before_it_ran_is_settled_by_the_request_that_finds_it_and_tried_again_ten_seconds_later()
 {
    let runtime = || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    };
    let reads = Arc::new(AtomicU64::new(0));
    let counted = reads.clone();
    let h = Harness::openai(
        move || {
            counted.fetch_add(1, Ordering::SeqCst);
            Some(jwt(1))
        },
        hour,
    );
    assert_eq!(
        runtime().block_on(h.bearer(OPENAI_PRINCIPAL)),
        "Bearer minted-1"
    );
    // Past the soft deadline: the held token answers, and the runtime is dropped
    // before the refresh behind the request is ever polled.
    h.advance(2_400_000);
    assert_eq!(
        runtime().block_on(h.bearer(OPENAI_PRINCIPAL)),
        "Bearer minted-1"
    );
    // Past the hard deadline, the request finds the refresh gone.
    h.advance(1_200_000);
    let later = runtime();
    for wait_ms in [0, 9_999] {
        h.advance(wait_ms);
        let error = later
            .block_on(h.send(Some(&h.minter), OPENAI_PRINCIPAL, &mut Vec::new()))
            .unwrap_err();
        assert!(credential_fault(&error), "after {wait_ms} ms: {error:?}");
    }
    assert_eq!(reads.load(Ordering::SeqCst), 1);
    h.advance(1);
    assert_eq!(
        later.block_on(h.bearer(OPENAI_PRINCIPAL)),
        "Bearer minted-2"
    );
}

#[tokio::test]
async fn past_the_soft_deadline_concurrent_requests_share_one_exchange_of_the_unchanged_identity_token_and_a_transient_failure_keeps_the_held_token()
 {
    let h = Harness::openai(
        || Some(jwt(1)),
        |n, now| if n == 2 { status(503) } else { hour(n, now) },
    );
    assert_eq!(h.bearer(OPENAI_PRINCIPAL).await, "Bearer minted-1");
    // Past the soft deadline (2370 s): three requests at once, one exchange behind them, and it fails.
    h.advance(2_500_000);
    let answers = futures::future::join_all((0..3).map(|_| h.bearer(OPENAI_PRINCIPAL))).await;
    assert_eq!(answers, ["Bearer minted-1"; 3]);
    h.minter.settled().await;
    let assertions: Vec<Value> = h
        .issuer
        .bodies()
        .iter()
        .map(|body| body["subject_token"].clone())
        .collect();
    assert_eq!(assertions, [json!(jwt(1)), json!(jwt(1))]);
    // The held token still answers; ten seconds after the failure the same identity token is exchanged again, and recovers.
    h.advance(10_000);
    assert_eq!(h.bearer(OPENAI_PRINCIPAL).await, "Bearer minted-1");
    h.minter.settled().await;
    assert_eq!(h.issuer.exchanges.lock().unwrap().len(), 3);
    assert_eq!(h.bearer(OPENAI_PRINCIPAL).await, "Bearer minted-3");
}

static ENTRA_COGNITIVE_SERVICES: Binding = Binding {
    provider_id: "azure",
    origin: "https://{resource}.services.ai.azure.com/openai",
    token_endpoint: "https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/token",
    reference: "AZURE_WORKLOAD_IDENTITY",
    federation: Federation::EntraClientAssertion {
        scope: "https://cognitiveservices.azure.com/.default",
    },
};

#[tokio::test]
async fn entra_deployments_share_a_token_only_when_they_ask_for_the_same_scope() {
    let issuer = Issuer::new(
        "https://login.microsoftonline.com/00000000-0000-4000-8000-00000000aaaa/oauth2/v2.0/token",
        Box::new(|n, _| {
            json_response(
                &json!({"access_token": format!("entra-{n}"), "token_type": "Bearer", "expires_in": 3600}),
            )
        }),
    );
    let foundry = binding_named("azure.responses");
    let minter = Minter::new(
        BTreeMap::from([("pod".to_owned(), source(foundry.reference, || Some(jwt(1))))]),
        issuer.clone(),
        Arc::new(|| 1_000_000_000_000),
    );
    let principal = r#"{"tenantId":"00000000-0000-4000-8000-00000000aaaa","clientId":"00000000-0000-4000-8000-00000000cccc","source":"pod"}"#;
    let mut tokens = Vec::new();
    for binding in [foundry, foundry, &ENTRA_COGNITIVE_SERVICES] {
        tokens.push(
            minter
                .token(
                    binding,
                    ["tenant", "azure-default", "AZURE_API_KEY", "AZURE_API_KEY"],
                    principal,
                    &RequestContext::default(),
                    &mut Vec::new(),
                )
                .await
                .unwrap(),
        );
    }
    assert_eq!(tokens, ["entra-1", "entra-1", "entra-2"]);
    let scopes: Vec<Value> = issuer
        .bodies()
        .iter()
        .map(|body| body["scope"].clone())
        .collect();
    assert_eq!(
        scopes,
        [
            json!("https://ai.azure.com/.default"),
            json!("https://cognitiveservices.azure.com/.default")
        ]
    );
}

#[test]
fn invalid_environment_text_cannot_turn_a_configured_principal_into_an_absent_one() {
    use std::env::VarError;
    let invalid = || Err(VarError::NotUnicode("fixture".into()));
    for (_, binding) in BINDINGS {
        let name = binding.reference;
        let value = crate::engine::environment_credential(name, invalid());
        assert!(principal_set(value.as_deref()), "{name}");
        assert!(parse_principal(binding.federation.exchange(), &value.unwrap()).is_err());
        assert_eq!(
            crate::engine::environment_credential(name, Err(VarError::NotPresent)),
            None
        );
    }
    assert!(crate::engine::environment_credential("ORDINARY_KEY", invalid()).is_none());
}

#[tokio::test]
async fn an_issuer_reply_at_the_mint_deadline_is_never_cached() {
    let clock = Arc::new(AtomicU64::new(1_000_000_000_000));
    let binding = &BINDINGS[0].1;
    let issuer = Issuer::new(binding.token_endpoint, {
        let clock = clock.clone();
        Box::new(move |n, _| {
            let sent = clock.fetch_add(30_000, Ordering::SeqCst);
            hour(n, sent)
        })
    });
    let minter = Minter::new(
        BTreeMap::from([("pod".to_owned(), source(binding.reference, || Some(jwt(1))))]),
        issuer.clone(),
        Arc::new(move || clock.load(Ordering::SeqCst)),
    );
    for _ in 0..2 {
        let result = minter
            .token(
                binding,
                ["tenant", "default", "KEY", "KEY"],
                OPENAI_PRINCIPAL,
                &RequestContext::default(),
                &mut Vec::new(),
            )
            .await;
        assert!(matches!(
            result,
            Err(RouterError::Network {
                subkind: NetworkErrorSubkind::Timeout,
                ..
            })
        ));
    }
    assert_eq!(issuer.exchanges.lock().unwrap().len(), 2);
}
