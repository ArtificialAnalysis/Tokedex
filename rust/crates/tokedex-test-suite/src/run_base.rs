//! Base contract suite — every provider runs this.
//!
//! Port of `_test-suite/src/run-base-contract.ts`: the non-streaming chat
//! round-trip plus the closed-vocabulary error taxonomy. Each invariant spins a
//! fresh wiremock server, builds the provider against its URI, and asserts.
//! Panics carry the provider name + invariant context.
//!
//! The TS "toNative does not mutate the input" invariant has no Rust analog —
//! `Provider::chat` takes the request by value and `&`-borrow rules make
//! in-place mutation of the caller's copy impossible by construction.

use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;

use crate::fixtures::{
    BaseFixtures, ProviderFactory, assert_wire_matches_per_key, first_request_json, serve_json,
    serve_recorded,
};
use crate::helpers::assert_json_subset;
use crate::vectors::RecordedResponse;

/// Run every base invariant. Panics on the first failure.
pub async fn run_base(name: &str, make_provider: &ProviderFactory, fixtures: &BaseFixtures) {
    wire_preserves_model_and_message_count(name, make_provider, fixtures).await;
    wire_body_matches_recorded_native_request(name, make_provider, fixtures).await;
    response_populates_usage_and_expected_fields(name, make_provider, fixtures).await;
    error_classification(name, make_provider, fixtures).await;
    declared_capabilities_have_methods(name, make_provider);
}

/// Invariant 1: the wire body preserves the model (when body-carried) and the
/// message count under the provider's history key.
async fn wire_preserves_model_and_message_count(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &BaseFixtures,
) {
    let ctx_label = format!("{name}/base: model+messages");
    let server = serve_json(&fixtures.basic_native_response).await;
    let provider = make_provider(&server.uri());
    provider
        .chat(fixtures.basic_request.clone(), RequestContext::new())
        .await
        .unwrap_or_else(|e| panic!("{ctx_label}: happy-path chat failed: {e}"));

    let body = first_request_json(&server, &ctx_label).await;
    if fixtures.model_in_wire_body {
        assert_eq!(
            body.get("model").and_then(|v| v.as_str()),
            Some(fixtures.basic_request.model.as_str()),
            "{ctx_label}: model diverged on the wire"
        );
    }
    let messages = body
        .get(&fixtures.wire_messages_key)
        .and_then(|v| v.as_array())
        .unwrap_or_else(|| {
            panic!(
                "{ctx_label}: wire body should carry a \"{}\" array",
                fixtures.wire_messages_key
            )
        });
    assert_eq!(
        messages.len(),
        fixtures.basic_request.messages.len(),
        "{ctx_label}: message count diverged"
    );
}

/// Invariant 1b: the wire body deep-matches the fixture's recorded native
/// request for every pinned top-level key.
async fn wire_body_matches_recorded_native_request(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &BaseFixtures,
) {
    let ctx_label = format!("{name}/base: native request");
    let server = serve_json(&fixtures.basic_native_response).await;
    let provider = make_provider(&server.uri());
    provider
        .chat(fixtures.basic_request.clone(), RequestContext::new())
        .await
        .unwrap_or_else(|e| panic!("{ctx_label}: happy-path chat failed: {e}"));
    let body = first_request_json(&server, &ctx_label).await;
    assert_wire_matches_per_key(&body, &fixtures.basic_native_request, &ctx_label);
}

/// Invariant 2: the canonical response carries `usage.input_tokens > 0` and
/// subset-matches the pinned expected fields.
async fn response_populates_usage_and_expected_fields(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &BaseFixtures,
) {
    let ctx_label = format!("{name}/base: response");
    let server = serve_json(&fixtures.basic_native_response).await;
    let provider = make_provider(&server.uri());
    let response = provider
        .chat(fixtures.basic_request.clone(), RequestContext::new())
        .await
        .unwrap_or_else(|e| panic!("{ctx_label}: happy-path chat failed: {e}"));
    assert!(
        response.usage.input_tokens > 0,
        "{ctx_label}: expected usage.input_tokens > 0, got {}",
        response.usage.input_tokens
    );
    let as_value = serde_json::to_value(&response)
        .unwrap_or_else(|e| panic!("{ctx_label}: response serialization failed: {e}"));
    assert_json_subset(&as_value, &fixtures.basic_expected_response);
}

