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
const PROVIDER_NAME: &str = "anthropic";
const DEFAULT_BASE_URL: &str = "https://api.anthropic.com";
const DEFAULT_ANTHROPIC_VERSION: &str = "2023-06-01";
#[derive(Debug, Clone)]
pub struct AnthropicOptions {
    pub authorize: Option<tokedex_core::transport::RequestAuthorizer>,
    pub native_transport: Option<tokedex_core::transport::NativeTransport>,
    pub model_path_segments: Option<Vec<String>>,
    pub input_modalities: Option<Vec<tokedex_core::types::InputModality>>,
    /// HTTP implementation shared by canonical and projected Chat execution.
    pub transport: Option<Arc<dyn tokedex_core::transport::HttpTransport>>,
    /// Reviewed ceiling override for an unreviewed model.
    pub max_output_tokens: Option<u32>,
    /// API key (static or per-request resolver). Required.
    pub api_key: ApiKey,
    /// Base URL override. Trailing slashes trimmed.
    pub base_url: Option<String>,
    /// `anthropic-version` header. Defaults to a recent stable.
    pub anthropic_version: Option<String>,
    /// `anthropic-beta` headers (comma-joined automatically).
    pub anthropic_beta: Option<Vec<String>>,
    /// Layer-1 default body args, overlaid via `providerOptions.anthropic`
    /// (per-call options win).
    pub default_args: Option<Map<String, Value>>,
    /// Extra HTTP headers sent on every request.
    pub headers: Option<Vec<(String, String)>>,
    /// Attach the verbatim provider body as `ChatResponse.raw`.
    pub keep_raw: bool,
    /// Outbound metadata-lane namespace (mechanism A). When set, `chat()`
    /// populates `provider_metadata[namespace]` with the raw `stop_reason` +
    /// real `stop_sequence` read off the VERBATIM body (the only place
    /// `stop_sequence` survives the narrow); `stream()` re-keys the codec's
    /// `anthropic`-keyed lane delta to this namespace. Route-blind: the gateway's
    /// `build_provider` supplies the route's effective identity here.
    pub metadata_namespace: Option<String>,
}

impl AnthropicOptions {
    /// Options with the given API key and every other knob defaulted.
    pub fn new(api_key: impl Into<ApiKey>) -> Self {
        Self {
            authorize: None,
            native_transport: None,
            model_path_segments: None,
            input_modalities: None,
            transport: None,
            max_output_tokens: None,
            api_key: api_key.into(),
            base_url: None,
            anthropic_version: None,
            anthropic_beta: None,
            default_args: None,
            headers: None,
            keep_raw: false,
            metadata_namespace: None,
        }
    }
}

impl Default for AnthropicOptions {
    fn default() -> Self {
        Self::new(ApiKey::resolver(|| async {
            ["ANTHROPIC_API_KEY"]
                .iter()
                .find_map(|name| {
                    std::env::var(name)
                        .ok()
                        .filter(|value| !value.trim().is_empty())
                })
                .unwrap_or_default()
        }))
    }
}

