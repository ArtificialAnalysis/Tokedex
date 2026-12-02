//! OpenTelemetry-compatible observability recorder for Rust Tokedex calls.
//!
//! This is the Rust counterpart to the TypeScript `createObservabilityRecorder`
//! path: it adapts privacy-bounded [`tokedex_core::sinks::Sink`] events into
//! OTLP/HTTP JSON spans that the local console can ingest at
//! `/v1/traces`, or that can be forwarded to OTLP-compatible drains.
//!
//! # Privacy divergence vs Tokedex telemetry (intentional)
//!
//! The Tokedex ingest path ([`crate::sink`]) projects errors to **kind/subkind/
//! status only** — free-text `message` is stripped at the wire mapper
//! (`to_wire_error`). This OTEL path **includes** `error.message` on failed
//! spans (and OTLP status description) so operator dashboards / external drains
//! remain debuggable. That is an intentional product split, not a bug:
//!
//! * Tokedex batch telemetry is a shared multi-tenant ingest contract → strict
//!   metadata-only schema.
//! * OTEL drains are typically operator-owned (Braintrust, Honeycomb, …) where
//!   the free-text classification string is useful for debugging and already
//!   known to the operator's infra.
//!
//! Request/response **content** (prompts, completions, tool args) still never
//! reaches either path — only the error *message string* differs.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

use tokedex_core::errors::{BoxError, RouterErrorData};
use tokedex_core::sinks::{ErrorEvent, RequestStartEvent, ResponseEvent, ResponseUsage, Sink};

const BRAINTRUST_OTLP_TRACES_URL: &str = "https://api.braintrust.dev/otel/v1/traces";
const ARIZE_OTLP_TRACES_URL: &str = "https://otlp.arize.com/v1/traces";
const LANGSMITH_OTLP_TRACES_URL: &str = "https://api.smith.langchain.com/otel/v1/traces";
const LANGFUSE_OTLP_TRACES_URL: &str = "https://cloud.langfuse.com/api/public/otel/v1/traces";
const WEAVE_OTLP_TRACES_URL: &str = "https://trace.wandb.ai/otel/v1/traces";
const GALILEO_OTLP_TRACES_URL: &str = "https://api.galileo.ai/otel/traces";
const DATADOG_US_OTLP_TRACES_URL: &str = "https://otlp.datadoghq.com/v1/traces";
const HONEYCOMB_US_OTLP_TRACES_URL: &str = "https://api.honeycomb.io/v1/traces";
const HONEYCOMB_EU_OTLP_TRACES_URL: &str = "https://api.eu1.honeycomb.io/v1/traces";
const NEW_RELIC_US_OTLP_TRACES_URL: &str = "https://otlp.nr-data.net/v1/traces";
const NEW_RELIC_EU_OTLP_TRACES_URL: &str = "https://otlp.eu01.nr-data.net/v1/traces";
const NEW_RELIC_FEDRAMP_OTLP_TRACES_URL: &str = "https://gov-otlp.nr-data.net/v1/traces";
const SCOPE_NAME: &str = "tokedex-telemetry";
pub const CONSOLE_OTLP_INGEST_TOKEN_HEADER: &str = "x-tokedex-console-otlp-ingest-token";

/// OTLP resource/span attribute values supported by the recorder.
#[derive(Clone, Debug, PartialEq)]
pub enum OtelAttributeValue {
    /// String attribute.
    String(String),
    /// Boolean attribute.
    Bool(bool),
    /// Integer attribute.
    Int(i64),
    /// Floating-point attribute.
    Float(f64),
    /// String array attribute.
    StringArray(Vec<String>),
}

impl From<String> for OtelAttributeValue {
    fn from(value: String) -> Self {
        Self::String(value)
    }
}

impl From<&str> for OtelAttributeValue {
    fn from(value: &str) -> Self {
        Self::String(value.to_string())
    }
}

impl From<bool> for OtelAttributeValue {
    fn from(value: bool) -> Self {
        Self::Bool(value)
    }
}

impl From<i64> for OtelAttributeValue {
    fn from(value: i64) -> Self {
        Self::Int(value)
    }
}

impl From<u32> for OtelAttributeValue {
    fn from(value: u32) -> Self {
        Self::Int(i64::from(value))
    }
}

impl From<usize> for OtelAttributeValue {
    fn from(value: usize) -> Self {
        Self::Int(value as i64)
    }
}

impl From<f64> for OtelAttributeValue {
    fn from(value: f64) -> Self {
        Self::Float(value)
    }
}

impl From<Vec<String>> for OtelAttributeValue {
    fn from(value: Vec<String>) -> Self {
        Self::StringArray(value)
    }
}

/// A destination that accepts OTLP JSON trace exports.
#[async_trait]
pub trait OtelDrain: Send + Sync {
    /// Extra resource attributes to merge into payloads sent to this drain.
    fn resource_attributes(&self) -> Vec<(String, OtelAttributeValue)> {
        Vec::new()
    }

    /// Export one OTLP JSON trace payload.
    async fn export(&self, payload: Value) -> Result<(), BoxError>;
}

/// Basic OTLP/HTTP JSON drain.
#[derive(Clone)]
pub struct OtelHttpDrain {
    url: String,
    headers: Vec<(String, String)>,
    resource_attributes: Vec<(String, OtelAttributeValue)>,
    client: reqwest::Client,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConsoleOtelEnvConfig {
    pub name: String,
    pub url: String,
    pub headers: BTreeMap<String, String>,
}

#[must_use]
pub fn console_otel_config_from_env(env: &HashMap<String, String>) -> Option<ConsoleOtelEnvConfig> {
    let console_url = match env.get("TOKEDEX_CONSOLE_OTLP_ENDPOINT") {
        Some(value) => Some(value.as_str()),
        None => env.get("TOKEDEX_CONSOLE_URL").map(String::as_str),
    }?;
    if console_url.is_empty() {
        return None;
    }

    let mut headers = BTreeMap::new();
    if let Some(token) = env
        .get("TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN")
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
    {
        headers.insert(
            CONSOLE_OTLP_INGEST_TOKEN_HEADER.to_string(),
            token.to_string(),
        );
    }

    Some(ConsoleOtelEnvConfig {
        name: "tokedex-console".to_string(),
        url: normalize_console_otlp_trace_endpoint(console_url),
        headers,
    })
}

#[must_use]
pub fn create_console_otel_drain_from_env(
    env: &HashMap<String, String>,
) -> Option<Arc<dyn OtelDrain>> {
    let config = console_otel_config_from_env(env)?;
    let mut drain = OtelHttpDrain::new(config.url);
    for (key, value) in config.headers {
        drain = drain.header(key, value);
    }
    Some(Arc::new(drain))
}

fn normalize_console_otlp_trace_endpoint(endpoint: &str) -> String {
    let trimmed = endpoint.trim_end_matches('/');
    if let Some(base) = trimmed.strip_suffix("/api/otel/v1/traces") {
        return format!("{base}/v1/traces");
    }
    if trimmed.ends_with("/v1/traces") {
        return trimmed.to_string();
    }
    if let Some(base) = trimmed.strip_suffix("/api/otel") {
        return format!("{base}/v1/traces");
    }
    if trimmed.ends_with("/otel") {
        return format!("{trimmed}/v1/traces");
    }
    format!("{trimmed}/v1/traces")
}

impl OtelHttpDrain {
    /// Create a drain for a concrete OTLP traces endpoint.
    #[must_use]
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            headers: Vec::new(),
            resource_attributes: Vec::new(),
            client: crate::config::telemetry_http_client(),
        }
    }

    /// Add an HTTP header.
    #[must_use]
    pub fn header(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((key.into(), value.into()));
        self
    }

    /// Add a resource attribute for payloads sent through this drain.
    #[must_use]
    pub fn resource_attribute(
        mut self,
        key: impl Into<String>,
        value: impl Into<OtelAttributeValue>,
    ) -> Self {
        self.resource_attributes.push((key.into(), value.into()));
        self
    }
}

