//! Shared lazy credentials and construction-time header validation.
//!
//! Gated behind the `provider-http` feature so core-only consumers do not pull
//! `reqwest` / TLS.

use std::sync::Arc;

use futures::future::BoxFuture;
use reqwest::header::{HeaderName, HeaderValue};

use crate::errors::{ConfigurationErrorSubkind, RouterError};

// ── ApiKey ──────────────────────────────────────────────────────────────────

/// A lazily-resolved API key — the Rust shape of the TS
/// `apiKey: string | (() => string | Promise<string>)`. The resolver form is
/// resolved **per request**, so rotation is invisible to the call site.
#[derive(Clone)]
pub enum ApiKey {
    /// A fixed key.
    Static(String),
    /// A per-request resolver.
    Resolver(Arc<dyn Fn() -> BoxFuture<'static, String> + Send + Sync>),
}

impl ApiKey {
    /// Build a resolver-form key from a closure returning a future of the key.
    pub fn resolver<F, Fut>(f: F) -> Self
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = String> + Send + 'static,
    {
        ApiKey::Resolver(Arc::new(move || Box::pin(f())))
    }

    /// Resolve the key material for this request.
    pub async fn resolve(&self) -> String {
        match self {
            ApiKey::Static(k) => k.clone(),
            ApiKey::Resolver(f) => f().await,
        }
    }
}

impl From<&str> for ApiKey {
    fn from(key: &str) -> Self {
        ApiKey::Static(key.to_owned())
    }
}

impl From<String> for ApiKey {
    fn from(key: String) -> Self {
        ApiKey::Static(key)
    }
}

impl std::fmt::Debug for ApiKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never leak the key material.
        match self {
            ApiKey::Static(_) => f.write_str("ApiKey::Static(<redacted>)"),
            ApiKey::Resolver(_) => f.write_str("ApiKey::Resolver(<fn>)"),
        }
    }
}

// ── Header helpers ──────────────────────────────────────────────────────────

/// Reject invalid extra-header config up front, returning a redacted
/// `Configuration`/`InvalidConfig` error so a malformed name/value fails
/// provider construction rather than being silently dropped at request time
/// (which could drop an intended auth or routing header). Provider factories
/// call this on their user-supplied `headers` before building their internal
/// state.
///
/// `provider` is the factory name (`"openai"`, …) used to prefix the message,
/// matching the crate's other construction errors. The message names the
/// offending header but **never** its value — the value may be a secret (an API
/// key, a signed token). Only the well-formedness of the name and value is
/// checked, not their semantics.
///
/// # Errors
/// `Configuration`/`InvalidConfig` on the first header whose name is not a
/// valid HTTP token or whose value contains bytes illegal in a header value
/// (e.g. a `\n`).
pub fn validate_headers(provider: &str, pairs: &[(String, String)]) -> Result<(), RouterError> {
    for (name, value) in pairs {
        if HeaderName::from_bytes(name.as_bytes()).is_err() {
            return Err(RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                message: format!("{provider}(): invalid header name {name:?}"),
                source: None,
            });
        }
        if HeaderValue::from_str(value).is_err() {
            // Deliberately omit the value — it may be secret.
            return Err(RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                message: format!("{provider}(): invalid value for header {name:?}"),
                source: None,
            });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_key_debug_redacts() {
        assert_eq!(
            format!("{:?}", ApiKey::Static("sk-secret".into())),
            "ApiKey::Static(<redacted>)"
        );
        let r = ApiKey::resolver(|| async { "x".into() });
        assert_eq!(format!("{r:?}"), "ApiKey::Resolver(<fn>)");
    }

    #[test]
    fn validate_headers_accepts_wellformed() {
        assert!(
            validate_headers(
                "openai",
                &[
                    ("X-Trace".into(), "abc123".into()),
                    ("Authorization".into(), "Bearer sk-secret".into()),
                ],
            )
            .is_ok()
        );
    }

    #[test]
    fn validate_headers_rejects_invalid_name() {
        let err = validate_headers("openai", &[("Bad Name".into(), "v".into())])
            .expect_err("space in header name is invalid");
        match err {
            RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                message,
                ..
            } => {
                assert!(message.contains("openai()"), "{message}");
                assert!(message.contains("Bad Name"), "names the header: {message}");
            }
            other => panic!("expected Configuration/InvalidConfig, got {other:?}"),
        }
    }

    #[test]
    fn validate_headers_rejects_newline_value_without_leaking_it() {
        // A `\n` in the value is illegal and could smuggle a header split; the
        // value may also be a secret, so the message must name the header but
        // never echo the value.
        let secret = "Bearer sk-secret\ninjected: true";
        let err = validate_headers("anthropic", &[("Authorization".into(), secret.into())])
            .expect_err("newline in header value is invalid");
        match err {
            RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                message,
                ..
            } => {
                assert!(message.contains("anthropic()"), "{message}");
                assert!(
                    message.contains("Authorization"),
                    "names the header: {message}"
                );
                assert!(
                    !message.contains("sk-secret"),
                    "must not leak the value: {message}"
                );
            }
            other => panic!("expected Configuration/InvalidConfig, got {other:?}"),
        }
    }
}
