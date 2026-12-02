//! `xai()` — the fixed-endpoint xAI preset. Port of
//! `providers/openai-compatible/src/xai.ts`.
//!
//! xAI speaks the OpenAI Chat Completions wire shape at a **fixed** endpoint
//! (`https://api.x.ai/v1/chat/completions`). Unlike
//! [`openai_compatible()`](fn@crate::openai_compatible), the base URL is NOT
//! configurable — [`XaiOptions`] is [`OpenAiCompatibleOptions`] minus the
//! `base_url` / `name` / `path_prefix` knobs (spec `sdk-facade.md` §7/§9.4). The
//! SDK's namespaced-`chat` `xai` arm rejects a caller-supplied `baseUrl` at the
//! facade boundary (error E16) *before* reaching this preset, so the fixed
//! endpoint can never be silently overridden.

use serde_json::{Map, Value};
use tokedex_core::capabilities::ProviderCapability;
use tokedex_core::errors::{ConfigurationErrorSubkind, RouterError};

use crate::openai_compatible::{
    ApiKey, OpenAiCompatibleOptions, OpenAiCompatibleProvider, build_provider_for_dialect,
};

/// The fixed xAI base URL. The `/v1` path prefix is added by the preset, giving
/// `https://api.x.ai/v1/chat/completions`.
pub const XAI_BASE_URL: &str = "https://api.x.ai";

/// Options for [`xai`]. Mirrors [`OpenAiCompatibleOptions`] with the endpoint
/// knobs (`base_url` / `name` / `path_prefix`) removed — the endpoint is fixed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum XaiApi {
    #[default]
    ChatCompletions,
    Responses,
}

#[derive(Default)]
pub struct XaiOptions {
    pub authorize: Option<tokedex_core::transport::RequestAuthorizer>,
    pub input_modalities: Option<Vec<tokedex_core::types::InputModality>>,
    pub fetch_document: Option<tokedex_core::documents::DocumentFetchOptions>,
    pub transport: Option<std::sync::Arc<dyn tokedex_core::transport::HttpTransport>>,
    pub api: XaiApi,
    /// xAI API key (static or per-request resolver). When omitted, the
    /// `XAI_API_KEY` environment variable is used if set (mirrors the TS
    /// preset's `requireXaiApiKey`); if neither is present, [`xai`] fails with a
    /// required-key configuration error **before** any network I/O.
    pub api_key: Option<ApiKey>,
    /// Extra declarative capabilities to advertise (model-dependent — declare
    /// what the model you route to actually supports). `streaming` is always
    /// declared by the underlying compatible client.
    pub capabilities: Option<Vec<ProviderCapability>>,
    /// Layer-1 default body args, overlaid via `providerOptions.openai`.
    pub default_args: Option<Map<String, Value>>,
    /// Extra HTTP headers sent on every request.
    pub headers: Option<Vec<(String, String)>>,
    /// Attach the verbatim provider body as `ChatResponse.raw`.
    pub keep_raw: bool,
    /// Namespace for extra fields captured from the upstream response.
    pub metadata_namespace: Option<String>,
}

/// The required-key message surfaced (lazily, at first request) when no explicit
/// key was given and `XAI_API_KEY` is unset/empty.
const XAI_REQUIRED_KEY_MESSAGE: &str = "xai(): apiKey is required; pass apiKey or set XAI_API_KEY";

