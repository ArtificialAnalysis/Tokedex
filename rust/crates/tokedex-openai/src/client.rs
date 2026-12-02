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
const PROVIDER_NAME: &str = "openai";
const DEFAULT_BASE_URL: &str = "https://api.openai.com";
#[derive(Debug, Clone)]
pub struct OpenAiOptions {
    pub authorize: Option<tokedex_core::transport::RequestAuthorizer>,
    pub native_transport: Option<tokedex_core::transport::NativeTransport>,
    pub model_path_segments: Option<Vec<String>>,
    pub input_modalities: Option<Vec<tokedex_core::types::InputModality>>,
    pub fetch_document: Option<tokedex_core::documents::DocumentFetchOptions>,
    /// HTTP implementation shared by canonical and projected Chat execution.
    pub transport: Option<Arc<dyn tokedex_core::transport::HttpTransport>>,
    /// Native API selected for canonical and projected Chat execution.
    pub api: OpenAiApi,
    /// API key (static or per-request resolver). Required.
    pub api_key: ApiKey,
    /// Base URL override (OpenAI-compatible hosts). Trailing slashes trimmed.
    pub base_url: Option<String>,
    /// Default body args, laid beneath the caller's `providerOptions.openai`
    /// and `extra.openai`; like them, a default replaces a field the encoder
    /// writes.
    pub default_args: Option<Map<String, Value>>,
    /// Extra HTTP headers sent on every request.
    pub headers: Option<Vec<(String, String)>>,
    /// Attach the verbatim provider body as `ChatResponse.raw`.
    pub keep_raw: bool,
    /// Outbound metadata-lane namespace. Accepted so the gateway's
    /// `build_provider` can thread it uniformly; the OpenAI-direct populate
    /// (system_fingerprint / service_tier) is a deferred follow-on —
    /// currently accepted-and-ignored, exactly as the TS.
    pub metadata_namespace: Option<String>,
}

impl OpenAiOptions {
    /// Options with the given API key and every other knob defaulted.
    pub fn new(api_key: impl Into<ApiKey>) -> Self {
        Self {
            authorize: None,
            native_transport: None,
            model_path_segments: None,
            input_modalities: None,
            fetch_document: None,
            transport: None,
            api: OpenAiApi::Responses,
            api_key: api_key.into(),
            base_url: None,
            default_args: None,
            headers: None,
            keep_raw: false,
            metadata_namespace: None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum OpenAiApi {
    ChatCompletions,
    #[default]
    Responses,
}

impl Default for OpenAiOptions {
    fn default() -> Self {
        Self::new(ApiKey::resolver(|| async {
            std::env::var("OPENAI_API_KEY").unwrap_or_default()
        }))
    }
}

pub fn openai(opts: OpenAiOptions) -> Result<OpenAiProvider, RouterError> {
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
        if opts.api == OpenAiApi::Responses {
            "openai.responses"
        } else {
            "openai.chat-completions"
        },
        origin,
        Some(opts.api_key.clone()),
        opts.headers.as_ref(),
    )?;
    tokedex_codecs::input_admission::bind(
        &mut canonical,
        PROVIDER_NAME,
        if opts.api == OpenAiApi::Responses {
            "openai.responses"
        } else {
            "openai.chat-completions"
        },
        opts.input_modalities.as_deref(),
        true,
    )?;
    tokedex_codecs::canonical::bind_default_args(&mut canonical, opts.default_args.as_ref())?;
    if let Some(transport) = opts.transport.clone() {
        canonical.transport = transport;
    }
    if opts.api == OpenAiApi::ChatCompletions {
        canonical.document_fetch = opts.fetch_document.clone();
    }
    canonical.bind_transport_policy(
        opts.authorize.clone(),
        opts.native_transport.clone(),
        opts.model_path_segments.clone(),
        false,
    );
    let mut chat = if opts.api == OpenAiApi::ChatCompletions {
        canonical.clone()
    } else {
        tokedex_codecs::canonical::native_client(
            PROVIDER_NAME,
            PROVIDER_NAME,
            "openai.chat-completions",
            origin,
            Some(opts.api_key.clone()),
            opts.headers.as_ref(),
        )?
    };
    if opts.api == OpenAiApi::Responses {
        tokedex_codecs::input_admission::bind(
            &mut chat,
            PROVIDER_NAME,
            "openai.chat-completions",
            opts.input_modalities.as_deref(),
            true,
        )?;
        tokedex_codecs::canonical::bind_default_args(&mut chat, opts.default_args.as_ref())?;
    }
    chat.bind_transport_policy(
        opts.authorize.clone(),
        opts.native_transport.clone(),
        opts.model_path_segments.clone(),
        false,
    );
    chat.transport = canonical.transport.clone();
    chat.document_fetch = opts.fetch_document.clone();
    Ok(OpenAiProvider {
        inner: Arc::new(Inner {
            canonical,
            chat,
            capabilities: openai_capabilities(),
            keep_raw: opts.keep_raw,
            metadata_namespace: opts.metadata_namespace,
        }),
    })
}
fn openai_capabilities() -> CapabilitySet {
    [
        ProviderCapability::Streaming,
        ProviderCapability::ToolCalling,
        ProviderCapability::ParallelToolCalls,
        ProviderCapability::StructuredOutput,
        ProviderCapability::Vision,
        ProviderCapability::Reasoning,
        ProviderCapability::MultipleSystemMessages,
    ]
    .into_iter()
    .collect()
}
#[derive(Clone)]
pub struct OpenAiProvider {
    inner: Arc<Inner>,
}
struct Inner {
    canonical: CanonicalClient,
    chat: CanonicalClient,
    capabilities: CapabilitySet,
    keep_raw: bool,
    metadata_namespace: Option<String>,
}
impl std::fmt::Debug for OpenAiProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OpenAiProvider")
            .field("provider", &self.inner.canonical.provider)
            .finish_non_exhaustive()
    }
}
#[async_trait]
impl Provider for OpenAiProvider {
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
    use tokedex_core::errors::NetworkErrorSubkind;

