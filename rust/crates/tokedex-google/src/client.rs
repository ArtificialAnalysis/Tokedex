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
const PROVIDER_NAME: &str = "google";
const DEFAULT_BASE_URL: &str = "https://generativelanguage.googleapis.com/v1beta";
#[derive(Debug, Clone)]
pub struct GoogleOptions {
    pub authorize: Option<tokedex_core::transport::RequestAuthorizer>,
    pub native_transport: Option<tokedex_core::transport::NativeTransport>,
    pub model_path_segments: Option<Vec<String>>,
    pub input_modalities: Option<Vec<tokedex_core::types::InputModality>>,
    /// HTTP implementation shared by canonical and projected Chat execution.
    pub transport: Option<Arc<dyn tokedex_core::transport::HttpTransport>>,
    /// AI Studio API key (static or per-request resolver). Required.
    pub api_key: ApiKey,
    /// Base URL override. Trailing slashes trimmed.
    pub base_url: Option<String>,
    /// Default body args: over the encoded body, beneath the caller's
    /// `providerOptions.google` and `extra.google`, per top-level key.
    pub default_args: Option<Map<String, Value>>,
    /// Extra HTTP headers sent on every request.
    pub headers: Option<Vec<(String, String)>>,
    /// Attach the verbatim provider body as `ChatResponse.raw`.
    pub keep_raw: bool,
    /// Outbound metadata-lane namespace. Accepted-and-ignored in v1 (the
    /// Google-specific populate — safetyRatings/citationMetadata — is a
    /// deferred per-provider follow-on), exactly as the TS.
    pub metadata_namespace: Option<String>,
}

impl GoogleOptions {
    /// Options with the given API key and every other knob defaulted.
    pub fn new(api_key: impl Into<ApiKey>) -> Self {
        Self {
            authorize: None,
            native_transport: None,
            model_path_segments: None,
            input_modalities: None,
            transport: None,
            api_key: api_key.into(),
            base_url: None,
            default_args: None,
            headers: None,
            keep_raw: false,
            metadata_namespace: None,
        }
    }
}

