//! Telemetry wire schema — byte-for-byte port of
//! `typescript/packages/telemetry/internal/schema.ts`.
//!
//! Every event mirrors a core [`tokedex_core`] `Sink` event plus a `type`
//! discriminator, so the SDK's sink events stay the single source of truth.
//! **Privacy:** these are metadata only — message counts, model, provider,
//! usage, durations, error kinds. There is **no** field for prompts, tool
//! arguments, or response text, because the underlying sink events don't carry
//! them. We reuse the core [`RequestSummary`] / [`ResponseUsage`]
//! types verbatim so the wire bytes match the event source by construction.
//!
//! This package only ever **serializes** (it sends batches to the configured
//! collector; ingestion is not part of it), so the wire types derive `Serialize` only — `RequestSummary`
//! is `Serialize`-but-not-`Deserialize` in core, and reusing it is worth more
//! than a redundant receiver-side `Deserialize`.

use serde::Serialize;

use tokedex_core::sinks::{RequestSummary, ResponseUsage};

/// The wire schema version. Bumped only on a breaking wire change.
pub const SCHEMA_VERSION: u32 = 1;

/// The SDK identity sent with every batch. Name matches the TS package so AA's
/// receiver attributes batches to the same SDK across language ports.
pub const SDK_NAME: &str = "@tokedex/telemetry";

/// An error projected to metadata only — kind/subkind/status, never a message.
/// Port of `wireErrorSchema`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WireError {
    /// The error kind (`"Provider"`, `"Network"`, …).
    pub kind: String,
    /// The error subkind (`"RateLimit"`, …), when applicable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subkind: Option<String>,
    /// HTTP status code, when applicable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    /// Server-advised retry delay (ms), when applicable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
}

/// One telemetry event, tagged on `type`. Port of the `TelemetryEventSchema`
/// discriminated union (`request_start` / `response` / `error` / `retry_attempt`).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum TelemetryEvent {
    /// A request started — carries the privacy-bounded request summary.
    RequestStart {
        /// Stable per-call request id.
        request_id: String,
        /// Provider name.
        provider: String,
        /// Model id.
        model: String,
        /// ISO-8601 start timestamp.
        started_at: String,
        /// Route-level tags, if set.
        #[serde(skip_serializing_if = "Option::is_none")]
        route_tags: Option<Vec<String>>,
        /// The metadata-only request summary (no content).
        request_summary: RequestSummary,
    },
    /// A response completed — usage + finish reason, never response text.
    Response {
        /// Stable per-call request id.
        request_id: String,
        /// Provider name.
        provider: String,
        /// Model id.
        model: String,
        /// Wall-clock duration, in milliseconds.
        duration_ms: u64,
        /// Why generation stopped (snake_case wire string).
        finish_reason: String,
        /// Token usage, only when reported.
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<ResponseUsage>,
    },
    /// An attempt errored — error metadata only.
    Error {
        /// Stable per-call request id.
        request_id: String,
        /// Provider name.
        provider: String,
        /// Model id.
        model: String,
        /// The metadata-only error projection.
        error: WireError,
    },
    /// A retry was scheduled — attempt index + backoff + error metadata.
    RetryAttempt {
        /// Stable per-call request id.
        request_id: String,
        /// Provider name.
        provider: String,
        /// Model id.
        model: String,
        /// The attempt index that just failed.
        attempt: u32,
        /// The backoff before the next attempt, in milliseconds.
        backoff_ms: u64,
        /// The metadata-only error projection.
        error: WireError,
    },
}

impl TelemetryEvent {
    /// The request id this event belongs to (used for deterministic sampling).
    #[must_use]
    pub fn request_id(&self) -> &str {
        match self {
            TelemetryEvent::RequestStart { request_id, .. }
            | TelemetryEvent::Response { request_id, .. }
            | TelemetryEvent::Error { request_id, .. }
            | TelemetryEvent::RetryAttempt { request_id, .. } => request_id,
        }
    }
}