#[async_trait]
impl OtelDrain for OtelHttpDrain {
    fn resource_attributes(&self) -> Vec<(String, OtelAttributeValue)> {
        self.resource_attributes.clone()
    }

    async fn export(&self, payload: Value) -> Result<(), BoxError> {
        let mut request = self
            .client
            .post(&self.url)
            .header("content-type", "application/json");
        for (key, value) in &self.headers {
            request = request.header(key.as_str(), value.as_str());
        }
        let response = request.json(&payload).send().await?;
        // reqwest's `send()` resolves to `Ok` for any status, so an OTLP rejection
        // (bad key 401, 413, 429, 5xx) or a refused redirect would otherwise be
        // reported as a successful export and operators would get zero signal
        // that spans are being dropped. Promote every non-2xx status into an error
        // so `export_all`'s error path fires. `error_for_status` won't do: it lets
        // a 3xx through.
        let status = response.status();
        if !status.is_success() {
            return Err(format!("OTLP export to {} failed: HTTP {status}", self.url).into());
        }
        Ok(())
    }
}

/// Create a generic OTLP/HTTP JSON drain.
#[must_use]
pub fn create_otel_http_drain(url: impl Into<String>) -> Arc<dyn OtelDrain> {
    Arc::new(OtelHttpDrain::new(url))
}

/// Create an OTLP drain for Braintrust.
#[must_use]
pub fn create_braintrust_otel_drain(
    api_key: impl Into<String>,
    project_name: impl Into<String>,
) -> Arc<dyn OtelDrain> {
    let project_name = project_name.into();
    Arc::new(
        OtelHttpDrain::new(BRAINTRUST_OTLP_TRACES_URL)
            .header("authorization", format!("Bearer {}", api_key.into()))
            .header("x-bt-parent", format!("project_name:{project_name}"))
            .resource_attribute("braintrust.project.name", project_name),
    )
}

/// Create an OTLP drain for Arize.
#[must_use]
pub fn create_arize_otel_drain(
    api_key: impl Into<String>,
    space_id: impl Into<String>,
    project_name: impl Into<String>,
) -> Arc<dyn OtelDrain> {
    let project_name = project_name.into();
    let space_id = space_id.into();
    let drain = OtelHttpDrain::new(ARIZE_OTLP_TRACES_URL)
        .header("api_key", api_key.into())
        .header("space_id", space_id.clone())
        .resource_attribute("project.name", project_name.clone())
        .resource_attribute("arize.project.name", project_name)
        .resource_attribute("arize.space_id", space_id);
    Arc::new(drain)
}

/// Create an OTLP drain for LangSmith.
#[must_use]
pub fn create_langsmith_otel_drain(
    api_key: impl Into<String>,
    project_name: Option<String>,
) -> Arc<dyn OtelDrain> {
    let mut drain = OtelHttpDrain::new(LANGSMITH_OTLP_TRACES_URL).header("x-api-key", api_key);
    if let Some(project_name) = project_name {
        drain = drain
            .header("Langsmith-Project", project_name.clone())
            .resource_attribute("langsmith.project.name", project_name);
    }
    Arc::new(drain)
}

/// Create an OTLP drain for Langfuse Cloud.
#[must_use]
pub fn create_langfuse_otel_drain(
    public_key: impl Into<String>,
    secret_key: impl Into<String>,
) -> Arc<dyn OtelDrain> {
    let auth = STANDARD.encode(format!("{}:{}", public_key.into(), secret_key.into()));
    Arc::new(
        OtelHttpDrain::new(LANGFUSE_OTLP_TRACES_URL)
            .header("authorization", format!("Basic {auth}"))
            .header("x-langfuse-ingestion-version", "4"),
    )
}

/// Create an OTLP drain for W&B Weave.
#[must_use]
pub fn create_weave_otel_drain(
    api_key: impl Into<String>,
    entity: impl Into<String>,
    project: impl Into<String>,
) -> Arc<dyn OtelDrain> {
    let entity = entity.into();
    let project = project.into();
    Arc::new(
        OtelHttpDrain::new(WEAVE_OTLP_TRACES_URL)
            .header("wandb-api-key", api_key)
            .header("project_id", format!("{entity}/{project}"))
            .resource_attribute("wandb.entity", entity)
            .resource_attribute("wandb.project", project),
    )
}

/// Create an OTLP drain for Galileo.
#[must_use]
pub fn create_galileo_otel_drain(
    api_key: impl Into<String>,
    project_name: impl Into<String>,
    log_stream: Option<String>,
) -> Arc<dyn OtelDrain> {
    let project_name = project_name.into();
    let mut drain = OtelHttpDrain::new(GALILEO_OTLP_TRACES_URL)
        .header("Galileo-API-Key", api_key)
        .header("project", project_name.clone())
        .resource_attribute("galileo.project.name", project_name);
    if let Some(log_stream) = log_stream {
        drain = drain
            .header("logstream", log_stream.clone())
            .resource_attribute("galileo.log_stream", log_stream);
    }
    Arc::new(drain)
}

/// Create an OTLP drain for Datadog LLM Observability.
#[must_use]
pub fn create_datadog_otel_drain(
    api_key: impl Into<String>,
    site: Option<String>,
) -> Arc<dyn OtelDrain> {
    let url = site
        .filter(|site| !site.is_empty() && site != "datadoghq.com")
        .map(|site| {
            let site = site
                .trim_start_matches("https://")
                .trim_start_matches("http://")
                .trim_end_matches('/');
            format!("https://otlp.{site}/v1/traces")
        })
        .unwrap_or_else(|| DATADOG_US_OTLP_TRACES_URL.to_string());
    Arc::new(
        OtelHttpDrain::new(url)
            .header("dd-api-key", api_key)
            .header("dd-otlp-source", "llmobs"),
    )
}

/// Create an OTLP drain for Honeycomb.
#[must_use]
pub fn create_honeycomb_otel_drain(
    api_key: impl Into<String>,
    dataset: Option<String>,
    region: Option<String>,
) -> Arc<dyn OtelDrain> {
    let url = if region.as_deref() == Some("eu") {
        HONEYCOMB_EU_OTLP_TRACES_URL
    } else {
        HONEYCOMB_US_OTLP_TRACES_URL
    };
    let mut drain = OtelHttpDrain::new(url).header("x-honeycomb-team", api_key);
    if let Some(dataset) = dataset {
        drain = drain.header("x-honeycomb-dataset", dataset);
    }
    Arc::new(drain)
}

