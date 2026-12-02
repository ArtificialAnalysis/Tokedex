//! Error taxonomy.
//!
//! Port of `core/src/errors.ts`. The TypeScript "`RouterErrorData` (data, flows
//! internally) + materialized classes (at the boundary)" split **collapses** in
//! Rust into a single [`RouterError`] enum that *is* both the data and the
//! `std::error::Error` (via `thiserror`). User-land `match` on the enum replaces
//! `instanceof`; the TS subclasses (`RateLimitError`, …) have no separate Rust
//! types — match `RouterError::Provider { subkind: ProviderErrorSubkind::RateLimit, .. }`
//! instead. `materialize_router_error` disappears (no data↔class boundary).
//!
//! The subkind sub-enums are faithful to the TS unions and serialize to the same
//! PascalCase strings (`"Authentication"`, `"ContextWindowExceeded"`, …) so they
//! match the classification recorded in `conformance/vectors/**` negative cases.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Boxed source error for the `#[source]` chain (the TS `cause`).
pub type BoxError = Box<dyn std::error::Error + Send + Sync + 'static>;

/// Provider-side error classification. Faithful to `ProviderErrorSubkind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ProviderErrorSubkind {
    /// 401 / invalid credentials.
    Authentication,
    /// 403 / authenticated but not permitted.
    PermissionDenied,
    /// 429 / quota or rate limit.
    RateLimit,
    /// The request exceeded the model's context window.
    ContextWindowExceeded,
    /// 400 / malformed request.
    BadRequest,
    /// 5xx / upstream failure.
    ServerError,
    /// 503 / temporarily unavailable.
    ServiceUnavailable,
    /// Flagged as a content / usage-policy risk.
    ContentRisk,
    /// Blocked by a safety filter.
    SafetyBlocked,
}

/// Transport-layer error classification. Faithful to `NetworkErrorSubkind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum NetworkErrorSubkind {
    /// The request timed out.
    Timeout,
    /// The request was aborted (cancellation).
    Abort,
    /// The connection was refused.
    ConnectionRefused,
    /// DNS resolution failed.
    DnsFailure,
    /// Any other transport failure.
    Other,
}

/// Configuration error classification. Faithful to `ConfigurationErrorSubkind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ConfigurationErrorSubkind {
    /// The request cannot be represented by the selected provider contract.
    UnsupportedRequest,
    /// A provider author wired something up incorrectly (declared a capability
    /// without its method, etc.).
    ProviderAuthorBug,
    /// The user-supplied router/provider config is invalid.
    InvalidConfig,
    /// Any other configuration failure.
    Other,
}

/// Tool-execution error classification. Faithful to `ToolExecutionErrorSubkind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ToolExecutionErrorSubkind {
    /// The model called a tool that isn't registered.
    ToolNotFound,
    /// The tool exists but has no `execute` callback under `run`.
    NoExecuteCallback,
    /// The model's arguments failed schema/deserialization validation.
    ArgValidationFailed,
    /// The `execute` callback itself failed.
    ExecuteFailed,
    /// Any other tool-execution failure.
    Other,
}

/// Structured terminal-output error classification.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum StructuredOutputErrorSubkind {
    /// The dedicated finalization response was not valid JSON.
    InvalidJson,
    /// JSON decoding succeeded, but the native output type rejected the value.
    SchemaValidationFailed,
}

/// The route a failed attempt targeted (provider + model identity).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RouteRef {
    /// Provider name.
    pub provider: String,
    /// Model id.
    pub model: String,
}

