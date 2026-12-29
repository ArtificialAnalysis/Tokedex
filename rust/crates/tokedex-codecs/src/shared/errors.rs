//! Codec-side error helpers.
//!
//! Two protocol concerns live here:
//!
//! 1. [`WireParseError`] — a wire-parse failure thrown by a codec's
//!    server-direction `decode_request` on a malformed inbound body. Codecs
//!    depend only on `tokedex-core`, so they cannot throw the gateway's typed
//!    errors; the gateway catches `WireParseError` at the edge and maps it to
//!    its own 400 envelope. Port of `codecs/src/shared/errors.ts`.
//!
//! 2. Native HTTP error classification, selected by the serving dialect rather
//!    than a provider's display name. OpenAI-wire providers share the reference
//!    `classifyHttpStatus` policy; Messages and Google keep their documented
//!    body-category precedence. The OpenAI helpers drive the `negative[]`
//!    cases recorded in `conformance/vectors/openai/base.json`. The
//!    `parseRetryAfterMs` half now lives in [`tokedex_core::retry`] (a
//!    retry-timing concern) and is re-exported below.

use serde_json::Value;
use tokedex_core::errors::{ProviderErrorSubkind, RouterError};

// `Retry-After` parsing is a retry-timing concern and lives in
// `tokedex-core::retry` (next to `RetryPolicy` / `backoff_for_attempt`).
// Re-exported here so the OpenAI-wire classification path below — and any codec
// consumer that imported it from this module — keeps a stable import site.
pub use tokedex_core::retry::{
    parse_retry_after_milliseconds, parse_retry_after_ms, parse_retry_after_ms_at,
};

// WireParseError

/// A wire-parse failure on a malformed inbound request body.
///
/// The codec is route-blind and core-only, so it raises this rather than the
/// gateway's typed `GatewayError`; the gateway re-maps it to a 400 envelope at
/// the edge with the same message string (so the 400 body is unchanged).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct WireParseError(pub String);

impl WireParseError {
    /// Construct a [`WireParseError`] from anything string-like.
    pub fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

/// Map a codec-owned [`WireParseError`] into the [`Codec`] trait's
/// [`RouterError`] channel. The gateway treats a decode-time
/// `Configuration`/`InvalidConfig` as its 400 envelope; the message string is
/// preserved verbatim.
///
/// Shared by every dialect `Codec::decode_request` impl so the mapping stays
/// identical across OpenAI Chat / Anthropic / Responses.
///
/// [`Codec`]: tokedex_core::codec::Codec
#[must_use]
pub fn wire_parse_to_router_error(e: WireParseError) -> RouterError {
    use tokedex_core::errors::ConfigurationErrorSubkind;
    RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::InvalidConfig,
        message: e.0,
        source: None,
    }
}

// Native HTTP error classification

/// Classify an HTTP status (+ the parsed error message, for the 400 heuristics)
/// into a [`ProviderErrorSubkind`]. Direct port of `classifyHttpStatus`.
///
/// The 400 branch inspects the message: OpenAI surfaces context-window failures
/// and content-policy blocks as 400 with a recognizable body, so we recover the
/// finer subkind from the text (the local-fallback signal).
#[must_use]
pub fn classify_http_status(status: u16, message: &str) -> ProviderErrorSubkind {
    match status {
        401 => ProviderErrorSubkind::Authentication,
        403 => ProviderErrorSubkind::PermissionDenied,
        429 => ProviderErrorSubkind::RateLimit,
        400 => classify_bad_request(message),
        503 => ProviderErrorSubkind::ServiceUnavailable,
        s if s >= 500 => ProviderErrorSubkind::ServerError,
        _ => ProviderErrorSubkind::BadRequest,
    }
}

/// Select native error semantics from the serving protocol, never a provider label.
pub fn native_http_error_classifier(
    dialect: &str,
    compatible: bool,
) -> Result<tokedex_core::transport::HttpErrorClassifier, RouterError> {
    match dialect {
        "openai.chat-completions" | "openai.responses" if compatible => Ok(compatible_http_error),
        "openai.chat-completions" => Ok(openai_http_error),
        "openai.responses" => Ok(openai_responses_http_error),
        "anthropic.messages" => Ok(anthropic_http_error),
        "google.generate-content" => Ok(google_http_error),
        "bedrock.converse" => Ok(bedrock_converse_http_error),
        crate::cohere::COHERE => Ok(crate::cohere::http_error),
        _ => Err(RouterError::Configuration {
            subkind: tokedex_core::errors::ConfigurationErrorSubkind::InvalidConfig,
            message: "native error classification requires a supported protocol".into(),
            source: None,
        }),
    }
}

