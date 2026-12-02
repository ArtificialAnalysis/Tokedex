//! `tokedex_telemetry()` — offline demo (no API key or network).
//!
//! `tokedex-telemetry` batches privacy-bounded lifecycle events and POSTs them
//! to the collector at `endpoint`. There is no default receiver, so the endpoint
//! is required; point it at a collector you run that accepts the published
//! schema. Here we inject a custom `TelemetryTransport` logger instead of the
//! network, so the demo prints exactly the batch that WOULD be sent — no
//! receiver involved.

use std::sync::Arc;

use async_trait::async_trait;
use tokedex_core::capabilities::CapabilitySet;
use tokedex_core::chat::{ChatCallOptions, chat};
use tokedex_core::errors::{BoxError, RouterError};
use tokedex_core::provider::{Provider, RequestContext};
use tokedex_core::router::{Route, RouterConfig, create_router};
use tokedex_core::types::{ChatRequest, ChatResponse, FinishReason, Usage};
use tokedex_telemetry::{
    TelemetryTransport, TokedexTelemetryOptions, flush_telemetry, tokedex_telemetry,
};

/// The TS demo injects a custom `fetch`; the Rust seam is a custom `TelemetryTransport`.
struct LoggingTransport;

#[async_trait]
impl TelemetryTransport for LoggingTransport {
    async fn send(
        &self,
        endpoint: &str,
        collector_token: Option<&str>,
        body: String,
    ) -> Result<(), BoxError> {
        println!("POST {endpoint}");
        if let Some(token) = collector_token {
            println!("Authorization: Bearer {token}");
        }
        println!("batch that would be sent:\n{body}");
        Ok(())
    }
}

/// Stub provider so the demo runs offline (no network, no API key).
struct DemoProvider {
    caps: CapabilitySet,
}

#[async_trait]
impl Provider for DemoProvider {
    fn name(&self) -> &str {
        "demo"
    }

    fn capabilities(&self) -> &CapabilitySet {
        &self.caps
    }

    async fn chat(
        &self,
        req: ChatRequest,
        _ctx: RequestContext,
    ) -> Result<ChatResponse, RouterError> {
        Ok(ChatResponse {
            refusal: None,
            fidelity: None,
            id: "demo_1".into(),
            provider: "demo".into(),
            model: req.model,
            text: "hello from the stub provider".into(),
            assistant: None,
            reasoning: None,
            reasoning_signature: None,
            tool_calls: vec![],
            finish_reason: FinishReason::Stop,
            usage: Usage {
                input_tokens: 8,
                output_tokens: 4,
                total_tokens: 12,
                reasoning_output_tokens: None,
                cached_input_tokens: None,
                cache_creation_input_tokens: None,
                image_input_tokens: None,
                audio_input_tokens: None,
            },
            raw: None,
            provider_metadata: None,
            logprobs: None,
        })
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // The placeholder never resolves; the transport is intercepted anyway.
    let endpoint = std::env::var("TOKEDEX_TELEMETRY_ENDPOINT")
        .unwrap_or_else(|_| "https://collector.invalid/v1/events".into());
    let telemetry = tokedex_telemetry(
        TokedexTelemetryOptions::new()
            // Optional; sent as a Bearer token to `endpoint` only. Not an Artificial Analysis key.
            .collector_token("your-collector-token")
            .endpoint(endpoint)
            .transport(Arc::new(LoggingTransport)),
    )?;

    let demo = Arc::new(DemoProvider {
        caps: CapabilitySet::new(),
    });
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider: demo,
            model: "demo-model".into(),
            tags: Some(vec!["prod".into()]),
        }],
        sinks: vec![telemetry.sink()],
        ..Default::default()
    })?;

    chat(&router, "Say hi.", ChatCallOptions::default()).await?;
    // Ship the buffered batch (here: to the logger).
    flush_telemetry(&telemetry).await;
    Ok(())
}
