//! Typed routing failures and safe provider-error classification.
use crate::continuation::ContinuationStoreError;
use serde::{Deserialize, Serialize};
use tokedex_core::errors::{
    ConfigurationErrorSubkind, NetworkErrorSubkind, ProviderErrorSubkind, RouterError,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum GatewayErrorKind {
    Configuration,
    NotFound,
    BadRequest,
    UnsupportedRequest,
    PreviousResponseNotFound,
    ProviderInvalidResponse,
    Conflict,
}
#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct GatewayError {
    pub kind: GatewayErrorKind,
    pub message: String,
    /// A public diagnostic code, when the refusal contract supplies one.
    pub code: Option<String>,
}
#[derive(Debug, thiserror::Error)]
pub enum EngineError {
    #[error(transparent)]
    Router(Box<RouterError>),
    #[error(transparent)]
    Gateway(#[from] GatewayError),
    #[error(transparent)]
    Continuation(#[from] ContinuationStoreError),
    /// The call's own provider pin left no provider that can serve it.
    #[error(transparent)]
    ProviderNotServed(#[from] crate::provider_pin::ProviderNotServed),
}
impl From<RouterError> for EngineError {
    fn from(error: RouterError) -> Self {
        match error {
            RouterError::Configuration {
                subkind,
                message,
                source: Some(source),
            } => match source.downcast::<GatewayError>() {
                Ok(gateway) => Self::Gateway(*gateway),
                Err(source) => match source.downcast::<ContinuationStoreError>() {
                    Ok(error) => Self::Continuation(*error),
                    Err(source) => {
                        match source.downcast::<crate::provider_pin::ProviderNotServed>() {
                            Ok(error) => Self::ProviderNotServed(*error),
                            Err(source) => Self::Router(Box::new(RouterError::Configuration {
                                subkind,
                                message,
                                source: Some(source),
                            })),
                        }
                    }
                },
            },
            error => Self::Router(Box::new(error)),
        }
    }
}
/// The gateway refusal a [`RouterError`] carries, when one crossed the Chat lane
/// that `structured` and `runs` call through.
pub fn gateway_error(error: &RouterError) -> Option<&GatewayError> {
    match error {
        RouterError::Configuration {
            source: Some(source),
            ..
        } => source.downcast_ref::<GatewayError>(),
        _ => None,
    }
}
pub(super) fn gateway(kind: GatewayErrorKind, message: &str) -> EngineError {
    GatewayError {
        kind,
        message: message.into(),
        code: None,
    }
    .into()
}
pub(super) fn config(message: &str) -> EngineError {
    gateway(GatewayErrorKind::Configuration, message)
}

pub(super) fn failure_class(error: &RouterError) -> Option<&'static str> {
    match error {
        RouterError::Provider {
            invalid_response: true,
            ..
        } => None,
        RouterError::Network {
            subkind: NetworkErrorSubkind::Timeout,
            ..
        } => Some("timeout"),
        RouterError::Network {
            subkind: NetworkErrorSubkind::Abort,
            ..
        } => None,
        RouterError::Network { .. } => Some("transport-error"),
        RouterError::Provider {
            subkind: ProviderErrorSubkind::RateLimit,
            ..
        } => Some("rate-limited"),
        RouterError::Provider {
            subkind: ProviderErrorSubkind::ServiceUnavailable | ProviderErrorSubkind::ServerError,
            ..
        } => Some("provider-unavailable"),
        // A refused credential or account is the operator's to fix, and another
        // member's account may still serve.
        RouterError::Provider {
            status_code: Some(402 | 412),
            ..
        } => Some("provider-unavailable"),
        error if tokedex_core::errors::is_credential_fault(error) => Some("provider-unavailable"),
        _ => None,
    }
}

/// Only the trusted client that made the attempt can attest a provider overflow.
pub(super) fn model_group_failure(
    error: &RouterError,
    implementation: Option<&str>,
) -> Option<&'static str> {
    if let Some(class) = failure_class(error) {
        return Some(class);
    }
    let (upstream, provider_type) = match error {
        RouterError::Provider {
            status_code: Some(400),
            upstream: Some(upstream),
            provider_type,
            invalid_response: false,
            ..
        } => (upstream, provider_type),
        RouterError::AllRoutesFailed { attempts, .. } => match &attempts.last()?.error {
            tokedex_core::errors::RouterErrorData::Provider {
                status_code: Some(400),
                upstream: Some(upstream),
                provider_type,
                invalid_response: false,
                ..
            } => (upstream, provider_type),
            _ => return None,
        },
        _ => return None,
    };
    let message = upstream.message.as_deref().unwrap_or("");
    let overflow = match (implementation?, provider_type.as_deref()) {
        ("openai.direct", _) if !upstream.truncated => {
            serde_json::from_str::<serde_json::Value>(&upstream.body)
                .is_ok_and(|body| body["error"]["code"] == "context_length_exceeded")
        }
        ("anthropic.direct", Some("invalid_request_error")) => message
            .strip_prefix("prompt is too long")
            .is_some_and(|rest| !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')),
        ("google.direct", Some("INVALID_ARGUMENT")) => {
            static OVERFLOW: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
                regex::Regex::new(r"^The input token count \([0-9]+\) exceeds the maximum number of tokens allowed \([0-9]+\)\.?$")
                    .expect("Google overflow message pattern")
            });
            OVERFLOW.is_match(message)
        }
        _ => false,
    };
    overflow.then_some("context-length-exceeded")
}

impl EngineError {
    pub fn into_router(self) -> RouterError {
        match self {
            Self::Router(error) => *error,
            Self::Continuation(error) => RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::Other,
                message: error.to_string(),
                source: Some(Box::new(error)),
            },
            Self::ProviderNotServed(error) => RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::Other,
                message: error.to_string(),
                source: Some(Box::new(error)),
            },
            Self::Gateway(error) => RouterError::Configuration {
                subkind: if error.kind == GatewayErrorKind::Configuration {
                    ConfigurationErrorSubkind::InvalidConfig
                } else {
                    ConfigurationErrorSubkind::Other
                },
                message: error.message.clone(),
                source: Some(Box::new(error)),
            },
        }
    }
}

pub(super) fn redact_attempt_error(error: EngineError, secrets: &[String]) -> EngineError {
    match error {
        EngineError::Router(error) => {
            tokedex_core::errors::redact_router_error(*error, secrets).into()
        }
        other => other,
    }
}

pub(super) fn invalid_response(provider: &str, model: &str, message: &str) -> RouterError {
    RouterError::Provider {
        admitted_fidelity: None,
        credential_fault: false,
        signed_state_rejected: false,
        client_safe_detail: None,
        upstream: None,

        invalid_response: true,
        subkind: ProviderErrorSubkind::ServerError,
        provider: provider.into(),
        model: model.into(),
        status_code: None,
        message: message.into(),
        provider_code: None,
        provider_type: None,
        retry_after_ms: None,
        request_id: None,
        raw: None,
    }
}
pub(super) fn canonical_decode_error(
    error: RouterError,
    provider: &str,
    model: &str,
) -> RouterError {
    match error {
        RouterError::Configuration { .. } | RouterError::FidelityError(_) => invalid_response(
            provider,
            model,
            &format!(
                "provider returned an invalid canonical response ({})",
                tokedex_core::ir::canonical_response_fault(&error)
            ),
        ),
        error => error,
    }
}