// restJson1 names the error shape in `x-amzn-ErrorType`, else in the body's
// `__type` or `code`. Smithy normalizes the name by dropping a `:` suffix, then
// a `namespace#` prefix: `com.amazonaws.bedrockruntime#ValidationException:http://…`
// is `ValidationException`.
fn aws_error_type(
    headers: &std::collections::BTreeMap<String, String>,
    body: &Value,
) -> Option<String> {
    let raw = headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("x-amzn-errortype"))
        .map(|(_, value)| value.as_str())
        .or_else(|| {
            body.get("__type")
                .filter(|value| !value.is_null())
                .or_else(|| body.get("code"))
                .and_then(Value::as_str)
        })?;
    let name = raw.split(':').next().unwrap_or("");
    Some(
        name[name.rfind('#').map_or(0, |at| at + 1)..]
            .trim()
            .to_owned(),
    )
}

/// Amazon Bedrock Converse's restJson1 errors: `{ message }`, typed by
/// `x-amzn-ErrorType` or the body's `__type` or `code`. The status classifies
/// them, except that a 400 ValidationException whose message reports an input
/// over the model's window is a context overflow.
pub fn bedrock_converse_http_error(
    status: u16,
    body: &Value,
    text: &str,
    headers: &std::collections::BTreeMap<String, String>,
    secrets: &[Option<&str>],
) -> tokedex_core::transport::HttpErrorClassification {
    use ProviderErrorSubkind as Kind;
    static CONTEXT_OVERFLOW: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let overflow = CONTEXT_OVERFLOW.get_or_init(|| {
        regex::Regex::new(r"(?i)input is too long|too many input tokens|exceeds? the (?:model's )?(?:maximum )?context (?:window|length)|prompt is too long").expect("context overflow pattern")
    });
    let message = body["message"].as_str().unwrap_or("");
    let redirected = retained_redirect(status);
    let subkind = if redirected {
        Kind::ServerError
    } else {
        match status {
            400 if aws_error_type(headers, body).as_deref() == Some("ValidationException")
                && overflow.is_match(message) =>
            {
                Kind::ContextWindowExceeded
            }
            401 => Kind::Authentication,
            403 => Kind::PermissionDenied,
            429 => Kind::RateLimit,
            503 => Kind::ServiceUnavailable,
            500.. => Kind::ServerError,
            _ => Kind::BadRequest,
        }
    };
    tokedex_core::transport::HttpErrorClassification {
        subkind,
        provider_code: None,
        provider_type: None,
        credential_fault: !redirected && status == 401,
        signed_state_rejected: false,
        client_safe_detail: Some(format!("provider returned HTTP {status}")),
        upstream: Some(Box::new(tokedex_core::errors::upstream_error_body(
            status, text, secrets,
        ))),
        request_id: None,
        retry_after_ms: parse_retry_after_ms(
            headers
                .iter()
                .find(|(name, _)| name.eq_ignore_ascii_case("retry-after"))
                .map(|(_, value)| value.as_str()),
        ),
    }
}

fn retained_redirect(status: u16) -> bool {
    (300..400).contains(&status)
}

fn compatible_http_error(
    status: u16,
    body: &Value,
    text: &str,
    headers: &std::collections::BTreeMap<String, String>,
    secrets: &[Option<&str>],
) -> tokedex_core::transport::HttpErrorClassification {
    let (provider_code, provider_type) = lift_openai_structured_error(body);
    tokedex_core::transport::HttpErrorClassification {
        subkind: if retained_redirect(status) {
            ProviderErrorSubkind::ServerError
        } else {
            classify_http_status(status, &parse_error_message(body, text))
        },
        provider_code,
        provider_type,
        retry_after_ms: parse_retry_after_ms(headers.get("retry-after").map(String::as_str)),
        credential_fault: false,
        signed_state_rejected: false,
        client_safe_detail: None,
        upstream: Some(Box::new(tokedex_core::errors::upstream_error_body(
            status, text, secrets,
        ))),
        request_id: headers.get("x-request-id").cloned(),
    }
}
fn openai_http_error(
    status: u16,
    body: &Value,
    text: &str,
    headers: &std::collections::BTreeMap<String, String>,
    secrets: &[Option<&str>],
) -> tokedex_core::transport::HttpErrorClassification {
    let mut result = compatible_http_error(status, body, text, headers, secrets);
    result.provider_code = None;
    result.provider_type = None;
    result.request_id = None;
    result.client_safe_detail = Some(format!("provider returned HTTP {status}"));
    result
}

// OpenAI and Azure OpenAI each refuse a Responses reasoning item the other
// encrypted (its own tampered items too) with a 400 `invalid_encrypted_content`.
// A Group serving both hosts retries it on a member of the other continuation
// domain.
fn openai_responses_http_error(
    status: u16,
    body: &Value,
    text: &str,
    headers: &std::collections::BTreeMap<String, String>,
    secrets: &[Option<&str>],
) -> tokedex_core::transport::HttpErrorClassification {
    let mut result = openai_http_error(status, body, text, headers, secrets);
    result.signed_state_rejected =
        status == 400 && body["error"]["code"].as_str() == Some("invalid_encrypted_content");
    result
}