/// One failed attempt recorded for an `AllRoutesFailed` error. Faithful to the
/// TS `AttemptData` (`route`, `error`, `durationMs`, `startedAt`).
///
/// `error` is the serializable [`RouterErrorData`] projection (not the live
/// [`RouterError`]) so `AttemptData` — and therefore `AllRoutesFailed.attempts`
/// — is `Clone + Serialize`, matching the TS `AttemptData` wire shape for
/// telemetry. The runner keeps the typed last-error separately for the
/// single-route throw path.
///
/// Not `Eq` because `error` (a [`RouterErrorData`]) may carry a non-`Eq`
/// `serde_json::Value` `raw` lane.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptData {
    /// The route that was attempted.
    pub route: RouteRef,
    /// The error that attempt produced.
    pub error: RouterErrorData,
    /// How long the attempt took, in milliseconds.
    pub duration_ms: f64,
    /// ISO-8601 timestamp of when the attempt started.
    pub started_at: String,
}

/// The unified router error.
///
/// One enum carries both the structured classification (matchable by user code)
/// and the `std::error::Error` chain. Not `Clone`/`Serialize` because it carries
/// a boxed `#[source]`; classification fields are public for matching and the
/// subkind sub-enums are serializable on their own.
#[derive(Debug, thiserror::Error)]
pub enum RouterError {
    #[error(transparent)]
    DocumentInput(#[from] DocumentInputError),
    #[error(transparent)]
    FidelityError(#[from] FidelityError),
    /// A provider returned an error response.
    #[error("{message}")]
    Provider {
        /// Classification of the provider error.
        subkind: ProviderErrorSubkind,
        /// Provider name.
        provider: String,
        /// Model id.
        model: String,
        /// HTTP status code, if any.
        status_code: Option<u16>,
        /// A successful HTTP response violated the selected response contract.
        invalid_response: bool,
        /// The provider rejected the presented credential despite another status/category.
        credential_fault: bool,
        /// The provider refused signed reasoning state another host issued (Gemini
        /// on Google AI Studio and on Vertex each refuse the other's thought
        /// signature). A Group whose members span continuation domains retries it
        /// on another member; the subkind and status are left alone.
        signed_state_rejected: bool,
        /// A client-safe classification phrase authored by the provider adapter.
        client_safe_detail: Option<String>,
        /// Bounded, redacted upstream HTTP diagnostics, distinct from opaque `raw`.
        upstream: Option<Box<UpstreamErrorBody>>,
        /// The decision admitted for the native attempt that produced this failure.
        admitted_fidelity: Option<Box<crate::ir::FidelityDecision>>,
        /// Human-readable message.
        message: String,
        /// The upstream provider error's OWN structured `code` field, lifted
        /// verbatim from the error JSON (e.g. OpenAI-shaped `error.code`) — the
        /// secret-free classification an observer can surface without touching
        /// the freeform `message`. `None` when the upstream gave none.
        provider_code: Option<String>,
        /// The upstream provider error's OWN structured `type`/category field,
        /// lifted verbatim (e.g. OpenAI `error.type`, Anthropic `error.type`,
        /// Google `error.status`). `None` when the upstream gave none.
        provider_type: Option<String>,
        /// Server-advised retry delay (from `Retry-After`), in milliseconds.
        retry_after_ms: Option<u64>,
        /// Provider request id, if surfaced.
        request_id: Option<String>,
        /// Verbatim error body, if captured.
        raw: Option<Box<Value>>,
    },
    /// A transport-layer failure (no usable HTTP response).
    #[error("{message}")]
    Network {
        /// Classification of the network error.
        subkind: NetworkErrorSubkind,
        /// Provider name.
        provider: String,
        /// Model id.
        model: String,
        /// The decision admitted for the failed native attempt; absent on cancellation.
        admitted_fidelity: Option<Box<crate::ir::FidelityDecision>>,
        /// Human-readable message.
        message: String,
        /// Underlying transport error.
        #[source]
        source: Option<BoxError>,
    },
    /// The router/provider configuration is invalid.
    #[error("{message}")]
    Configuration {
        /// Classification of the configuration error.
        subkind: ConfigurationErrorSubkind,
        /// Human-readable message.
        message: String,
        /// Underlying cause, if any.
        #[source]
        source: Option<BoxError>,
    },
    /// Every route in a multi-route request failed.
    #[error("{message}")]
    AllRoutesFailed {
        /// Per-route attempt records, in attempt order.
        attempts: Vec<AttemptData>,
        /// Human-readable summary message.
        message: String,
    },
    /// A tool invocation failed inside `run`.
    #[error("{message}")]
    ToolExecution {
        /// Classification of the tool-execution error.
        subkind: ToolExecutionErrorSubkind,
        /// The tool's name.
        tool_name: String,
        /// The id of the originating tool call.
        tool_call_id: String,
        /// Human-readable message.
        message: String,
        /// Underlying cause (the `execute`/validation error).
        #[source]
        source: Option<BoxError>,
    },
    /// A run's dedicated structured-output finalization response was invalid.
    #[error("{message}")]
    StructuredOutput {
        /// Whether JSON decoding or native schema validation failed.
        subkind: StructuredOutputErrorSubkind,
        /// Human-readable message.
        message: String,
        /// Underlying JSON/native validation failure.
        #[source]
        source: Option<BoxError>,
    },
}

#[derive(Debug, thiserror::Error)]
#[error("the caller refused the fidelity decision")]
struct FidelityAdmissionVeto {
    #[source]
    vetoed: RouterError,
}

/// Pure retry predicate — direct port of `isRetryable` in `internal/retry.ts`.
///
/// Retryable: non-cancellation `Network` errors and transient `Provider` errors.
/// Retained redirects and invalid success payloads are terminal. Everything else
/// (auth, bad-request, context-overflow, configuration, all-routes-failed,
/// tool-execution, structured-output) is terminal.
#[must_use]
pub fn is_retryable(error: &RouterError) -> bool {
    match error {
        RouterError::Network {
            subkind: NetworkErrorSubkind::Abort,
            ..
        } => false,
        RouterError::Network { .. } => true,
        RouterError::Provider {
            status_code: Some(300..=399),
            ..
        } => false,
        RouterError::Provider {
            invalid_response: true,
            ..
        } => false,
        RouterError::Provider { subkind, .. } => matches!(
            subkind,
            ProviderErrorSubkind::RateLimit
                | ProviderErrorSubkind::ServerError
                | ProviderErrorSubkind::ServiceUnavailable
        ),
        _ => false,
    }
}

/// A serializable, owned projection of a [`RouterError`] for sinks / observers /
/// telemetry (the TS `RouterErrorData`). [`RouterError`] itself is intentionally
/// not `Serialize`/`Clone` (it carries a boxed `#[source]` + verbatim `raw`);
/// this view drops those non-portable lanes and is tagged on `kind` with
/// camelCase fields, matching the TS wire shape (and the `conformance/vectors`
/// negative-case `expected` blocks: `{ kind, subkind, statusCode?, retryAfterMs? }`).
///
/// Not `Eq` because `raw` carries a `serde_json::Value` (floats aren't `Eq`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all_fields = "camelCase")]
pub enum RouterErrorData {
    FidelityError {
        #[serde(flatten)]
        data: FidelityError,
    },
    DocumentInput {
        #[serde(flatten)]
        data: DocumentInputError,
    },
    /// Projection of [`RouterError::Provider`].
    Provider {
        /// Classification.
        subkind: ProviderErrorSubkind,
        /// Provider name.
        provider: String,
        /// Model id.
        model: String,
        /// HTTP status code, if any.
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        status_code: Option<u16>,
        /// The upstream body violated its response contract.
        #[serde(
            default,
            deserialize_with = "literal_true",
            skip_serializing_if = "std::ops::Not::not"
        )]
        invalid_response: bool,
        #[serde(
            default,
            deserialize_with = "literal_true",
            skip_serializing_if = "std::ops::Not::not"
        )]
        credential_fault: bool,
        #[serde(
            default,
            deserialize_with = "literal_true",
            skip_serializing_if = "std::ops::Not::not"
        )]
        signed_state_rejected: bool,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        client_safe_detail: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        upstream: Option<Box<UpstreamErrorBody>>,
        #[serde(
            default,
            deserialize_with = "admitted_fidelity",
            skip_serializing_if = "Option::is_none"
        )]
        admitted_fidelity: Option<Box<crate::ir::FidelityDecision>>,
        /// Human-readable message.
        message: String,
        /// Upstream provider error's structured `code` (secret-free), lifted per
        /// client — never scraped from `message`. Absent when the upstream gave none.
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        provider_code: Option<String>,
        /// Upstream provider error's structured `type`/category (secret-free),
        /// lifted per client. Absent when the upstream gave none.
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        provider_type: Option<String>,
        /// Server-advised retry delay (ms).
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        retry_after_ms: Option<u64>,
        /// Provider request id.
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        request_id: Option<String>,
        /// Verbatim provider error body. Retained on the projection (it is
        /// `Clone + Serialize`, unlike the boxed `#[source]`) so observer/sink
        /// error events keep TS parity.
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        raw: Option<Value>,
    },
    /// Projection of [`RouterError::Network`].
    Network {
        /// Classification.
        subkind: NetworkErrorSubkind,
        /// Provider name.
        provider: String,
        /// Model id.
        model: String,
        #[serde(
            default,
            deserialize_with = "admitted_fidelity",
            skip_serializing_if = "Option::is_none"
        )]
        admitted_fidelity: Option<Box<crate::ir::FidelityDecision>>,
        /// Human-readable message.
        message: String,
    },
    /// Projection of [`RouterError::Configuration`].
    Configuration {
        /// Classification.
        subkind: ConfigurationErrorSubkind,
        /// Human-readable message.
        message: String,
    },
    /// Projection of [`RouterError::AllRoutesFailed`] — carries the full
    /// per-attempt detail (route + error-kind + timing), matching the TS
    /// `AllRoutesFailedErrorData.attempts`. Metadata-only, so privacy-safe for
    /// sinks.
    AllRoutesFailed {
        /// Per-route attempt records, in attempt order.
        attempts: Vec<AttemptData>,
        /// Human-readable summary.
        message: String,
    },
    /// Projection of [`RouterError::ToolExecution`].
    ToolExecution {
        /// Classification.
        subkind: ToolExecutionErrorSubkind,
        /// Tool name.
        tool_name: String,
        /// Originating tool-call id.
        tool_call_id: String,
        /// Human-readable message.
        message: String,
    },
    /// Projection of [`RouterError::StructuredOutput`].
    StructuredOutput {
        /// Classification.
        subkind: StructuredOutputErrorSubkind,
        /// Human-readable message.
        message: String,
    },
}

fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

fn literal_true<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<bool, D::Error> {
    if bool::deserialize(deserializer)? {
        Ok(true)
    } else {
        Err(serde::de::Error::custom("the optional marker must be true"))
    }
}
fn admitted_fidelity<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Box<crate::ir::FidelityDecision>>, D::Error> {
    let value = Value::deserialize(deserializer)?;
    if crate::ir::validate_canonical_value("fidelityDecisionSchema", &value).is_err() {
        return Ok(None);
    }
    Ok(serde_json::from_value(value).ok().map(Box::new))
}

impl RouterError {
    /// Replace attempt custody with the decision actually admitted by this execution owner.
    #[must_use]
    pub fn with_admitted_fidelity(
        mut self,
        decision: Option<&crate::ir::FidelityDecision>,
    ) -> Self {
        match &mut self {
            Self::Provider {
                admitted_fidelity, ..
            } => {
                *admitted_fidelity = decision.cloned().map(Box::new);
            }
            Self::Network {
                subkind,
                admitted_fidelity,
                ..
            } => {
                *admitted_fidelity = if *subkind == NetworkErrorSubkind::Abort {
                    None
                } else {
                    decision.cloned().map(Box::new)
                };
            }
            Self::AllRoutesFailed { attempts, .. } if decision.is_none() => {
                fn clear(data: &mut RouterErrorData) {
                    match data {
                        RouterErrorData::Provider {
                            admitted_fidelity, ..
                        }
                        | RouterErrorData::Network {
                            admitted_fidelity, ..
                        } => *admitted_fidelity = None,
                        RouterErrorData::AllRoutesFailed { attempts, .. } => {
                            for attempt in attempts {
                                clear(&mut attempt.error)
                            }
                        }
                        _ => {}
                    }
                }
                for attempt in attempts {
                    clear(&mut attempt.error);
                }
            }
            _ => {}
        }
        self
    }
    /// Keep a caller veto terminal while it crosses internal route boundaries.
    #[must_use]
    pub fn fidelity_admission_veto(self) -> Self {
        if self.is_fidelity_admission_veto() {
            return self;
        }
        let error = self.with_admitted_fidelity(None);
        Self::Configuration {
            subkind: ConfigurationErrorSubkind::Other,
            message: error.to_string(),
            source: Some(Box::new(FidelityAdmissionVeto { vetoed: error })),
        }
    }

