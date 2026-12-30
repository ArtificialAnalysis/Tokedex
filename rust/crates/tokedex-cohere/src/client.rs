//! Cohere's v2 Chat client: `POST <base_url>/v2/chat` with a bearer.
use crate::codec;
use async_trait::async_trait;
use std::sync::Arc;
use tokedex_core::canonical_execution::CanonicalClient;
pub use tokedex_core::provider_http::ApiKey;
use tokedex_core::{
    capabilities::{CapabilitySet, ProviderCapability},
    errors::{ConfigurationErrorSubkind, RouterError},
    provider::{ChatStream, Provider, RequestContext},
    provider_http::validate_headers,
    types::{ChatRequest, ChatResponse},
};

pub const DEFAULT_BASE_URL: &str = "https://api.cohere.com";
const PROVIDER_NAME: &str = "cohere";
const RESERVED_HEADERS: &[&str] = &["authorization", "content-type"];

#[derive(Clone, Default)]
pub struct CohereOptions {
    /// Explicit credentials take precedence over `COHERE_API_KEY`.
    pub api_key: Option<ApiKey>,
    pub authorize: Option<tokedex_core::transport::RequestAuthorizer>,
    /// Defaults to `https://api.cohere.com`; the client calls `<base_url>/v2/chat`.
    pub base_url: Option<String>,
    /// Extra HTTP headers sent on every request.
    pub headers: Option<Vec<(String, String)>>,
    pub transport: Option<Arc<dyn tokedex_core::transport::HttpTransport>>,
    /// Attach the verbatim provider body as `ChatResponse.raw`.
    pub keep_raw: bool,
    /// The input kinds a model the catalogue does not review accepts. Absent, a request carrying
    /// image input to an unreviewed model is refused before dispatch.
    pub input_modalities: Option<Vec<tokedex_core::types::InputModality>>,
}

fn config(message: String) -> RouterError {
    RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::InvalidConfig,
        message,
        source: None,
    }
}

pub fn cohere(opts: CohereOptions) -> Result<CohereProvider, RouterError> {
    let base = opts
        .base_url
        .as_deref()
        .unwrap_or(DEFAULT_BASE_URL)
        .trim_end_matches('/')
        .to_owned();
    // The ambient COHERE_API_KEY goes to Cohere's own origin only.
    if opts.api_key.is_none() && opts.authorize.is_none() && base != DEFAULT_BASE_URL {
        return Err(config(format!(
            "{PROVIDER_NAME}(): a base_url other than {DEFAULT_BASE_URL} needs an explicit api_key or authorize; COHERE_API_KEY is sent to {DEFAULT_BASE_URL} only"
        )));
    }
    if opts.authorize.is_none()
        && matches!(&opts.api_key, Some(ApiKey::Static(key)) if key.trim().is_empty())
    {
        return Err(config(format!("{PROVIDER_NAME}(): apiKey is required")));
    }
    let mut headers = std::collections::BTreeMap::<String, String>::new();
    if let Some(pairs) = &opts.headers {
        validate_headers(PROVIDER_NAME, pairs)?;
        for (name, value) in pairs {
            let name = name.to_ascii_lowercase();
            if !RESERVED_HEADERS.contains(&name.as_str()) {
                headers.insert(name, value.trim_matches([' ', '\t']).to_owned());
            }
        }
    }
    let api_key = opts.api_key.clone().unwrap_or_else(|| {
        ApiKey::resolver(|| async { std::env::var("COHERE_API_KEY").unwrap_or_default() })
    });
    let url_base = base.clone();
    let mut canonical = CanonicalClient {
        provider: PROVIDER_NAME.into(),
        prepare_body: None,
        trusted_base_url: base,
        request_authorizer: None,
        api_key: Some(api_key),
        missing_key_message: Some(format!(
            "{PROVIDER_NAME}(): no api_key and COHERE_API_KEY is not set"
        )),
        auth_header: Some("authorization".into()),
        bearer: true,
        headers,
        request_headers: None,
        classify_http_error: codec::http_error,
        transport: opts
            .transport
            .clone()
            .unwrap_or_else(CanonicalClient::default_transport),
        url: Arc::new(move |_, _| format!("{url_base}/v2/chat")),
        encode: Arc::new(codec::prepare),
        decode: Arc::new(codec::decode_response),
        decoder: Arc::new(|model| Box::new(codec::CohereStream::new(model))),
        decode_invocation: None,
        model_decoder: None,
        profile: Arc::new(|_| Ok(codec::profile())),
        analyze: Some(Arc::new(|request| {
            let policy = serde_json::from_value(request["fidelity"].clone()).unwrap_or_default();
            codec::analyze_report(request, policy)
        })),
        with_defaults: None,
        chat_projection: None,
        project_public: None,
        count_tokens: None,
        document_fetch: None,
        capture_raw: None,
        capture_raw_event: None,
        capture_secrets: Default::default(),
        // Cohere has no stream_options and always ends a stream with its usage.
        stream_usage_option: false,
        redact_decoded: Some(codec::redact_decoded),
    };
    tokedex_codecs::input_admission::bind(
        &mut canonical,
        PROVIDER_NAME,
        codec::COHERE,
        opts.input_modalities.as_deref(),
        true,
    )?;
    canonical.bind_transport_policy(opts.authorize.clone(), None, None, false);
    Ok(CohereProvider {
        inner: Arc::new(Inner {
            canonical,
            capabilities: [
                ProviderCapability::Streaming,
                ProviderCapability::ToolCalling,
                ProviderCapability::StructuredOutput,
                ProviderCapability::Reasoning,
                ProviderCapability::Vision,
            ]
            .into_iter()
            .collect(),
            keep_raw: opts.keep_raw,
        }),
    })
}

#[derive(Clone)]
pub struct CohereProvider {
    inner: Arc<Inner>,
}
struct Inner {
    canonical: CanonicalClient,
    capabilities: CapabilitySet,
    keep_raw: bool,
}
impl std::fmt::Debug for CohereProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CohereProvider").finish_non_exhaustive()
    }
}
#[async_trait]
impl Provider for CohereProvider {
    fn canonical_client(&self) -> Option<&CanonicalClient> {
        Some(&self.inner.canonical)
    }
    fn name(&self) -> &str {
        PROVIDER_NAME
    }
    fn capabilities(&self) -> &CapabilitySet {
        &self.inner.capabilities
    }
    fn implements_method_capability(&self, cap: ProviderCapability) -> bool {
        matches!(cap, ProviderCapability::Streaming)
    }
    async fn chat(
        &self,
        request: ChatRequest,
        context: RequestContext,
    ) -> Result<ChatResponse, RouterError> {
        tokedex_codecs::canonical_chat::chat(
            &self.inner.canonical,
            request,
            context,
            self.inner.keep_raw,
            None,
        )
        .await
    }
    fn stream(&self, request: ChatRequest, context: RequestContext) -> ChatStream {
        tokedex_codecs::canonical_chat::stream(self.inner.canonical.clone(), request, context, None)
    }
}