/// The SDK identity block (`{ name, version }`). Port of `EventBatchSchema.sdk`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Sdk {
    /// SDK name (`@tokedex/telemetry`).
    pub name: String,
    /// SDK version (this crate's version).
    pub version: String,
}

/// The batch envelope POSTed to the configured collector endpoint. Port of `EventBatchSchema`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventBatch {
    /// The SDK identity.
    pub sdk: Sdk,
    /// The wire schema version.
    pub schema_version: u32,
    /// ISO-8601 timestamp the batch was assembled (from the injected clock).
    pub sent_at: String,
    /// The buffered events.
    pub events: Vec<TelemetryEvent>,
}

/// The SDK identity for outgoing batches.
#[must_use]
pub fn sdk() -> Sdk {
    Sdk {
        name: SDK_NAME.to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn error_and_retry_wire_shapes() {
        let err = TelemetryEvent::Error {
            request_id: "req_2".into(),
            provider: "openai".into(),
            model: "gpt-4o-mini".into(),
            error: WireError {
                kind: "Provider".into(),
                subkind: Some("RateLimit".into()),
                status_code: Some(429),
                retry_after_ms: Some(5000),
            },
        };
        assert_eq!(
            serde_json::to_value(&err).unwrap(),
            json!({
                "type": "error",
                "requestId": "req_2",
                "provider": "openai",
                "model": "gpt-4o-mini",
                "error": { "kind": "Provider", "subkind": "RateLimit", "statusCode": 429, "retryAfterMs": 5000 }
            })
        );

        let retry = TelemetryEvent::RetryAttempt {
            request_id: "req_3".into(),
            provider: "openai".into(),
            model: "gpt-4o-mini".into(),
            attempt: 1,
            backoff_ms: 250,
            error: WireError {
                kind: "Network".into(),
                subkind: Some("Other".into()),
                status_code: None,
                retry_after_ms: None,
            },
        };
        assert_eq!(
            serde_json::to_value(&retry).unwrap(),
            json!({
                "type": "retry_attempt",
                "requestId": "req_3",
                "provider": "openai",
                "model": "gpt-4o-mini",
                "attempt": 1,
                "backoffMs": 250,
                "error": { "kind": "Network", "subkind": "Other" }
            })
        );
    }

    #[test]
    fn batch_envelope_wire_shape() {
        let batch = EventBatch {
            sdk: sdk(),
            schema_version: SCHEMA_VERSION,
            sent_at: "2026-01-02T03:04:05.000Z".into(),
            events: vec![],
        };
        let value = serde_json::to_value(&batch).unwrap();
        assert_eq!(value["schemaVersion"], json!(1));
        assert_eq!(value["sdk"]["name"], json!("@tokedex/telemetry"));
        assert_eq!(value["sentAt"], json!("2026-01-02T03:04:05.000Z"));
        assert!(value["events"].as_array().unwrap().is_empty());
        assert!(value["sdk"]["version"].is_string());
    }
}

/// Validate an incoming metadata event against the packaged SDK schema.
pub fn validate_telemetry_event(
    value: &serde_json::Value,
) -> Result<(), tokedex_core::errors::RouterError> {
    tokedex_core::ir::validate_canonical_value("TelemetryEventSchema", value)
}

/// Validate a telemetry batch without admitting request or response bodies.
pub fn validate_event_batch(
    value: &serde_json::Value,
) -> Result<(), tokedex_core::errors::RouterError> {
    tokedex_core::ir::validate_canonical_value("EventBatchSchema", value)
}

#[cfg(test)]
mod public_schema_tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn public_event_schema_refuses_payload_fields() {
        let mut event = json!({"type":"error","requestId":"fixture","provider":"fixture","model":"fixture","error":{"kind":"Provider","subkind":"RateLimit"}});
        assert!(validate_telemetry_event(&event).is_ok());
        event["prompt"] = json!("fixture request content");
        assert!(validate_telemetry_event(&event).is_err());
    }
}