/// Invariants 3–5: 401 → `Authentication`, 429 (+`Retry-After`) → `RateLimit`
/// with `retry_after_ms`, context-overflow-shaped 400 → `ContextWindowExceeded`.
async fn error_classification(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &BaseFixtures,
) {
    use tokedex_core::errors::ProviderErrorSubkind as S;

    assert_error_case(
        name,
        make_provider,
        fixtures,
        &fixtures.auth401,
        "auth401",
        |sk, status| {
            assert_eq!(sk, S::Authentication, "{name}/base auth401: subkind");
            assert_eq!(status, Some(401), "{name}/base auth401: statusCode");
        },
    )
    .await;

    let expected_retry_ms = retry_after_ms_of(&fixtures.rate_limit_429);
    let err = assert_error_case(
        name,
        make_provider,
        fixtures,
        &fixtures.rate_limit_429,
        "rateLimit429",
        |sk, status| {
            assert_eq!(sk, S::RateLimit, "{name}/base rateLimit429: subkind");
            assert_eq!(status, Some(429), "{name}/base rateLimit429: statusCode");
        },
    )
    .await;
    if let Some(expected_ms) = expected_retry_ms {
        let RouterError::Provider { retry_after_ms, .. } = &err else {
            unreachable!("asserted Provider above");
        };
        assert_eq!(
            *retry_after_ms,
            Some(expected_ms),
            "{name}/base rateLimit429: retryAfterMs"
        );
    }

    assert_error_case(
        name,
        make_provider,
        fixtures,
        &fixtures.context_overflow,
        "contextOverflow",
        |sk, _status| {
            assert_eq!(
                sk,
                S::ContextWindowExceeded,
                "{name}/base contextOverflow: subkind"
            );
        },
    )
    .await;

    if let Some(untyped) = &fixtures.untyped_bad_request {
        assert_error_case(
            name,
            make_provider,
            fixtures,
            untyped,
            "untypedBadRequest",
            |sk, status| {
                assert_eq!(sk, S::BadRequest, "{name}/base untypedBadRequest: subkind");
                assert_eq!(
                    status,
                    Some(400),
                    "{name}/base untypedBadRequest: statusCode"
                );
            },
        )
        .await;
    }
}

/// Serve `recorded`, run a chat, and assert the failure is a classified
/// `RouterError::Provider` checked by `verify(subkind, status_code)`.
async fn assert_error_case(
    name: &str,
    make_provider: &ProviderFactory,
    fixtures: &BaseFixtures,
    recorded: &RecordedResponse,
    case: &str,
    verify: impl FnOnce(tokedex_core::errors::ProviderErrorSubkind, Option<u16>),
) -> RouterError {
    let server = serve_recorded(recorded).await;
    let provider = make_provider(&server.uri());
    let err = provider
        .chat(fixtures.basic_request.clone(), RequestContext::new())
        .await
        .expect_err("error case must fail");
    let RouterError::Provider {
        subkind,
        status_code,
        ..
    } = &err
    else {
        panic!("{name}/base {case}: expected RouterError::Provider, got {err:?}");
    };
    verify(*subkind, *status_code);
    err
}

/// `Retry-After` seconds → expected milliseconds, mirroring the TS runner's
/// `round(seconds × 1000)`.
fn retry_after_ms_of(recorded: &RecordedResponse) -> Option<u64> {
    recorded
        .headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("retry-after"))
        .and_then(|(_, v)| v.parse::<f64>().ok())
        .map(|secs| (secs * 1000.0).round() as u64)
}

/// Invariant 6: every declared method-bearing capability has its strategy
/// method — the provider-layer mirror of the `create_router` backstop, checked
/// via [`tokedex_core::provider::Provider::implements_method_capability`].
fn declared_capabilities_have_methods(name: &str, make_provider: &ProviderFactory) {
    // The probe's base URL is never contacted.
    let provider = make_provider("http://contract-probe.invalid");
    for cap in provider.capabilities() {
        if cap.is_method_bearing() {
            assert!(
                provider.implements_method_capability(*cap),
                "provider \"{name}\" declares {cap:?} but does not implement its strategy method"
            );
        }
    }
}
