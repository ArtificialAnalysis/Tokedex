//! The public factory signs final bytes once, after endpoint validation.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::FinalProviderRequest;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_core::transport::NativeTransport;
use tokedex_core::transport::RequestAuthorizer;
use tokedex_google as google;
use tokedex_google::GoogleOptions;
use tokedex_openai as openai;
use tokedex_openai::OpenAiOptions;

struct Replay {
    status: u16,
    raw: Value,
    requests: Mutex<Vec<HttpRequest>>,
}
#[async_trait]
impl HttpTransport for Replay {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.requests.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(
            self.status,
            serde_json::to_vec(&self.raw).unwrap(),
        ))
    }
}
fn request() -> CanonicalResponseRequest {
    CanonicalResponseRequest::from_value(json!({"model":"fixture","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"hello"}]}]})).unwrap()
}
fn options(seen: Arc<Mutex<Vec<FinalProviderRequest>>>, reads: Arc<AtomicUsize>) -> OpenAiOptions {
    let mut options = OpenAiOptions::new(openai::ApiKey::resolver(move || {
        let reads = reads.clone();
        async move {
            reads.fetch_add(1, Ordering::SeqCst);
            "unused-fixture-key".into()
        }
    }));
    options.base_url = Some("https://fixture.invalid".into());
    options.authorize = Some(RequestAuthorizer::new(move |request, context| {
        seen.lock().unwrap().push(request.clone());
        async move {
            context.register_sensitive_value("fixture-private-proof");
            let mut headers = request.headers;
            headers.insert("x-fixture-signature".into(), "fixture-signature".into());
            Ok(headers)
        }
    }));
    options
}
#[tokio::test]
async fn signs_exact_native_paths_and_body_without_reading_static_credentials() {
    let seen = Arc::new(Mutex::new(vec![]));
    let reads = Arc::new(AtomicUsize::new(0));
    let mut options = options(seen.clone(), reads.clone());
    options.native_transport = Some(NativeTransport {
        base_path: "/custom".into(),
        request_path: "/models/{model}:generate".into(),
        stream_path: Some("/models/{model}:stream".into()),
    });
    options.model_path_segments = Some(vec!["tenant/name".into(), "ü +?#".into()]);
    let provider = openai::openai(options).unwrap();
    let client = provider.canonical_client().unwrap();
    let buffered = client
        .request(&request(), false, &RequestContext::new())
        .await
        .unwrap();
    let streamed = client
        .request(&request(), true, &RequestContext::new())
        .await
        .unwrap();
    assert_eq!(
        buffered.url,
        "https://fixture.invalid/custom/models/tenant%2Fname/%C3%BC%20%2B%3F%23:generate"
    );
    assert_eq!(
        streamed.url,
        "https://fixture.invalid/custom/models/tenant%2Fname/%C3%BC%20%2B%3F%23:stream"
    );
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 2);
    for (signed, native) in seen.iter().zip([buffered, streamed]) {
        assert_eq!(signed.method, "POST");
        assert_eq!(signed.url, native.url);
        assert_eq!(signed.body, serde_json::to_string(&native.body).unwrap());
        assert_eq!(native.headers["x-fixture-signature"], "fixture-signature");
        assert!(!native.headers.contains_key("authorization"));
    }
    assert_eq!(reads.load(Ordering::SeqCst), 0);
    assert!(client.count_tokens.is_none());
}
#[tokio::test]
async fn refuses_normalized_or_cross_origin_urls_before_authorization_or_http() {
    for url in [
        "https://fixture.invalid/path/../elsewhere",
        "https://elsewhere.invalid/",
        "https://fixture.invalid/path with spaces",
    ] {
        let seen = Arc::new(Mutex::new(vec![]));
        let reads = Arc::new(AtomicUsize::new(0));
        let replay = Arc::new(Replay {
            status: 200,
            raw: json!({}),
            requests: Mutex::new(vec![]),
        });
        let mut options = options(seen.clone(), reads);
        options.transport = Some(replay.clone());
        let provider = openai::openai(options).unwrap();
        let mut client = provider.canonical_client().unwrap().clone();
        let url = url.to_owned();
        client.url = Arc::new(move |_, _| url.clone());
        assert!(matches!(
            client.respond(request(), RequestContext::new()).await,
            Err(RouterError::Configuration { .. })
        ));
        assert!(seen.lock().unwrap().is_empty());
        assert!(replay.requests.lock().unwrap().is_empty());
    }
}
#[tokio::test]
async fn registered_authorization_values_are_redacted_from_errors_and_raw_capture() {
    for status in [200, 400] {
        let seen = Arc::new(Mutex::new(vec![]));
        let reads = Arc::new(AtomicUsize::new(0));
        let raw = if status == 200 {
            json!({"id":"fixture","model":"fixture","status":"completed","output":[],"private":"fixture-private-proof fixture-signature"})
        } else {
            json!({"error":{"message":"fixture-private-proof fixture-signature","code":"fixture-private-proof"}})
        };
        let replay = Arc::new(Replay {
            status,
            raw,
            requests: Mutex::new(vec![]),
        });
        let mut options = options(seen, reads);
        options.transport = Some(replay);
        let provider = openai::openai(options).unwrap();
        let mut client = provider.canonical_client().unwrap().clone();
        let captured = Arc::new(Mutex::new(vec![]));
        let captured_copy = captured.clone();
        client.capture_raw = Some(Arc::new(move |value| {
            captured_copy.lock().unwrap().push(value.clone())
        }));
        let result = client.respond(request(), RequestContext::new()).await;
        let observed = if status == 400 {
            serde_json::to_string(&result.unwrap_err().to_data()).unwrap()
        } else {
            result.unwrap();
            serde_json::to_string(&*captured.lock().unwrap()).unwrap()
        };
        assert!(!observed.contains("fixture-private-proof"));
        assert!(!observed.contains("fixture-signature"));
    }
}
#[tokio::test]
async fn token_count_authorizer_receives_the_count_endpoint_and_body() {
    let seen = Arc::new(Mutex::new(vec![]));
    let seen_copy = seen.clone();
    let mut options = GoogleOptions::new("");
    options.base_url = Some("https://fixture.invalid/v1beta".into());
    options.authorize = Some(RequestAuthorizer::new(move |request, _| {
        seen_copy.lock().unwrap().push(request.clone());
        async move { Ok(request.headers) }
    }));
    let replay = Arc::new(Replay {
        status: 200,
        raw: json!({"totalTokens":7}),
        requests: Mutex::new(vec![]),
    });
    options.transport = Some(replay.clone());
    let provider = google::google(options).unwrap();
    assert_eq!(
        provider
            .canonical_client()
            .unwrap()
            .count_input_tokens(request(), RequestContext::new())
            .await
            .unwrap(),
        Some(7)
    );
    let seen = seen.lock().unwrap();
    let dispatched = replay.requests.lock().unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(
        seen[0].url,
        "https://fixture.invalid/v1beta/models/fixture:countTokens"
    );
    assert_eq!(
        seen[0].body,
        serde_json::to_string(&dispatched[0].body).unwrap()
    );
    assert!(!seen[0].body.contains("stream"));
}

struct LeakingTransport;
#[async_trait]
impl HttpTransport for LeakingTransport {
    async fn send(&self, _: HttpRequest, _: RequestContext) -> Result<HttpResponse, RouterError> {
        Err(RouterError::Network {
            admitted_fidelity: None,

            subkind: tokedex_core::errors::NetworkErrorSubkind::ConnectionRefused,
            provider: "openai".into(),
            model: "fixture".into(),
            message: "fixture-private-proof fixture-signature".into(),
            source: Some(Box::new(std::io::Error::other("fixture-private-proof"))),
        })
    }
}
#[tokio::test]
async fn registered_custody_also_redacts_custom_transport_failures_and_sources() {
    let mut options = options(Default::default(), Default::default());
    options.transport = Some(Arc::new(LeakingTransport));
    let provider = openai::openai(options).unwrap();
    let error = provider
        .invoke(request(), Default::default())
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        RouterError::Network {
            subkind: tokedex_core::errors::NetworkErrorSubkind::ConnectionRefused,
            ..
        }
    ));
    for text in [
        error.to_string(),
        format!("{error:?}"),
        serde_json::to_string(&error.to_data()).unwrap(),
    ] {
        assert!(!text.contains("fixture-private-proof"));
        assert!(!text.contains("fixture-signature"));
    }
}