    #[must_use]
    pub fn is_fidelity_admission_veto(&self) -> bool {
        matches!(self, Self::Configuration { source: Some(source), .. } if source.is::<FidelityAdmissionVeto>())
    }

    /// Return the caller's original typed error at a public call boundary.
    #[must_use]
    pub fn into_fidelity_admission_error(self) -> Self {
        if !self.is_fidelity_admission_veto() {
            return self;
        }
        match self {
            Self::Configuration {
                source: Some(source),
                ..
            } => {
                source
                    .downcast::<FidelityAdmissionVeto>()
                    .expect("checked fidelity veto marker")
                    .vetoed
            }
            _ => unreachable!("checked fidelity veto marker"),
        }
    }

    /// Project this error into its serializable [`RouterErrorData`] view.
    #[must_use]
    pub fn to_data(&self) -> RouterErrorData {
        if let Self::Configuration {
            source: Some(source),
            ..
        } = self
            && let Some(veto) = source.downcast_ref::<FidelityAdmissionVeto>()
        {
            return veto.vetoed.to_data();
        }
        match self {
            RouterError::FidelityError(error) => RouterErrorData::FidelityError {
                data: error.clone(),
            },
            RouterError::DocumentInput(error) => RouterErrorData::DocumentInput {
                data: error.clone(),
            },
            RouterError::Provider {
                subkind,
                provider,
                model,
                status_code,
                invalid_response,
                credential_fault,
                signed_state_rejected,
                client_safe_detail,
                upstream,
                admitted_fidelity,
                message,
                provider_code,
                provider_type,
                retry_after_ms,
                request_id,
                raw,
            } => RouterErrorData::Provider {
                subkind: *subkind,
                provider: provider.clone(),
                model: model.clone(),
                status_code: *status_code,
                invalid_response: *invalid_response,
                credential_fault: *credential_fault,
                signed_state_rejected: *signed_state_rejected,
                client_safe_detail: client_safe_detail.clone(),
                upstream: upstream.clone(),
                admitted_fidelity: admitted_fidelity.clone(),
                message: message.clone(),
                provider_code: provider_code.clone(),
                provider_type: provider_type.clone(),
                retry_after_ms: *retry_after_ms,
                request_id: request_id.clone(),
                raw: raw.as_deref().cloned(),
            },
            RouterError::Network {
                subkind,
                provider,
                model,
                message,
                admitted_fidelity,
                ..
            } => RouterErrorData::Network {
                subkind: *subkind,
                provider: provider.clone(),
                model: model.clone(),
                message: message.clone(),
                admitted_fidelity: admitted_fidelity.clone(),
            },
            RouterError::Configuration {
                subkind, message, ..
            } => RouterErrorData::Configuration {
                subkind: *subkind,
                message: message.clone(),
            },
            RouterError::AllRoutesFailed { attempts, message } => {
                RouterErrorData::AllRoutesFailed {
                    attempts: attempts.clone(),
                    message: message.clone(),
                }
            }
            RouterError::ToolExecution {
                subkind,
                tool_name,
                tool_call_id,
                message,
                ..
            } => RouterErrorData::ToolExecution {
                subkind: *subkind,
                tool_name: tool_name.clone(),
                tool_call_id: tool_call_id.clone(),
                message: message.clone(),
            },
            RouterError::StructuredOutput {
                subkind, message, ..
            } => RouterErrorData::StructuredOutput {
                subkind: *subkind,
                message: message.clone(),
            },
        }
    }
}