pub fn anthropic(opts: AnthropicOptions) -> Result<AnthropicProvider, RouterError> {
    if opts.authorize.is_none()
        && matches!(&opts.api_key,ApiKey::Static(key) if key.trim().is_empty())
    {
        return Err(RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: format!("{PROVIDER_NAME}(): apiKey is required"),
            source: None,
        });
    }
    if let Some(headers) = &opts.headers {
        validate_headers(PROVIDER_NAME, headers)?;
    }
    if opts.anthropic_beta.as_ref().is_some_and(|betas| {
        betas.iter().any(|beta| {
            beta.is_empty()
                || !beta
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte))
        })
    }) {
        return Err(RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: "anthropic(): beta header values must be valid HTTP tokens".into(),
            source: None,
        });
    }
    let version = opts
        .anthropic_version
        .as_deref()
        .unwrap_or(DEFAULT_ANTHROPIC_VERSION);
    if version.trim().is_empty()
        || version.chars().any(|value| u32::from(value) > 255)
        || validate_headers(
            PROVIDER_NAME,
            &[("anthropic-version".into(), version.into())],
        )
        .is_err()
    {
        return Err(RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: "anthropic(): headers must be valid HTTP headers".into(),
            source: None,
        });
    }
    let origin = opts.base_url.as_deref().unwrap_or(DEFAULT_BASE_URL);
    let mut canonical = tokedex_codecs::canonical::native_client(
        PROVIDER_NAME,
        PROVIDER_NAME,
        "anthropic.messages",
        origin,
        Some(opts.api_key.clone()),
        opts.headers.as_ref(),
    )?;
    canonical.headers.insert(
        "anthropic-version".into(),
        version.trim_matches([' ', '\t']).into(),
    );
    if let Some(betas) = &opts.anthropic_beta
        && !betas.is_empty()
    {
        canonical
            .headers
            .entry("anthropic-beta".into())
            .or_insert_with(|| betas.join(","));
    }
    let mut defaults = opts.default_args.clone().unwrap_or_default();
    if let Some(maximum) = opts.max_output_tokens {
        defaults.entry("max_tokens").or_insert(Value::from(maximum));
    }
    tokedex_codecs::input_admission::bind(
        &mut canonical,
        PROVIDER_NAME,
        "anthropic.messages",
        opts.input_modalities.as_deref(),
        true,
    )?;
    tokedex_codecs::canonical::bind_default_args(&mut canonical, Some(&defaults))?;
    if let Some(transport) = opts.transport.clone() {
        canonical.transport = transport;
    }
    canonical.bind_transport_policy(
        opts.authorize.clone(),
        opts.native_transport.clone(),
        opts.model_path_segments.clone(),
        false,
    );
    let chat = canonical.clone();
    Ok(AnthropicProvider {
        inner: Arc::new(Inner {
            canonical,
            chat,
            capabilities: anthropic_capabilities(),
            keep_raw: opts.keep_raw,
            metadata_namespace: opts.metadata_namespace,
        }),
    })
}
fn anthropic_capabilities() -> CapabilitySet {
    [
        ProviderCapability::Streaming,
        ProviderCapability::ToolCalling,
        ProviderCapability::ParallelToolCalls,
        ProviderCapability::StructuredOutput,
        ProviderCapability::Vision,
        ProviderCapability::Reasoning,
        ProviderCapability::CacheControlHints,
        ProviderCapability::MultipleSystemMessages,
    ]
    .into_iter()
    .collect()
}
#[derive(Clone)]
pub struct AnthropicProvider {
    inner: Arc<Inner>,
}
struct Inner {
    canonical: CanonicalClient,
    chat: CanonicalClient,
    capabilities: CapabilitySet,
    keep_raw: bool,
    metadata_namespace: Option<String>,
}
impl std::fmt::Debug for AnthropicProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AnthropicProvider")
            .field("provider", &self.inner.canonical.provider)
            .finish_non_exhaustive()
    }
}
#[async_trait]
impl Provider for AnthropicProvider {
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
        matches!(
            cap,
            ProviderCapability::Streaming | ProviderCapability::CacheControlHints
        )
    }
    fn apply_cache_breakpoints(&self, request: ChatRequest) -> ChatRequest {
        tokedex_codecs::anthropic::apply_anthropic_cache_breakpoints(request)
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
    use tokedex_core::errors::{NetworkErrorSubkind, ProviderErrorSubkind};
    use tokedex_core::finish_reason::FinishReason;

    use tokedex_test_suite::run_rotating_resolver::{
        RotatingResolverFixtures, assert_rotating_resolver_error_redaction,
    };

    use serde_json::json;
    use tokedex_core::types::{Message, MessageContent, ResponseFormat};
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, Request, ResponseTemplate};

    fn vanilla_response() -> Value {
        json!({
            "id": "msg_vanilla", "type": "message", "role": "assistant",
            "model": "claude-3-5-haiku-20241022",
            "content": [{ "type": "text", "text": "Hello!" }],
            "stop_reason": "end_turn", "stop_sequence": null,
            "usage": { "input_tokens": 8, "output_tokens": 3 }
        })
    }

    fn provider_for(server: &MockServer) -> AnthropicProvider {
        let mut opts = AnthropicOptions::new("sk-ant-test");
        opts.max_output_tokens = Some(4096);
        opts.base_url = Some(server.uri());
        anthropic(opts).expect("provider builds")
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
    fn rotating_resolver_fixtures() -> RotatingResolverFixtures {
        RotatingResolverFixtures {
            vector_key: "anthropic",
            model: "claude-test",
            wrap_message: |message| {
                json!({
                    "type": "error",
                    "error": { "type": "authentication_error", "message": message }
                })
            },
            make_provider: Box::new(|resolver, base_url| {
                let mut opts = AnthropicOptions::new("placeholder");
                opts.max_output_tokens = Some(4096);
                opts.api_key = ApiKey::Resolver(resolver);
                opts.base_url = Some(base_url.to_owned());
                Arc::new(anthropic(opts).expect("provider builds"))
            }),
        }
    }

    async fn first_request_body(server: &MockServer) -> Value {
        let requests = server.received_requests().await.expect("recording on");
        let first: &Request = requests.first().expect("≥1 request");
        serde_json::from_slice(&first.body).expect("JSON body")
    }

    // ── headers + url (port of client.test.ts) ──────────────────────────────

    #[tokio::test]
    async fn posts_to_v1_messages_with_anthropic_headers() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/messages"))
            .and(header("x-api-key", "sk-ant-test"))
            .and(header("anthropic-version", "2023-06-01"))
            .and(header("Content-Type", "application/json"))
            .respond_with(ResponseTemplate::new(200).set_body_json(vanilla_response()))
            .expect(1)
            .mount(&server)
            .await;

        let provider = provider_for(&server);
        let response = provider
            .chat(
                user_request("claude-3-5-haiku-latest", "Hi"),
                RequestContext::new(),
            )
            .await
            .unwrap();
        assert_eq!(response.text, "Hello!");
        assert_eq!(response.provider, "anthropic");
        assert_eq!(response.usage.input_tokens, 8);
        assert_eq!(response.usage.total_tokens, 11);

        // Translated body + the provider-owned stream:false.
        let body = first_request_body(&server).await;
        assert_eq!(
            body,
            json!({
                "model": "claude-3-5-haiku-latest",
                "messages": [{ "role": "user", "content": "Hi" }],
                "max_tokens": 4096,
                "stream": false
            })
        );
    }

    #[tokio::test]
    async fn anthropic_version_and_beta_headers_override() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(vanilla_response()))
            .mount(&server)
            .await;

        let mut opts = AnthropicOptions::new("sk-ant-test");
        opts.max_output_tokens = Some(4096);
        opts.base_url = Some(server.uri());
        opts.anthropic_version = Some("2024-10-01".into());
        opts.anthropic_beta = Some(vec!["prompt-caching-2024".into(), "token-counting".into()]);
        let provider = anthropic(opts).unwrap();
        provider
            .chat(user_request("m", "Hi"), RequestContext::new())
            .await
            .unwrap();

        let requests = server.received_requests().await.unwrap();
        let header = |name: &str| {
            requests[0]
                .headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_owned()
        };
        assert_eq!(header("anthropic-version"), "2024-10-01");
        // The beta list is comma-joined into a single header value.
        assert_eq!(
            header("anthropic-beta"),
            "prompt-caching-2024,token-counting"
        );
    }

    #[tokio::test]
    async fn empty_static_api_key_is_invalid_config() {
        let err = anthropic(AnthropicOptions::new("")).unwrap_err();
        assert!(matches!(
            err,
            RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                ..
            }
        ));
        assert!(err.to_string().contains("apiKey is required"));
    }

    #[tokio::test]
    async fn empty_resolver_result_fails_fast() {
        let mut opts = AnthropicOptions::new("placeholder");
        opts.max_output_tokens = Some(4096);
        opts.api_key = ApiKey::resolver(|| async { String::new() });
        opts.base_url = Some("http://127.0.0.1:1".to_owned());
        let provider = anthropic(opts).unwrap();
        let err = provider
            .chat(user_request("m", "Hi"), RequestContext::new())
            .await
            .unwrap_err();
        assert!(err.to_string().contains("empty string"));
    }

    #[tokio::test]
    async fn rotating_resolver_chat_error_redacts_the_credential_sent() {
        assert_rotating_resolver_error_redaction(&rotating_resolver_fixtures(), false).await;
    }

    #[tokio::test]
    async fn rotating_resolver_stream_open_error_redacts_the_credential_sent() {
        assert_rotating_resolver_error_redaction(&rotating_resolver_fixtures(), true).await;
    }

    // ── structured output unwrap ─────────────────────────────────────────────

    fn structured_request() -> ChatRequest {
        let mut r = user_request("claude-3-5-haiku-latest", "city info for Tokyo");
        r.response_format = Some(ResponseFormat::JsonSchema {
            json_schema: json!({ "type": "object", "properties": { "city": { "type": "string" } } }),
            name: Some("city_info".into()),
            description: None,
            strict: tokedex_core::ir::Presence::Value(true),
        });
        r
    }

    #[tokio::test]
    async fn structured_output_unwraps_tool_use_into_json_text() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id": "msg_s", "type": "message", "role": "assistant", "model": "m",
                "content": [{ "type": "tool_use", "id": "toolu_1", "name": "city_info",
                              "input": { "city": "Tokyo", "population": 37400068 } }],
                "stop_reason": "tool_use", "stop_sequence": null,
                "usage": { "input_tokens": 12, "output_tokens": 9 }
            })))
            .mount(&server)
            .await;

        let provider = provider_for(&server);
        let response = provider
            .chat(structured_request(), RequestContext::new())
            .await
            .unwrap();
        // JSON-in-text, no leaked tool calls, finish_reason normalized to Stop.
        let parsed: Value = serde_json::from_str(&response.text).unwrap();
        assert_eq!(parsed, json!({ "city": "Tokyo", "population": 37400068 }));
        assert!(response.tool_calls.is_empty());
        assert_eq!(response.finish_reason, FinishReason::Stop);

        // The wire carried the synthetic forced tool.
        let body = first_request_body(&server).await;
        assert_eq!(body["tools"][0]["name"], json!("city_info"));
        assert_eq!(body["tools"][0]["strict"], json!(true));
        assert_eq!(
            body["tool_choice"],
            json!({ "type": "tool", "name": "city_info", "disable_parallel_tool_use": true })
        );
    }

    #[tokio::test]
    async fn structured_output_missing_tool_call_is_server_error() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id": "msg_s", "type": "message", "role": "assistant", "model": "m",
                "content": [{ "type": "text", "text": "I refuse to call the tool" }],
                "stop_reason": "end_turn", "stop_sequence": null,
                "usage": { "input_tokens": 4, "output_tokens": 6 }
            })))
            .mount(&server)
            .await;

        let provider = provider_for(&server);
        let err = provider
            .chat(structured_request(), RequestContext::new())
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            RouterError::Provider {
                subkind: ProviderErrorSubkind::ServerError,
                status_code: None,
                ..
            }
        ));
        assert!(
            err.to_string()
                .contains("did not invoke the synthetic tool")
        );
    }

    // ── cache breakpoints reach the wire ─────────────────────────────────────

    #[tokio::test]
    async fn apply_cache_breakpoints_injects_markers_on_the_wire() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(vanilla_response()))
            .mount(&server)
            .await;

        let provider = provider_for(&server);
        let req = ChatRequest::builder()
            .model("claude-3-5-haiku-latest")
            .messages(vec![
                Message::System {
                    prompt_cache_breakpoint: None,
                    content: "stable preamble".into(),
                },
                Message::User {
                    content: MessageContent::Text("q1".into()),
                },
                Message::Assistant {
                    refusal: None,
                    content: MessageContent::Text("a1".into()),
                    tool_calls: None,
                    reasoning: None,
                    reasoning_signature: None,
                    replay: None,
                },
                Message::User {
                    content: MessageContent::Text("q2".into()),
                },
            ])
            .build();
        let hinted = provider.apply_cache_breakpoints(req);
        provider.chat(hinted, RequestContext::new()).await.unwrap();
        let body_text =
            String::from_utf8(server.received_requests().await.unwrap()[0].body.clone()).unwrap();
        assert!(body_text.contains("cache_control"), "{body_text}");
        assert!(body_text.contains("ephemeral"));
        assert!(
            !body_text.contains("_cacheBreakpoints"),
            "internal hints must not reach the provider"
        );
        let body: Value = serde_json::from_str(&body_text).unwrap();
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(
            body["messages"][0]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
    }

    // ── error classification (error.type honored) ───────────────────────────

    #[tokio::test]
    async fn http_429_carries_status_and_retry_after() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(429)
                    .insert_header("Retry-After", "5")
                    .insert_header("request-id", "req_abc")
                    .set_body_json(json!({ "type": "error", "error": {
                        "type": "rate_limit_error", "message": "rate limit exceeded"
                    } })),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server);
        let err = provider
            .chat(user_request("m", "Hi"), RequestContext::new())
            .await
            .unwrap_err();
        match err {
            RouterError::Provider {
                subkind,
                status_code,
                retry_after_ms,
                request_id,
                message,
                ..
            } => {
                assert_eq!(subkind, ProviderErrorSubkind::RateLimit);
                assert_eq!(status_code, Some(429));
                assert_eq!(retry_after_ms, Some(5000));
                assert_eq!(request_id, None);
                assert_eq!(message, "provider request failed with HTTP 429");
            }
            other => panic!("expected Provider, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn malformed_200_is_server_error_without_status() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "id": "x" })))
            .mount(&server)
            .await;
        let provider = provider_for(&server);
        let err = provider
            .chat(user_request("m", "Hi"), RequestContext::new())
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            RouterError::Provider {
                subkind: ProviderErrorSubkind::ServerError,
                status_code: None,
                ..
            }
        ));
    }

    // ── metadata lane (non-stream) ───────────────────────────────────────────

    #[tokio::test]
    async fn metadata_namespace_captures_stop_sequence_off_verbatim_body() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id": "msg_seq", "type": "message", "role": "assistant", "model": "m",
                "content": [{ "type": "text", "text": "partial" }],
                "stop_reason": "stop_sequence", "stop_sequence": "END",
                "usage": { "input_tokens": 9, "output_tokens": 3 }
            })))
            .mount(&server)
            .await;

        let mut opts = AnthropicOptions::new("sk-ant-test");
        opts.max_output_tokens = Some(4096);
        opts.base_url = Some(server.uri());
        opts.metadata_namespace = Some("fixture-provider".into());
        let provider = anthropic(opts).unwrap();
        let response = provider
            .chat(user_request("m", "Hi"), RequestContext::new())
            .await
            .unwrap();
        let lane = response.provider_metadata.expect("metadata lane populated");
        assert_eq!(
            Value::Object(lane["fixture-provider"].clone()),
            json!({ "stop_reason": "stop_sequence", "stop_sequence": "END" })
        );
        // The canonical finish reason still collapses to Stop.
        assert_eq!(response.finish_reason, FinishReason::Stop);
    }

    // ── streaming: message_stop terminator + premature close + mid-error ─────

    #[tokio::test]
    async fn stream_truncated_success_without_message_stop_is_invalid_response() {
        let server = MockServer::start().await;
        // A valid delta, then EOF without message_stop.
        let sse = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":8}}}\n\nevent: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"partial\"}}\n\n";
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream"),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server);
        let mut stream = provider.stream(user_request("m", "Hi"), RequestContext::new());
        let mut texts = Vec::new();
        let mut terminal = None;
        while let Some(item) = stream.next().await {
            match item {
                Ok(d) => {
                    if let Some(t) = d.text {
                        texts.push(t);
                    }
                }
                Err(e) => {
                    terminal = Some(e);
                    break;
                }
            }
        }
        assert_eq!(texts, vec!["partial".to_owned()]);
        let err = terminal.expect("premature close must surface");
        match err {
            RouterError::Provider {
                invalid_response: true,
                message,
                ..
            } => {
                assert_eq!(
                    message,
                    "provider stream ended before its validated terminal"
                );
            }
            other => panic!("expected Network, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn stream_mid_error_event_is_server_error() {
        let server = MockServer::start().await;
        let sse = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":8}}}\n\nevent: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"partial\"}}\n\nevent: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n";
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream"),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server);
        let mut stream = provider.stream(user_request("m", "Hi"), RequestContext::new());
        let mut ok = 0;
        let mut terminal = None;
        while let Some(item) = stream.next().await {
            match item {
                Ok(_) => ok += 1,
                Err(e) => {
                    terminal = Some(e);
                    break;
                }
            }
        }
        assert!(ok >= 1);
        match terminal.expect("error event must surface") {
            RouterError::Provider {
                subkind,
                message,
                provider_type,
                ..
            } => {
                assert_eq!(subkind, ProviderErrorSubkind::ServiceUnavailable);
                assert_eq!(provider_type.as_deref(), Some("overloaded_error"));
                // This used to assert the upstream's prose
                // ("Overloaded") survived into our error — i.e. it PINNED the leak.
                // The prose is now dropped. Pinned to the error OBJECT's
                // canon message (TS client.ts / Python client.py agree, both
                // test-pinned) — the earlier "upstream provider request failed: …"
                // wording here was TS's layer-1 clientSafeRouterMessage envelope,
                // not this object's message.
                assert_eq!(message, "anthropic stream: upstream sent an error event");
                assert!(
                    !message.contains("Overloaded"),
                    "upstream prose must not survive: {message}"
                );
            }
            other => panic!("expected Provider ServerError, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn stream_rekeys_metadata_lane_to_configured_namespace() {
        let server = MockServer::start().await;
        let sse = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":8}}}\n\nevent: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"stop_sequence\",\"stop_sequence\":\"END\"},\"usage\":{\"output_tokens\":2}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream"),
            )
            .mount(&server)
            .await;

        let mut opts = AnthropicOptions::new("sk-ant-test");
        opts.max_output_tokens = Some(4096);
        opts.base_url = Some(server.uri());
        opts.metadata_namespace = Some("fixture-provider".into());
        let provider = anthropic(opts).unwrap();
        let mut stream = provider.stream(user_request("m", "Hi"), RequestContext::new());
        let mut lane = None;
        while let Some(item) = stream.next().await {
            if let Ok(d) = item
                && let Some(meta) = d.provider_metadata
            {
                lane = Some(meta);
            }
        }
        let lane = lane.expect("metadata lane delta surfaced");
        assert!(
            lane.contains_key("fixture-provider"),
            "re-keyed to namespace"
        );
        assert!(!lane.contains_key("anthropic"));
        assert_eq!(lane["fixture-provider"]["stop_sequence"], json!("END"));
    }

    #[tokio::test]
    async fn stream_drops_metadata_lane_when_no_namespace() {
        let server = MockServer::start().await;
        let sse = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":8}}}\n\nevent: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"stop_sequence\",\"stop_sequence\":\"END\"},\"usage\":{\"output_tokens\":2}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream"),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server);
        let mut stream = provider.stream(user_request("m", "Hi"), RequestContext::new());
        let mut saw_lane = false;
        while let Some(item) = stream.next().await {
            if let Ok(d) = item
                && d.provider_metadata.is_some()
            {
                saw_lane = true;
            }
        }
        assert!(!saw_lane, "lane-only delta dropped when namespace is off");
    }

    // ── cancellation → Network{Abort} (chat + stream) ───────────────────────

    #[tokio::test]
    async fn chat_cancellation_classifies_as_network_abort() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(vanilla_response())
                    .set_delay(std::time::Duration::from_secs(10)),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server);
        let ctx = RequestContext::new();
        let cancel = ctx.cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            cancel.cancel();
        });
        let err = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            provider.chat(user_request("m", "Hi"), ctx),
        )
        .await
        .expect("prompt abort")
        .unwrap_err();
        assert!(matches!(
            err,
            RouterError::Network {
                subkind: NetworkErrorSubkind::Abort,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn stream_cancellation_classifies_as_network_abort() {
        let server = MockServer::start().await;
        let sse = "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream")
                    .set_delay(std::time::Duration::from_secs(10)),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server);
        let ctx = RequestContext::new();
        let cancel = ctx.cancel.clone();
        let mut stream = provider.stream(user_request("m", "Hi"), ctx);
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            cancel.cancel();
        });
        let first = tokio::time::timeout(std::time::Duration::from_secs(3), stream.next())
            .await
            .expect("prompt abort")
            .expect("one terminal item");
        assert!(matches!(
            first,
            Err(RouterError::Network {
                subkind: NetworkErrorSubkind::Abort,
                ..
            })
        ));
        assert!(stream.next().await.is_none());
    }

    // ── defaults overlay ─────────────────────────────────────────────────────

    // ── Mid-stream `event: error` ─────────────────────
    //
    // WHY THIS SHIPPED. We accepted the bound "provider auth rejections are
    // always pre-first-byte, so they can't reach the streaming framer". That is
    // FALSE: Anthropic's SSE protocol has an in-band `error` event which an
    // upstream can send AFTER the stream is committed. Pre-first-byte failures
    // take the HTTP path and never touch the framer — so every SSE test we had
    // exercised the sanitizer twice and the framer zero times.
    //
    // The leading delta below is therefore LOAD-BEARING, not scenery: without it
    // the stream is uncommitted, the request takes the HTTP path, and this test
    // passes vacuously while proving nothing.
    #[tokio::test]
    async fn mid_stream_error_event_leaks_neither_the_credential_nor_upstream_prose() {
        const API_KEY: &str = "sk-ant-SENTINEL-DEADBEEF33";
        // A non-key-shaped marker in the same prose: proves we DROP THE PROSE
        // rather than merely scrubbing anything that looks like a credential.
        const MARKER: &str = "MARKER-zzz9";

        // Commit the stream first (message_start + content_block_start + one
        // delta), THEN send the in-band error whose prose quotes the key.
        let sse = format!(
            concat!(
                "event: message_start\n",
                "data: {{\"type\":\"message_start\",\"message\":{{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"claude-3-5-haiku-20241022\",\"content\":[],\"usage\":{{\"input_tokens\":5,\"output_tokens\":0}}}}}}\n\n",
                "event: content_block_start\n",
                "data: {{\"type\":\"content_block_start\",\"index\":0,\"content_block\":{{\"type\":\"text\",\"text\":\"\"}}}}\n\n",
                "event: content_block_delta\n",
                "data: {{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{{\"type\":\"text_delta\",\"text\":\"Hel\"}}}}\n\n",
                "event: error\n",
                "data: {{\"type\":\"error\",\"error\":{{\"type\":\"authentication_error\",\"message\":\"Incorrect API key provided: {key}. {marker}.\"}}}}\n\n"
            ),
            key = API_KEY,
            marker = MARKER
        );

        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("content-type", "text/event-stream")
                    .set_body_string(sse),
            )
            .mount(&server)
            .await;

        let mut opts = AnthropicOptions::new(API_KEY);
        opts.max_output_tokens = Some(4096);
        opts.base_url = Some(server.uri());
        let provider = anthropic(opts).expect("provider builds");

        let mut stream = provider.stream(
            user_request("claude-3-5-haiku-latest", "Hi"),
            RequestContext::new(),
        );

        let mut saw_delta = false;
        let mut terminal: Option<RouterError> = None;
        while let Some(item) = stream.next().await {
            match item {
                Ok(_) => saw_delta = true,
                Err(e) => {
                    terminal = Some(e);
                    break;
                }
            }
        }

        // Non-vacuity: the stream really was COMMITTED before the error, which is
        // the only configuration that reaches the in-stream framer at all.
        assert!(
            saw_delta,
            "no delta was yielded — the stream never committed, so this test would \
             have exercised the HTTP path and proved nothing"
        );
        let err = terminal.expect("the mid-stream error event must terminate the stream");

        let rendered = format!("{err}");
        let serialized = serde_json::to_string(&err.to_data()).expect("serialize");
        for surface in [&rendered, &serialized] {
            assert!(
                !surface.contains(API_KEY),
                "the provider key survived into the mid-stream error: {surface}"
            );
            assert!(
                !surface.contains(MARKER),
                "upstream prose survived into the mid-stream error (prose must be \
                 DROPPED, not just key-scrubbed): {surface}"
            );
            assert!(
                !surface.contains("Incorrect API key provided"),
                "upstream prose was republished: {surface}"
            );
        }

        // Diagnosability survives: it is still a classified Provider error, and
        // the only upstream field lifted is the enum-ish `error.type` — never
        // the prose beside it.
        match err.to_data() {
            tokedex_core::errors::RouterErrorData::Provider {
                provider,
                subkind,
                provider_type,
                ..
            } => {
                assert_eq!(provider, "anthropic");
                assert_eq!(subkind, ProviderErrorSubkind::Authentication);
                assert_eq!(provider_type.as_deref(), Some("authentication_error"));
            }
            other => panic!("expected a Provider error, got {other:?}"),
        }
    }
}