    use std::sync::atomic::{AtomicU32, Ordering};

    use tokedex_test_suite::run_rotating_resolver::{
        RotatingResolverFixtures, assert_rotating_resolver_error_redaction,
    };

    use serde_json::json;
    use tokedex_core::chat::{ChatCallOptions, chat};
    use tokedex_core::errors::ProviderErrorSubkind;
    use tokedex_core::retry::RetryPolicy;
    use tokedex_core::router::{Route, RouterConfig, create_router};
    use tokedex_core::types::{ChatDelta, Message, MessageContent, MetadataBag};
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, Request, ResponseTemplate};

    fn vanilla_openai_response() -> Value {
        json!({
            "id": "chatcmpl-vanilla",
            "object": "chat.completion",
            "model": "gpt-4o-mini-2024-07-18",
            "choices": [
                { "index": 0, "finish_reason": "stop", "message": { "role": "assistant", "content": "hello" } }
            ],
            "usage": { "prompt_tokens": 4, "completion_tokens": 1, "total_tokens": 5 }
        })
    }

    fn provider_for(server: &MockServer, api_key: ApiKey) -> OpenAiProvider {
        let mut opts = OpenAiOptions::new("placeholder");
        opts.api_key = api_key;
        opts.base_url = Some(server.uri());
        openai(opts).expect("provider builds")
    }

    fn user_request(model: &str, text: &str) -> ChatRequest {
        ChatRequest::builder()
            .model(model)
            .messages(vec![Message::User {
                content: MessageContent::Text(text.into()),
            }])
            .build()
    }

    async fn first_request_body(server: &MockServer) -> Value {
        let requests = server.received_requests().await.expect("recording on");
        let first: &Request = requests.first().expect("≥1 request");
        serde_json::from_slice(&first.body).expect("JSON body")
    }

    fn zero_backoff(max_attempts: u32) -> RetryPolicy {
        RetryPolicy {
            max_attempts,
            initial_backoff_ms: 0,
            max_backoff_ms: 0,
            backoff_multiplier: 1.0,
            jitter: 0.0,
        }
    }

    // Glue for the shared rotating-resolver redaction harness — wire data and
    // assertions live in tokedex-test-suite / credential-redaction.json.
    fn rotating_resolver_fixtures() -> RotatingResolverFixtures {
        RotatingResolverFixtures {
            vector_key: "openai",
            model: "gpt-4o-mini",
            wrap_message: |message| json!({ "error": { "message": message } }),
            make_provider: Box::new(|resolver, base_url| {
                let mut opts = OpenAiOptions::new("placeholder");
                opts.api_key = ApiKey::Resolver(resolver);
                opts.base_url = Some(base_url.to_owned());
                Arc::new(openai(opts).expect("provider builds"))
            }),
        }
    }

    // ── happy path (port of client.test.ts) ─────────────────────────────────

    #[tokio::test]
    async fn prompt_cache_scope_covers_responses_defaults_and_raw_extension_refusal() {
        use futures::StreamExt;
        for defaults in [false, true] {
            for streaming in [false, true] {
                let server = MockServer::start().await;
                let mut options = OpenAiOptions::new("fixture-credential");
                options.api = OpenAiApi::Responses;
                options.base_url = Some(server.uri());
                if defaults {
                    options.default_args = Some(Map::from_iter([(
                        "prompt_cache_key".into(),
                        json!("fixture-client-key"),
                    )]));
                }
                let provider = openai(options).unwrap();
                let mut request = json!({"model":"fixture-upstream","input":"hello"});
                if !defaults {
                    request["extensions"] =
                        json!({"openai.responses":{"prompt_cache_key":"fixture-client-key"}});
                }
                let request =
                    tokedex_core::ir::CanonicalResponseRequest::from_value(request).unwrap();
                let mut keys = Vec::new();
                for scope in [
                    Some("fixture-owner-one"),
                    Some("fixture-owner-one"),
                    Some("fixture-owner-two"),
                    None,
                ] {
                    let context = RequestContext {
                        prompt_cache_scope: scope.map(str::to_owned),
                        ..Default::default()
                    };
                    let before = server.received_requests().await.unwrap().len();
                    let error = if streaming {
                        provider
                            .stream_events(request.clone(), context.into())
                            .next()
                            .await
                            .unwrap()
                            .unwrap_err()
                    } else {
                        provider
                            .invoke(request.clone(), context.into())
                            .await
                            .unwrap_err()
                    };
                    let calls = server.received_requests().await.unwrap();
                    if !defaults {
                        assert!(
                            matches!(error, RouterError::FidelityError { .. }),
                            "{error}"
                        );
                        assert_eq!(calls.len(), before);
                    } else if scope.is_none() {
                        assert!(
                            matches!(error, RouterError::Configuration { .. }),
                            "{error}"
                        );
                        assert_eq!(calls.len(), before);
                    } else {
                        let body: Value =
                            serde_json::from_slice(&calls.last().unwrap().body).unwrap();
                        keys.push(body["prompt_cache_key"].clone());
                    }
                }
                if defaults {
                    assert_eq!(keys[0].as_str().unwrap().len(), 64);
                    assert_eq!(keys[0], keys[1]);
                    assert_ne!(keys[0], keys[2]);
                }
            }
        }
    }

    #[tokio::test]
    async fn prompt_cache_scope_covers_chat_defaults_and_passthrough() {
        use futures::StreamExt;
        for defaults in [false, true] {
            for streaming in [false, true] {
                let server = MockServer::start().await;
                Mock::given(method("POST"))
                    .respond_with(
                        ResponseTemplate::new(400)
                            .set_body_json(json!({"error":{"message":"fixture rejection"}})),
                    )
                    .mount(&server)
                    .await;
                let mut opts = OpenAiOptions::new("fixture-credential");
                opts.api = OpenAiApi::ChatCompletions;
                opts.base_url = Some(server.uri());
                let options =
                    Map::from_iter([("prompt_cache_key".into(), json!("fixture-client-key"))]);
                if defaults {
                    opts.default_args = Some(options.clone());
                }
                let provider = openai(opts).unwrap();
                let mut request = user_request("fixture-upstream", "hello");
                if !defaults {
                    request.provider_options = Some(std::collections::BTreeMap::from([(
                        "openai".into(),
                        options,
                    )]));
                }
                let mut keys = Vec::new();
                for scope in [
                    Some("fixture-owner-one"),
                    Some("fixture-owner-one"),
                    Some("fixture-owner-two"),
                    None,
                ] {
                    let context = RequestContext {
                        prompt_cache_scope: scope.map(str::to_owned),
                        ..Default::default()
                    };
                    let before = server.received_requests().await.unwrap().len();
                    let error = if streaming {
                        provider
                            .stream(request.clone(), context)
                            .next()
                            .await
                            .unwrap()
                            .unwrap_err()
                    } else {
                        provider.chat(request.clone(), context).await.unwrap_err()
                    };
                    let calls = server.received_requests().await.unwrap();
                    if scope.is_none() {
                        assert!(matches!(error, RouterError::Configuration { .. }));
                        assert_eq!(calls.len(), before);
                    } else {
                        let body: Value =
                            serde_json::from_slice(&calls.last().unwrap().body).unwrap();
                        keys.push(body["prompt_cache_key"].clone());
                    }
                }
                assert_eq!(keys[0].as_str().unwrap().len(), 64);
                assert_eq!(keys[0], keys[1]);
                assert_ne!(keys[0], keys[2]);
            }
        }
    }

    #[tokio::test]
    async fn prompt_cache_scope_covers_final_http_bodies() {
        use futures::StreamExt;
        for api in [OpenAiApi::ChatCompletions, OpenAiApi::Responses] {
            for streaming in [false, true] {
                let server = MockServer::start().await;
                Mock::given(method("POST"))
                    .respond_with(
                        ResponseTemplate::new(400)
                            .set_body_json(json!({"error":{"message":"fixture rejection"}})),
                    )
                    .mount(&server)
                    .await;
                let mut opts = OpenAiOptions::new("fixture-credential");
                opts.api = api;
                opts.base_url = Some(server.uri());
                let provider = openai(opts).unwrap();
                let mut values = Vec::new();
                for (scope, key) in [
                    (Some("fixture-owner-one"), Some("fixture-client-key")),
                    (Some("fixture-owner-one"), Some("fixture-client-key")),
                    (Some("fixture-owner-two"), Some("fixture-client-key")),
                    (Some("fixture-owner-one"), Some("fixture-other-key")),
                    (Some("fixture-owner-one"), None),
                    (None, None),
                    (None, Some("fixture-client-key")),
                ] {
                    let mut value = json!({"model":"fixture-upstream","input":"hello"});
                    if let Some(key) = key {
                        value["promptCache"] = json!({"key":key});
                    }
                    let request =
                        tokedex_core::ir::CanonicalResponseRequest::from_value(value).unwrap();
                    let context = RequestContext {
                        prompt_cache_scope: scope.map(str::to_owned),
                        ..Default::default()
                    };
                    let before = server.received_requests().await.unwrap().len();
                    let error = if streaming {
                        provider
                            .stream_events(request, context.into())
                            .next()
                            .await
                            .unwrap()
                            .unwrap_err()
                    } else {
                        provider.invoke(request, context.into()).await.unwrap_err()
                    };
                    if scope.is_none() && key.is_some() {
                        assert!(matches!(error, RouterError::Configuration { .. }));
                        assert_eq!(server.received_requests().await.unwrap().len(), before);
                    } else {
                        let calls = server.received_requests().await.unwrap();
                        let body: Value =
                            serde_json::from_slice(&calls.last().unwrap().body).unwrap();
                        values.push(body["prompt_cache_key"].clone());
                    }
                }
                assert_eq!(values[0].as_str().unwrap().len(), 64);
                assert_eq!(values[0], values[1]);
                assert_ne!(values[0], values[2]);
                assert_ne!(values[0], values[3]);
                assert!(values[4].is_null());
                assert!(values[5].is_null());
            }
        }
    }

    #[tokio::test]
    async fn posts_translated_body_with_auth_headers_via_router() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .and(header("Authorization", "Bearer sk-test"))
            .and(header("Content-Type", "application/json"))
            .respond_with(ResponseTemplate::new(200).set_body_json(vanilla_openai_response()))
            .mount(&server)
            .await;

        let provider = provider_for(&server, "sk-test".into());
        let router = create_router(RouterConfig {
            routes: vec![Route {
                deployment_id: None,
                provider: Arc::new(provider),
                model: "gpt-4o-mini".into(),
                tags: None,
            }],
            hooks: vec![],
            sinks: vec![],
            observers: vec![],
            retries: None,
        })
        .unwrap();

        let response = chat(&router, "Hi", ChatCallOptions::default())
            .await
            .unwrap();
        assert_eq!(response.text, "hello");
        assert_eq!(response.usage.input_tokens, 4);
        assert_eq!(response.usage.output_tokens, 1);
        assert_eq!(response.provider, "openai");

        // Exact body: translated request + the provider-owned `stream: false`.
        let body = first_request_body(&server).await;
        assert_eq!(
            body,
            json!({
                "model": "gpt-4o-mini",
                "messages": [{ "role": "user", "content": "Hi" }],
                "stream": false
            })
        );
    }

    #[tokio::test]
    async fn empty_static_api_key_is_invalid_config_at_construction() {
        let err = openai(OpenAiOptions::new("")).unwrap_err();
        assert!(matches!(
            err,
            RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                ..
            }
        ));
        assert!(err.to_string().contains("apiKey is required"));
    }

    // Regression: a malformed extra header (a `\n` in the value) must fail
    // construction as a redacted config error rather than being silently
    // dropped at request time — the message names the header but not the value.
    #[tokio::test]
    async fn malformed_extra_header_is_invalid_config_at_construction() {
        let mut opts = OpenAiOptions::new("sk-live");
        opts.headers = Some(vec![(
            "X-Secret".into(),
            "value\nwith-injected: header".into(),
        )]);
        let err = openai(opts).unwrap_err();
        match err {
            RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                ref message,
                ..
            } => {
                assert!(message.contains("X-Secret"), "names the header: {message}");
                assert!(
                    !message.contains("with-injected"),
                    "must not leak the value: {message}"
                );
            }
            other => panic!("expected Configuration/InvalidConfig, got {other:?}"),
        }
    }

    // ── error mapping ────────────────────────────────────────────────────────

    #[tokio::test]
    async fn maps_401_to_authentication_with_status() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(401)
                    .set_body_json(json!({ "error": { "message": "Incorrect API key provided" } })),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server, "sk-bad".into());
        let err = provider
            .chat(user_request("gpt-4o-mini", "go"), RequestContext::new())
            .await
            .unwrap_err();
        match err {
            RouterError::Provider {
                subkind,
                status_code,
                message,
                ..
            } => {
                assert_eq!(subkind, ProviderErrorSubkind::Authentication);
                assert_eq!(status_code, Some(401));
                assert_eq!(message, "provider request failed with HTTP 401");
            }
            other => panic!("expected Provider, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn retries_429_then_succeeds_through_router() {
        let server = MockServer::start().await;
        // First call → 429; afterwards → success. wiremock: mount the 429 with
        // an expect(1) consume-once via `up_to_n_times`.
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(429)
                    .insert_header("Retry-After", "0")
                    .set_body_json(json!({ "error": { "message": "rate limited" } })),
            )
            .up_to_n_times(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(vanilla_openai_response()))
            .mount(&server)
            .await;

        let provider = provider_for(&server, "sk-test".into());
        let router = create_router(RouterConfig {
            routes: vec![Route {
                deployment_id: None,
                provider: Arc::new(provider),
                model: "gpt-4o-mini".into(),
                tags: None,
            }],
            hooks: vec![],
            sinks: vec![],
            observers: vec![],
            retries: Some(zero_backoff(2)),
        })
        .unwrap();

        let response = chat(&router, "go", ChatCallOptions::default())
            .await
            .unwrap();
        assert_eq!(response.text, "hello");
        assert_eq!(
            server.received_requests().await.unwrap().len(),
            2,
            "one 429 + one success"
        );
    }

    #[tokio::test]
    async fn rate_limit_exhausted_surfaces_classified_error() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(429)
                    .set_body_json(json!({ "error": { "message": "slow down" } })),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server, "sk-test".into());
        let router = create_router(RouterConfig {
            routes: vec![Route {
                deployment_id: None,
                provider: Arc::new(provider),
                model: "gpt-4o-mini".into(),
                tags: None,
            }],
            hooks: vec![],
            sinks: vec![],
            observers: vec![],
            retries: Some(zero_backoff(2)),
        })
        .unwrap();

        let err = chat(&router, "go", ChatCallOptions::default())
            .await
            .unwrap_err();
        assert!(
            matches!(
                err,
                RouterError::Provider {
                    subkind: ProviderErrorSubkind::RateLimit,
                    status_code: Some(429),
                    ..
                }
            ),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn malformed_200_response_is_server_error_without_status() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "id": "x" })))
            .mount(&server)
            .await;

        let provider = provider_for(&server, "sk-test".into());
        let err = provider
            .chat(user_request("gpt-4o-mini", "go"), RequestContext::new())
            .await
            .unwrap_err();
        match err {
            RouterError::Provider {
                subkind,
                status_code,
                message,
                ..
            } => {
                assert_eq!(subkind, ProviderErrorSubkind::ServerError);
                assert_eq!(status_code, None, "200 must not be attached");
                assert_eq!(
                    message,
                    "provider returned an invalid canonical response (shape)"
                );
            }
            other => panic!("expected Provider, got {other:?}"),
        }
    }

    // ── lazy apiKey resolver ─────────────────────────────────────────────────

    #[tokio::test]
    async fn rotating_resolver_chat_error_redacts_the_credential_sent() {
        assert_rotating_resolver_error_redaction(&rotating_resolver_fixtures(), false).await;
    }

    #[tokio::test]
    async fn rotating_resolver_stream_open_error_redacts_the_credential_sent() {
        assert_rotating_resolver_error_redaction(&rotating_resolver_fixtures(), true).await;
    }

    #[tokio::test]
    async fn resolver_invoked_per_request_with_rotation() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(vanilla_openai_response()))
            .mount(&server)
            .await;

        let counter = Arc::new(AtomicU32::new(0));
        let counter_in = Arc::clone(&counter);
        let key = ApiKey::resolver(move || {
            let n = counter_in.fetch_add(1, Ordering::SeqCst) + 1;
            async move { format!("sk-rotated-{n}") }
        });
        let provider = provider_for(&server, key);

        provider
            .chat(user_request("gpt-4o-mini", "Hi"), RequestContext::new())
            .await
            .unwrap();
        provider
            .chat(
                user_request("gpt-4o-mini", "Hi again"),
                RequestContext::new(),
            )
            .await
            .unwrap();

        assert_eq!(
            counter.load(Ordering::SeqCst),
            2,
            "resolved once per request"
        );
        let requests = server.received_requests().await.unwrap();
        let auth = |i: usize| {
            requests[i]
                .headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_owned()
        };
        assert_eq!(auth(0), "Bearer sk-rotated-1");
        assert_eq!(auth(1), "Bearer sk-rotated-2");
    }

    #[tokio::test]
    async fn empty_resolver_result_fails_fast_as_invalid_config() {
        let server = MockServer::start().await;
        let mut opts = OpenAiOptions::new("placeholder");
        opts.api_key = ApiKey::resolver(|| async { String::new() });
        opts.base_url = Some(server.uri());
        let provider = openai(opts).unwrap();
        let err = provider
            .chat(user_request("gpt-4o-mini", "Hi"), RequestContext::new())
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                ..
            }
        ));
        assert!(err.to_string().contains("empty string"));
        assert!(server.received_requests().await.unwrap().is_empty());
    }

    // ── defaults + stream_options merges ─────────────────────────────────────

    #[tokio::test]
    async fn stream_honors_user_include_usage_override() {
        let server = MockServer::start().await;
        let sse = "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"x\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream"),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server, "sk-test".into());
        let mut bag = MetadataBag::new();
        let mut openai_slot = Map::new();
        openai_slot.insert(
            "stream_options".to_owned(),
            json!({ "include_usage": false }),
        );
        bag.insert("openai".to_owned(), openai_slot);
        let request = ChatRequest::builder()
            .model("gpt-4o-mini")
            .messages(vec![Message::User {
                content: MessageContent::Text("Hi".into()),
            }])
            .provider_options(bag)
            .build();

        let mut stream = provider.stream(request, RequestContext::new());
        while let Some(item) = stream.next().await {
            item.expect("happy path");
        }
        let body = first_request_body(&server).await;
        assert_eq!(
            body["stream_options"],
            json!({ "include_usage": false }),
            "explicit user override honored"
        );
    }

    // ── stream client semantics ([DONE] / premature close) ──────────────────

    #[tokio::test]
    async fn stream_truncated_success_is_an_invalid_provider_response() {
        let server = MockServer::start().await;
        // One valid record, then the body ends WITHOUT `data: [DONE]`.
        let sse = "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial\"}}]}\n\n";
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream"),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server, "sk-test".into());
        let mut stream = provider.stream(user_request("gpt-4o-mini", "Hi"), RequestContext::new());
        let mut texts = Vec::new();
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
        assert_eq!(
            texts,
            vec!["partial".to_owned()],
            "delta before the failure"
        );
        let err = terminal.expect("premature close must surface an error");
        match err {
            RouterError::Provider {
                invalid_response: true,
                message,
                ..
            } => assert_eq!(
                message,
                "provider stream ended before its validated terminal"
            ),
            other => panic!("expected Network error, got {other:?}"),
        }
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
        let provider = provider_for(&server, "sk-test".into());
        let mut stream = provider.stream(user_request("gpt-4o-mini", "Hi"), RequestContext::new());
        let mut deltas = Vec::new();
        while let Some(item) = stream.next().await {
            match item {
                Ok(delta) => deltas.push(delta),
                Err(e) => return (deltas, Some(e)),
            }
        }
        (deltas, None)
    }

    #[tokio::test]
    async fn stream_done_before_a_finish_reason_is_an_invalid_provider_response() {
        let (deltas, err) = stream_outcome(
            "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"x\"}}]}\n\ndata: [DONE]\n\n",
        )
        .await;
        assert_eq!(deltas.len(), 1);
        match err {
            Some(RouterError::Provider {
                invalid_response: true,
                message,
                ..
            }) => assert_eq!(
                message,
                "provider stream ended before its validated terminal"
            ),
            other => panic!("expected Network error, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn stream_closed_after_a_finish_reason_without_done_succeeds() {
        let (deltas, err) = stream_outcome(
            "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"x\"},\"finish_reason\":\"length\"}]}\n\n",
        )
        .await;
        assert!(err.is_none(), "{err:?}");
        assert_eq!(
            deltas.last().and_then(|d| d.finish_reason),
            Some(tokedex_core::finish_reason::FinishReason::Length)
        );
    }

    #[tokio::test]
    async fn stream_auth_error_chunk_keeps_its_subkind() {
        for (error, subkind) in [
            (
                "{\"type\":\"authentication_error\"}",
                ProviderErrorSubkind::Authentication,
            ),
            (
                "{\"code\":\"invalid_api_key\"}",
                ProviderErrorSubkind::Authentication,
            ),
            (
                "{\"code\":\"insufficient_permissions\"}",
                ProviderErrorSubkind::PermissionDenied,
            ),
        ] {
            let (_, err) = stream_outcome(&format!("data: {{\"error\":{error}}}\n\n")).await;
            match err {
                Some(RouterError::Provider {
                    subkind: got,
                    message,
                    ..
                }) => {
                    assert_eq!(got, subkind);
                    assert_eq!(message, "openai stream: upstream sent an error event");
                }
                other => panic!("expected Provider error, got {other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn keep_raw_attaches_the_verbatim_body() {
        let server = MockServer::start().await;
        let mut raw = vanilla_openai_response();
        raw["system_fingerprint"] = json!("fp_1");
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(raw.clone()))
            .mount(&server)
            .await;
        let mut opts = OpenAiOptions::new("sk-test");
        opts.base_url = Some(server.uri());
        opts.keep_raw = true;
        let response = openai(opts)
            .unwrap()
            .chat(user_request("gpt-4o-mini", "Hi"), RequestContext::new())
            .await
            .unwrap();
        assert_eq!(response.raw, Some(raw));
    }

    #[tokio::test]
    async fn several_candidates_are_refused_before_dispatch() {
        let server = MockServer::start().await;
        let provider = provider_for(&server, "sk-test".into());
        let mut bag = MetadataBag::new();
        bag.insert(
            "openai".to_owned(),
            json!({ "n": 2 }).as_object().unwrap().clone(),
        );
        let request = ChatRequest::builder()
            .model("gpt-4o-mini")
            .messages(vec![Message::User {
                content: MessageContent::Text("Hi".into()),
            }])
            .provider_options(bag)
            .build();
        let err = provider
            .chat(request, RequestContext::new())
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::UnsupportedRequest,
                ..
            }
        ));
        assert!(server.received_requests().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn stream_malformed_json_yields_server_error() {
        let server = MockServer::start().await;
        let sse = "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"}}]}\n\ndata: {malformed\n\ndata: [DONE]\n\n";
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream"),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server, "sk-test".into());
        let mut stream = provider.stream(user_request("gpt-4o-mini", "Hi"), RequestContext::new());
        let mut saw_ok_delta = false;
        let mut terminal: Option<RouterError> = None;
        while let Some(item) = stream.next().await {
            match item {
                Ok(d) => saw_ok_delta = saw_ok_delta || d.text.is_some(),
                Err(e) => {
                    terminal = Some(e);
                    break;
                }
            }
        }
        assert!(saw_ok_delta);
        let err = terminal.expect("malformed JSON must surface");
        assert!(
            matches!(
                err,
                RouterError::Provider {
                    subkind: ProviderErrorSubkind::ServerError,
                    status_code: None,
                    ..
                }
            ),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn stream_http_error_before_first_byte_is_classified() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(429)
                    .insert_header("Retry-After", "5")
                    .set_body_json(json!({ "error": { "message": "Rate limit reached" } })),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server, "sk-test".into());
        let mut stream = provider.stream(user_request("gpt-4o-mini", "Hi"), RequestContext::new());
        let first = stream.next().await.expect("one item");
        match first {
            Err(RouterError::Provider {
                subkind,
                status_code,
                retry_after_ms,
                ..
            }) => {
                assert_eq!(subkind, ProviderErrorSubkind::RateLimit);
                assert_eq!(status_code, Some(429));
                assert_eq!(retry_after_ms, Some(5000));
            }
            other => panic!("expected classified Provider error, got {other:?}"),
        }
        assert!(stream.next().await.is_none(), "terminal");
    }

    // ── cancellation → Network{Abort} (the classification obligation that
    //    moved DOWN from the TS errorToData into each provider) ──────────────

    #[tokio::test]
    #[ignore = "manual timing test"]
    async fn chat_cancellation_mid_flight_classifies_as_network_abort() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(vanilla_openai_response())
                    .set_delay(std::time::Duration::from_secs(10)),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server, "sk-test".into());
        let ctx = RequestContext::new();
        let cancel = ctx.cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            cancel.cancel();
        });

        let started = std::time::Instant::now();
        let err = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            provider.chat(user_request("gpt-4o-mini", "Hi"), ctx),
        )
        .await
        .expect("chat must terminate promptly on cancellation")
        .expect_err("cancelled request must fail");

        assert!(
            matches!(
                err,
                RouterError::Network {
                    subkind: NetworkErrorSubkind::Abort,
                    ..
                }
            ),
            "expected Network{{Abort}}, got {err:?}"
        );
        assert!(
            started.elapsed() < std::time::Duration::from_secs(2),
            "abort should be prompt, took {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn stream_cancellation_mid_flight_classifies_as_network_abort() {
        let server = MockServer::start().await;
        let sse = "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"x\"}}]}\n\ndata: [DONE]\n\n";
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw(sse.as_bytes().to_vec(), "text/event-stream")
                    .set_delay(std::time::Duration::from_secs(10)),
            )
            .mount(&server)
            .await;

        let provider = provider_for(&server, "sk-test".into());
        let ctx = RequestContext::new();
        let cancel = ctx.cancel.clone();
        let mut stream = provider.stream(user_request("gpt-4o-mini", "Hi"), ctx);
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            cancel.cancel();
        });

        let first = tokio::time::timeout(std::time::Duration::from_secs(3), stream.next())
            .await
            .expect("stream must terminate promptly on cancellation")
            .expect("one terminal item");
        assert!(
            matches!(
                first,
                Err(RouterError::Network {
                    subkind: NetworkErrorSubkind::Abort,
                    ..
                })
            ),
            "expected terminal Network{{Abort}}, got {first:?}"
        );
        assert!(
            stream.next().await.is_none(),
            "stream is terminal after abort"
        );
    }
}