/// Create an OTLP drain for New Relic AI monitoring.
#[must_use]
pub fn create_new_relic_otel_drain(
    license_key: impl Into<String>,
    region: Option<String>,
) -> Arc<dyn OtelDrain> {
    let url = match region.as_deref() {
        Some("eu") => NEW_RELIC_EU_OTLP_TRACES_URL,
        Some("fedramp") => NEW_RELIC_FEDRAMP_OTLP_TRACES_URL,
        _ => NEW_RELIC_US_OTLP_TRACES_URL,
    };
    Arc::new(OtelHttpDrain::new(url).header("api-key", license_key))
}

/// Endpoint family for the recorded call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ObservabilityEndpoint {
    /// OpenAI-compatible chat completions.
    ChatCompletions,
    /// OpenAI Responses API.
    Responses,
    /// Anthropic messages.
    Messages,
    /// Direct SDK call.
    Direct,
}

impl ObservabilityEndpoint {
    fn as_str(self) -> &'static str {
        match self {
            Self::ChatCompletions => "chat_completions",
            Self::Responses => "responses",
            Self::Messages => "messages",
            Self::Direct => "direct",
        }
    }

    fn operation_name(self) -> &'static str {
        match self {
            Self::Responses => "responses",
            Self::ChatCompletions | Self::Messages | Self::Direct => "chat",
        }
    }
}

/// Per-model price, in USD per million tokens.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ObservabilityPrice {
    /// Non-cached input price.
    pub input: f64,
    /// Output price.
    pub output: f64,
    /// Cached input price.
    pub cached_input: Option<f64>,
}

/// Price for a provider/model pair.
#[derive(Clone, Debug, PartialEq)]
pub struct ObservabilityRoutePrice {
    /// Provider id.
    pub provider: String,
    /// Model id.
    pub model: String,
    /// Token price.
    pub price: ObservabilityPrice,
}

/// Request-level observability context.
#[derive(Clone, Debug)]
pub struct ObservabilityContext {
    /// Endpoint family.
    pub endpoint: ObservabilityEndpoint,
    /// Public router/agent alias.
    pub agent_name: Option<String>,
    /// Agent trajectory id. Defaults to the request id.
    pub trajectory_id: Option<String>,
    /// External trace id. Defaults to the trajectory id.
    pub trace_id: Option<String>,
    /// Project id.
    pub project_id: Option<String>,
    /// Project name.
    pub project_name: Option<String>,
    /// Tags to merge with route tags.
    pub tags: Vec<String>,
    /// Hashed API key id.
    pub key_hash: Option<String>,
    /// Human-readable key label.
    pub key_label: Option<String>,
    /// Price table used for cost estimation.
    pub route_prices: Vec<ObservabilityRoutePrice>,
}

impl ObservabilityContext {
    /// Create context for direct SDK calls.
    #[must_use]
    pub fn direct() -> Self {
        Self {
            endpoint: ObservabilityEndpoint::Direct,
            agent_name: None,
            trajectory_id: None,
            trace_id: None,
            project_id: None,
            project_name: None,
            tags: Vec::new(),
            key_hash: None,
            key_label: None,
            route_prices: Vec::new(),
        }
    }
}

/// Recorder options.
#[derive(Clone, Default)]
pub struct ObservabilityRecorderOptions {
    /// Service name recorded on OTLP resource spans.
    pub service_name: Option<String>,
    /// OTLP destinations.
    pub otel_drains: Vec<Arc<dyn OtelDrain>>,
    /// Resource attributes merged into every payload.
    pub resource_attributes: Vec<(String, OtelAttributeValue)>,
}

/// Recorder handle used to create sinks.
#[derive(Clone)]
pub struct ObservabilityRecorder {
    inner: Arc<RecorderInner>,
}

struct RecorderInner {
    service_name: String,
    otel_drains: Vec<Arc<dyn OtelDrain>>,
    resource_attributes: Vec<(String, OtelAttributeValue)>,
    active: Mutex<HashMap<String, ActiveCall>>,
}

impl RecorderInner {
    /// Acquire the active-calls map, tolerating lock poisoning.
    ///
    /// Telemetry is documented as best-effort/fire-and-forget (see
    /// [`tokedex_core::sinks::Sink`]) and must never panic into the request
    /// path. A panic while another telemetry call held this lock would poison it
    /// and turn every *later* call into a permanent panic; recovering the guard
    /// via [`PoisonError::into_inner`] degrades a one-time poisoning to a no-op
    /// instead. The map only holds in-flight call metadata, so a recovered guard
    /// is always safe to use (worst case: a stale entry).
    fn lock_active(&self) -> std::sync::MutexGuard<'_, HashMap<String, ActiveCall>> {
        self.active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

#[derive(Clone)]
struct ActiveCall {
    request_id: String,
    trajectory_id: String,
    trace_id: Option<String>,
    project_id: Option<String>,
    project_name: Option<String>,
    endpoint: ObservabilityEndpoint,
    agent_name: Option<String>,
    provider: String,
    model: String,
    tags: Vec<String>,
    key_hash: Option<String>,
    key_label: Option<String>,
    message_count: usize,
    has_tools: bool,
    has_images: bool,
    has_reasoning: bool,
    tool_count: Option<usize>,
    price: Option<ObservabilityPrice>,
    /// Wall-clock start of the call, captured at `on_request_start`. Used as the
    /// span start time on the error path (where there is no `duration_ms` to
    /// back-compute it from), so errored spans carry a correct start/duration.
    start_nano: u128,
}

/// Create an observability recorder.
#[must_use]
pub fn create_observability_recorder(
    options: ObservabilityRecorderOptions,
) -> ObservabilityRecorder {
    ObservabilityRecorder {
        inner: Arc::new(RecorderInner {
            service_name: options
                .service_name
                .unwrap_or_else(|| "tokedex-rust".to_string()),
            otel_drains: options.otel_drains,
            resource_attributes: options.resource_attributes,
            active: Mutex::new(HashMap::new()),
        }),
    }
}

impl ObservabilityRecorder {
    /// Build a privacy-bounded sink for one request/trajectory context.
    #[must_use]
    pub fn sink_for(&self, context: ObservabilityContext) -> Arc<dyn Sink> {
        Arc::new(ObservabilitySink {
            inner: Arc::clone(&self.inner),
            context,
        })
    }
}

struct ObservabilitySink {
    inner: Arc<RecorderInner>,
    context: ObservabilityContext,
}

#[async_trait]
impl Sink for ObservabilitySink {
    async fn on_request_start(&self, event: &RequestStartEvent) -> Result<(), BoxError> {
        let route_tags = event.route_tags.clone().unwrap_or_default();
        let tags = normalize_tags(route_tags.into_iter().chain(self.context.tags.clone()));
        let price = self
            .context
            .route_prices
            .iter()
            .find(|price| price.provider == event.provider && price.model == event.model)
            .map(|price| price.price);
        let active = ActiveCall {
            request_id: event.request_id.clone(),
            trajectory_id: self
                .context
                .trajectory_id
                .clone()
                .unwrap_or_else(|| event.request_id.clone()),
            trace_id: self.context.trace_id.clone(),
            project_id: self.context.project_id.clone(),
            project_name: self.context.project_name.clone(),
            endpoint: self.context.endpoint,
            agent_name: self.context.agent_name.clone(),
            provider: event.provider.clone(),
            model: event.model.clone(),
            tags,
            key_hash: self.context.key_hash.clone(),
            key_label: self.context.key_label.clone(),
            message_count: event.request_summary.message_count,
            has_tools: event.request_summary.has_tools,
            has_images: event.request_summary.has_images,
            has_reasoning: event.request_summary.has_reasoning,
            tool_count: event.request_summary.tool_count,
            price,
            start_nano: unix_nano_now(),
        };
        self.inner
            .lock_active()
            .insert(event.request_id.clone(), active);
        Ok(())
    }

