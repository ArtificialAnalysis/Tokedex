//! Offline service-account exchange tests use the existing disposable TLS fixture key.
use super::*;
use async_trait::async_trait;
use std::sync::atomic::{AtomicU64, Ordering};
use tokedex_core::transport::HttpResponse;
const SCOPE: [&str; 4] = [
    "fixture-tenant",
    "fixture-account",
    "FIXTURE_SERVICE_ACCOUNT",
    "fixture-candidate",
];
fn profile() -> Value {
    json!({"type":"oauth2-jwt-bearer","header":"authorization","credentialFormat":"service-account-json.v1","tokenEndpoint":"https://oauth.fixture.invalid/token","scope":"https://scope.fixture.invalid/read https://scope.fixture.invalid/write","assertionLifetimeSeconds":3600,"refreshSkewSeconds":300,"exchangeTimeoutSeconds":1})
}
fn material(id: &str) -> String {
    let der = include_bytes!("../tests/fixtures/oauth-test-key.der");
    json!({"type":"service_account","client_email":"robot@fixture.invalid","private_key_id":id,"private_key":format!("-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----",STANDARD.encode(der)),"token_uri":"https://untrusted.fixture.invalid/never"}).to_string()
}
#[derive(Default)]
struct Recorded {
    requests: Mutex<Vec<HttpRequest>>,
    responses: Mutex<VecDeque<(u16, String)>>,
    delay: Option<Duration>,
}
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.requests.lock().unwrap().push(request);
        if let Some(delay) = self.delay {
            tokio::time::sleep(delay).await;
        }
        let (status, body) = self.responses.lock().unwrap().pop_front().unwrap_or((
            200,
            json!({"access_token":"obvious-fixture-token","expires_in":3600,"token_type":"Bearer"})
                .to_string(),
        ));
        Ok(HttpResponse::bytes(status, body))
    }
}
#[tokio::test]
async fn exchange_signs_reviewed_claims_and_scopes_cache_by_material_account_candidate_and_profile()
{
    let cache = TokenCache::default();
    let transport = Arc::new(Recorded::default());
    let clock = Arc::new(AtomicU64::new(1_800_000_000_000));
    let read = clock.clone();
    let now: Clock = Arc::new(move || read.load(Ordering::SeqCst));
    let context = RequestContext::default();
    let p = profile();
    for _ in 0..2 {
        assert_eq!(
            cache
                .token(
                    &p,
                    SCOPE,
                    material("fixture-key"),
                    transport.clone(),
                    now.clone(),
                    &context
                )
                .await
                .unwrap(),
            "obvious-fixture-token"
        );
    }
    assert_eq!(transport.requests.lock().unwrap().len(), 1);
    let request = transport.requests.lock().unwrap()[0].clone();
    assert_eq!(request.url, "https://oauth.fixture.invalid/token");
    assert_eq!(
        request.headers["content-type"],
        "application/x-www-form-urlencoded"
    );
    let form = reqwest::Url::parse(&format!(
        "https://fixture.invalid/?{}",
        request.body.as_str().unwrap()
    ))
    .unwrap();
    let pairs: BTreeMap<_, _> = form.query_pairs().into_owned().collect();
    assert_eq!(
        pairs["grant_type"],
        "urn:ietf:params:oauth:grant-type:jwt-bearer"
    );
    let parts: Vec<_> = pairs["assertion"].split('.').collect();
    let header: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).unwrap()).unwrap();
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
    assert_eq!(
        header,
        json!({"alg":"RS256","typ":"JWT","kid":"fixture-key"})
    );
    assert_eq!(
        claims,
        json!({"iss":"robot@fixture.invalid","scope":p["scope"],"aud":p["tokenEndpoint"],"iat":1_800_000_000_u64,"exp":1_800_003_600_u64})
    );
    let key =
        RsaKeyPair::from_pkcs8(include_bytes!("../tests/fixtures/oauth-test-key.der")).unwrap();
    ring::signature::UnparsedPublicKey::new(
        &ring::signature::RSA_PKCS1_2048_8192_SHA256,
        key.public().as_ref(),
    )
    .verify(
        format!("{}.{}", parts[0], parts[1]).as_bytes(),
        &URL_SAFE_NO_PAD.decode(parts[2]).unwrap(),
    )
    .unwrap();
    for (scope, id) in [
        (SCOPE, "rotated-key"),
        (
            ["other-tenant", SCOPE[1], SCOPE[2], SCOPE[3]],
            "fixture-key",
        ),
        (
            [SCOPE[0], "other-account", SCOPE[2], SCOPE[3]],
            "fixture-key",
        ),
        (
            [SCOPE[0], SCOPE[1], "OTHER_REFERENCE", SCOPE[3]],
            "fixture-key",
        ),
        (
            [SCOPE[0], SCOPE[1], SCOPE[2], "other-candidate"],
            "fixture-key",
        ),
    ] {
        cache
            .token(
                &p,
                scope,
                material(id),
                transport.clone(),
                now.clone(),
                &context,
            )
            .await
            .unwrap();
    }
    let mut alternate = p.clone();
    alternate["scope"] = json!("https://scope.fixture.invalid/other");
    cache
        .token(
            &alternate,
            SCOPE,
            material("fixture-key"),
            transport.clone(),
            now.clone(),
            &context,
        )
        .await
        .unwrap();
    assert_eq!(transport.requests.lock().unwrap().len(), 7);
    clock.fetch_add(3_300_000, Ordering::SeqCst);
    cache
        .token(
            &p,
            SCOPE,
            material("fixture-key"),
            transport.clone(),
            now,
            &context,
        )
        .await
        .unwrap();
    assert_eq!(
        transport.requests.lock().unwrap().len(),
        8,
        "refresh exactly at expiry minus skew"
    );
}
#[tokio::test]
#[ignore = "manual timing test"]
async fn canceled_waiter_does_not_abort_the_shared_exchange() {
    let cache = TokenCache::default();
    let transport = Arc::new(Recorded {
        delay: Some(Duration::from_millis(30)),
        ..Default::default()
    });
    let now: Clock = Arc::new(|| 1_800_000_000_000);
    let first = RequestContext::default();
    let second = RequestContext::default();
    let p = profile();
    let a = cache.token(
        &p,
        SCOPE,
        material("fixture-key"),
        transport.clone(),
        now.clone(),
        &first,
    );
    let b = cache.token(
        &p,
        SCOPE,
        material("fixture-key"),
        transport.clone(),
        now,
        &second,
    );
    let cancel = async {
        tokio::time::sleep(Duration::from_millis(5)).await;
        first.cancel.cancel();
    };
    let (a, b, _) = tokio::join!(a, b, cancel);
    assert!(matches!(
        a,
        Err(RouterError::Network {
            subkind: NetworkErrorSubkind::Abort,
            ..
        })
    ));
    assert_eq!(b.unwrap(), "obvious-fixture-token");
    assert_eq!(transport.requests.lock().unwrap().len(), 1);
}
#[tokio::test]
async fn failures_are_closed_redacted_classified_and_not_cached() {
    for status in [302, 400, 401, 402, 403, 408, 429, 500, 404] {
        let cache = TokenCache::default();
        let transport = Arc::new(Recorded::default());
        transport
            .responses
            .lock()
            .unwrap()
            .push_back((status, "sensitive-fixture-response-token".into()));
        let now: Clock = Arc::new(|| 1_800_000_000_000);
        let p = profile();
        let context = RequestContext::default();
        let error = cache
            .token(
                &p,
                SCOPE,
                material("fixture-key"),
                transport.clone(),
                now.clone(),
                &context,
            )
            .await
            .unwrap_err();
        assert!(!error.to_string().contains("sensitive-fixture"));
        match &error {
            RouterError::Provider {
                subkind,
                credential_fault,
                status_code,
                invalid_response,
                ..
            } => {
                assert_eq!(*credential_fault, matches!(status, 400 | 401 | 403));
                assert_eq!(*status_code, (status == 402).then_some(402));
                assert_eq!(*invalid_response, matches!(status, 302 | 404));
                if status == 429 {
                    assert_eq!(*subkind, ProviderErrorSubkind::RateLimit);
                }
            }
            RouterError::Network { subkind, .. } => {
                assert_eq!(*subkind, NetworkErrorSubkind::Timeout)
            }
            _ => panic!("wrong error kind: {error:?}"),
        }
        cache
            .token(
                &p,
                SCOPE,
                material("fixture-key"),
                transport.clone(),
                now,
                &context,
            )
            .await
            .unwrap();
        assert_eq!(transport.requests.lock().unwrap().len(), 2);
    }
}
#[tokio::test(start_paused = true)]
async fn exchange_deadline_bounds_transport_and_body_and_malformed_tokens_are_never_reused() {
    let cache = TokenCache::default();
    let now: Clock = Arc::new(|| 1_800_000_000_000);
    let p = profile();
    let context = RequestContext::default();
    let slow = Arc::new(Recorded {
        delay: Some(Duration::from_secs(2)),
        ..Default::default()
    });
    assert!(matches!(
        cache
            .token(
                &p,
                SCOPE,
                material("fixture-key"),
                slow,
                now.clone(),
                &context
            )
            .await,
        Err(RouterError::Network {
            subkind: NetworkErrorSubkind::Timeout,
            ..
        })
    ));
    let transport = Arc::new(Recorded::default());
    for body in [
        json!({"access_token":"bad\nheader","expires_in":3600}),
        json!({"access_token":"fixture","expires_in":300}),
        json!({"access_token":"fixture","expires_in":3600,"token_type":"basic"}),
    ] {
        transport
            .responses
            .lock()
            .unwrap()
            .push_back((200, body.to_string()));
        assert!(matches!(
            cache
                .token(
                    &p,
                    SCOPE,
                    material("fixture-key"),
                    transport.clone(),
                    now.clone(),
                    &context
                )
                .await,
            Err(RouterError::Provider {
                invalid_response: true,
                ..
            })
        ));
    }
    assert_eq!(transport.requests.lock().unwrap().len(), 3);
}
#[tokio::test]
async fn invalid_material_and_profiles_never_dispatch() {
    let cache = TokenCache::default();
    let transport = Arc::new(Recorded::default());
    let now: Clock = Arc::new(|| 0);
    let context = RequestContext::default();
    for material in [
        String::new(),
        "null".into(),
        "{}".into(),
        "sensitive-fixture".repeat(5000),
    ] {
        let error = cache
            .token(
                &profile(),
                SCOPE,
                material,
                transport.clone(),
                now.clone(),
                &context,
            )
            .await
            .unwrap_err();
        assert!(matches!(error, RouterError::Configuration { .. }));
        assert_eq!(error.to_string(), "Request authorization is unavailable");
    }
    let mut p = profile();
    p["tokenEndpoint"] = json!("http://untrusted.fixture.invalid/token");
    assert!(
        cache
            .token(
                &p,
                SCOPE,
                material("fixture-key"),
                transport.clone(),
                now,
                &context
            )
            .await
            .is_err()
    );
    assert!(transport.requests.lock().unwrap().is_empty());
}