/// xAI Responses has a flat native error envelope and removes team UUIDs.
pub fn xai_http_error(
    status: u16,
    body: &Value,
    text: &str,
    headers: &std::collections::BTreeMap<String, String>,
    secrets: &[Option<&str>],
) -> tokedex_core::transport::HttpErrorClassification {
    fn scrub_ids(text: &str) -> String {
        let mut out = String::new();
        let mut index = 0;
        while index < text.len() {
            if let Some(candidate) = text.get(index..index + 36)
                && candidate.bytes().enumerate().all(|(at, byte)| {
                    if [8, 13, 18, 23].contains(&at) {
                        byte == b'-'
                    } else {
                        byte.is_ascii_hexdigit()
                    }
                })
            {
                out.push_str("<id>");
                index += 36;
            } else {
                let ch = text[index..].chars().next().expect("remaining text");
                out.push(ch);
                index += ch.len_utf8();
            }
        }
        out
    }
    let normalized = if let Some(message) = body["error"].as_str() {
        let mut error = serde_json::json!({"message":scrub_ids(message)});
        if let Some(code) = body["code"].as_str() {
            error["code"] = Value::String(code.into());
        }
        serde_json::json!({"error":error}).to_string()
    } else {
        scrub_ids(text)
    };
    let parsed = serde_json::from_str(&normalized).unwrap_or(Value::Null);
    compatible_http_error(status, &parsed, &normalized, headers, secrets)
}

fn anthropic_context_overflow(message: &str) -> bool {
    let message = message.to_ascii_lowercase();
    message.contains("prompt is too long")
        || message.contains("max_tokens")
        || message
            .find("maximum")
            .is_some_and(|index| message[index..].contains("context"))
        || message
            .find("input")
            .is_some_and(|index| message[index..].contains("exceed"))
}

/// A Messages stream error event's documented `error.type` as the failure its
/// HTTP status would be: the subkind and the status the type is documented with
/// (<https://platform.claude.com/docs/en/api/errors>).
pub fn anthropic_stream_failure(error_type: &str) -> Option<(ProviderErrorSubkind, u16)> {
    use ProviderErrorSubkind as Kind;
    Some(match error_type {
        "invalid_request_error" => (Kind::BadRequest, 400),
        "billing_error" => (Kind::BadRequest, 402),
        "authentication_error" => (Kind::Authentication, 401),
        "permission_error" => (Kind::PermissionDenied, 403),
        "not_found_error" => (Kind::BadRequest, 404),
        "request_too_large" => (Kind::BadRequest, 413),
        "rate_limit_error" => (Kind::RateLimit, 429),
        "api_error" => (Kind::ServerError, 500),
        "conflict_error" => (Kind::ServerError, 409),
        "timeout_error" => (Kind::ServerError, 504),
        "overloaded_error" => (Kind::ServiceUnavailable, 529),
        _ => return None,
    })
}

fn anthropic_http_error(
    status: u16,
    body: &Value,
    text: &str,
    headers: &std::collections::BTreeMap<String, String>,
    secrets: &[Option<&str>],
) -> tokedex_core::transport::HttpErrorClassification {
    use ProviderErrorSubkind as Kind;
    let provider_type = body["error"]["type"].as_str().filter(|kind| {
        matches!(
            *kind,
            "invalid_request_error"
                | "authentication_error"
                | "billing_error"
                | "permission_error"
                | "not_found_error"
                | "conflict_error"
                | "request_too_large"
                | "rate_limit_error"
                | "api_error"
                | "timeout_error"
                | "overloaded_error"
        )
    });
    let context = anthropic_context_overflow(&parse_error_message(body, text));
    let subkind = if retained_redirect(status) {
        Kind::ServerError
    } else {
        match provider_type {
            Some("authentication_error") => Kind::Authentication,
            Some("permission_error") => Kind::PermissionDenied,
            Some("rate_limit_error") => Kind::RateLimit,
            Some("overloaded_error") => Kind::ServiceUnavailable,
            Some("api_error" | "timeout_error" | "conflict_error") => Kind::ServerError,
            Some("invalid_request_error") if context => Kind::ContextWindowExceeded,
            Some(
                "invalid_request_error" | "not_found_error" | "request_too_large" | "billing_error",
            ) => Kind::BadRequest,
            _ => match status {
                401 => Kind::Authentication,
                403 => Kind::PermissionDenied,
                429 => Kind::RateLimit,
                408 | 409 => Kind::ServerError,
                503 | 529 => Kind::ServiceUnavailable,
                500.. => Kind::ServerError,
                _ => Kind::BadRequest,
            },
        }
    };
    tokedex_core::transport::HttpErrorClassification {
        subkind,
        provider_code: None,
        provider_type: provider_type.map(str::to_owned),
        credential_fault: false,
        signed_state_rejected: false,
        client_safe_detail: Some(format!("provider returned HTTP {status}")),
        upstream: Some(Box::new(tokedex_core::errors::upstream_error_body(
            status, text, secrets,
        ))),
        request_id: None,
        retry_after_ms: parse_retry_after_milliseconds(
            headers.get("retry-after-ms").map(String::as_str),
        )
        .or_else(|| parse_retry_after_ms(headers.get("retry-after").map(String::as_str))),
    }
}