    async fn on_response(&self, event: &ResponseEvent) -> Result<(), BoxError> {
        let active = self.inner.lock_active().remove(&event.request_id);
        if let Some(active) = active {
            let end_nano = unix_nano_now();
            let start_nano = end_nano.saturating_sub(u128::from(event.duration_ms) * 1_000_000);
            let payload = payload_for_call(
                &self.inner,
                &active,
                Terminal::Response {
                    duration_ms: event.duration_ms,
                    finish_reason: event.finish_reason.clone(),
                    usage: event.usage,
                    cost_usd: event.usage.and_then(|usage| cost_usd(usage, active.price)),
                    start_nano,
                    end_nano,
                },
            );
            export_all(&self.inner, payload).await;
        }
        Ok(())
    }

    async fn on_error(&self, event: &ErrorEvent) -> Result<(), BoxError> {
        let active = self.inner.lock_active().remove(&event.request_id);
        if let Some(active) = active {
            let end_nano = unix_nano_now();
            // Use the start captured at `on_request_start` so the error span has
            // a correct start time and non-zero duration. Clamp to `end_nano` so a
            // non-monotonic wall clock can never yield `start > end`.
            let start_nano = active.start_nano.min(end_nano);
            let payload = payload_for_call(
                &self.inner,
                &active,
                Terminal::Error {
                    message: error_message(&event.data),
                    start_nano,
                    end_nano,
                },
            );
            export_all(&self.inner, payload).await;
        }
        Ok(())
    }
}

enum Terminal {
    Response {
        duration_ms: u64,
        finish_reason: String,
        usage: Option<ResponseUsage>,
        cost_usd: Option<f64>,
        start_nano: u128,
        end_nano: u128,
    },
    Error {
        message: Option<String>,
        start_nano: u128,
        end_nano: u128,
    },
}

async fn export_all(inner: &RecorderInner, payload: Value) {
    for drain in &inner.otel_drains {
        let mut payload = payload.clone();
        merge_resource_attributes(&mut payload, drain.resource_attributes());
        if let Err(error) = drain.export(payload).await {
            tracing::warn!(target: "tokedex", "[tokedex] OTLP drain export failed - dropped: {error}");
        }
    }
}

fn payload_for_call(inner: &RecorderInner, active: &ActiveCall, terminal: Terminal) -> Value {
    let trace_key = active
        .trace_id
        .as_deref()
        .unwrap_or(active.trajectory_id.as_str());
    let (status, start_nano, end_nano, terminal_attrs) = match terminal {
        Terminal::Response {
            duration_ms,
            finish_reason,
            usage,
            cost_usd,
            start_nano,
            end_nano,
        } => {
            let mut attrs = usage.map_or_else(Vec::new, usage_attributes);
            push_int(&mut attrs, "tokedex.duration_ms", duration_ms as i64);
            push_string(&mut attrs, "tokedex.finish_reason", Some(&finish_reason));
            push_string_array(
                &mut attrs,
                "gen_ai.response.finish_reasons",
                vec![finish_reason],
            );
            if let Some(cost_usd) = cost_usd {
                push_float(&mut attrs, "tokedex.cost.usd", cost_usd);
            }
            (json!({ "code": 1 }), start_nano, end_nano, attrs)
        }
        Terminal::Error {
            message,
            start_nano,
            end_nano,
        } => {
            let mut attrs = Vec::new();
            push_string(&mut attrs, "error.message", message.as_deref());
            let status = match message {
                Some(message) => json!({ "code": 2, "message": message }),
                None => json!({ "code": 2 }),
            };
            (status, start_nano, end_nano, attrs)
        }
    };

    let mut attributes = Vec::new();
    push_string(
        &mut attributes,
        "gen_ai.operation.name",
        Some(active.endpoint.operation_name()),
    );
    push_string(
        &mut attributes,
        "gen_ai.provider.name",
        Some(&active.provider),
    );
    push_string(&mut attributes, "gen_ai.system", Some(&active.provider));
    push_string(
        &mut attributes,
        "gen_ai.request.model",
        Some(active.agent_name.as_deref().unwrap_or(&active.model)),
    );
    push_string(
        &mut attributes,
        "gen_ai.response.model",
        Some(&active.model),
    );
    push_string(
        &mut attributes,
        "tokedex.endpoint",
        Some(active.endpoint.as_str()),
    );
    push_string(&mut attributes, "tokedex.provider", Some(&active.provider));
    push_string(&mut attributes, "tokedex.model", Some(&active.model));
    push_string(
        &mut attributes,
        "tokedex.agent.name",
        active.agent_name.as_deref(),
    );
    push_string(
        &mut attributes,
        "tokedex.request.id",
        Some(&active.request_id),
    );
    push_string(
        &mut attributes,
        "tokedex.trajectory_id",
        Some(&active.trajectory_id),
    );
    push_string(
        &mut attributes,
        "tokedex.trace_id",
        active.trace_id.as_deref(),
    );
    push_string(
        &mut attributes,
        "tokedex.project.id",
        active.project_id.as_deref(),
    );
    push_string(
        &mut attributes,
        "tokedex.project.name",
        active.project_name.as_deref(),
    );
    push_string(
        &mut attributes,
        "tokedex.key.hash",
        active.key_hash.as_deref(),
    );
    push_string(
        &mut attributes,
        "tokedex.key.label",
        active.key_label.as_deref(),
    );
    push_string_array(&mut attributes, "tokedex.tags", active.tags.clone());
    push_int(
        &mut attributes,
        "tokedex.request.message_count",
        active.message_count as i64,
    );
    push_bool(
        &mut attributes,
        "tokedex.request.has_tools",
        active.has_tools,
    );
    push_bool(
        &mut attributes,
        "tokedex.request.has_images",
        active.has_images,
    );
    push_bool(
        &mut attributes,
        "tokedex.request.has_reasoning",
        active.has_reasoning,
    );
    if let Some(tool_count) = active.tool_count {
        push_int(
            &mut attributes,
            "tokedex.request.tool_count",
            tool_count as i64,
        );
    }
    attributes.extend(terminal_attrs);

    let mut resource_attributes = Vec::new();
    push_string(
        &mut resource_attributes,
        "service.name",
        Some(&inner.service_name),
    );
    push_string(
        &mut resource_attributes,
        "telemetry.sdk.name",
        Some(SCOPE_NAME),
    );
    push_string(
        &mut resource_attributes,
        "telemetry.sdk.language",
        Some("rust"),
    );
    for (key, value) in &inner.resource_attributes {
        push_attribute_value(&mut resource_attributes, key, value.clone());
    }

    json!({
        "resourceSpans": [{
            "resource": { "attributes": resource_attributes },
            "scopeSpans": [{
                "scope": { "name": SCOPE_NAME, "version": env!("CARGO_PKG_VERSION") },
                "spans": [{
                    "traceId": otel_trace_id(trace_key),
                    "spanId": otel_span_id(&active.request_id),
                    "name": format!("llm {}/{}", active.provider, active.model),
                    "kind": 3,
                    "startTimeUnixNano": start_nano.to_string(),
                    "endTimeUnixNano": end_nano.to_string(),
                    "attributes": attributes,
                    "events": [],
                    "status": status,
                }],
            }],
        }],
    })
}

// A count the provider did not report is left out rather than sent as 0, so a
// reader can tell the two apart.
fn usage_attributes(usage: ResponseUsage) -> Vec<Value> {
    let non_cached = usage
        .input_tokens
        .saturating_sub(usage.cached_input_tokens.unwrap_or(0))
        .saturating_sub(usage.cache_creation_input_tokens.unwrap_or(0));
    let mut attrs = Vec::new();
    push_count(&mut attrs, "gen_ai.usage.input_tokens", usage.input_tokens);
    push_count(
        &mut attrs,
        "gen_ai.usage.output_tokens",
        usage.output_tokens,
    );
    push_optional_int(
        &mut attrs,
        "gen_ai.usage.cache_read.input_tokens",
        usage.cached_input_tokens,
    );
    push_optional_int(
        &mut attrs,
        "gen_ai.usage.cache_creation.input_tokens",
        usage.cache_creation_input_tokens,
    );
    push_optional_int(
        &mut attrs,
        "gen_ai.usage.reasoning.output_tokens",
        usage.reasoning_output_tokens,
    );
    push_count(&mut attrs, "gen_ai.usage.total_tokens", usage.total_tokens);
    push_count(&mut attrs, "tokedex.usage.input_tokens", usage.input_tokens);
    push_count(
        &mut attrs,
        "tokedex.usage.output_tokens",
        usage.output_tokens,
    );
    push_count(
        &mut attrs,
        "tokedex.usage.non_cached_input_tokens",
        non_cached,
    );
    push_optional_int(
        &mut attrs,
        "tokedex.usage.cached_input_tokens",
        usage.cached_input_tokens,
    );
    push_optional_int(
        &mut attrs,
        "tokedex.usage.cache_creation_input_tokens",
        usage.cache_creation_input_tokens,
    );
    push_count(&mut attrs, "tokedex.usage.total_tokens", usage.total_tokens);
    push_optional_int(
        &mut attrs,
        "tokedex.usage.image_input_tokens",
        usage.image_input_tokens,
    );
    push_optional_int(
        &mut attrs,
        "tokedex.usage.audio_input_tokens",
        usage.audio_input_tokens,
    );
    attrs
}

fn cost_usd(usage: ResponseUsage, price: Option<ObservabilityPrice>) -> Option<f64> {
    let price = price?;
    let cached = usage.cached_input_tokens.unwrap_or(0);
    let cache_write = usage.cache_creation_input_tokens.unwrap_or(0);
    let regular_input = usage
        .input_tokens
        .saturating_sub(cached)
        .saturating_sub(cache_write);
    let cached_price = price.cached_input.unwrap_or(price.input);
    Some(
        (regular_input as f64 * price.input
            + cached as f64 * cached_price
            + cache_write as f64 * price.input
            + usage.output_tokens as f64 * price.output)
            / 1_000_000.0,
    )
}

fn merge_resource_attributes(payload: &mut Value, extra: Vec<(String, OtelAttributeValue)>) {
    if extra.is_empty() {
        return;
    }
    let Some(attributes) = payload
        .pointer_mut("/resourceSpans/0/resource/attributes")
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    for (key, value) in extra {
        push_attribute_value(attributes, &key, value);
    }
}

fn push_string(attrs: &mut Vec<Value>, key: &str, value: Option<&str>) {
    if let Some(value) = value.filter(|value| !value.is_empty()) {
        attrs.push(json!({ "key": key, "value": { "stringValue": value } }));
    }
}

fn push_bool(attrs: &mut Vec<Value>, key: &str, value: bool) {
    attrs.push(json!({ "key": key, "value": { "boolValue": value } }));
}

fn push_int(attrs: &mut Vec<Value>, key: &str, value: i64) {
    attrs.push(json!({ "key": key, "value": { "intValue": value.to_string() } }));
}

fn push_count(attrs: &mut Vec<Value>, key: &str, value: u64) {
    attrs.push(json!({ "key": key, "value": { "intValue": value.to_string() } }));
}

fn push_optional_int(attrs: &mut Vec<Value>, key: &str, value: Option<u64>) {
    if let Some(value) = value {
        push_count(attrs, key, value);
    }
}

fn push_float(attrs: &mut Vec<Value>, key: &str, value: f64) {
    if value.is_finite() {
        attrs.push(json!({ "key": key, "value": { "doubleValue": value } }));
    }
}

fn push_string_array(attrs: &mut Vec<Value>, key: &str, values: Vec<String>) {
    let values: Vec<Value> = normalize_tags(values)
        .into_iter()
        .map(|value| json!({ "stringValue": value }))
        .collect();
    if !values.is_empty() {
        attrs.push(json!({ "key": key, "value": { "arrayValue": { "values": values } } }));
    }
}

fn push_attribute_value(attrs: &mut Vec<Value>, key: &str, value: OtelAttributeValue) {
    match value {
        OtelAttributeValue::String(value) => push_string(attrs, key, Some(&value)),
        OtelAttributeValue::Bool(value) => push_bool(attrs, key, value),
        OtelAttributeValue::Int(value) => push_int(attrs, key, value),
        OtelAttributeValue::Float(value) => push_float(attrs, key, value),
        OtelAttributeValue::StringArray(values) => push_string_array(attrs, key, values),
    }
}

fn normalize_tags(tags: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out = Vec::new();
    for tag in tags {
        let tag = tag.trim();
        if tag.is_empty() || out.iter().any(|existing| existing == tag) {
            continue;
        }
        out.push(tag.to_string());
    }
    out
}

fn unix_nano_now() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0)
}