impl Default for GoogleOptions {
    fn default() -> Self {
        Self::new(ApiKey::resolver(|| async {
            ["GEMINI_API_KEY", "GOOGLE_AI_API_KEY", "GOOGLE_API_KEY"]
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

pub fn google(opts: GoogleOptions) -> Result<GoogleProvider, RouterError> {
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
    let origin = opts.base_url.as_deref().unwrap_or(DEFAULT_BASE_URL);
    let mut canonical = tokedex_codecs::canonical::native_client(
        PROVIDER_NAME,
        PROVIDER_NAME,
        "google.generate-content",
        origin,
        Some(opts.api_key.clone()),
        opts.headers.as_ref(),
    )?;
    let origin = origin.trim_end_matches('/').to_owned();
    let count_origin = origin.clone();
    canonical.url = Arc::new(move |model, stream| {
        format!(
            "{origin}/models/{model}:{}{}",
            if stream {
                "streamGenerateContent"
            } else {
                "generateContent"
            },
            if stream { "?alt=sse" } else { "" }
        )
    });
    if let Some((_, encode, decode)) = canonical.count_tokens.take() {
        canonical.count_tokens = Some((
            Arc::new(move |model, _| format!("{count_origin}/models/{model}:countTokens")),
            encode,
            decode,
        ));
    }
    tokedex_codecs::input_admission::bind(
        &mut canonical,
        PROVIDER_NAME,
        "google.generate-content",
        opts.input_modalities.as_deref(),
        true,
    )?;
    tokedex_codecs::canonical::bind_default_args(&mut canonical, opts.default_args.as_ref())?;
    if let Some(transport) = opts.transport.clone() {
        canonical.transport = transport;
    }
    canonical.bind_transport_policy(
        opts.authorize.clone(),
        opts.native_transport.clone(),
        opts.model_path_segments.clone(),
        true,
    );
    let chat = canonical.clone();
    Ok(GoogleProvider {
        inner: Arc::new(Inner {
            canonical,
            chat,
            capabilities: google_capabilities(),
            keep_raw: opts.keep_raw,
            metadata_namespace: opts.metadata_namespace,
        }),
    })
}
fn google_capabilities() -> CapabilitySet {
    [
        ProviderCapability::Streaming,
        ProviderCapability::ToolCalling,
        ProviderCapability::StructuredOutput,
        ProviderCapability::Reasoning,
        ProviderCapability::Vision,
    ]
    .into_iter()
    .collect()
}
#[derive(Clone)]
pub struct GoogleProvider {
    inner: Arc<Inner>,
}
struct Inner {
    canonical: CanonicalClient,
    chat: CanonicalClient,
    capabilities: CapabilitySet,
    keep_raw: bool,
    metadata_namespace: Option<String>,
}
impl std::fmt::Debug for GoogleProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GoogleProvider")
            .field("provider", &self.inner.canonical.provider)
            .finish_non_exhaustive()
    }
}
#[async_trait]
impl Provider for GoogleProvider {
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
    use tokedex_core::errors::{NetworkErrorSubkind, ProviderErrorSubkind};

    use tokedex_test_suite::run_rotating_resolver::{
        RotatingResolverFixtures, assert_rotating_resolver_error_redaction,
    };

    use serde_json::json;
    use tokedex_core::finish_reason::FinishReason;
    use tokedex_core::types::{ChatDelta, Message, MessageContent};
    use wiremock::matchers::{header, method, path, query_param};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn vanilla_google_response() -> Value {
        json!({
            "candidates": [{
                "content": { "role": "model", "parts": [{ "text": "Hello!" }] },
                "finishReason": "STOP",
                "index": 0
            }],
            "usageMetadata": { "promptTokenCount": 8, "candidatesTokenCount": 3, "totalTokenCount": 11 },
            "modelVersion": "gemini-2.0-flash",
            "responseId": "resp_1"
        })
    }

    fn provider_for(server: &MockServer, api_key: ApiKey) -> GoogleProvider {
        let mut opts = GoogleOptions::new("placeholder");
        opts.api_key = api_key;
        opts.base_url = Some(server.uri());
        google(opts).expect("provider builds")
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
            vector_key: "google",
            model: "gemini-test",
            wrap_message: |message| {
                json!({
                    "error": { "code": 401, "status": "UNAUTHENTICATED", "message": message }
                })
            },
            make_provider: Box::new(|resolver, base_url| {
                let mut opts = GoogleOptions::new("placeholder");
                opts.api_key = ApiKey::Resolver(resolver);
                opts.base_url = Some(base_url.to_owned());
                Arc::new(google(opts).expect("provider builds"))
            }),
        }
    }

    // ── URL + auth (port of client.test.ts essentials) ──────────────────────

    #[tokio::test]
    async fn posts_to_model_in_path_with_goog_api_key_header() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/models/gemini-2.0-flash:generateContent"))
            .and(header("x-goog-api-key", "ai-studio-key"))
            .respond_with(ResponseTemplate::new(200).set_body_json(vanilla_google_response()))
            .expect(1)
            .mount(&server)
            .await;

        let provider = provider_for(&server, "ai-studio-key".into());
        let response = provider
            .chat(
                user_request("gemini-2.0-flash", "Hi"),
                RequestContext::new(),
            )
            .await
            .unwrap();
        assert_eq!(response.text, "Hello!");
        assert_eq!(response.provider, "google");
        assert_eq!(response.usage.input_tokens, 8);

        // The body carries NO model (it rides the path).
        let requests = server.received_requests().await.unwrap();
        let body: Value = serde_json::from_slice(&requests[0].body).unwrap();
        assert!(body.get("model").is_none());
        assert_eq!(body["contents"][0]["parts"][0]["text"], json!("Hi"));
    }

    #[tokio::test]
    async fn stream_url_has_alt_sse_query() {
        let server = MockServer::start().await;
        let sse = "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Hi\"}]},\"finishReason\":\"STOP\"}]}\n\n";
        Mock::given(method("POST"))
            .and(path("/models/gemini-2.0-flash:streamGenerateContent"))
            .and(query_param("alt", "sse"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream"),
            )
            .expect(1)
            .mount(&server)
            .await;

        let provider = provider_for(&server, "k".into());
        let mut stream = provider.stream(
            user_request("gemini-2.0-flash", "Hi"),
            RequestContext::new(),
        );
        let mut deltas: Vec<ChatDelta> = Vec::new();
        while let Some(item) = stream.next().await {
            deltas.push(item.expect("happy path"));
        }
        assert!(deltas.iter().any(|d| d.text.as_deref() == Some("Hi")));
        assert!(
            deltas
                .iter()
                .any(|d| d.finish_reason == Some(FinishReason::Stop))
        );
    }

    #[tokio::test]
    async fn empty_static_api_key_is_invalid_config() {
        let err = google(GoogleOptions::new("")).unwrap_err();
        assert!(matches!(
            err,
            RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn empty_resolver_result_fails_fast() {
        let mut opts = GoogleOptions::new("placeholder");
        opts.api_key = ApiKey::resolver(|| async { String::new() });
        opts.base_url = Some("http://127.0.0.1:1".to_owned());
        let provider = google(opts).unwrap();
        let err = provider
            .chat(user_request("m", "Hi"), RequestContext::new())
            .await
            .unwrap_err();
        assert!(err.to_string().contains("empty string"));
    }

    #[tokio::test]
    async fn json_resolver_result_is_never_sent_as_a_key() {
        for material in [
            "{\"identityProviderId\":\"x\"}",
            " \t{\"identityProviderId\":\"x\"}",
        ] {
            let server = MockServer::start().await;
            let mut opts = GoogleOptions::new("placeholder");
            opts.api_key = ApiKey::resolver(move || async move { material.to_owned() });
            opts.base_url = Some(server.uri());
            let provider = google(opts).unwrap();
            let err = provider
                .chat(user_request("m", "Hi"), RequestContext::new())
                .await
                .unwrap_err();
            assert!(matches!(
                &err,
                RouterError::Configuration {
                    subkind: ConfigurationErrorSubkind::InvalidConfig,
                    ..
                }
            ));
            assert!(!format!("{err} {err:?}").contains("identityProviderId"));
            assert!(server.received_requests().await.unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn rotating_resolver_chat_error_redacts_the_credential_sent() {
        assert_rotating_resolver_error_redaction(&rotating_resolver_fixtures(), false).await;
    }

    #[tokio::test]
    async fn rotating_resolver_stream_open_error_redacts_the_credential_sent() {
        assert_rotating_resolver_error_redaction(&rotating_resolver_fixtures(), true).await;
    }

    // ── error classification (gRPC status honored ahead of HTTP) ────────────

    #[tokio::test]
    async fn http_error_carries_status_message_and_retry_after() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(429)
                    .insert_header("Retry-After", "5")
                    .set_body_json(json!({ "error": {
                        "code": 429, "status": "RESOURCE_EXHAUSTED",
                        "message": "Resource has been exhausted (e.g. check quota)."
                    } })),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server, "k".into());
        let err = provider
            .chat(
                user_request("gemini-2.0-flash", "Hi"),
                RequestContext::new(),
            )
            .await
            .unwrap_err();
        match err {
            RouterError::Provider {
                subkind,
                status_code,
                retry_after_ms,
                message,
                ..
            } => {
                assert_eq!(subkind, ProviderErrorSubkind::RateLimit);
                assert_eq!(status_code, Some(429));
                assert_eq!(retry_after_ms, Some(5000));
                assert_eq!(message, "provider request failed with HTTP 429");
            }
            other => panic!("expected Provider, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn http_error_keeps_unknown_grpc_status_only_in_operator_upstream() {
        const SENTINEL: &str = "AIza-PROVIDER-CONTROLLED-STATUS-DO-NOT-LEAK";
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(429).set_body_json(json!({ "error": {
                "code": 429, "status": SENTINEL, "message": "quota"
            } })))
            .mount(&server)
            .await;

        let provider = provider_for(&server, "k".into());
        let err = provider
            .chat(user_request("m", "Hi"), RequestContext::new())
            .await
            .unwrap_err();
        let rendered = err.to_string();
        let safe = tokedex_core::errors::client_safe_error_message(&err, Default::default());
        let mut data = serde_json::to_value(err.to_data()).expect("serialize error data");
        let upstream = data
            .as_object_mut()
            .expect("error object")
            .remove("upstream")
            .expect("bounded operator upstream");
        assert!(upstream["body"].as_str().unwrap().contains(SENTINEL));
        let public_metadata = data.to_string();
        for surface in [&rendered, &safe, &public_metadata] {
            assert!(!surface.contains(SENTINEL), "status leaked: {surface}");
        }
        match err {
            RouterError::Provider {
                subkind,
                provider_type,
                ..
            } => {
                assert_eq!(subkind, ProviderErrorSubkind::RateLimit);
                assert_eq!(provider_type, None);
            }
            other => panic!("expected Provider, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn malformed_200_is_server_error_without_status() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "candidates": "nope" })))
            .mount(&server)
            .await;
        let provider = provider_for(&server, "k".into());
        let err = provider
            .chat(user_request("m", "Hi"), RequestContext::new())
            .await
            .unwrap_err();
        match err {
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

    // ── stream semantics: EOF rules + error envelope + cancellation ─────────

    #[tokio::test]
    async fn stream_eof_without_terminator_is_a_clean_close() {
        // Unlike OpenAI there is NO [DONE]; EOF after the finish frame is the
        // natural end — no premature-close error.
        let server = MockServer::start().await;
        let sse = "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Hello\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":8,\"candidatesTokenCount\":2,\"totalTokenCount\":10}}\n\n";
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream"),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server, "k".into());
        let mut stream = provider.stream(user_request("m", "Hi"), RequestContext::new());
        let mut saw_error = false;
        let mut usage_total = None;
        while let Some(item) = stream.next().await {
            match item {
                Ok(d) => {
                    if let Some(u) = d.usage {
                        usage_total = Some(u.total_tokens);
                    }
                }
                Err(_) => saw_error = true,
            }
        }
        assert!(!saw_error, "clean EOF must not surface an error");
        assert_eq!(usage_total, Some(10));
    }

    async fn stream_outcome(sse: &str) -> (Vec<ChatDelta>, Option<RouterError>) {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream"),
            )
            .mount(&server)
            .await;
        let provider = provider_for(&server, "k".into());
        let mut stream = provider.stream(user_request("m", "Hi"), RequestContext::new());
        let mut deltas = Vec::new();
        while let Some(item) = stream.next().await {
            match item {
                Ok(delta) => deltas.push(delta),
                Err(error) => return (deltas, Some(error)),
            }
        }
        (deltas, None)
    }

    fn invalid_response_message(error: Option<RouterError>) -> String {
        match error {
            Some(RouterError::Provider {
                invalid_response: true,
                message,
                ..
            }) => message,
            other => panic!("expected a Network error, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn stream_truncated_before_a_finish_reason_is_invalid_response() {
        let (deltas, error) = stream_outcome(
            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"partial\"}]}}]}\n\n",
        )
        .await;
        assert_eq!(
            deltas.len(),
            1,
            "the text before the truncation is published"
        );
        assert_eq!(
            invalid_response_message(error),
            "provider stream ended before its validated terminal"
        );
    }

    #[tokio::test]
    async fn stream_without_a_frame_is_invalid_response() {
        let (_, error) = stream_outcome("").await;
        assert_eq!(
            invalid_response_message(error),
            "provider stream ended before its validated terminal"
        );
    }

    #[tokio::test]
    async fn stream_blocked_prompt_is_safety_blocked() {
        let (_, error) =
            stream_outcome("data: {\"promptFeedback\":{\"blockReason\":\"SAFETY\"}}\n\n").await;
        match error {
            Some(RouterError::Provider {
                subkind: ProviderErrorSubkind::SafetyBlocked,
                status_code: Some(400),
                message,
                ..
            }) => assert_eq!(message, "google stream: provider blocked the prompt"),
            other => panic!("expected SafetyBlocked, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn stream_publishes_no_thought_signature() {
        let (deltas, error) = stream_outcome(
            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"why\",\"thought\":true,\"thoughtSignature\":\"c2ln\"},{\"text\":\"\",\"thoughtSignature\":\"c2lnMg==\"}]},\"finishReason\":\"STOP\"}]}\n\n",
        )
        .await;
        assert!(error.is_none(), "{error:?}");
        assert_eq!(deltas[0].reasoning.as_deref(), Some("why"));
        assert!(deltas.iter().all(|d| d.reasoning_signature.is_none()));
        assert_eq!(deltas.len(), 2, "the reasoning, then the terminal delta");
    }

    #[tokio::test]
    async fn chat_blocked_prompt_is_safety_blocked() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                json!({ "promptFeedback": { "blockReason": "PROHIBITED_CONTENT" } }),
            ))
            .mount(&server)
            .await;
        let err = provider_for(&server, "k".into())
            .chat(user_request("m", "Hi"), RequestContext::new())
            .await
            .unwrap_err();
        match err {
            RouterError::Provider {
                subkind: ProviderErrorSubkind::SafetyBlocked,
                status_code: Some(400),
                message,
                ..
            } => assert_eq!(message, "google: provider blocked the prompt"),
            other => panic!("expected SafetyBlocked, got {other:?}"),
        }
    }

    fn media_only(part: &Value) -> Value {
        json!({
            "candidates": [{ "content": { "role": "model", "parts": [part] }, "finishReason": "STOP", "index": 0 }],
            "usageMetadata": { "promptTokenCount": 1, "candidatesTokenCount": 1, "totalTokenCount": 2 }
        })
    }

    fn no_projection(error: Option<RouterError>) {
        assert!(
            matches!(
                error,
                Some(RouterError::Provider {
                    subkind: ProviderErrorSubkind::ServerError,
                    status_code: None,
                    invalid_response: true,
                    ..
                })
            ),
            "{error:?}"
        );
    }

    #[tokio::test]
    async fn chat_of_only_media_has_no_chat_projection() {
        for part in [
            json!({ "inlineData": { "mimeType": "image/png", "data": "AA==" } }),
            json!({ "fileData": { "mimeType": "image/png", "fileUri": "https://example.com/pixel.png" } }),
            json!({ "inlineData": { "mimeType": "image/png" } }),
        ] {
            let server = MockServer::start().await;
            Mock::given(method("POST"))
                .respond_with(ResponseTemplate::new(200).set_body_json(media_only(&part)))
                .mount(&server)
                .await;
            let result = provider_for(&server, "k".into())
                .chat(user_request("m", "Draw"), RequestContext::new())
                .await;
            no_projection(result.err());
        }
    }

    #[tokio::test]
    async fn stream_of_only_media_has_no_chat_projection() {
        let part = json!({ "inlineData": { "mimeType": "image/png", "data": "AA==" } });
        let (deltas, error) = stream_outcome(&format!("data: {}\n\n", media_only(&part))).await;
        assert!(deltas.is_empty(), "{deltas:?}");
        no_projection(error);
    }

    #[tokio::test]
    async fn chat_keep_raw_attaches_the_verbatim_body() {
        let server = MockServer::start().await;
        let raw = vanilla_google_response();
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(raw.clone()))
            .mount(&server)
            .await;
        let mut opts = GoogleOptions::new("k");
        opts.base_url = Some(server.uri());
        opts.keep_raw = true;
        let response = google(opts)
            .unwrap()
            .chat(user_request("m", "Hi"), RequestContext::new())
            .await
            .unwrap();
        assert_eq!(response.raw, Some(raw));
    }

    #[tokio::test]
    async fn stream_error_envelope_drops_upstream_prose_and_credential() {
        const CREDENTIAL: &str = "AIza-IN-BAND-SENTINEL-DO-NOT-LEAK";
        let server = MockServer::start().await;
        // One good frame, then the Google mid-stream error envelope (note: no
        // trailing blank line — the framer's trailing flush handles it).
        let sse = format!(
            "data: {{\"candidates\":[{{\"content\":{{\"parts\":[{{\"text\":\"partial\"}}]}},\"index\":0}}]}}\n\ndata: {{\"error\":{{\"code\":503,\"status\":\"UNAVAILABLE\",\"message\":\"upstream rejected {CREDENTIAL}\"}}}}\n"
        );
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200).set_body_raw(sse.into_bytes(), "text/event-stream"),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server, CREDENTIAL.into());
        let mut stream = provider.stream(user_request("m", "Hi"), RequestContext::new());
        let mut texts: Vec<String> = Vec::new();
        let mut terminal: Option<RouterError> = None;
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
        let err = terminal.expect("error envelope must surface");
        let rendered = err.to_string();
        let serialized = serde_json::to_string(&err.to_data()).expect("serialize error data");
        for surface in [&rendered, &serialized] {
            assert!(
                !surface.contains(CREDENTIAL),
                "credential leaked: {surface}"
            );
            assert!(
                !surface.contains("upstream rejected"),
                "upstream prose leaked: {surface}"
            );
        }
        match err {
            RouterError::Provider {
                subkind,
                status_code,
                message,
                ..
            } => {
                assert_eq!(subkind, ProviderErrorSubkind::ServerError);
                assert_eq!(status_code, None);
                assert_eq!(message, "google stream: upstream sent an error payload");
                assert!(
                    !message.contains(CREDENTIAL),
                    "credential leaked: {message}"
                );
                assert!(
                    !message.contains("upstream rejected"),
                    "prose leaked: {message}"
                );
            }
            other => panic!("expected ServerError, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn stream_malformed_json_drops_upstream_detail() {
        const UPSTREAM_DETAIL: &str = "SENTINEL-MALFORMED-STREAM-DETAIL";
        let server = MockServer::start().await;
        let sse = format!("data: {{\"secret\":\"{UPSTREAM_DETAIL}\"\n\n");
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200).set_body_raw(sse.into_bytes(), "text/event-stream"),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server, "k".into());
        let err = provider
            .stream(user_request("m", "Hi"), RequestContext::new())
            .next()
            .await
            .expect("malformed frame yields an item")
            .expect_err("malformed frame must fail");

        match err {
            RouterError::Provider { message, .. } => {
                assert_eq!(
                    message,
                    "google stream: upstream returned malformed JSON in SSE data"
                );
                assert!(
                    !message.contains(UPSTREAM_DETAIL),
                    "detail leaked: {message}"
                );
            }
            other => panic!("expected ServerError, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn chat_cancellation_classifies_as_network_abort() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(vanilla_google_response())
                    .set_delay(std::time::Duration::from_secs(10)),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server, "k".into());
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
        let sse = "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"x\"}]}}]}\n\n";
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream")
                    .set_delay(std::time::Duration::from_secs(10)),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server, "k".into());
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

    /// Google's error body is upstream prose and can quote rejected credentials.
    /// It is classification-only; the stored error message is fixed and safe.
    #[tokio::test]
    async fn http_error_discards_provider_prose() {
        const API_KEY: &str = "AIza-SENTINEL-DO-NOT-LEAK-9931";
        // A non-secret token in the same provider prose must not be retained.
        const BYSTANDER: &str = "request-id-abc123";

        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(400).set_body_json(serde_json::json!({
                "error": {
                    "code": 400,
                    "status": "INVALID_ARGUMENT",
                    "message": format!("API key not valid: {API_KEY}. Trace {BYSTANDER}."),
                }
            })))
            .mount(&server)
            .await;

        let mut opts = GoogleOptions::new(API_KEY);
        opts.base_url = Some(server.uri());
        let provider = google(opts).expect("provider builds");
        let err = provider
            .chat(
                user_request("gemini-1.5-flash", "Hi"),
                RequestContext::new(),
            )
            .await
            .expect_err("upstream rejected");

        let rendered = format!("{err}");
        let serialized = serde_json::to_string(&err.to_data()).expect("serialize");
        for surface in [&rendered, &serialized] {
            assert!(
                !surface.contains(API_KEY),
                "the credential survived: {surface}"
            );
        }
        assert!(
            !rendered.contains(BYSTANDER),
            "provider prose leaked: {rendered}"
        );
        assert_eq!(rendered, "provider request failed with HTTP 400");
    }
}