/// Remove an exact secret value from provider-supplied text (layer 2).
///
/// Port of the TypeScript `redactSecret` (`packages/core/src/errors.ts`).
///
/// Providers quote the credential they rejected — OpenAI's genuine 401 reads
/// `Incorrect API key provided: sk-...`. A provider client holds the exact value
/// it just sent, so it can guarantee, structurally, that its own credential never
/// rides its own error object. That guarantee travels with the error wherever it
/// goes: logs, traces, error chains, and any future sink that does not pass
/// through the gateway's client-facing envelope.
///
/// This is EXACT-VALUE removal, not pattern matching. It makes no attempt to
/// recognise "things that look like secrets" — that approach fails open on the
/// first format nobody predicted. It only removes a string we already hold, which
/// is why it is safe to rely on as HARDENING; the gateway's error envelope
/// (`client_safe_router_message`) remains the primary, categorical boundary.
///
/// A text that is exactly the secret is redacted at any length; inside longer
/// text only a secret of 8 or more characters is masked, so a short value does
/// not mangle unrelated prose. See [`redact_secrets`].
#[must_use]
pub fn redact_secret(text: &str, secret: Option<&str>) -> String {
    redact_secrets(text, &[secret])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn provider(subkind: ProviderErrorSubkind) -> RouterError {
        RouterError::Provider {
            admitted_fidelity: None,
            credential_fault: false,
            signed_state_rejected: false,
            client_safe_detail: None,
            upstream: None,

            invalid_response: false,
            subkind,
            provider: "p".into(),
            model: "m".into(),
            status_code: None,
            message: format!("{subkind:?}"),
            provider_code: None,
            provider_type: None,
            retry_after_ms: None,
            request_id: None,
            raw: None,
        }
    }

    // Port of errors.test.ts `isRetryable` — yes on Network / RateLimit /
    // ServerError / ServiceUnavailable.
    #[test]
    fn retryable_on_network_and_transient_provider() {
        assert!(!is_retryable(&RouterError::Network {
            admitted_fidelity: None,

            subkind: NetworkErrorSubkind::Abort,
            provider: "p".into(),
            model: "m".into(),
            message: "cancelled".into(),
            source: None,
        }));
        assert!(is_retryable(&RouterError::Network {
            admitted_fidelity: None,

            subkind: NetworkErrorSubkind::Other,
            provider: "p".into(),
            model: "m".into(),
            message: "x".into(),
            source: None,
        }));
        for subkind in [
            ProviderErrorSubkind::RateLimit,
            ProviderErrorSubkind::ServerError,
            ProviderErrorSubkind::ServiceUnavailable,
        ] {
            assert!(is_retryable(&provider(subkind)), "{subkind:?} should retry");
        }
    }

    // Port of errors.test.ts `isRetryable` — no on Auth / BadRequest /
    // ContextWindow / Content / Safety / Configuration / AllRoutesFailed.
    #[test]
    fn not_retryable_on_terminal_errors() {
        for subkind in [
            ProviderErrorSubkind::Authentication,
            ProviderErrorSubkind::PermissionDenied,
            ProviderErrorSubkind::BadRequest,
            ProviderErrorSubkind::ContextWindowExceeded,
            ProviderErrorSubkind::ContentRisk,
            ProviderErrorSubkind::SafetyBlocked,
        ] {
            assert!(
                !is_retryable(&provider(subkind)),
                "{subkind:?} should not retry"
            );
        }
        assert!(!is_retryable(&RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::Other,
            message: "x".into(),
            source: None,
        }));
        assert!(!is_retryable(&RouterError::AllRoutesFailed {
            attempts: vec![],
            message: "all failed".into(),
        }));
    }

    // The structured fields are matchable in user-land (replaces `instanceof`
    // + `err.data` access from errors.test.ts).
    #[test]
    fn provider_error_exposes_structured_fields_and_message() {
        let err = RouterError::Provider {
            admitted_fidelity: None,
            credential_fault: false,
            signed_state_rejected: false,
            client_safe_detail: None,
            upstream: None,

            invalid_response: false,
            subkind: ProviderErrorSubkind::RateLimit,
            provider: "openai".into(),
            model: "gpt-4o".into(),
            status_code: Some(429),
            message: "slow down".into(),
            provider_code: None,
            provider_type: None,
            retry_after_ms: Some(1234),
            request_id: None,
            raw: None,
        };
        // Display comes from the `message` field.
        assert_eq!(err.to_string(), "slow down");
        match err {
            RouterError::Provider {
                subkind,
                status_code,
                retry_after_ms,
                ..
            } => {
                assert_eq!(subkind, ProviderErrorSubkind::RateLimit);
                assert_eq!(status_code, Some(429));
                assert_eq!(retry_after_ms, Some(1234));
            }
            _ => panic!("expected Provider"),
        }
    }

    // Subkinds serialize to the PascalCase strings the conformance vectors
    // record in their negative `expected` blocks.
    // to_data() projects to the kind-tagged, camelCase wire shape the
    // conformance negative cases record (`{ kind, subkind, statusCode, retryAfterMs }`).
    #[test]
    fn to_data_projects_provider_to_conformance_shape() {
        let err = RouterError::Provider {
            admitted_fidelity: None,
            credential_fault: false,
            signed_state_rejected: false,
            client_safe_detail: None,
            upstream: None,

            invalid_response: false,
            subkind: ProviderErrorSubkind::RateLimit,
            provider: "openai".into(),
            model: "gpt-4o".into(),
            status_code: Some(429),
            message: "slow down".into(),
            provider_code: None,
            provider_type: None,
            retry_after_ms: Some(5000),
            request_id: None,
            raw: Some(Box::new(json!({ "error": { "code": "rate_limited" } }))),
        };
        let wire = serde_json::to_value(err.to_data()).unwrap();
        assert_eq!(
            wire,
            json!({
                "kind": "Provider",
                "subkind": "RateLimit",
                "provider": "openai",
                "model": "gpt-4o",
                "statusCode": 429,
                "message": "slow down",
                "retryAfterMs": 5000,
                "raw": { "error": { "code": "rate_limited" } }
            })
        );
    }

    // NIT 2 (reviewer-1): the AllRoutesFailed projection carries the full
    // per-attempt detail, not just a count.
    #[test]
    fn to_data_all_routes_failed_carries_full_attempts() {
        let err = RouterError::AllRoutesFailed {
            attempts: vec![AttemptData {
                route: RouteRef {
                    provider: "openai".into(),
                    model: "gpt-4o".into(),
                },
                error: provider(ProviderErrorSubkind::Authentication).to_data(),
                duration_ms: 12.0,
                started_at: "2026-06-10T00:00:00Z".into(),
            }],
            message: "all failed".into(),
        };
        match err.to_data() {
            RouterErrorData::AllRoutesFailed { attempts, .. } => {
                assert_eq!(attempts.len(), 1);
                assert_eq!(attempts[0].route.provider, "openai");
            }
            other => panic!("expected AllRoutesFailed, got {other:?}"),
        }
    }
}

#[path = "error_public.rs"]
mod public;
pub use public::*;

#[path = "fidelity_error.rs"]
mod fidelity_errors;
pub use fidelity_errors::*;