/// Free-text error message for OTEL span attributes / status.
///
/// **Privacy:** intentionally keeps the message (unlike Tokedex `to_wire_error`,
/// which strips it). See module-level docs for the product rationale.
fn error_message(error: &RouterErrorData) -> Option<String> {
    match error {
        RouterErrorData::FidelityError { .. } => Some("canonical mapping is unsupported".into()),
        RouterErrorData::DocumentInput { data } => {
            Some(tokedex_core::errors::document_input_public_message(data))
        }
        RouterErrorData::Provider { message, .. }
        | RouterErrorData::Network { message, .. }
        | RouterErrorData::Configuration { message, .. }
        | RouterErrorData::ToolExecution { message, .. }
        | RouterErrorData::StructuredOutput { message, .. }
        | RouterErrorData::AllRoutesFailed { message, .. } => Some(message.clone()),
    }
}

fn otel_trace_id(value: &str) -> String {
    normalized_hex(value, 32).unwrap_or_else(|| stable_hex(value, 32))
}

fn otel_span_id(value: &str) -> String {
    normalized_hex(value, 16).unwrap_or_else(|| stable_hex(value, 16))
}

fn normalized_hex(value: &str, length: usize) -> Option<String> {
    let cleaned = value.replace('-', "").to_lowercase();
    if cleaned.len() != length
        || cleaned.chars().any(|ch| !ch.is_ascii_hexdigit())
        || cleaned.chars().all(|ch| ch == '0')
    {
        return None;
    }
    Some(cleaned)
}