fn google_http_error(
    status: u16,
    body: &Value,
    text: &str,
    headers: &std::collections::BTreeMap<String, String>,
    secrets: &[Option<&str>],
) -> tokedex_core::transport::HttpErrorClassification {
    use ProviderErrorSubkind as Kind;
    let provider_type = body["error"]["status"].as_str().filter(|kind| {
        matches!(
            *kind,
            "OK" | "CANCELLED"
                | "UNKNOWN"
                | "INVALID_ARGUMENT"
                | "DEADLINE_EXCEEDED"
                | "NOT_FOUND"
                | "ALREADY_EXISTS"
                | "PERMISSION_DENIED"
                | "RESOURCE_EXHAUSTED"
                | "FAILED_PRECONDITION"
                | "ABORTED"
                | "OUT_OF_RANGE"
                | "UNIMPLEMENTED"
                | "INTERNAL"
                | "UNAVAILABLE"
                | "DATA_LOSS"
                | "UNAUTHENTICATED"
        )
    });
    let message = parse_error_message(body, text).to_ascii_lowercase();
    // Gemini on Google AI Studio and on Vertex each refuse a thought signature
    // the other issued, with HTTP 400 INVALID_ARGUMENT: AI Studio says
    // "Corrupted thought signature." and Vertex "Invalid thought signature." A
    // signature that is missing altogether ("missing a thought_signature") is
    // not another host's, so it is left out: no member could serve that request.
    static FOREIGN_THOUGHT_SIGNATURE: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| {
            regex::Regex::new(r"\b(?:corrupted|invalid) thought signature\b")
                .expect("foreign thought signature pattern")
        });
    let signed_state_rejected = status == 400
        && provider_type == Some("INVALID_ARGUMENT")
        && FOREIGN_THOUGHT_SIGNATURE.is_match(&message);
    let context = [
        "token count",
        "exceeds the maximum",
        "input token count",
        "context length",
        "too long",
    ]
    .iter()
    .any(|word| message.contains(word));
    let subkind = if retained_redirect(status) {
        Kind::ServerError
    } else {
        match provider_type {
            Some("UNAUTHENTICATED") => Kind::Authentication,
            Some("PERMISSION_DENIED") => Kind::PermissionDenied,
            Some("RESOURCE_EXHAUSTED") => Kind::RateLimit,
            Some("UNAVAILABLE") => Kind::ServiceUnavailable,
            Some("INTERNAL" | "UNKNOWN" | "DEADLINE_EXCEEDED") => Kind::ServerError,
            Some("NOT_FOUND" | "FAILED_PRECONDITION") => Kind::BadRequest,
            Some("INVALID_ARGUMENT") if context => Kind::ContextWindowExceeded,
            Some("INVALID_ARGUMENT") => Kind::BadRequest,
            _ => match status {
                401 => Kind::Authentication,
                403 => Kind::PermissionDenied,
                429 => Kind::RateLimit,
                400 if context => Kind::ContextWindowExceeded,
                503 => Kind::ServiceUnavailable,
                500.. => Kind::ServerError,
                _ => Kind::BadRequest,
            },
        }
    };
    tokedex_core::transport::HttpErrorClassification {
        subkind,
        provider_code: None,
        provider_type: provider_type.map(str::to_owned),
        credential_fault: !retained_redirect(status)
            && body["error"]["details"].as_array().is_some_and(|details| {
                details.iter().any(|detail| {
                    matches!(
                        detail["reason"].as_str(),
                        Some("API_KEY_INVALID" | "API_KEY_EXPIRED")
                    )
                })
            }),
        signed_state_rejected,
        client_safe_detail: Some(format!("provider returned HTTP {status}")),
        upstream: Some(Box::new(tokedex_core::errors::upstream_error_body(
            status, text, secrets,
        ))),
        request_id: None,
        retry_after_ms: parse_retry_after_ms(headers.get("retry-after").map(String::as_str))
            .or_else(|| google_retry_delay_ms(&body["error"]["details"])),
    }
}

