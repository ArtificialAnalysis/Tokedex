//! `tokedex-telemetry` — opt-in metadata-only telemetry `Sink` → your collector,
//! plus an optional OpenTelemetry observability recorder.
//! Wire-compatible with `telemetry/internal/schema.ts`. See `rust/ARCHITECTURE.md`
//! §1/§9.9.
//!
//! Opt in by wiring the sink into the router:
//! `create_router(... sinks: vec![telemetry.sink()] ...)`, and drain on demand
//! with [`flush_telemetry`]. Privacy is enforced at the wire types: events carry
//! counts/model/provider/usage/durations/error-kinds — never prompts, tool
//! arguments, or response text.
//!
//! **OTEL note:** [`observability`] intentionally includes free-text
//! `error.message` on failed spans for operator debugging, while the Tokedex path
//! strips messages to kind/subkind only. See that module's docs.

pub mod config;
pub mod observability;
pub mod reducer;
pub mod schema;
pub mod sink;

pub use config::{
    ReqwestTransport, TelemetryConfig, TelemetryTransport, TokedexTelemetryOptions,
    telemetry_config,
};
pub use observability::{
    CONSOLE_OTLP_INGEST_TOKEN_HEADER, ConsoleOtelEnvConfig, ObservabilityContext,
    ObservabilityEndpoint, ObservabilityPrice, ObservabilityRecorder, ObservabilityRecorderOptions,
    ObservabilityRoutePrice, OtelAttributeValue, OtelDrain, OtelHttpDrain,
    console_otel_config_from_env, create_arize_otel_drain, create_braintrust_otel_drain,
    create_console_otel_drain_from_env, create_datadog_otel_drain, create_galileo_otel_drain,
    create_honeycomb_otel_drain, create_langfuse_otel_drain, create_langsmith_otel_drain,
    create_new_relic_otel_drain, create_observability_recorder, create_otel_http_drain,
    create_weave_otel_drain,
};
pub use reducer::BufferState;
pub use schema::{EventBatch, SCHEMA_VERSION, SDK_NAME, Sdk, TelemetryEvent, WireError};
pub use schema::{validate_event_batch, validate_telemetry_event};
pub use sink::{Telemetry, flush_telemetry, tokedex_telemetry};