// FNV-1a 32-bit constants. Same values as `reducer::FNV1A_*`, but this site
// hashes UTF-8 **bytes** for stable OTEL id derivation — do not unify with the
// reducer's UTF-16 sampler (TS parity requires different input alphabets).
const FNV1A_OFFSET_BASIS: u32 = 0x811c_9dc5;
const FNV1A_PRIME: u32 = 0x0100_0193;

fn stable_hex(value: &str, length: usize) -> String {
    let mut output = String::new();
    let mut seed = FNV1A_OFFSET_BASIS;
    while output.len() < length {
        seed = fnv1a(&format!("{seed}:{value}"));
        output.push_str(&format!("{seed:08x}"));
    }
    let mut hex = output[..length].to_string();
    if hex.chars().all(|ch| ch == '0') {
        hex.replace_range(0..1, "1");
    }
    hex
}

fn fnv1a(value: &str) -> u32 {
    let mut hash = FNV1A_OFFSET_BASIS;
    for byte in value.as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(FNV1A_PRIME);
    }
    hash
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::redirect_fixture::{REDIRECT_STATUSES, RedirectFixture};
    use tokedex_core::errors::ConfigurationErrorSubkind;
    use tokedex_core::finish_reason::FinishReason;
    use tokedex_core::sinks::RequestSummary;
    use tokedex_core::types::Usage;

    #[derive(Default)]
    struct RecordingDrain {
        payloads: Arc<Mutex<Vec<Value>>>,
        resource_attributes: Vec<(String, OtelAttributeValue)>,
    }

    #[async_trait]
    impl OtelDrain for RecordingDrain {
        fn resource_attributes(&self) -> Vec<(String, OtelAttributeValue)> {
            self.resource_attributes.clone()
        }

        async fn export(&self, payload: Value) -> Result<(), BoxError> {
            self.payloads.lock().unwrap().push(payload);
            Ok(())
        }
    }

    #[test]
    fn console_otel_env_matches_conformance_vector() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../conformance/vectors/observability/console-otlp.json");
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("cannot read {}: {e}", path.display()));
        let vector: Value = serde_json::from_str(&text)
            .unwrap_or_else(|e| panic!("cannot parse {}: {e}", path.display()));
        for case in vector["cases"].as_array().expect("cases array") {
            let name = case["name"].as_str().expect("case name");
            let env: HashMap<String, String> = case["env"]
                .as_object()
                .expect("env object")
                .iter()
                .map(|(key, value)| {
                    (
                        key.clone(),
                        value.as_str().expect("env value string").to_string(),
                    )
                })
                .collect();
            let actual = console_otel_config_from_env(&env);
            let expected = &case["expected"];
            if expected.is_null() {
                assert_eq!(actual, None, "{name}");
                continue;
            }
            let actual = actual.unwrap_or_else(|| panic!("{name}: expected config"));
            assert_eq!(
                actual.name,
                expected["name"].as_str().expect("expected name"),
                "{name}"
            );
            assert_eq!(
                actual.url,
                expected["url"].as_str().expect("expected url"),
                "{name}"
            );
            let expected_headers: BTreeMap<String, String> = expected["headers"]
                .as_object()
                .expect("expected headers object")
                .iter()
                .map(|(key, value)| {
                    (
                        key.clone(),
                        value.as_str().expect("header value string").to_string(),
                    )
                })
                .collect();
            assert_eq!(actual.headers, expected_headers, "{name}");
        }
    }

    #[tokio::test]
    async fn otlp_behavior_matches_conformance_vector() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../conformance/vectors/observability/otlp-behavior.json");
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("cannot read {}: {e}", path.display()));
        let vector: Value = serde_json::from_str(&text)
            .unwrap_or_else(|e| panic!("cannot parse {}: {e}", path.display()));

        for case in vector["cases"].as_array().expect("cases array") {
            let name = case["name"].as_str().expect("case name");
            let payloads = Arc::new(Mutex::new(Vec::new()));
            let recorder = create_observability_recorder(ObservabilityRecorderOptions {
                service_name: Some(string_field(case, "serviceName")),
                otel_drains: vec![Arc::new(RecordingDrain {
                    payloads: Arc::clone(&payloads),
                    resource_attributes: Vec::new(),
                })],
                resource_attributes: Vec::new(),
            });

            let context = &case["context"];
            let sink = recorder.sink_for(ObservabilityContext {
                endpoint: endpoint_from_str(string_field(context, "endpoint").as_str()),
                agent_name: optional_string_field(context, "agentName"),
                trajectory_id: optional_string_field(context, "trajectoryId"),
                trace_id: optional_string_field(context, "traceId"),
                project_id: optional_string_field(context, "projectId"),
                project_name: optional_string_field(context, "projectName"),
                tags: string_array_field(context, "tags").unwrap_or_default(),
                key_hash: optional_string_field(context, "keyHash"),
                key_label: optional_string_field(context, "keyLabel"),
                route_prices: Vec::new(),
            });

            let request = &case["requestStart"];
            let summary = &request["requestSummary"];
            sink.on_request_start(&RequestStartEvent {
                request_id: string_field(request, "requestId"),
                provider: string_field(request, "provider"),
                model: string_field(request, "model"),
                started_at: string_field(request, "startedAt"),
                route_tags: string_array_field(request, "routeTags"),
                request_summary: RequestSummary {
                    message_count: usize_field(summary, "messageCount"),
                    has_tools: bool_field(summary, "hasTools"),
                    has_images: bool_field(summary, "hasImages"),
                    has_reasoning: bool_field(summary, "hasReasoning"),
                    tool_count: optional_usize_field(summary, "toolCount"),
                },
            })
            .await
            .unwrap();

            let response = &case["response"];
            let usage = &response["usage"];
            sink.on_response(&ResponseEvent {
                request_id: string_field(response, "requestId"),
                provider: string_field(response, "provider"),
                model: string_field(response, "model"),
                duration_ms: u64_field(response, "durationMs"),
                usage: Some(
                    Usage {
                        input_tokens: u64_field(usage, "inputTokens"),
                        output_tokens: u64_field(usage, "outputTokens"),
                        total_tokens: u64_field(usage, "totalTokens"),
                        reasoning_output_tokens: optional_u64_field(usage, "reasoningOutputTokens"),
                        cached_input_tokens: optional_u64_field(usage, "cachedInputTokens"),
                        cache_creation_input_tokens: optional_u64_field(
                            usage,
                            "cacheCreationInputTokens",
                        ),
                        image_input_tokens: optional_u64_field(usage, "imageInputTokens"),
                        audio_input_tokens: optional_u64_field(usage, "audioInputTokens"),
                    }
                    .into(),
                ),
                finish_reason: serde_json::from_value(response["finishReason"].clone())
                    .unwrap_or_else(|e| panic!("{name}: invalid finishReason: {e}")),
            })
            .await
            .unwrap();

            let payloads = payloads.lock().unwrap();
            assert_eq!(payloads.len(), 1, "{name}");
            assert_otlp_behavior(name, case, &payloads[0]);
        }
    }

    #[tokio::test]
    async fn exports_response_as_otlp_span() {
        let payloads = Arc::new(Mutex::new(Vec::new()));
        let recorder = create_observability_recorder(ObservabilityRecorderOptions {
            service_name: Some("tokedex-test".to_string()),
            otel_drains: vec![Arc::new(RecordingDrain {
                payloads: Arc::clone(&payloads),
                resource_attributes: vec![("project.name".to_string(), "rust-demo".into())],
            })],
            resource_attributes: Vec::new(),
        });
        let context = ObservabilityContext {
            endpoint: ObservabilityEndpoint::Direct,
            agent_name: Some("fast".to_string()),
            trajectory_id: Some("traj_rust".to_string()),
            trace_id: Some("0123456789abcdef0123456789abcdef".to_string()),
            project_id: Some("proj_rust".to_string()),
            project_name: Some("Rust project".to_string()),
            tags: vec!["demo".to_string()],
            key_hash: Some("key_hash".to_string()),
            key_label: Some("local key".to_string()),
            route_prices: vec![ObservabilityRoutePrice {
                provider: "openai".to_string(),
                model: "gpt-4o-mini".to_string(),
                price: ObservabilityPrice {
                    input: 0.15,
                    output: 0.60,
                    cached_input: Some(0.075),
                },
            }],
        };
        let sink = recorder.sink_for(context);
        sink.on_request_start(&RequestStartEvent {
            request_id: "req_rust".to_string(),
            provider: "openai".to_string(),
            model: "gpt-4o-mini".to_string(),
            started_at: "2026-06-01T00:00:00.000Z".to_string(),
            route_tags: Some(vec!["prod".to_string()]),
            request_summary: RequestSummary {
                message_count: 1,
                has_tools: true,
                has_images: false,
                has_reasoning: false,
                tool_count: Some(1),
            },
        })
        .await
        .unwrap();
        sink.on_response(&ResponseEvent {
            request_id: "req_rust".to_string(),
            provider: "openai".to_string(),
            model: "gpt-4o-mini".to_string(),
            duration_ms: 1_000,
            usage: Some(
                Usage {
                    input_tokens: 100,
                    output_tokens: 50,
                    total_tokens: 150,
                    reasoning_output_tokens: None,
                    cached_input_tokens: Some(20),
                    cache_creation_input_tokens: Some(10),
                    image_input_tokens: None,
                    audio_input_tokens: None,
                }
                .into(),
            ),
            finish_reason: FinishReason::Stop.as_str().into(),
        })
        .await
        .unwrap();

        let payloads = payloads.lock().unwrap();
        assert_eq!(payloads.len(), 1);
        let attrs = attr_map(&payloads[0]);
        assert_eq!(
            attrs["gen_ai.provider.name"]["stringValue"]
                .as_str()
                .unwrap(),
            "openai"
        );
        assert_eq!(
            attrs["gen_ai.usage.cache_read.input_tokens"]["intValue"]
                .as_str()
                .unwrap(),
            "20"
        );
        assert_eq!(
            attrs["gen_ai.usage.total_tokens"]["intValue"]
                .as_str()
                .unwrap(),
            "150"
        );
        assert_eq!(
            attrs["gen_ai.system"]["stringValue"].as_str().unwrap(),
            "openai"
        );
        assert!(!attrs.contains_key("openinference.span.kind"));
        assert!(!attrs.contains_key("llm.system"));
        assert!(!attrs.contains_key("llm.token_count.total"));
        assert_eq!(
            attrs["tokedex.usage.non_cached_input_tokens"]["intValue"]
                .as_str()
                .unwrap(),
            "70"
        );
        assert_eq!(
            attrs["tokedex.project.name"]["stringValue"]
                .as_str()
                .unwrap(),
            "Rust project"
        );
        assert!(attrs["tokedex.cost.usd"]["doubleValue"].as_f64().unwrap() > 0.0);
        let resource_attrs = resource_attr_map(&payloads[0]);
        assert_eq!(
            resource_attrs["telemetry.sdk.language"]["stringValue"]
                .as_str()
                .unwrap(),
            "rust"
        );
        assert_eq!(
            resource_attrs["project.name"]["stringValue"]
                .as_str()
                .unwrap(),
            "rust-demo"
        );
    }

    // A non-2xx OTLP response must surface as an error so `export_all`'s error
    // path fires — reqwest's `send()` resolves `Ok` for it on its own.
    #[tokio::test]
    async fn export_fails_on_redirect_without_forwarding_the_key_or_spans() {
        for status in REDIRECT_STATUSES {
            for cross_origin in [false, true] {
                let fixture = RedirectFixture::start(status, cross_origin).await;
                let payload = json!({ "resourceSpans": [] });
                let error = OtelHttpDrain::new(fixture.url())
                    .header("x-api-key", "synthetic-otlp-credential")
                    .export(payload.clone())
                    .await
                    .expect_err("a refused redirect is not a delivered export");
                assert!(error.to_string().contains(&format!("HTTP {status}")));
                let sent = fixture.only_request().await;
                assert_eq!(
                    sent.headers.get("x-api-key").unwrap(),
                    "synthetic-otlp-credential"
                );
                assert_eq!(sent.body_json::<Value>().unwrap(), payload);
            }
        }
    }

    // The error path must produce a span with a correct start time and non-zero
    // duration (start captured at request_start, not reused from the end time).
    #[tokio::test]
    async fn error_span_has_nonzero_duration() {
        let payloads = Arc::new(Mutex::new(Vec::new()));
        let recorder = create_observability_recorder(ObservabilityRecorderOptions {
            service_name: Some("tokedex-test".to_string()),
            otel_drains: vec![Arc::new(RecordingDrain {
                payloads: Arc::clone(&payloads),
                resource_attributes: Vec::new(),
            })],
            resource_attributes: Vec::new(),
        });
        let sink = recorder.sink_for(ObservabilityContext::direct());
        sink.on_request_start(&RequestStartEvent {
            request_id: "req_err".to_string(),
            provider: "openai".to_string(),
            model: "gpt-4o-mini".to_string(),
            started_at: "2026-06-01T00:00:00.000Z".to_string(),
            route_tags: None,
            request_summary: RequestSummary {
                message_count: 1,
                has_tools: false,
                has_images: false,
                has_reasoning: false,
                tool_count: None,
            },
        })
        .await
        .unwrap();

        // Ensure measurable wall-clock elapses between start and the error.
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;

        sink.on_error(&ErrorEvent {
            request_id: "req_err".to_string(),
            provider: "openai".to_string(),
            model: "gpt-4o-mini".to_string(),
            data: RouterErrorData::Configuration {
                subkind: ConfigurationErrorSubkind::Other,
                message: "boom".to_string(),
            },
            usage: None,
        })
        .await
        .unwrap();

        let payloads = payloads.lock().unwrap();
        assert_eq!(payloads.len(), 1);
        let span = &payloads[0]["resourceSpans"][0]["scopeSpans"][0]["spans"][0];
        let start: u128 = span["startTimeUnixNano"].as_str().unwrap().parse().unwrap();
        let end: u128 = span["endTimeUnixNano"].as_str().unwrap().parse().unwrap();
        assert!(start > 0, "error span must carry a real start time");
        assert!(
            end > start,
            "error span must have a non-zero duration (start {start} < end {end})"
        );
        assert_eq!(span["status"]["code"], 2, "error span must report status 2");
    }

    #[tokio::test]
    async fn response_metadata_keeps_usage_absence_and_native_counter_width() {
        for usage in [
            None,
            Some(ResponseUsage {
                input_tokens: 4_294_967_312,
                output_tokens: 2,
                total_tokens: 4_294_967_314,
                cached_input_tokens: Some(4_294_967_300),
                reasoning_output_tokens: None,
                cache_creation_input_tokens: None,
                image_input_tokens: None,
                audio_input_tokens: None,
            }),
        ] {
            let payloads = Arc::new(Mutex::new(Vec::new()));
            let recorder = create_observability_recorder(ObservabilityRecorderOptions {
                otel_drains: vec![Arc::new(RecordingDrain {
                    payloads: Arc::clone(&payloads),
                    resource_attributes: Vec::new(),
                })],
                ..ObservabilityRecorderOptions::default()
            });
            let mut context = ObservabilityContext::direct();
            context.route_prices.push(ObservabilityRoutePrice {
                provider: "fixture-provider".into(),
                model: "fixture-model".into(),
                price: ObservabilityPrice {
                    input: 1.0,
                    output: 2.0,
                    cached_input: Some(0.5),
                },
            });
            let sink = recorder.sink_for(context);
            sink.on_request_start(&RequestStartEvent {
                request_id: "metadata-request".into(),
                provider: "fixture-provider".into(),
                model: "fixture-model".into(),
                started_at: "2026-01-01T00:00:00.000Z".into(),
                route_tags: None,
                request_summary: RequestSummary {
                    message_count: 1,
                    has_tools: false,
                    has_images: false,
                    has_reasoning: false,
                    tool_count: None,
                },
            })
            .await
            .unwrap();
            sink.on_response(&ResponseEvent {
                request_id: "metadata-request".into(),
                provider: "fixture-provider".into(),
                model: "fixture-model".into(),
                duration_ms: 10,
                usage,
                finish_reason: "vendor.finished".into(),
            })
            .await
            .unwrap();

            let payloads = payloads.lock().unwrap();
            assert_eq!(payloads.len(), 1);
            let attributes = attr_map(&payloads[0]);
            assert_eq!(
                attributes["gen_ai.response.finish_reasons"],
                json!({"arrayValue": {"values": [{"stringValue": "vendor.finished"}]}})
            );
            if usage.is_some() {
                assert_eq!(
                    attributes["gen_ai.usage.input_tokens"],
                    json!({"intValue": "4294967312"})
                );
                assert_eq!(
                    attributes["gen_ai.usage.cache_read.input_tokens"],
                    json!({"intValue": "4294967300"})
                );
                assert!(attributes.contains_key("tokedex.cost.usd"));
            } else {
                assert!(!attributes.keys().any(|key| key.contains(".usage.")));
                assert!(!attributes.contains_key("tokedex.cost.usd"));
            }
        }
    }

    fn attr_map(payload: &Value) -> HashMap<String, Value> {
        payload["resourceSpans"][0]["scopeSpans"][0]["spans"][0]["attributes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|attr| {
                (
                    attr["key"].as_str().unwrap().to_string(),
                    attr["value"].clone(),
                )
            })
            .collect()
    }

    fn resource_attr_map(payload: &Value) -> HashMap<String, Value> {
        payload["resourceSpans"][0]["resource"]["attributes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|attr| {
                (
                    attr["key"].as_str().unwrap().to_string(),
                    attr["value"].clone(),
                )
            })
            .collect()
    }

    fn assert_otlp_behavior(name: &str, case: &Value, payload: &Value) {
        let payload_text = payload.to_string();
        for substring in case["forbiddenPayloadSubstrings"]
            .as_array()
            .expect("forbiddenPayloadSubstrings array")
        {
            let substring = substring
                .as_str()
                .expect("forbiddenPayloadSubstrings item string");
            assert!(
                !payload_text.contains(substring),
                "{name}: forbidden payload substring {substring}"
            );
        }

        let span = &payload["resourceSpans"][0]["scopeSpans"][0]["spans"][0];
        let expected = &case["expected"];
        assert_eq!(
            span["name"].as_str().expect("span name"),
            expected["spanName"].as_str().expect("expected spanName"),
            "{name}"
        );
        assert_eq!(
            span["status"]["code"].as_u64().expect("span status code"),
            expected["statusCode"]
                .as_u64()
                .expect("expected statusCode"),
            "{name}"
        );

        let attrs = attr_map(payload);
        for (key, expected_value) in expected["attributes"]
            .as_object()
            .expect("expected attributes object")
        {
            assert_eq!(
                attrs.get(key),
                Some(expected_value),
                "{name}: span attribute {key}"
            );
        }
        for key in expected["absentAttributes"]
            .as_array()
            .expect("expected absentAttributes array")
        {
            let key = key.as_str().expect("absent attribute key string");
            assert!(
                !attrs.contains_key(key),
                "{name}: span attribute {key} must be absent"
            );
        }

        let resource_attrs = resource_attr_map(payload);
        for (key, expected_value) in expected["resourceAttributes"]
            .as_object()
            .expect("expected resourceAttributes object")
        {
            assert_eq!(
                resource_attrs.get(key),
                Some(expected_value),
                "{name}: resource attribute {key}"
            );
        }
    }

    fn endpoint_from_str(value: &str) -> ObservabilityEndpoint {
        match value {
            "chat_completions" => ObservabilityEndpoint::ChatCompletions,
            "responses" => ObservabilityEndpoint::Responses,
            "messages" => ObservabilityEndpoint::Messages,
            "direct" => ObservabilityEndpoint::Direct,
            other => panic!("unknown endpoint {other}"),
        }
    }

    fn string_field(value: &Value, key: &str) -> String {
        value[key]
            .as_str()
            .unwrap_or_else(|| panic!("missing string field {key}"))
            .to_string()
    }

    fn optional_string_field(value: &Value, key: &str) -> Option<String> {
        value
            .get(key)
            .and_then(Value::as_str)
            .map(ToString::to_string)
    }

    fn string_array_field(value: &Value, key: &str) -> Option<Vec<String>> {
        value.get(key).and_then(Value::as_array).map(|items| {
            items
                .iter()
                .map(|item| {
                    item.as_str()
                        .unwrap_or_else(|| panic!("{key} item must be string"))
                        .to_string()
                })
                .collect()
        })
    }

    fn bool_field(value: &Value, key: &str) -> bool {
        value[key]
            .as_bool()
            .unwrap_or_else(|| panic!("missing bool field {key}"))
    }

    fn u64_field(value: &Value, key: &str) -> u64 {
        value[key]
            .as_u64()
            .unwrap_or_else(|| panic!("missing u64 field {key}"))
    }

    fn usize_field(value: &Value, key: &str) -> usize {
        u64_field(value, key)
            .try_into()
            .unwrap_or_else(|_| panic!("field {key} must fit in usize"))
    }

    fn optional_u64_field(value: &Value, key: &str) -> Option<u64> {
        value.get(key).and_then(Value::as_u64)
    }

    fn optional_usize_field(value: &Value, key: &str) -> Option<usize> {
        value.get(key).and_then(Value::as_u64).map(|number| {
            number
                .try_into()
                .unwrap_or_else(|_| panic!("field {key} must fit in usize"))
        })
    }
}