/// Google sends a 429's wait in the body's `google.rpc.RetryInfo`, not a Retry-After header.
fn google_retry_delay_ms(details: &Value) -> Option<u64> {
    static DELAY: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^(\d+)(?:\.(\d{1,9}))?s$").expect("retry delay pattern")
    });
    details.as_array()?.iter().find_map(|detail| {
        if detail["@type"] != "type.googleapis.com/google.rpc.RetryInfo" {
            return None;
        }
        let captures = DELAY.captures(detail["retryDelay"].as_str()?)?;
        let seconds: u64 = captures[1].parse().ok()?;
        let nanos: u64 = format!("{:0<9}", captures.get(2).map_or("", |m| m.as_str()))
            .parse()
            .ok()?;
        Some(seconds.checked_mul(1000)? + (nanos + 500_000) / 1_000_000)
    })
}

pub(crate) fn native_stream_error(
    dialect: &str,
    body: &Value,
) -> tokedex_core::transport::HttpErrorClassification {
    let headers = std::collections::BTreeMap::new();
    let mut classification = match dialect {
        "anthropic.messages" => anthropic_http_error(500, body, "", &headers, &[]),
        _ => openai_http_error(500, body, "", &headers, &[]),
    };
    classification.upstream = None;
    classification.client_safe_detail = None;
    classification.request_id = None;
    if dialect == "google.generate-content" {
        classification.subkind = ProviderErrorSubkind::ServerError;
        classification.provider_code = None;
        classification.provider_type = None;
    } else if dialect != "anthropic.messages" {
        classification.provider_code = None;
        classification.provider_type = None;
        let error = body.get("error").unwrap_or(body);
        classification.subkind = match (error["type"].as_str(), error["code"].as_str()) {
            (Some("authentication_error"), _)
            | (_, Some("authentication_error" | "invalid_api_key")) => {
                ProviderErrorSubkind::Authentication
            }
            (Some("permission_error"), _)
            | (_, Some("permission_error" | "insufficient_permissions")) => {
                ProviderErrorSubkind::PermissionDenied
            }
            _ => ProviderErrorSubkind::ServerError,
        };
    }
    classification
}

/// The 400-message heuristics: context-window overflow and content-policy
/// blocks both arrive as 400 with a recognizable message. Case-insensitive
/// substring matching reproduces the TS regexes without a regex dependency.
fn classify_bad_request(message: &str) -> ProviderErrorSubkind {
    let m = message.to_ascii_lowercase();
    // TS regex: /context length|maximum context|tokens? exceed|max_tokens? .* (exceed|too)/i
    if m.contains("context length")
        || m.contains("maximum context")
        || token_exceed(&m)
        || max_tokens_exceed_or_too(&m)
    {
        return ProviderErrorSubkind::ContextWindowExceeded;
    }
    // TS regex: /safety|content policy|content_policy/i
    if m.contains("safety") || m.contains("content policy") || m.contains("content_policy") {
        return ProviderErrorSubkind::ContentRisk;
    }
    ProviderErrorSubkind::BadRequest
}

/// `tokens? exceed` — "token exceed" or "tokens exceed".
fn token_exceed(m: &str) -> bool {
    m.contains("token exceed") || m.contains("tokens exceed")
}

/// `max_tokens? .* (exceed|too)` — a `max_token`/`max_tokens` mention followed
/// (anywhere later) by `exceed` or `too`.
fn max_tokens_exceed_or_too(m: &str) -> bool {
    for marker in ["max_tokens", "max_token"] {
        if let Some(idx) = m.find(marker) {
            let rest = &m[idx + marker.len()..];
            if rest.contains("exceed") || rest.contains("too") {
                return true;
            }
        }
    }
    false
}

/// Extract the human-readable error message from an OpenAI error body.
///
/// Mirrors `openAiHttpError`: pull `error.message` when the body is the
/// canonical `{ error: { message } }` shape, else fall back to the raw text.
#[must_use]
pub fn parse_error_message(body: &Value, raw_text: &str) -> String {
    body.get("error")
        .and_then(|e| e.get("message"))
        .and_then(Value::as_str)
        .map_or_else(|| raw_text.to_owned(), str::to_owned)
}

/// Inputs to [`provider_error_from_http`], transport-agnostic so both the
/// provider HTTP client and the conformance vector tests can build them. It
/// holds the key in the clear, so it has no `Debug` that could print one.
#[derive(Clone)]
pub struct HttpErrorParts<'a> {
    /// The HTTP status code.
    pub status: u16,
    /// The verbatim response body text (already read).
    pub body_text: &'a str,
    /// The `Retry-After` header value, if present.
    pub retry_after: Option<&'a str>,
    /// The `x-request-id` header value, if present.
    pub request_id: Option<&'a str>,
    /// The credential we presented, if known. Supplying it lets the error scrub
    /// the provider's own quoted-back key at CONSTRUCTION (layer 2), so
    /// the raw error object is safe wherever it flows — logs, traces, error
    /// chains — not only through the gateway's client-facing envelope.
    pub api_key: Option<&'a str>,
}

