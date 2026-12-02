//! Native provider composition over shared canonical execution and HTTP transport.
use async_trait::async_trait;
use serde_json::{Map, Value};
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
const DEFAULT_NAME: &str = "openai-compatible";
const DEFAULT_PATH_PREFIX: &str = "/v1";
#[derive(Debug, Clone)]
pub struct OpenAiCompatibleOptions {
    pub authorize: Option<tokedex_core::transport::RequestAuthorizer>,
    pub native_transport: Option<tokedex_core::transport::NativeTransport>,
    pub model_path_segments: Option<Vec<String>>,
    /// Installed host authority and wire conventions; the origin and path must match.
    pub reviewed_host: Option<String>,
    /// Enables native PDF parts without a vision declaration.
    pub document_input: bool,
    pub input_modalities: Option<Vec<tokedex_core::types::InputModality>>,
    pub fetch_document: Option<tokedex_core::documents::DocumentFetchOptions>,
    /// HTTP implementation shared by canonical and projected Chat execution.
    pub transport: Option<Arc<dyn tokedex_core::transport::HttpTransport>>,
    /// Base URL of the OpenAI-compatible host, sans trailing slash. Required.
    pub base_url: String,
    /// Provider name surfaced on `ChatResponse.provider`, errors, and lifecycle
    /// events. Defaults to `"openai-compatible"`.
    pub name: Option<String>,
    /// Optional API key (static or per-request resolver). When omitted, no
    /// `Authorization` header is sent (most local hosts ignore auth).
    pub api_key: Option<ApiKey>,
    /// Path prefix appended before `/chat/completions`. Defaults to `"/v1"`.
    pub path_prefix: Option<String>,
    /// Extra **declarative** capabilities to advertise (`streaming` is always
    /// declared). Local-LLM capabilities beyond streaming are model-dependent —
    /// declare what the model you're routing to actually supports. Declaring a
    /// method-bearing capability without its method is rejected by
    /// `create_router`'s backstop.
    pub capabilities: Option<Vec<ProviderCapability>>,
    /// Default body args, laid beneath the caller's `openai` and own-namespace
    /// options; like them, a default replaces a field the encoder writes.
    pub default_args: Option<Map<String, Value>>,
    /// Extra HTTP headers sent on every request.
    pub headers: Option<Vec<(String, String)>>,
    /// Attach the verbatim provider body as `ChatResponse.raw`.
    pub keep_raw: bool,
    /// Outbound metadata-lane namespace. When set, the superset extras off the
    /// verbatim response body (such as `provider` and `cost`) are captured under
    /// this key on `ChatResponse.provider_metadata`. Route-blind (mechanism A):
    /// the gateway computes the effective identity and hands it in.
    pub metadata_namespace: Option<String>,
    /// Overrides the required-key error message emitted when an installed
    /// resolver yields an empty string. Used by presets (e.g. `xai`) whose
    /// omitted-key env fallback must surface a preset-specific required-key
    /// message at first request. `None` → the generic "resolver returned an empty
    /// string" message.
    pub missing_auth_message: Option<String>,
}

impl OpenAiCompatibleOptions {
    /// Options with the given base URL and every other knob defaulted.
    pub fn new(base_url: impl Into<String>) -> Self {
        Self {
            authorize: None,
            native_transport: None,
            model_path_segments: None,
            reviewed_host: None,
            document_input: false,
            input_modalities: None,
            fetch_document: None,
            transport: None,
            base_url: base_url.into(),
            name: None,
            api_key: None,
            path_prefix: None,
            capabilities: None,
            default_args: None,
            headers: None,
            keep_raw: false,
            metadata_namespace: None,
            missing_auth_message: None,
        }
    }
}

