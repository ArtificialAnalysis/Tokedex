//! Rotating-resolver credential-redaction harness.
//!
//! A rotating or side-effecting key resolver must be consulted **exactly once
//! per request**: the credential sent on the wire is the value the error path
//! must redact, and resolving again can select a different key and leak the
//! first one. Every provider crate runs this same harness (chat + stream); the
//! wire data and the byte-exact expected safe message come from the shared
//! `conformance/vectors/credential-redaction.json`, so the fixtures cannot
//! drift between the TS, Python, and Rust suites.
//!
//! `message_policy` selects the closed safety property for that exact message:
//! redacted provider prose preserves the GUARD SHAPE 2 bystander, while a
//! fixed-safe message excludes upstream prose from client-visible messages.
//! Operator diagnostics retain a bounded, credential-redacted upstream body.

use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

use futures::StreamExt;
use futures::future::BoxFuture;
use serde_json::Value;
use tokedex_core::errors::{ClientSafeErrorMessageOptions, client_safe_error_message};
use tokedex_core::provider::{Provider, RequestContext};
use tokedex_core::types::{ChatRequest, Message, MessageContent};
use wiremock::matchers::{header, method};
use wiremock::{Mock, MockServer, ResponseTemplate};

use crate::vectors::load_credential_redaction;

/// A per-request key resolver in the exact shape of
/// `ApiKey::Resolver`'s payload — the factory wraps it in `ApiKey::Resolver`
/// without this crate needing the `provider-http` feature (and its reqwest
/// dependency, which non-provider consumers of this crate don't carry).
pub type KeyResolver = Arc<dyn Fn() -> BoxFuture<'static, String> + Send + Sync>;

/// Factory building the provider under test from a key resolver + mock base URL.
pub type RotatingProviderFactory =
    Box<dyn Fn(KeyResolver, &str) -> Arc<dyn Provider> + Send + Sync>;

/// Per-provider glue for the rotating-resolver harness. Everything data-shaped
/// (keys, header, message template, expected safe message) lives in the
/// shared vector; the crate supplies only what must be code.
pub struct RotatingResolverFixtures {
    /// Conformance provider key (`credential-redaction.json` row).
    pub vector_key: &'static str,
    /// Model name to request.
    pub model: &'static str,
    /// Wrap the vector-rendered upstream message into the provider's native
    /// 401 error envelope.
    pub wrap_message: fn(&str) -> Value,
    /// Build the provider under test from a key resolver + mock base URL.
    pub make_provider: RotatingProviderFactory,
}

fn user_request(model: &str) -> ChatRequest {
    ChatRequest::builder()
        .model(model)
        .messages(vec![Message::User {
            content: MessageContent::Text("Hi".into()),
        }])
        .build()
}

/// Run the rotating-resolver redaction contract for one provider, in chat or
/// stream mode. Panics on the first violated invariant.
pub async fn assert_rotating_resolver_error_redaction(
    fixtures: &RotatingResolverFixtures,
    streaming: bool,
) {
    let vector = load_credential_redaction(fixtures.vector_key);
    let first = vector.first_key.as_str();

    let echoed = (fixtures.wrap_message)(&vector.render_echo_message(first));
    let echoed_text = echoed.to_string();
    assert!(
        echoed_text.contains(first) && echoed_text.contains(&vector.bystander),
        "PRECONDITION: wrap_message must carry the rendered echo message \
         (key + bystander) into the envelope: {echoed_text}"
    );

    let server = MockServer::start().await;
    let wire_value = format!("{}{first}", vector.value_prefix);
    Mock::given(method("POST"))
        .and(header(vector.auth_header.as_str(), wire_value.as_str()))
        .respond_with(ResponseTemplate::new(401).set_body_json(echoed))
        .mount(&server)
        .await;

    let calls = Arc::new(AtomicU32::new(0));
    let calls_in = Arc::clone(&calls);
    let first_owned = vector.first_key.clone();
    let second_owned = vector.second_key.clone();
    let resolver: KeyResolver = Arc::new(move || {
        let key = if calls_in.fetch_add(1, Ordering::SeqCst) == 0 {
            first_owned.clone()
        } else {
            second_owned.clone()
        };
        Box::pin(async move { key })
    });
    let provider = (fixtures.make_provider)(resolver, &server.uri());

    let err = if streaming {
        provider
            .stream(user_request(fixtures.model), RequestContext::new())
            .next()
            .await
            .expect("HTTP failure yields one stream item")
            .expect_err("upstream rejected the stream-open request")
    } else {
        provider
            .chat(user_request(fixtures.model), RequestContext::new())
            .await
            .expect_err("upstream rejected the chat request")
    };

    let requests = server.received_requests().await.expect("recording on");
    let sent = requests[0]
        .headers
        .get(vector.auth_header.as_str())
        .and_then(|value| value.to_str().ok());
    assert_eq!(sent, Some(wire_value.as_str()), "FIRST was sent");
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "the resolver must run exactly once for the request"
    );

    // The public message stays fixed while bounded operator diagnostics retain
    // redacted upstream prose separately.
    let data = serde_json::to_value(err.to_data()).expect("serialize error data");
    assert_eq!(
        data.get("message").and_then(|v| v.as_str()),
        Some("provider request failed with HTTP 401"),
        "the redacted message diverged from the vector pin"
    );

    let rendered = err.to_string();
    let serialized = data.to_string();
    let safe = client_safe_error_message(&err, Default::default());
    let opted_in = client_safe_error_message(
        &err,
        ClientSafeErrorMessageOptions {
            upstream_message: true,
        },
    );
    for surface in [&rendered, &serialized, &safe, &opted_in] {
        assert!(!surface.contains(first), "FIRST leaked: {surface}");
        assert!(
            !surface.contains(&vector.second_key),
            "SECOND leaked: {surface}"
        );
    }
    let mut public_metadata = data.clone();
    let upstream = public_metadata
        .as_object_mut()
        .expect("error object")
        .remove("upstream")
        .expect("bounded operator upstream");
    assert!(
        upstream["body"]
            .as_str()
            .expect("captured upstream body")
            .contains(&vector.bystander),
        "redaction discarded unrelated operator diagnostics"
    );
    let public_metadata = public_metadata.to_string();
    for surface in [&rendered, &safe, &opted_in, &public_metadata] {
        assert!(
            !surface.contains(&vector.bystander),
            "fixed-safe message retained upstream prose: {surface}"
        );
    }
}