/// Build the classified [`RouterError::Provider`] for a failed OpenAI-wire HTTP
/// response. Direct port of `openAiHttpError` (provider/model are supplied by
/// the caller, keeping this route-blind).
#[must_use]
pub fn provider_error_from_http(
    parts: &HttpErrorParts<'_>,
    provider: impl Into<String>,
    model: impl Into<String>,
) -> RouterError {
    let parsed_body: Value = serde_json::from_str(parts.body_text).unwrap_or(Value::Null);
    let parsed_message = parse_error_message(&parsed_body, parts.body_text);
    let subkind = classify_http_status(parts.status, &parsed_message);
    let message = tokedex_core::errors::redact_secret(
        &if parsed_message.is_empty() {
            format!("HTTP {}", parts.status)
        } else {
            parsed_message
        },
        parts.api_key,
    );
    // Lift the upstream's OWN structured error fields (OpenAI-shaped
    // `error.code` / `error.type`) verbatim from the JSON — never scraped from
    // the freeform message (F2-b). A numeric `code` is stringified.
    let (provider_code, provider_type) = lift_openai_structured_error(&parsed_body);
    RouterError::Provider {
        admitted_fidelity: None,
        credential_fault: false,
        signed_state_rejected: false,
        client_safe_detail: None,
        upstream: None,

        invalid_response: false,
        subkind,
        provider: provider.into(),
        model: model.into(),
        status_code: Some(parts.status),
        message,
        provider_code,
        provider_type,
        retry_after_ms: parse_retry_after_ms(parts.retry_after),
        request_id: parts.request_id.map(str::to_owned),
        raw: None,
    }
}