pub fn openai_compatible(
    mut opts: OpenAiCompatibleOptions,
) -> Result<OpenAiCompatibleProvider, RouterError> {
    if let Some(reviewed) = &opts.reviewed_host {
        let catalogue = tokedex_codecs::input_admission::reviewed_host(reviewed)?;
        let path = opts
            .path_prefix
            .as_deref()
            .unwrap_or(catalogue["pathPrefix"].as_str().unwrap_or("/v1"));
        if opts.native_transport.is_some()
            || opts.base_url.trim_end_matches('/') != catalogue["origin"].as_str().unwrap_or("")
            || path.trim_end_matches('/') != catalogue["pathPrefix"].as_str().unwrap_or("")
        {
            return Err(RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                message: "reviewed_host must use its installed origin and path prefix".into(),
                source: None,
            });
        }
        opts.path_prefix = Some(path.into());
        if opts.name.is_none() {
            opts.name = Some(reviewed.clone());
        }
    }
    let name = opts.name.clone().unwrap_or_else(|| DEFAULT_NAME.into());
    build_provider(opts, name)
}
pub(crate) fn build_provider(
    opts: OpenAiCompatibleOptions,
    name: String,
) -> Result<OpenAiCompatibleProvider, RouterError> {
    build_provider_for_dialect(opts, name, "openai.chat-completions")
}
pub(crate) fn build_provider_for_dialect(
    opts: OpenAiCompatibleOptions,
    name: String,
    dialect: &str,
) -> Result<OpenAiCompatibleProvider, RouterError> {
    if opts.base_url.trim().is_empty()
        || (opts.authorize.is_none()
            && matches!(&opts.api_key,Some(ApiKey::Static(key)) if key.trim().is_empty()))
    {
        return Err(RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: "openai_compatible(): base_url is required and any supplied credential must be nonempty".into(),
            source: None,
        });
    }
    if let Some(headers) = &opts.headers {
        validate_headers(&name, headers)?;
    }
    let origin = opts.base_url.trim_end_matches('/').to_owned();
    let prefix = opts
        .path_prefix
        .as_deref()
        .unwrap_or(DEFAULT_PATH_PREFIX)
        .trim_end_matches('/')
        .to_owned();
    let mut canonical = tokedex_codecs::canonical::native_client(
        &name,
        opts.reviewed_host.as_deref().unwrap_or("openai-compatible"),
        dialect,
        &origin,
        opts.api_key.clone(),
        opts.headers.as_ref(),
    )?;
    canonical.classify_http_error =
        if dialect == "openai.responses" && opts.reviewed_host.as_deref() == Some("xai") {
            tokedex_codecs::shared::errors::xai_http_error
        } else {
            tokedex_codecs::shared::errors::native_http_error_classifier(dialect, true)?
        };
    let responses = dialect == "openai.responses";
    canonical.url = Arc::new(move |_, _| {
        format!(
            "{origin}{prefix}/{}",
            if responses {
                "responses"
            } else {
                "chat/completions"
            }
        )
    });
    canonical.bind_transport_policy(
        opts.authorize.clone(),
        opts.native_transport.clone(),
        opts.model_path_segments.clone(),
        false,
    );
    canonical.missing_key_message = opts.missing_auth_message.clone();
    canonical.document_fetch = opts.fetch_document.clone();
    if let Some(declared) = opts.capabilities.clone() {
        let document_native = opts.document_input;
        let wrap = |analyze: tokedex_core::canonical_execution::RequestAnalysis| {
            let declared = declared.clone();
            Arc::new(move |request: &Value| {
                let mut report = analyze(request)?;
                let media = request["input"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .flat_map(|item| item["content"].as_array().into_iter().flatten())
                    .any(|part| {
                        if tokedex_codecs::input_admission::chat_inlined_text_file(part) {
                            return false;
                        }
                        if document_native
                            && part["type"] == "input_file"
                            && !part["source"]["mediaType"]
                                .as_str()
                                .is_some_and(|mime| mime.starts_with("image/"))
                        {
                            return false;
                        }
                        matches!(
                            part["type"].as_str(),
                            Some("input_image" | "input_audio" | "input_video" | "input_file")
                        )
                    });
                for (required, capability, path, feature) in [
                    (
                        media,
                        ProviderCapability::Vision,
                        "$.input",
                        "multimodal input",
                    ),
                    (
                        request.get("tools").is_some_and(|tools| {
                            tools.as_array().is_some_and(|tools| !tools.is_empty())
                        }),
                        ProviderCapability::ToolCalling,
                        "$.tools",
                        "function tools",
                    ),
                    (
                        request
                            .pointer("/text/format")
                            .is_some_and(|format| format["type"] != "text"),
                        ProviderCapability::StructuredOutput,
                        "$.text.format",
                        "structured output",
                    ),
                    (
                        request.get("reasoning").is_some(),
                        ProviderCapability::Reasoning,
                        "$.reasoning",
                        "reasoning controls",
                    ),
                ] {
                    if required && !declared.contains(&capability) {
                        report.issues.push(tokedex_core::ir::unsupported(
                            path,
                            feature,
                            Some("the factory did not declare this capability"),
                        ));
                    }
                }
                Ok(report)
            }) as tokedex_core::canonical_execution::RequestAnalysis
        };
        canonical.analyze = Some(wrap(canonical.analyze.take().expect("native analyzer")));
        if let Some(chat) = &mut canonical.chat_projection {
            chat.analyze = Some(wrap(chat.analyze.take().expect("native Chat analyzer")));
        }
    }
    tokedex_codecs::input_admission::bind(
        &mut canonical,
        opts.reviewed_host.as_deref().unwrap_or(""),
        dialect,
        opts.input_modalities.as_deref(),
        opts.reviewed_host.is_some(),
    )?;
    tokedex_codecs::canonical::bind_default_args(&mut canonical, opts.default_args.as_ref())?;
    // Defaults and flat Chat's per-call bags join the body after encoding, so a host with its own
    // Chat wire (Mistral's) holds them, as raw options, and the final body to its request schema.
    if dialect == "openai.chat-completions"
        && let Some(reviewed) = opts.reviewed_host.as_deref()
        && let Some(host) = tokedex_codecs::canonical::chat_wire_host(reviewed)?
    {
        let host = Arc::new(host);
        let defaults = Arc::new(opts.default_args.clone().unwrap_or_default());
        let refuse_defaults = {
            let (defaults, host, namespace) = (defaults.clone(), host.clone(), name.clone());
            move || {
                tokedex_codecs::canonical::refuse_closed_schema_defaults(
                    &defaults, &host, &namespace,
                )
            }
        };
        let previous = canonical.with_defaults.take();
        let refuse = refuse_defaults.clone();
        canonical.with_defaults = Some(Arc::new(move |request| {
            refuse()?;
            match &previous {
                Some(previous) => previous(request),
                None => Ok(request.clone()),
            }
        }));
        let encode = canonical.encode.clone();
        let encode_host = host.clone();
        canonical.encode = Arc::new(move |request| {
            let body = encode(request)?;
            tokedex_codecs::canonical::check_chat_body(&body, &encode_host)?;
            Ok(body)
        });
        if let Some(chat) = &mut canonical.chat_projection {
            let prepare = chat.prepare.clone();
            chat.prepare = Arc::new(move |request| {
                refuse_defaults()?;
                prepare(request)
            });
            let encode = chat.encode.clone();
            let provider = name.clone();
            chat.encode = Arc::new(move |request| {
                tokedex_codecs::canonical::refuse_closed_schema_bag(request, &host, &provider)?;
                let body = encode(request)?;
                tokedex_codecs::canonical::check_chat_body(&body, &host)?;
                Ok(body)
            });
        }
    }
    if let Some(transport) = opts.transport.clone() {
        canonical.transport = transport;
    }
    let mut capabilities: CapabilitySet =
        opts.capabilities.unwrap_or_default().into_iter().collect();
    capabilities.insert(ProviderCapability::Streaming);
    Ok(OpenAiCompatibleProvider {
        inner: Arc::new(Inner {
            chat: canonical.clone(),
            canonical,
            capabilities,
            keep_raw: opts.keep_raw,
            metadata_namespace: opts.metadata_namespace,
        }),
    })
}
#[derive(Clone)]
pub struct OpenAiCompatibleProvider {
    inner: Arc<Inner>,
}
struct Inner {
    canonical: CanonicalClient,
    chat: CanonicalClient,
    capabilities: CapabilitySet,
    keep_raw: bool,
    metadata_namespace: Option<String>,
}
impl std::fmt::Debug for OpenAiCompatibleProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OpenAiCompatibleProvider")
            .field("provider", &self.inner.canonical.provider)
            .finish_non_exhaustive()
    }
}
#[async_trait]
impl Provider for OpenAiCompatibleProvider {
    fn canonical_client(&self) -> Option<&CanonicalClient> {
        Some(&self.inner.canonical)
    }
    fn name(&self) -> &str {
        &self.inner.canonical.provider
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
            &self.inner.chat,
            request,
            context,
            self.inner.keep_raw,
            self.inner.metadata_namespace.as_deref(),
        )
        .await
    }
    fn stream(&self, request: ChatRequest, context: RequestContext) -> ChatStream {
        tokedex_codecs::canonical_chat::stream(
            self.inner.chat.clone(),
            request,
            context,
            self.inner.metadata_namespace.clone(),
        )
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use futures::StreamExt;

    use tokedex_test_suite::run_rotating_resolver::{
        RotatingResolverFixtures, assert_rotating_resolver_error_redaction,
    };

    use serde_json::json;
    use tokedex_core::errors::ProviderErrorSubkind;
    use tokedex_core::types::{Message, MessageContent};
    use wiremock::matchers::{header, method};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn vanilla_response() -> Value {
        json!({
            "id": "chatcmpl-local-1",
            "object": "chat.completion",
            "model": "qwen2.5-coder-7b-instruct",
            "choices": [
                { "index": 0, "finish_reason": "stop", "message": { "role": "assistant", "content": "hello" } }
            ],
            "usage": { "prompt_tokens": 4, "completion_tokens": 1, "total_tokens": 5 }
        })
    }

    fn user_request(model: &str, text: &str) -> ChatRequest {
        ChatRequest::builder()
            .model(model)
            .messages(vec![Message::User {
                content: MessageContent::Text(text.into()),
            }])
            .build()
    }

    // Glue for the shared rotating-resolver redaction harness — wire data and
    // assertions live in tokedex-test-suite / credential-redaction.json.
    // The conformance key for this provider family is "local-llm".
    fn rotating_resolver_fixtures() -> RotatingResolverFixtures {
        RotatingResolverFixtures {
            vector_key: "local-llm",
            model: "compat-test",
            wrap_message: |message| json!({ "error": { "message": message } }),
            make_provider: Box::new(|resolver, base_url| {
                let mut opts = OpenAiCompatibleOptions::new(base_url.to_owned());
                opts.api_key = Some(ApiKey::Resolver(resolver));
                Arc::new(openai_compatible(opts).expect("provider builds"))
            }),
        }
    }

    #[tokio::test]
    async fn no_authorization_header_when_api_key_absent() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(vanilla_response()))
            .mount(&server)
            .await;
        let provider = openai_compatible(OpenAiCompatibleOptions::new(server.uri())).unwrap();
        provider
            .chat(user_request("m", "Hi"), RequestContext::new())
            .await
            .unwrap();
        let requests = server.received_requests().await.unwrap();
        assert!(
            requests[0].headers.get("authorization").is_none(),
            "no auth header without an api_key"
        );
    }

    #[tokio::test]
    async fn sends_bearer_when_api_key_present() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(header("Authorization", "Bearer local-key"))
            .respond_with(ResponseTemplate::new(200).set_body_json(vanilla_response()))
            .mount(&server)
            .await;
        let mut opts = OpenAiCompatibleOptions::new(server.uri());
        opts.api_key = Some("local-key".into());
        let provider = openai_compatible(opts).unwrap();
        provider
            .chat(user_request("m", "Hi"), RequestContext::new())
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn rotating_resolver_chat_error_redacts_the_credential_sent() {
        assert_rotating_resolver_error_redaction(&rotating_resolver_fixtures(), false).await;
    }

    #[tokio::test]
    async fn rotating_resolver_stream_open_error_redacts_the_credential_sent() {
        assert_rotating_resolver_error_redaction(&rotating_resolver_fixtures(), true).await;
    }

    #[tokio::test]
    async fn empty_base_url_is_invalid_config() {
        let err = openai_compatible(OpenAiCompatibleOptions::new("")).unwrap_err();
        assert!(matches!(
            err,
            RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                ..
            }
        ));
        assert!(err.to_string().contains("base_url is required"));
    }

    // ── stream termination: [DONE] or a clean close, after a finish ─────────

    #[tokio::test]
    async fn stream_tolerates_missing_done_terminator() {
        let server = MockServer::start().await;
        // Two records, body ends WITHOUT `data: [DONE]` — clean end for local hosts.
        let sse = "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hel\"}}]}\n\ndata: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"lo\"},\"finish_reason\":\"stop\"}]}\n\n";
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream"),
            )
            .mount(&server)
            .await;
        let provider = openai_compatible(OpenAiCompatibleOptions::new(server.uri())).unwrap();
        let mut stream = provider.stream(user_request("m", "Hi"), RequestContext::new());
        let mut text = String::new();
        let mut err = None;
        while let Some(item) = stream.next().await {
            match item {
                Ok(d) => {
                    if let Some(t) = d.text {
                        text.push_str(&t);
                    }
                }
                Err(e) => err = Some(e),
            }
        }
        assert_eq!(text, "Hello");
        assert!(
            err.is_none(),
            "a clean close after a finish reason ends the stream"
        );
    }

    async fn stream_error(sse: &str) -> RouterError {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream"),
            )
            .mount(&server)
            .await;
        let mut opts = OpenAiCompatibleOptions::new(server.uri());
        opts.name = Some("lmstudio".to_owned());
        let provider = openai_compatible(opts).unwrap();
        let mut stream = provider.stream(user_request("m", "Hi"), RequestContext::new());
        while let Some(item) = stream.next().await {
            if let Err(e) = item {
                return e;
            }
        }
        panic!("expected the stream to fail");
    }

    #[tokio::test]
    async fn stream_ending_before_a_finish_reason_is_invalid_response() {
        let partial =
            "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"x\"}}]}\n\n";
        for (sse, expected) in [
            (
                partial.to_owned(),
                "provider stream ended before its validated terminal",
            ),
            (
                format!("{partial}data: [DONE]\n\n"),
                "provider stream ended before its validated terminal",
            ),
        ] {
            match stream_error(&sse).await {
                RouterError::Provider {
                    invalid_response: true,
                    message,
                    ..
                } => assert_eq!(message, expected),
                other => panic!("expected Network error, got {other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn stream_in_stream_auth_error_names_the_host() {
        match stream_error("data: {\"error\":{\"type\":\"permission_error\"}}\n\n").await {
            RouterError::Provider {
                subkind: ProviderErrorSubkind::PermissionDenied,
                message,
                ..
            } => assert_eq!(message, "lmstudio stream: upstream sent an error event"),
            other => panic!("expected PermissionDenied, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn stream_malformed_json_is_server_error() {
        let server = MockServer::start().await;
        let sse = "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"}}]}\n\ndata: {bad\n\n";
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream"),
            )
            .mount(&server)
            .await;
        let provider = openai_compatible(OpenAiCompatibleOptions::new(server.uri())).unwrap();
        let mut stream = provider.stream(user_request("m", "Hi"), RequestContext::new());
        let mut terminal = None;
        while let Some(item) = stream.next().await {
            if let Err(e) = item {
                terminal = Some(e);
                break;
            }
        }
        match terminal.expect("malformed frame must surface") {
            RouterError::Provider {
                subkind: ProviderErrorSubkind::ServerError,
                status_code: None,
                message,
                ..
            } => {
                // Pinned byte-level to TS canon (openai-compatible.ts)
                // and Python — "{provider} stream:", no colon after the name.
                assert_eq!(
                    message,
                    "openai-compatible stream: upstream returned malformed JSON in SSE data"
                );
            }
            other => panic!("expected Provider ServerError without status, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn malformed_200_names_the_host() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "choices": [] })))
            .mount(&server)
            .await;
        let provider = openai_compatible(OpenAiCompatibleOptions::new(server.uri())).unwrap();
        match provider
            .chat(user_request("m", "Hi"), RequestContext::new())
            .await
            .unwrap_err()
        {
            RouterError::Provider {
                subkind: ProviderErrorSubkind::ServerError,
                status_code: None,
                message,
                ..
            } => assert_eq!(
                message,
                "provider returned an invalid canonical response (shape)"
            ),
            other => panic!("expected ServerError, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn declared_capabilities_gate_before_dispatch() {
        let server = MockServer::start().await;
        let mut opts = OpenAiCompatibleOptions::new(server.uri());
        opts.capabilities = Some(vec![]);
        let provider = openai_compatible(opts).unwrap();
        let request = ChatRequest::builder()
            .model("m")
            .messages(vec![Message::User {
                content: MessageContent::Parts(vec![tokedex_core::types::ContentPart::Image {
                    prompt_cache_breakpoint: None,
                    source: tokedex_core::types::BinarySource::Url {
                        url: "https://x/y.png".into(),
                        media_type: None,
                    },
                    detail: None,
                }]),
            }])
            .build();
        let err = provider
            .chat(request, RequestContext::new())
            .await
            .unwrap_err();
        assert!(
            matches!(
                err,
                RouterError::Configuration {
                    subkind: ConfigurationErrorSubkind::UnsupportedRequest,
                    ..
                }
            ),
            "{err:?}"
        );
        assert!(server.received_requests().await.unwrap().is_empty());
    }
}