/// Build an xAI provider for its OpenAI-compatible Chat Completions API at the
/// fixed `https://api.x.ai/v1` endpoint.
///
/// It speaks xAI's reviewed Chat conventions: a prompt-cache hint
/// (`prompt_cache_key` / `prompt_cache_retention`) is dropped rather than
/// refused, and OpenAI's other request options are refused.
///
/// **Credential resolution is LAZY** (spec §4.5, RULING R2): with no explicit
/// `api_key`, construction **succeeds** and installs a resolver that reads
/// `XAI_API_KEY` **at first request** (so late env injection and key rotation are
/// observed). A missing key then surfaces a required-key `ConfigurationError`
/// *before* any network I/O, with the message above. An **explicitly-supplied**
/// empty static key still errors **eagerly** at construction.
///
/// # Errors
/// [`RouterError::Configuration`] (`InvalidConfig`) for an explicit empty static
/// `api_key`; also propagates [`openai_compatible`](crate::openai_compatible::openai_compatible)'s configuration errors (a
/// malformed extra header). A missing omitted key is deferred to first request.
pub fn xai(opts: XaiOptions) -> Result<OpenAiCompatibleProvider, RouterError> {
    if opts.api == XaiApi::Responses
        && (opts.default_args.is_some()
            || opts.capabilities.is_some()
            || opts.metadata_namespace.is_some())
    {
        return Err(RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: "xai Responses does not accept Chat-only options".into(),
            source: None,
        });
    }
    let dialect = if opts.api == XaiApi::Responses {
        "openai.responses"
    } else {
        "openai.chat-completions"
    };
    let api_key = if opts.authorize.is_some() {
        opts.api_key
            .unwrap_or_else(|| ApiKey::Static(String::new()))
    } else {
        resolve_xai_api_key(opts.api_key)?
    };

    let mut compatible = OpenAiCompatibleOptions::new(XAI_BASE_URL);
    compatible.reviewed_host = Some("xai".into());
    compatible.authorize = opts.authorize;
    compatible.transport = opts.transport;
    compatible.fetch_document = opts.fetch_document;
    compatible.name = Some("xai".to_owned());
    compatible.path_prefix = Some("/v1".to_owned());
    compatible.api_key = Some(api_key);
    compatible.input_modalities = opts.input_modalities;
    compatible.missing_auth_message = Some(XAI_REQUIRED_KEY_MESSAGE.to_owned());
    compatible.capabilities = opts.capabilities;
    compatible.default_args = opts.default_args;
    compatible.headers = opts.headers;
    compatible.keep_raw = opts.keep_raw;
    compatible.metadata_namespace = opts.metadata_namespace;
    build_provider_for_dialect(compatible, "xai".into(), dialect)
}

/// Resolve the xAI key: an explicit key wins (a resolver passes through; an empty
/// static key is an **eager** error). When omitted, install a **lazy** resolver
/// that reads `XAI_API_KEY` per request (empty when unset — the compatible
/// client then surfaces the required-key message via `missing_auth_message`).
fn resolve_xai_api_key(explicit: Option<ApiKey>) -> Result<ApiKey, RouterError> {
    match explicit {
        Some(ApiKey::Static(s)) if s.trim().is_empty() => Err(RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: "xai(): apiKey is required".to_owned(),
            source: None,
        }),
        Some(key) => Ok(key),
        None => Ok(ApiKey::resolver(|| async {
            std::env::var("XAI_API_KEY")
                .ok()
                .filter(|v| !v.is_empty())
                .unwrap_or_default()
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokedex_core::provider::Provider;

    #[test]
    fn pins_the_fixed_xai_endpoint_and_name() {
        let provider = xai(XaiOptions {
            api_key: Some("xai-key".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(provider.name(), "xai");
        let debug = (provider.canonical_client().unwrap().url)("", false);
        assert!(
            debug.contains("https://api.x.ai/v1/chat/completions"),
            "{debug}"
        );
        assert!(
            provider
                .capabilities()
                .contains(&ProviderCapability::Streaming)
        );
    }

    #[test]
    fn explicit_empty_static_api_key_errors_eagerly() {
        // An EXPLICIT empty static key is still an eager construction error.
        let err = xai(XaiOptions {
            api_key: Some(ApiKey::Static(String::new())),
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(err.to_string(), "xai(): apiKey is required");
    }

    // ── finding #3 (RULING R2): omitted key is LAZY, not construction-time ────

    // Env-mutating assertions are consolidated into one test to avoid races (only
    // this test touches XAI_API_KEY).
    #[tokio::test]
    async fn omitted_key_resolves_lazily_at_request_time() {
        use tokedex_core::provider::RequestContext;
        use tokedex_core::types::{ChatRequest, Message, MessageContent};

        // SAFETY: this is the only test that reads/writes XAI_API_KEY.
        unsafe { std::env::remove_var("XAI_API_KEY") };

        // Construction succeeds keyless; the missing key surfaces at REQUEST time,
        // before any network I/O (resolve precedes the HTTP call), with the xai
        // message.
        let provider = xai(XaiOptions::default()).expect("keyless construction");
        let req = ChatRequest::builder()
            .model("grok-4.5")
            .messages(vec![Message::User {
                content: MessageContent::Text("hi".into()),
            }])
            .build();
        let err = provider.chat(req, RequestContext::new()).await.unwrap_err();
        assert_eq!(
            err.to_string(),
            "xai(): apiKey is required; pass apiKey or set XAI_API_KEY"
        );

        // Late env injection + rotation: the resolver re-reads XAI_API_KEY per call.
        let key = resolve_xai_api_key(None).unwrap();
        unsafe { std::env::set_var("XAI_API_KEY", "late-key") };
        assert_eq!(key.resolve().await, "late-key");
        unsafe { std::env::set_var("XAI_API_KEY", "rotated") };
        assert_eq!(key.resolve().await, "rotated");
        unsafe { std::env::remove_var("XAI_API_KEY") };
        assert_eq!(key.resolve().await, "");
    }
}