/// Lift the OpenAI-shaped `error.code` / `error.type` from a parsed error body.
/// `code` may be a string or a number (stringified); `type` is a string. Absent
/// or wrong-typed fields yield `None`.
fn lift_openai_structured_error(body: &Value) -> (Option<String>, Option<String>) {
    let Some(error) = body.get("error") else {
        return (None, None);
    };
    let code = match error.get("code") {
        Some(Value::String(s)) => Some(s.clone()),
        Some(value @ Value::Number(_)) => Some(tokedex_catalogue::canonical_json(value)),
        _ => None,
    };
    let type_ = match error.get("type") {
        Some(Value::String(s)) => Some(s.clone()),
        _ => None,
    };
    (code, type_)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn google_429_takes_its_wait_from_retry_info_when_no_header_names_one() {
        let body = json!({"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"quota","details":[
            {"@type":"type.googleapis.com/google.rpc.QuotaFailure","violations":[]},
            {"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"24.5s"}
        ]}});
        let text = body.to_string();
        let classify = |headers: &[(&str, &str)]| {
            let headers = headers
                .iter()
                .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
                .collect();
            google_http_error(429, &body, &text, &headers, &[]).retry_after_ms
        };
        assert_eq!(classify(&[]), Some(24_500));
        assert_eq!(classify(&[("retry-after", "3")]), Some(3_000));
        assert_eq!(
            google_retry_delay_ms(
                &json!([{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"56s"}])
            ),
            Some(56_000)
        );
        assert_eq!(
            google_retry_delay_ms(
                &json!([{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"-1s"}])
            ),
            None
        );
    }

    // F2-b: the OpenAI-shaped `error.code` / `error.type` are lifted verbatim
    // into providerCode/providerType — never scraped from the freeform message.
    // Shared by the openai + openai-compatible clients (both delegate here).
    // A numeric `error.code` is stringified (some providers use numeric codes);
    // a body with no structured fields lifts nothing.
    #[test]
    fn numeric_code_stringified_and_absent_fields_are_none() {
        let numeric = json!({ "error": { "message": "x", "code": 402 } }).to_string();
        let err = provider_error_from_http(
            &HttpErrorParts {
                status: 402,
                body_text: &numeric,
                retry_after: None,
                request_id: None,
                api_key: None,
            },
            "openai",
            "m",
        );
        let RouterError::Provider {
            provider_code,
            provider_type,
            ..
        } = &err
        else {
            panic!("expected Provider");
        };
        assert_eq!(provider_code.as_deref(), Some("402"));
        assert_eq!(provider_type.as_deref(), None);

        let bare = provider_error_from_http(
            &HttpErrorParts {
                status: 500,
                body_text: "gateway down",
                retry_after: None,
                request_id: None,
                api_key: None,
            },
            "openai",
            "m",
        );
        let RouterError::Provider {
            provider_code,
            provider_type,
            ..
        } = &bare
        else {
            panic!("expected Provider");
        };
        assert_eq!(provider_code.as_deref(), None);
        assert_eq!(provider_type.as_deref(), None);
    }

    // Port of providers/openai/src/client.ts `classifyHttpStatus`.
    // Gemini on Google AI Studio and on Vertex each refuse the other's thought
    // signature; a missing signature, or the same prose under another status,
    // is no other host's.
    #[test]
    fn google_marks_a_thought_signature_another_host_issued() {
        let classify = native_http_error_classifier("google.generate-content", false).unwrap();
        let headers = std::collections::BTreeMap::new();
        for (status, kind, message, marked) in [
            (
                400,
                "INVALID_ARGUMENT",
                "Corrupted thought signature.",
                true,
            ),
            (400, "INVALID_ARGUMENT", "Invalid thought signature.", true),
            (400, "INVALID_ARGUMENT", "INVALID THOUGHT SIGNATURE", true),
            (
                400,
                "INVALID_ARGUMENT",
                "Function call is missing a thought_signature in functionCall parts.",
                false,
            ),
            (
                400,
                "INVALID_ARGUMENT",
                "Invalid thought signatures.",
                false,
            ),
            (
                400,
                "FAILED_PRECONDITION",
                "Invalid thought signature.",
                false,
            ),
            (500, "INVALID_ARGUMENT", "Invalid thought signature.", false),
        ] {
            let body = json!({"error": {"code": status, "message": message, "status": kind}});
            let classified = classify(status, &body, &body.to_string(), &headers, &[]);
            assert_eq!(
                classified.signed_state_rejected, marked,
                "{status} {kind} {message}"
            );
            assert!(!classified.credential_fault, "{message}");
            if status == 400 && kind == "INVALID_ARGUMENT" {
                assert_eq!(
                    classified.subkind,
                    ProviderErrorSubkind::BadRequest,
                    "{message}"
                );
            }
        }
    }

    // OpenAI and Azure OpenAI each refuse the other's encrypted Responses
    // reasoning with this 400; Chat, another code or another status is no
    // other host's state.
    #[test]
    fn openai_responses_marks_encrypted_reasoning_another_host_issued() {
        let headers = std::collections::BTreeMap::new();
        for (dialect, compatible, status, code, marked) in [
            (
                "openai.responses",
                false,
                400,
                "invalid_encrypted_content",
                true,
            ),
            ("openai.responses", false, 400, "invalid_value", false),
            (
                "openai.responses",
                false,
                500,
                "invalid_encrypted_content",
                false,
            ),
            (
                "openai.responses",
                true,
                400,
                "invalid_encrypted_content",
                false,
            ),
            (
                "openai.chat-completions",
                false,
                400,
                "invalid_encrypted_content",
                false,
            ),
        ] {
            let classify = native_http_error_classifier(dialect, compatible).unwrap();
            let body = json!({"error": {"type": "invalid_request_error", "code": code, "param": null, "message": "could not be verified"}});
            let classified = classify(status, &body, &body.to_string(), &headers, &[]);
            assert_eq!(
                classified.signed_state_rejected, marked,
                "{dialect} {compatible} {status} {code}"
            );
        }
    }

    #[test]
    fn builds_full_provider_error() {
        let parts = HttpErrorParts {
            status: 429,
            body_text: r#"{"error":{"message":"Rate limit reached"}}"#,
            retry_after: Some("5"),
            request_id: Some("req-123"),
            api_key: None,
        };
        let err = provider_error_from_http(&parts, "openai", "gpt-4o");
        match err {
            RouterError::Provider {
                subkind,
                provider,
                model,
                status_code,
                message,
                retry_after_ms,
                request_id,
                ..
            } => {
                assert_eq!(subkind, ProviderErrorSubkind::RateLimit);
                assert_eq!(provider, "openai");
                assert_eq!(model, "gpt-4o");
                assert_eq!(status_code, Some(429));
                assert_eq!(message, "Rate limit reached");
                assert_eq!(retry_after_ms, Some(5000));
                assert_eq!(request_id.as_deref(), Some("req-123"));
            }
            other => panic!("expected Provider, got {other:?}"),
        }
    }

    #[test]
    fn empty_body_yields_http_status_message() {
        let parts = HttpErrorParts {
            status: 500,
            body_text: "",
            retry_after: None,
            request_id: None,
            api_key: None,
        };
        match provider_error_from_http(&parts, "openai", "m") {
            RouterError::Provider {
                message, subkind, ..
            } => {
                assert_eq!(message, "HTTP 500");
                assert_eq!(subkind, ProviderErrorSubkind::ServerError);
            }
            other => panic!("expected Provider, got {other:?}"),
        }
    }

    // Case-insensitive `Retry-After` lookup over a recorded header map (fetch
    // header access is case-insensitive; the vectors record `Retry-After`).
    fn header_ci<'a>(
        headers: &'a std::collections::BTreeMap<String, String>,
        name: &str,
    ) -> Option<&'a str> {
        headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    // VECTOR-DRIVEN: every recorded negative case in
    // conformance/vectors/openai/base.json must classify to the expected
    // Provider subkind / statusCode / retryAfterMs.
    #[test]
    fn classifies_conformance_negative_cases() {
        use tokedex_core::errors::RouterError;
        use tokedex_test_suite::vectors::load_base;

        let base = load_base("openai");
        assert_eq!(base.negative.len(), 3, "expected the 3 recorded cases");

        for case in &base.negative {
            let body_text = serde_json::to_string(&case.response.body).unwrap();
            let retry_after = header_ci(&case.response.headers, "retry-after");
            let parts = HttpErrorParts {
                status: case.response.status,
                body_text: &body_text,
                retry_after,
                request_id: None,
                api_key: None,
            };
            let err = provider_error_from_http(&parts, "openai", "gpt-4o-mini");
            let RouterError::Provider {
                subkind,
                status_code,
                retry_after_ms,
                ..
            } = err
            else {
                panic!("case {}: expected Provider", case.case);
            };

            // Subkind round-trips to the PascalCase string the vector records.
            let subkind_str = serde_json::to_value(subkind).unwrap();
            assert_eq!(
                subkind_str,
                serde_json::Value::String(case.expected.subkind.clone()),
                "case {}: subkind",
                case.case
            );
            assert_eq!(case.expected.kind, "Provider", "case {}: kind", case.case);

            // statusCode is asserted only when the vector pins it.
            if let Some(expected_status) = case.expected.status_code {
                assert_eq!(
                    status_code,
                    Some(expected_status),
                    "case {}: status",
                    case.case
                );
            }
            // retryAfterMs is asserted only when the vector pins it.
            if let Some(expected_retry) = case.expected.retry_after_ms {
                assert_eq!(
                    retry_after_ms,
                    Some(expected_retry),
                    "case {}: retryAfterMs",
                    case.case
                );
            }
        }
    }
    // ── Layer 2: a provider's own credential never rides its own error ──
    //
    // Layer 1 (the gateway's `client_safe_router_message`) is the categorical
    // boundary for the client-facing surface. This is the structural guarantee at
    // the ORIGIN, so the raw RouterError is safe wherever ELSE it flows — logs,
    // traces, error chains, sinks that never touch the gateway.
    #[test]
    fn provider_error_scrubs_the_presented_credential() {
        const API_KEY: &str = "sk-test-SECRET-VALUE-do-not-leak";
        // What OpenAI genuinely returns: the rejected key, quoted back.
        let body = format!(
            r#"{{"error":{{"message":"Incorrect API key provided: {API_KEY}. You can find your API key at https://example.invalid/keys.","type":"invalid_request_error","code":"invalid_api_key"}}}}"#
        );
        let err = provider_error_from_http(
            &HttpErrorParts {
                status: 401,
                body_text: &body,
                retry_after: None,
                request_id: None,
                api_key: Some(API_KEY),
            },
            "openai",
            "gpt-4o-mini",
        );

        let rendered = format!("{err}");
        assert!(
            !rendered.contains(API_KEY),
            "the key survived in the error message: {rendered}"
        );
        let serialized = serde_json::to_string(&err.to_data()).expect("serialize");
        assert!(
            !serialized.contains(API_KEY),
            "the key survived somewhere in the error data: {serialized}"
        );
        // Only the exact secret is removed — classification and surrounding
        // prose survive, so the message stays useful on operator-side sinks.
        assert!(rendered.contains("Incorrect API key provided"));
        assert!(rendered.contains("[redacted]"));
        match err.to_data() {
            tokedex_core::errors::RouterErrorData::Provider { subkind, .. } => {
                assert_eq!(
                    subkind,
                    tokedex_core::errors::ProviderErrorSubkind::Authentication
                );
            }
            other => panic!("expected a Provider error, got {other:?}"),
        }
    }

    #[test]
    fn redact_secret_ignores_short_values_and_absent_keys() {
        use tokedex_core::errors::redact_secret;
        // No credential known → unchanged.
        assert_eq!(redact_secret("hello sk-abc", None), "hello sk-abc");
        // Too short to be a real credential; removing it would mangle prose.
        assert_eq!(redact_secret("a short tale", Some("short")), "a short tale");
        // Long enough → every occurrence goes.
        assert_eq!(
            redact_secret(
                "k=sk-longenough and again sk-longenough",
                Some("sk-longenough")
            ),
            "k=[redacted] and again [redacted]"
        );
    }
}
