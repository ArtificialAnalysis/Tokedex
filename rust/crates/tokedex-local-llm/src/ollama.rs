//! `ollama()` preset — port of `providers/local-llm/src/ollama.ts`.
//!
//! A thin convenience wrapper over [`tokedex_openai_compatible::openai_compatible()`]
//! wiring Ollama's local defaults. Uses Ollama's OpenAI-compatible Chat
//! Completions endpoint (`<base_url>/v1/chat/completions`); the native Ollama
//! API (`/api/chat`) is intentionally out of scope for v0.1.

use serde_json::{Map, Value};
use tokedex_core::capabilities::ProviderCapability;
use tokedex_core::errors::RouterError;
use tokedex_openai_compatible::{
    ApiKey, OpenAiCompatibleOptions, OpenAiCompatibleProvider, openai_compatible,
};

/// Ollama's standard local address.
pub const OLLAMA_DEFAULT_BASE_URL: &str = "http://localhost:11434";

/// Options for [`ollama`]. All optional; `Default` gives the standard local
/// server with no auth and streaming-only capabilities.
#[derive(Default)]
pub struct OllamaOptions {
    pub transport: Option<std::sync::Arc<dyn tokedex_core::transport::HttpTransport>>,
    /// Base URL of the Ollama server. Defaults to [`OLLAMA_DEFAULT_BASE_URL`].
    pub base_url: Option<String>,
    /// Optional API key (Ollama doesn't require auth; for users behind a proxy).
    pub api_key: Option<ApiKey>,
    /// Extra declarative capabilities (model-dependent — recent Ollama builds
    /// support tools for tool-capable models; declare what yours supports).
    pub capabilities: Option<Vec<ProviderCapability>>,
    /// Layer-1 default body args.
    pub default_args: Option<Map<String, Value>>,
    /// Extra HTTP headers.
    pub headers: Option<Vec<(String, String)>>,
    /// Attach the verbatim provider body as `ChatResponse.raw`.
    pub keep_raw: bool,
}

/// Build a provider client for an Ollama local server (OpenAI-compatible mode).
///
/// # Errors
/// Propagates [`openai_compatible()`]'s configuration errors (e.g. an empty
/// static `api_key`).
pub fn ollama(opts: OllamaOptions) -> Result<OpenAiCompatibleProvider, RouterError> {
    let mut compatible = OpenAiCompatibleOptions::new(
        opts.base_url
            .unwrap_or_else(|| OLLAMA_DEFAULT_BASE_URL.to_owned()),
    );
    compatible.name = Some("ollama".to_owned());
    compatible.api_key = opts.api_key;
    compatible.transport = opts.transport;
    compatible.capabilities = opts.capabilities;
    compatible.default_args = opts.default_args;
    compatible.headers = opts.headers;
    compatible.keep_raw = opts.keep_raw;
    openai_compatible(compatible)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokedex_core::provider::Provider;

    #[test]
    fn defaults_to_ollama_name_and_local_address() {
        let provider = ollama(OllamaOptions::default()).unwrap();
        assert_eq!(provider.name(), "ollama");
        let debug = (provider.canonical_client().unwrap().url)("", false);
        assert!(
            debug.contains("localhost:11434/v1/chat/completions"),
            "{debug}"
        );
        assert!(
            provider
                .capabilities()
                .contains(&ProviderCapability::Streaming)
        );
    }

    #[test]
    fn forwards_base_url_and_capabilities() {
        let provider = ollama(OllamaOptions {
            base_url: Some("http://10.0.0.5:11434".to_owned()),
            capabilities: Some(vec![ProviderCapability::ToolCalling]),
            ..Default::default()
        })
        .unwrap();
        assert!((provider.canonical_client().unwrap().url)("", false).contains("10.0.0.5:11434"));
        assert!(
            provider
                .capabilities()
                .contains(&ProviderCapability::ToolCalling)
        );
    }
}
