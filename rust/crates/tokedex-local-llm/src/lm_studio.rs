//! `lm_studio()` preset — port of `providers/local-llm/src/lm-studio.ts`.
//!
//! A thin convenience wrapper over [`tokedex_openai_compatible::openai_compatible()`]
//! wiring LM Studio's local defaults. LM Studio exposes an OpenAI-compatible
//! Chat Completions endpoint at `<base_url>/v1/chat/completions`.

use serde_json::{Map, Value};
use tokedex_core::capabilities::ProviderCapability;
use tokedex_core::errors::RouterError;
use tokedex_openai_compatible::{
    ApiKey, OpenAiCompatibleOptions, OpenAiCompatibleProvider, openai_compatible,
};

/// LM Studio's standard local address.
pub const LM_STUDIO_DEFAULT_BASE_URL: &str = "http://127.0.0.1:1234";

/// Options for [`lm_studio`]. All optional; `Default` gives the standard local
/// server with no auth and streaming-only capabilities.
#[derive(Default)]
pub struct LmStudioOptions {
    pub transport: Option<std::sync::Arc<dyn tokedex_core::transport::HttpTransport>>,
    /// Base URL of the LM Studio server. Defaults to [`LM_STUDIO_DEFAULT_BASE_URL`].
    pub base_url: Option<String>,
    /// Optional API key (LM Studio doesn't require auth; for users behind a proxy).
    pub api_key: Option<ApiKey>,
    /// Extra declarative capabilities (model-dependent — declare what the loaded
    /// model actually supports).
    pub capabilities: Option<Vec<ProviderCapability>>,
    /// Layer-1 default body args.
    pub default_args: Option<Map<String, Value>>,
    /// Extra HTTP headers.
    pub headers: Option<Vec<(String, String)>>,
    /// Attach the verbatim provider body as `ChatResponse.raw`.
    pub keep_raw: bool,
}

/// Build a provider client for an LM Studio local server.
///
/// # Errors
/// Propagates [`openai_compatible()`]'s configuration errors (e.g. an empty
/// static `api_key`).
pub fn lm_studio(opts: LmStudioOptions) -> Result<OpenAiCompatibleProvider, RouterError> {
    let mut compatible = OpenAiCompatibleOptions::new(
        opts.base_url
            .unwrap_or_else(|| LM_STUDIO_DEFAULT_BASE_URL.to_owned()),
    );
    compatible.name = Some("lm-studio".to_owned());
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
    fn forwards_base_url_and_capabilities() {
        let provider = lm_studio(LmStudioOptions {
            base_url: Some("http://192.168.1.10:8080".to_owned()),
            capabilities: Some(vec![ProviderCapability::ToolCalling]),
            ..Default::default()
        })
        .unwrap();
        assert!(
            (provider.canonical_client().unwrap().url)("", false).contains("192.168.1.10:8080")
        );
        assert!(
            provider
                .capabilities()
                .contains(&ProviderCapability::ToolCalling)
        );
    }

    #[test]
    fn empty_api_key_propagates_config_error() {
        let err = lm_studio(LmStudioOptions {
            api_key: Some(ApiKey::Static(String::new())),
            ..Default::default()
        })
        .unwrap_err();
        assert!(matches!(
            err,
            RouterError::Configuration {
                subkind: tokedex_core::errors::ConfigurationErrorSubkind::InvalidConfig,
                ..
            }
        ));
    }
}
