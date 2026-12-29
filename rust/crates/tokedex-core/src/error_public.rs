//! Public privacy boundary for typed router errors and captured upstream bodies.
use super::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
pub const UPSTREAM_ERROR_BODY_MAX_CHARS: usize = 2048;
pub const UPSTREAM_ERROR_MESSAGE_MAX_CHARS: usize = 1024;
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpstreamErrorBody {
    /// Classified before clipping the diagnostic preview.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_found: Option<NotFoundTarget>,
    pub status: u16,
    pub body: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub message: Option<String>,
    #[serde(
        default,
        deserialize_with = "literal_true",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub truncated: bool,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum NotFoundTarget {
    Model,
    Unspecified,
    Other,
}

pub fn not_found_target(text: &str, model: &str) -> NotFoundTarget {
    use NotFoundTarget::{Model, Other, Unspecified};
    if text.len() > 64 * 1024 {
        return Other;
    }
    if !text.trim_start().starts_with(['{', '[', '"']) {
        return Unspecified;
    }
    let Ok(body) = serde_json::from_str::<Value>(text) else {
        return Other;
    };
    let root = body.get(0).unwrap_or(&body);
    let mut target = Unspecified;
    for error in [root, &root["error"]] {
        if !error["param"].is_null() {
            if error["param"] != "model" {
                return Other;
            }
            target = Model;
        }
        for key in ["route", "path", "endpoint"] {
            if error[key].as_str().is_some_and(|s| !s.is_empty()) {
                return Other;
            }
        }
        for key in ["model", "model_id"] {
            if let Some(id) = error[key].as_str().filter(|id| !id.is_empty()) {
                if id != model {
                    return Other;
                }
                target = Model;
            }
        }
        for key in ["code", "error_code", "type", "reason", "status"] {
            if let Some(code) = error[key].as_str() {
                match code.to_ascii_lowercase().as_str() {
                    "route_not_found" | "path_not_found" => return Other,
                    "model_not_found" => target = Model,
                    _ => {}
                }
            }
        }
    }
    target
}

#[derive(Clone, Debug, Default)]
pub struct ClientSafeErrorMessageOptions {
    pub upstream_message: bool,
}
pub fn is_credential_fault(error: &RouterError) -> bool {
    matches!(
        error,
        RouterError::Provider {
            credential_fault: true,
            ..
        } | RouterError::Provider {
            subkind: ProviderErrorSubkind::Authentication | ProviderErrorSubkind::PermissionDenied,
            ..
        } | RouterError::Provider {
            status_code: Some(401 | 403),
            ..
        }
    )
}
pub fn extract_router_error_data(
    error: &(dyn std::error::Error + 'static),
) -> Option<RouterErrorData> {
    fn valid(data: &RouterErrorData) -> bool {
        match data {
            RouterErrorData::AllRoutesFailed { attempts, .. } => attempts
                .iter()
                .all(|attempt| attempt.duration_ms.is_finite() && valid(&attempt.error)),
            _ => true,
        }
    }
    let data = error.downcast_ref::<RouterError>()?.to_data();
    valid(&data).then_some(data)
}
pub fn materialize_router_error(data: RouterErrorData) -> RouterError {
    match data {
        RouterErrorData::FidelityError { data } => RouterError::FidelityError(data),
        RouterErrorData::DocumentInput { data } => RouterError::DocumentInput(data),
        RouterErrorData::Provider {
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
        } => RouterError::Provider {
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
            raw: raw.map(Box::new),
        },
        RouterErrorData::Network {
            subkind,
            provider,
            model,
            message,
            admitted_fidelity,
        } => RouterError::Network {
            subkind,
            provider,
            model,
            message,
            admitted_fidelity,
            source: None,
        },
        RouterErrorData::Configuration { subkind, message } => RouterError::Configuration {
            subkind,
            message,
            source: None,
        },
        RouterErrorData::AllRoutesFailed { attempts, message } => {
            RouterError::AllRoutesFailed { attempts, message }
        }
        RouterErrorData::ToolExecution {
            subkind,
            tool_name,
            tool_call_id,
            message,
        } => RouterError::ToolExecution {
            subkind,
            tool_name,
            tool_call_id,
            message,
            source: None,
        },
        RouterErrorData::StructuredOutput { subkind, message } => RouterError::StructuredOutput {
            subkind,
            message,
            source: None,
        },
    }
}
pub fn client_safe_error_message(
    error: &(dyn std::error::Error + 'static),
    options: ClientSafeErrorMessageOptions,
) -> String {
    let Some(error) = error.downcast_ref::<RouterError>() else {
        if let Some(document) = error.downcast_ref::<DocumentInputError>() {
            return document_input_public_message(document);
        }
        return "stream failed: internal error".into();
    };
    match error {
        RouterError::FidelityError(_) => {
            "request cannot be represented without losing required semantics".into()
        }
        RouterError::DocumentInput(document) => document_input_public_message(document),
        RouterError::Provider {
            subkind,
            provider,
            model,
            status_code,
            client_safe_detail,
            upstream,
            ..
        } => {
            let status = status_code
                .map(|status| format!(" (HTTP {status})"))
                .unwrap_or_default();
            let upstream_message = if options.upstream_message && !is_credential_fault(error) {
                upstream.as_ref().and_then(|value| value.message.as_deref())
            } else {
                None
            };
            let detail = [client_safe_detail.as_deref(), upstream_message]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(": ");
            let detail = if detail.is_empty() {
                detail
            } else {
                format!(" — {detail}")
            };
            format!(
                "upstream provider request failed: {provider} returned {subkind:?}{status} for model {model}{detail}"
            )
        }
        RouterError::Network { subkind, .. } => format!("upstream network failure: {subkind:?}"),
        RouterError::AllRoutesFailed { attempts, .. } => {
            format!("all {} route attempt(s) failed", attempts.len())
        }
        _ => error.to_string(),
    }
}
/// Whether `text` is exactly a sent value, or that value trimmed. No length
/// minimum applies: a short credential echoed whole is still that credential.
fn is_sent_value(text: &str, secrets: &[Option<&str>]) -> bool {
    secrets
        .iter()
        .flatten()
        .any(|secret| !secret.is_empty() && (text == *secret || text == secret.trim()))
}
/// Replace sent values in `text` with `[redacted]`: a text that is exactly a
/// sent value at any length, and any occurrence of a sent value of at least 8
/// UTF-16 units (raw or JSON-escaped), so ordinary text is not shredded.
pub fn redact_secrets(text: &str, secrets: &[Option<&str>]) -> String {
    if is_sent_value(text, secrets) {
        return "[redacted]".into();
    }
    let mut needles = BTreeSet::new();
    for secret in secrets.iter().flatten() {
        for plain in [*secret, secret.trim()] {
            if plain.encode_utf16().count() >= 8 {
                needles.insert(plain.to_owned());
            }
            if let Ok(encoded) = serde_json::to_string(plain) {
                let escaped = &encoded[1..encoded.len() - 1];
                if escaped.encode_utf16().count() >= 8 {
                    needles.insert(escaped.into());
                }
            }
        }
    }
    let mut spans = Vec::new();
    for needle in needles {
        for (start, _) in text
            .char_indices()
            .filter(|(at, _)| text[*at..].starts_with(&needle))
        {
            spans.push((start, start + needle.len()));
        }
    }
    spans.sort_unstable();
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (start, end) in spans {
        if let Some(last) = merged.last_mut().filter(|last| start < last.1) {
            last.1 = last.1.max(end);
        } else {
            merged.push((start, end));
        }
    }
    let mut out = String::new();
    let mut cursor = 0;
    for (start, end) in merged {
        out.push_str(&text[cursor..start]);
        out.push_str("[redacted]");
        cursor = end;
    }
    out.push_str(&text[cursor..]);
    out
}
fn scrub_value(value: &Value, secrets: &[Option<&str>], depth: usize) -> Value {
    if depth >= 32 && (value.is_array() || value.is_object()) {
        return Value::String("[truncated]".into());
    }
    match value {
        Value::String(text) => {
            let scrubbed = redact_secrets(text, secrets);
            let nested = if scrubbed.trim_start().starts_with(['[', '{']) {
                serde_json::from_str::<Value>(&scrubbed).ok()
            } else {
                None
            };
            if let Some(nested) = nested {
                let walked = scrub_value(&nested, secrets, depth + 1);
                if walked != nested {
                    return Value::String(redact_secrets(&walked.to_string(), secrets));
                }
            }
            Value::String(scrubbed)
        }
        // A number whose JSON form is exactly a sent value is that value.
        // Spelled as JSON.stringify spells it, as TypeScript and Python compare it.
        Value::Number(_) if is_sent_value(&tokedex_catalogue::canonical_json(value), secrets) => {
            Value::String("[redacted]".into())
        }
        Value::Array(values) => Value::Array(
            values
                .iter()
                .map(|value| scrub_value(value, secrets, depth + 1))
                .collect(),
        ),
        Value::Object(values) => Value::Object(
            values
                .iter()
                .map(|(key, value)| {
                    (
                        redact_secrets(key, secrets),
                        scrub_value(value, secrets, depth + 1),
                    )
                })
                .collect(),
        ),
        _ => value.clone(),
    }
}
pub fn redact_secrets_in_value(value: &Value, secrets: &[Option<&str>]) -> Value {
    let value = scrub_value(value, secrets, 0);
    let serialized = value.to_string();
    if redact_secrets(&serialized, secrets) != serialized {
        Value::String("[redacted: secret outside a string]".into())
    } else {
        value
    }
}
fn bound(text: &str, maximum: usize) -> (String, bool) {
    let mut units = 0;
    let mut output = String::new();
    for c in text.chars() {
        units += c.len_utf16();
        if units > maximum {
            return (output, true);
        }
        output.push(c);
    }
    (output, false)
}
pub fn upstream_error_body(status: u16, text: &str, secrets: &[Option<&str>]) -> UpstreamErrorBody {
    let raw = redact_secrets(text, secrets);
    let parsed = serde_json::from_str::<Value>(&raw).ok();
    let fallback = if parsed.is_none() {
        serde_json::from_str::<Value>(text).ok()
    } else {
        None
    };
    if fallback
        .as_ref()
        .is_some_and(|value| redact_secrets_in_value(value, secrets) != *value)
    {
        return UpstreamErrorBody {
            status,
            not_found: None,
            body: "[redacted: unparseable after scrub]".into(),
            message: None,
            truncated: true,
        };
    }
    let parsed = parsed.or(fallback);
    let scrubbed = parsed
        .as_ref()
        .map(|value| redact_secrets_in_value(value, secrets));
    let body = match (&parsed, &scrubbed) {
        (Some(original), Some(scrubbed)) if original != scrubbed => {
            redact_secrets(&scrubbed.to_string(), secrets)
        }
        _ => raw,
    };
    let (body, mut truncated) = bound(&body, UPSTREAM_ERROR_BODY_MAX_CHARS);
    let message = scrubbed
        .as_ref()
        .and_then(|value| value.pointer("/error/message"))
        .and_then(Value::as_str)
        .map(|message| {
            let clean = message
                .split(|c: char| c.is_control())
                .collect::<Vec<_>>()
                .join(" ");
            let (message, cut) = bound(
                &redact_secrets(clean.trim(), secrets),
                UPSTREAM_ERROR_MESSAGE_MAX_CHARS,
            );
            truncated |= cut;
            message
        })
        .filter(|message| !message.is_empty());
    UpstreamErrorBody {
        status,
        not_found: None,
        body,
        message,
        truncated,
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum DocumentInputReason {
    Unreachable,
    UrlRefused,
    TooLarge,
    UnsupportedType,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DocumentLimitUnit {
    Documents,
    Bytes,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct DocumentRequestLimit {
    pub maximum: u64,
    pub unit: DocumentLimitUnit,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub enum DocumentInputErrorSubkind {
    #[default]
    InvalidDocument,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DocumentInputAttachment {
    Image,
}

#[derive(Clone, Debug, thiserror::Error, Serialize, Deserialize, PartialEq)]
#[error("{message}")]
#[serde(rename_all = "camelCase")]
pub struct DocumentInputError {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment: Option<DocumentInputAttachment>,
    #[serde(default)]
    pub subkind: DocumentInputErrorSubkind,
    pub reason: DocumentInputReason,
    pub message: String,
    pub path: Option<String>,
    pub status_code: Option<u16>,
    pub request_limit: Option<DocumentRequestLimit>,
}
pub fn document_input_public_message(error: &DocumentInputError) -> String {
    let path = error.path.as_deref().filter(|path| {
        path.len() <= 256
            && path.starts_with("$.")
            && path
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "$._[]".contains(c))
    });
    let noun = if error.attachment == Some(DocumentInputAttachment::Image) {
        "image"
    } else {
        "document"
    };
    let document = path
        .map(|path| format!("the {noun} at {path}"))
        .unwrap_or_else(|| format!("a {noun} in this request"));
    match error.reason {
        DocumentInputReason::Unreachable => format!(
            "{document} could not be fetched from its URL{}",
            error
                .status_code
                .filter(|status| (100..=599).contains(status))
                .map(|status| format!(" (HTTP {status})"))
                .unwrap_or_default()
        ),
        DocumentInputReason::UrlRefused => format!(
            "{document} has a URL the router does not fetch; only public https URLs are fetched"
        ),
        DocumentInputReason::UnsupportedType => {
            if noun == "image" {
                format!("{document} is not a PNG, JPEG, GIF or WebP image")
            } else {
                format!("{document} is not a PDF")
            }
        }
        DocumentInputReason::TooLarge => match &error.request_limit {
            Some(DocumentRequestLimit {
                maximum,
                unit: DocumentLimitUnit::Documents,
            }) => format!(
                "this request has more than {maximum} documents to read; at most {maximum} are read for one request"
            ),
            Some(DocumentRequestLimit {
                maximum,
                unit: DocumentLimitUnit::Bytes,
            }) => format!(
                "the documents in this request total more than {maximum} bytes; at most {maximum} bytes are read for one request"
            ),
            _ => format!("{document} is too large to read"),
        },
    }
}
/// Scrub every upstream-authored diagnostic on decoded output (a response, a
/// stream event, an invocation or its terminal result) of every sent value, as
/// a provider error is: the provider's response and invocation ids, `error`,
/// `incompleteDetails`, `termination`, `extensions`, and an opaque event's
/// native type and payload. Model output is left as decoded.
///
/// Typed IR objects (`error`, `termination`) keep their keys and have only
/// their string values scrubbed, so a credential spelled like a field name
/// cannot break their shape. Keys are scrubbed only in dynamic JSON: an
/// extension's payload (its dialect key stays), `incompleteDetails`, a typed
/// object's `details`, and an opaque event's `data`.
pub fn redact_error_detail(value: &mut Value, secrets: &[String]) {
    fn scrub_string(value: &mut Value, secrets: &[Option<&str>]) {
        if let Value::String(text) = value {
            *text = redact_secrets(text, secrets);
        }
    }
    fn extensions(value: &mut Value, secrets: &[Option<&str>]) {
        match value {
            Value::Object(dialects) => {
                for payload in dialects.values_mut() {
                    *payload = redact_secrets_in_value(payload, secrets);
                }
            }
            other => *other = redact_secrets_in_value(other, secrets),
        }
    }
    fn typed(value: &mut Value, secrets: &[Option<&str>]) {
        match value {
            Value::Object(fields) => {
                for (key, field) in fields.iter_mut() {
                    match key.as_str() {
                        "extensions" => extensions(field, secrets),
                        "details" => *field = redact_secrets_in_value(field, secrets),
                        _ => typed(field, secrets),
                    }
                }
            }
            Value::Array(items) => items.iter_mut().for_each(|item| typed(item, secrets)),
            other => scrub_string(other, secrets),
        }
    }
    fn walk(value: &mut Value, secrets: &[Option<&str>]) {
        match value {
            Value::Object(fields) => {
                let opaque = fields.get("type").is_some_and(|kind| kind == "opaque");
                for (key, field) in fields.iter_mut() {
                    match key.as_str() {
                        "error" | "termination" => typed(field, secrets),
                        "extensions" => extensions(field, secrets),
                        "incompleteDetails" => *field = redact_secrets_in_value(field, secrets),
                        "providerResponseId" | "providerInvocationId" => {
                            scrub_string(field, secrets);
                        }
                        "nativeType" if opaque => scrub_string(field, secrets),
                        "data" if opaque => *field = redact_secrets_in_value(field, secrets),
                        "event" | "response" | "responses" | "invocation" | "result" => {
                            walk(field, secrets);
                        }
                        _ => {}
                    }
                }
            }
            Value::Array(items) => items.iter_mut().for_each(|item| walk(item, secrets)),
            _ => {}
        }
    }
    let secrets = secrets
        .iter()
        .map(|value| Some(value.as_str()))
        .collect::<Vec<_>>();
    walk(value, &secrets);
}
/// Scrub request-local custody while retaining error classification and dropping opaque causes.
pub fn redact_router_error(error: RouterError, secrets: &[String]) -> RouterError {
    fn redact(value: &mut serde_json::Value, secrets: &[Option<&str>]) {
        match value {
            serde_json::Value::Object(fields) => {
                let document = fields
                    .get("kind")
                    .is_some_and(|kind| kind == "DocumentInput");
                for (key, value) in fields {
                    if key == "raw" {
                        // `raw` is dynamic JSON: its keys and numbers can carry a sent
                        // value as its strings can, so it takes the whole-value scrub,
                        // which withholds a value whose secret survives outside a string.
                        // The typed envelope's own keys stay fixed so it still deserializes.
                        *value = crate::errors::redact_secrets_in_value(value, secrets);
                    } else if !(matches!(
                        key.as_str(),
                        "kind" | "subkind" | "phase" | "policy" | "fidelity" | "action" | "unit"
                    ) || (document && key == "reason"))
                    {
                        redact(value, secrets);
                    }
                }
            }
            serde_json::Value::Array(values) => {
                for value in values {
                    redact(value, secrets);
                }
            }
            serde_json::Value::String(value) => {
                *value = crate::errors::redact_secrets(value, secrets)
            }
            _ => {}
        }
    }
    let values = secrets
        .iter()
        .map(|value| Some(value.as_str()))
        .collect::<Vec<_>>();
    let Ok(mut data) = serde_json::to_value(error.to_data()) else {
        return withheld_router_error(&error, &values);
    };
    redact(&mut data, &values);
    match serde_json::from_value(data) {
        Ok(data) => materialize_router_error(data),
        Err(_) => withheld_router_error(&error, &values),
    }
}

/// The class of an error whose scrubbed form no longer deserializes, with every
/// upstream-authored field dropped: it fails closed rather than panicking.
fn withheld_router_error(error: &RouterError, secrets: &[Option<&str>]) -> RouterError {
    const WITHHELD: &str = "error detail withheld: it could not be scrubbed";
    match error {
        RouterError::Provider {
            subkind,
            provider,
            model,
            status_code,
            invalid_response,
            credential_fault,
            signed_state_rejected,
            retry_after_ms,
            ..
        } => RouterError::Provider {
            admitted_fidelity: None,
            credential_fault: *credential_fault,
            signed_state_rejected: *signed_state_rejected,
            client_safe_detail: None,
            upstream: None,
            invalid_response: *invalid_response,
            subkind: *subkind,
            provider: crate::errors::redact_secrets(provider, secrets),
            model: crate::errors::redact_secrets(model, secrets),
            status_code: *status_code,
            message: WITHHELD.into(),
            provider_code: None,
            provider_type: None,
            retry_after_ms: *retry_after_ms,
            request_id: None,
            raw: None,
        },
        RouterError::Network {
            subkind,
            provider,
            model,
            ..
        } => RouterError::Network {
            admitted_fidelity: None,
            subkind: *subkind,
            provider: crate::errors::redact_secrets(provider, secrets),
            model: crate::errors::redact_secrets(model, secrets),
            message: WITHHELD.into(),
            source: None,
        },
        _ => RouterError::Configuration {
            subkind: crate::errors::ConfigurationErrorSubkind::InvalidConfig,
            message: WITHHELD.into(),
            source: None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn overlapping_and_nested_escaped_credentials_never_survive_capture() {
        let secrets = [Some("abcdefghij"), Some("efghijklmn")];
        assert_eq!(redact_secrets("abcdefghijklmn", &secrets), "[redacted]");
        let captured = upstream_error_body(
            400,
            r#"{"error":{"message":"bad abcdefghij"},"nested":"{\"credential\":\"abcdefghij\"}"}"#,
            &secrets,
        );
        assert!(!captured.body.contains("abcdefghij"));
        assert_eq!(captured.message.as_deref(), Some("bad [redacted]"));
        // A number that is exactly a sent value is that value; one carrying a
        // long sent value inside it cannot be cut, so the whole value is withheld.
        assert_eq!(
            redact_secrets_in_value(&json!({"value":123456789}), &[Some("123456789")]),
            json!({"value":"[redacted]"})
        );
        assert_eq!(
            redact_secrets_in_value(&json!({"value":91234567890_u64}), &[Some("123456789")]),
            json!("[redacted: secret outside a string]")
        );
    }
    #[test]
    fn credential_fault_never_republishes_upstream_prose() {
        let error = RouterError::Provider {
            admitted_fidelity: None,
            credential_fault: false,
            signed_state_rejected: false,
            client_safe_detail: None,
            upstream: None,

            invalid_response: false,
            subkind: ProviderErrorSubkind::BadRequest,
            provider: "fixture".into(),
            model: "fixture".into(),
            status_code: Some(401),
            message: "fixture-secret".into(),
            provider_code: None,
            provider_type: None,
            retry_after_ms: None,
            request_id: None,
            raw: Some(Box::new(json!({"error":{"message":"fixture-secret"}}))),
        };
        assert!(
            !client_safe_error_message(
                &error,
                ClientSafeErrorMessageOptions {
                    upstream_message: true
                }
            )
            .contains("fixture-secret")
        );
    }
}
