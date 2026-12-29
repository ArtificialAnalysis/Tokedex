//! HTTP transport for a Router backed by a Tokedex gateway.
use crate::{Error, RequestOptions};
use futures::{Stream, StreamExt};
use indexmap::IndexMap;
use reqwest::Url;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::{collections::BTreeMap, pin::Pin, sync::Arc};
use tokedex_core::{
    errors::{ConfigurationErrorSubkind, RouterError},
    transport::{
        HttpMethod, HttpRequest, HttpResponse, HttpTransport, ReqwestTransport,
        classify_http_failure,
    },
};

/// Receives public gateway response headers before the status or body is consumed.
pub type ResponseHeadersObserver = Arc<dyn Fn(&BTreeMap<String, String>) + Send + Sync>;

/// Gateway connection settings. Provider credentials belong to the gateway.
#[derive(Clone)]
pub struct GatewayOptions {
    /// HTTP(S) gateway URL, including any deployment path prefix.
    pub base_url: String,
    /// Gateway credential.
    pub api_key: String,
    /// Optional shared HTTP transport.
    pub transport: Option<Arc<dyn HttpTransport>>,
    /// Default gateway request headers, in the order they were set. Per-call values
    /// override names case-insensitively. Names that differ only in case are one
    /// header, as on a call: the provider pin and order values join in that order.
    pub headers: IndexMap<String, String>,
    /// Observe public request IDs, routing, fidelity, limits and retry metadata on every gateway response.
    pub on_response_headers: Option<ResponseHeadersObserver>,
    /// The providers each model's calls prefer, most preferred first, keyed by the
    /// exact public model id a call names; sent as `x-tokedex-provider-order`. A
    /// call's own order replaces it, and it replaces a default header.
    pub provider_order: BTreeMap<String, Vec<String>>,
}
#[derive(Clone)]
pub(crate) struct Gateway {
    pub(crate) base: Url,
    pub(crate) key: String,
    pub(crate) transport: Arc<dyn HttpTransport>,
    on_response_headers: Option<ResponseHeadersObserver>,
    headers: BTreeMap<String, String>,
    provider_order: BTreeMap<String, Vec<String>>,
}
pub(crate) fn invalid(message: &str) -> RouterError {
    RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::InvalidConfig,
        message: message.into(),
        source: None,
    }
}
impl std::fmt::Debug for GatewayOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GatewayOptions")
            .field("base_url", &self.base_url)
            .field("api_key", &"[REDACTED]")
            .field("transport", &self.transport.is_some())
            .field("provider_order", &self.provider_order)
            .finish()
    }
}
impl GatewayOptions {
    /// Connect through the default transport using a gateway-issued credential.
    pub fn new(base_url: impl Into<String>, api_key: impl Into<String>) -> Self {
        Self {
            base_url: base_url.into(),
            api_key: api_key.into(),
            transport: None,
            headers: Default::default(),
            on_response_headers: None,
            provider_order: Default::default(),
        }
    }
    /// The providers calls on `model` prefer, most preferred first, as the
    /// `provider_order` field holds them.
    #[must_use]
    pub fn provider_order<I, S>(mut self, model: impl Into<String>, providers: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.provider_order.insert(
            model.into(),
            providers.into_iter().map(Into::into).collect(),
        );
        self
    }
}

fn public_request_header(name: &str) -> bool {
    matches!(
        name,
        "anthropic-beta"
            | "anthropic-version"
            | "x-tokedex-fidelity-policy"
            | "x-tokedex-provider"
            | "x-tokedex-provider-order"
            | "x-tokedex-trace"
            | "x-tokedex-trace-enabled"
            | "x-tokedex-trace-text"
            | "x-tokedex-trace-id"
            | "x-tokedex-trajectory-id"
            | "x-tokedex-project"
            | "x-tokedex-project-id"
            | "x-tokedex-project-name"
            | "x-tokedex-tags"
            | "x-claude-code-session-id"
            | "session-id"
            | "thread-id"
            | "x-opencode-session"
            | "x-grok-session-id"
            | "x-vibe-session-id"
            | "x-mirror-session-id"
            | "agent-session-id"
            | "x-litellm-session-id"
            | "helicone-session-id"
            | "x-session-id"
    )
}

/// The public request headers among `headers`, by lowercase name. Names that
/// differ only in case are one header: the provider pin and order headers join
/// their values in order, as repeated header lines are read, and any other
/// header keeps its last value.
fn public_headers(headers: &IndexMap<String, String>) -> BTreeMap<String, String> {
    let mut public: BTreeMap<String, String> = headers
        .iter()
        .filter(|(name, _)| public_request_header(&name.to_ascii_lowercase()))
        .map(|(name, value)| (name.to_ascii_lowercase(), value.clone()))
        .collect();
    for name in [
        tokedex_engine::PROVIDER_PIN_HEADER,
        tokedex_engine::PROVIDER_ORDER_HEADER,
    ] {
        if let Some(value) = crate::options::joined_header(headers, name) {
            public.insert(name.into(), value);
        }
    }
    public
}

fn public_response_header(name: &str) -> bool {
    matches!(
        name,
        "x-tokedex-request-id"
            | "x-request-id"
            | "request-id"
            | "x-tokedex-provider"
            | "x-tokedex-model"
            | "x-tokedex-deployment"
            | "x-tokedex-strategy"
            | "x-tokedex-strategy-evidence"
            | "x-tokedex-trust"
            | "x-tokedex-fidelity-policy"
            | "x-tokedex-fidelity-v1"
            | "x-tokedex-token-count"
            | "x-tokedex-budget-limit-usd"
            | "x-tokedex-budget-remaining-usd"
            | "x-tokedex-budget-reset"
            | "x-tokedex-budget-scope"
            | "x-tokedex-budget-window"
            | "x-tokedex-ratelimit-limit"
            | "x-tokedex-ratelimit-remaining"
            | "x-tokedex-ratelimit-reset-ms"
            | "x-tokedex-local-provider"
            | "x-should-retry"
            | "retry-after-ms"
            | "retry-after"
    )
}

impl Gateway {
    pub(crate) fn new(options: GatewayOptions) -> Result<Self, RouterError> {
        let mut base = Url::parse(&options.base_url).map_err(|_| invalid("invalid gateway URL"))?;
        if !matches!(base.scheme(), "http" | "https")
            || base.host().is_none()
            || !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some_and(|s| !s.is_empty())
            || base.fragment().is_some_and(|s| !s.is_empty())
        {
            return Err(invalid(
                "expected an HTTP(S) gateway URL without credentials, query, or fragment",
            ));
        }
        if options.api_key.is_empty()
            || !options.api_key.bytes().all(|ch| matches!(ch, b'!'..=b'~'))
        {
            return Err(invalid("invalid gateway credential"));
        }
        crate::options::requested_fidelity(&options.headers, None)?;
        let mut provider_order = BTreeMap::new();
        for (model, ids) in options.provider_order {
            if model.trim().is_empty() {
                return Err(invalid("provider_order names an empty model id"));
            }
            let order = tokedex_engine::provider_order(ids).map_err(|error| match error {
                tokedex_engine::EngineError::Gateway(error) => {
                    invalid(&format!("provider_order for {model}: {}", error.message))
                }
                other => other.into_router(),
            })?;
            provider_order.insert(model, order);
        }
        base.set_query(None);
        base.set_fragment(None);
        let path = format!("{}/", base.path().trim_end_matches('/'));
        base.set_path(&path);
        Ok(Self {
            base,
            key: options.api_key,
            on_response_headers: options.on_response_headers,
            provider_order,
            headers: public_headers(&options.headers),
            transport: options
                .transport
                .unwrap_or_else(|| Arc::new(ReqwestTransport::default())),
        })
    }
    pub(crate) fn url(&self, path: &str) -> Url {
        self.base.join(path).expect("internal gateway route")
    }
    pub(crate) fn gemini_url(&self, model: &str, stream: bool) -> Result<Url, RouterError> {
        if model.is_empty() {
            return Err(invalid("invalid Gemini model"));
        }
        let mut url = self.url("v1/models");
        let action = if stream {
            "streamGenerateContent"
        } else {
            "generateContent"
        };
        url.path_segments_mut()
            .expect("http URL")
            .push(&format!("{model}:{action}"));
        if stream {
            url.query_pairs_mut().append_pair("alt", "sse");
        }
        Ok(url)
    }
    /// Send one gateway request. `model` is the public model the call names when
    /// the body does not carry it, as a Gemini call's path does.
    pub(crate) async fn dispatch(
        &self,
        url: Url,
        dialect: &str,
        method: HttpMethod,
        body: Value,
        model: Option<&str>,
        options: &RequestOptions,
    ) -> Result<(HttpRequest, HttpResponse), RouterError> {
        if options.on_response_projection_report.is_some() {
            return Err(invalid(
                "gateway mode reports response omissions in the response headers",
            ));
        }
        if options.admit_fidelity.is_some() || options.on_fidelity_decision.is_some() {
            return Err(invalid(
                "gateway mode cannot execute local per-candidate fidelity callbacks",
            ));
        }
        let mut headers = self.headers.clone();
        headers.extend(public_headers(&options.headers));
        if dialect == "google.generate-content" {
            headers.insert("x-goog-api-key".into(), self.key.clone());
        } else {
            headers.insert("authorization".into(), format!("Bearer {}", self.key));
        }
        if dialect == "batch" {
            headers.insert("cache-control".into(), "no-store".into());
        }
        let policy = if options.fidelity.is_some() {
            crate::options::requested_fidelity(&options.headers, options.fidelity)?
        } else {
            crate::options::requested_fidelity(&headers, options.fidelity)?
        };
        if let Some(policy) = policy {
            headers.insert(
                "x-tokedex-fidelity-policy".into(),
                serde_json::json!(policy).as_str().expect("policy").into(),
            );
        }
        // The typed option narrows a header the call or the gateway options set; a header
        // alone goes as written, for the gateway to read.
        if options.providers.is_some()
            && let Some(pin) = crate::options::call_provider_pin(
                options.providers.as_deref(),
                headers
                    .get(tokedex_engine::PROVIDER_PIN_HEADER)
                    .map(String::as_str),
            )?
        {
            headers.insert(
                tokedex_engine::PROVIDER_PIN_HEADER.into(),
                tokedex_engine::format_provider_pin(&pin),
            );
        }
        let model = model.or_else(|| body["model"].as_str());
        // The typed option, checked against the call's own header, wins; a call's
        // header alone goes as written, for the gateway to read. Otherwise the
        // Router's order for the model replaces a default header.
        let call_header = options
            .headers
            .keys()
            .any(|name| name.eq_ignore_ascii_case(tokedex_engine::PROVIDER_ORDER_HEADER));
        let order = if options.provider_order.is_some() {
            options.call_provider_order()?
        } else if call_header {
            None
        } else {
            model.and_then(|model| self.provider_order.get(model).cloned())
        };
        if let Some(order) = order {
            headers.insert(
                tokedex_engine::PROVIDER_ORDER_HEADER.into(),
                tokedex_engine::format_provider_order(&order),
            );
        }
        if !body.is_null() {
            headers.insert("content-type".into(), "application/json".into());
        }
        let request = HttpRequest {
            method,
            url: url.into(),
            headers,
            provider: "tokedex".into(),
            model: model.unwrap_or("gateway").into(),
            body,
        };
        let context = options.context();
        let deadline = tokedex_core::transport::RequestDeadline::new(&context);
        let response = deadline
            .wait(
                &context,
                "tokedex",
                &request.model,
                self.transport.send(request.clone(), context.clone()),
            )
            .await
            .map_err(|e| self.redact(e))?;
        if let Some(observe) = &self.on_response_headers {
            let public = response
                .headers
                .iter()
                .filter_map(|(name, value)| {
                    let name = name.to_ascii_lowercase();
                    public_response_header(&name).then(|| {
                        (
                            name,
                            tokedex_core::errors::redact_secret(value, Some(&self.key)),
                        )
                    })
                })
                .collect();
            observe(&public);
        }
        if (200..300).contains(&response.status)
            && let Some(observe) = &options.on_served
        {
            let header = |name: &str| {
                response
                    .headers
                    .iter()
                    .find(|(key, _)| key.eq_ignore_ascii_case(name))
                    .map(|(_, value)| value.clone())
            };
            if let (Some(provider), Some(upstream_model)) =
                (header("x-tokedex-provider"), header("x-tokedex-model"))
            {
                observe(&crate::Served {
                    provider,
                    upstream_model,
                    deployment: header("x-tokedex-deployment"),
                    strategy: header("x-tokedex-strategy"),
                    api_selection: header("x-tokedex-api-selection"),
                });
            }
        }
        let response = response.guard_body(deadline, context, &request, vec![self.key.clone()]);
        Ok((request, response))
    }
    pub(crate) async fn send(
        &self,
        url: Url,
        dialect: &str,
        method: HttpMethod,
        body: Value,
        model: Option<&str>,
        options: &RequestOptions,
    ) -> Result<HttpResponse, RouterError> {
        let (request, response) = self
            .dispatch(url, dialect, method, body, model, options)
            .await?;
        self.check_status(&request, dialect, response).await
    }

    async fn check_status(
        &self,
        request: &HttpRequest,
        dialect: &str,
        response: HttpResponse,
    ) -> Result<HttpResponse, RouterError> {
        if (200..300).contains(&response.status) {
            return Ok(response);
        }
        let status = response.status;
        let headers = response.headers.clone();
        let bytes = response
            .collect(&request.provider, &request.model)
            .await
            .map_err(|e| self.redact(e))?;
        let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        Err(self.http_error(request, dialect, status, &headers, body))
    }

    pub(crate) fn safe_error_body(&self, body: Value) -> Value {
        let serialized = body.to_string();
        let escaped = serde_json::to_string(&self.key).expect("JSON string");
        let escaped = &escaped[1..escaped.len() - 1];
        let decoded = percent_encoding::percent_decode_str(&serialized).decode_utf8_lossy();
        if [&*decoded, &serialized]
            .iter()
            .any(|text| text.contains(&self.key) || text.contains(escaped))
        {
            return serde_json::json!({"error":{"message":"Gateway diagnostic contained a credential"}});
        }
        body
    }

    fn http_error(
        &self,
        request: &HttpRequest,
        dialect: &str,
        status: u16,
        headers: &BTreeMap<String, String>,
        body: Value,
    ) -> RouterError {
        let classifier =
            match tokedex_codecs::shared::errors::native_http_error_classifier(dialect, false) {
                Ok(classifier) => classifier,
                Err(error) => return error,
            };
        let body = self.safe_error_body(body);
        let detail = body.get("error").unwrap_or(&body);
        // A refused pin is the same error an embedded Router raises.
        if status == tokedex_engine::ProviderNotServed::STATUS
            && let Some(refused) = provider_not_served(detail, request)
        {
            return RouterError::Configuration {
                subkind: tokedex_core::errors::ConfigurationErrorSubkind::Other,
                message: refused.message.clone(),
                source: Some(Box::new(refused)),
            };
        }
        let mut error = classify_http_failure(
            request,
            status,
            headers,
            &body,
            &body.to_string(),
            classifier,
            std::slice::from_ref(&self.key),
        );
        if let RouterError::Provider {
            message,
            provider_code,
            provider_type,
            raw,
            ..
        } = &mut error
        {
            if let Some(text) = detail["message"].as_str() {
                *message = text.into();
            }
            *provider_code = detail["code"].as_str().map(str::to_owned);
            *provider_type = detail["type"]
                .as_str()
                .or_else(|| detail["status"].as_str())
                .map(str::to_owned);
            *raw = body.is_object().then(|| Box::new(body));
        }
        error
    }

    fn redact(&self, err: RouterError) -> RouterError {
        tokedex_core::errors::redact_router_error(err, std::slice::from_ref(&self.key))
    }
    pub(crate) async fn read<T: DeserializeOwned>(
        &self,
        response: HttpResponse,
    ) -> Result<T, RouterError> {
        let bytes = response
            .collect("tokedex", "gateway")
            .await
            .map_err(|e| self.redact(e))?;
        serde_json::from_slice(&bytes).map_err(|_| invalid("invalid gateway JSON response"))
    }
    pub(crate) async fn get<T: DeserializeOwned>(
        &self,
        path: &str,
        options: &RequestOptions,
    ) -> Result<T, Error> {
        let response = self
            .send(
                self.url(path),
                "openai.responses",
                HttpMethod::Get,
                Value::Null,
                None,
                options,
            )
            .await?;
        Ok(self.read(response).await?)
    }
    /// Read one model's row and details, its id one percent-encoded path segment.
    pub(crate) async fn get_model<T: DeserializeOwned>(
        &self,
        model: &str,
        client_dialect_id: Option<&str>,
        options: &RequestOptions,
    ) -> Result<T, Error> {
        let mut url = self.url("v1/models");
        url.path_segments_mut().expect("http URL").push(model);
        if let Some(id) = client_dialect_id {
            url.query_pairs_mut().append_pair("client_dialect_id", id);
        }
        let response = self
            .send(
                url,
                "openai.responses",
                HttpMethod::Get,
                Value::Null,
                None,
                options,
            )
            .await?;
        Ok(self.read(response).await?)
    }
    pub(crate) async fn post<T: DeserializeOwned>(
        &self,
        url: Url,
        dialect: &str,
        body: Value,
        model: Option<&str>,
        options: &RequestOptions,
    ) -> Result<T, Error> {
        Ok(self
            .read(
                self.send(url, dialect, HttpMethod::Post, body, model, options)
                    .await?,
            )
            .await?)
    }
    pub(crate) fn stream<T: DeserializeOwned + Send + 'static>(
        &self,
        url: Result<Url, RouterError>,
        dialect: &'static str,
        body: Result<Value, Error>,
        model: Option<String>,
        options: RequestOptions,
    ) -> Pin<Box<dyn Stream<Item = Result<T, Error>> + Send>> {
        let gateway = self.clone();
        Box::pin(async_stream::try_stream! {
            let (request, response) = gateway.dispatch(url?, dialect, HttpMethod::Post, body?, model.as_deref(), &options).await?;
            let response = gateway.check_status(&request, dialect, response).await?;
            let event_stream = response.headers.iter().any(|(key, value)| {
                key.eq_ignore_ascii_case("content-type") && value.split(';').next()
                    .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/event-stream"))
            });
            if !event_stream {
                Err(invalid("expected a gateway event stream"))?;
            }
            let frames = tokedex_core::sse::frame_sse(response.body);
            futures::pin_mut!(frames);
            let mut finished = false;
            let mut gemini_candidates = BTreeMap::new();
            while let Some(frame) = frames.next().await {
                let frame = frame.map_err(|e| gateway.redact(e))?;
                if frame.data == "[DONE]" && dialect == "openai.chat-completions" {
                    finished = true;
                    break;
                }
                let value: Value = serde_json::from_str(&frame.data)
                    .map_err(|_| invalid("invalid gateway SSE payload"))?;
                if value.get("error").is_some_and(|e| !e.is_null()) || value["type"] == "error" || frame.event.as_deref() == Some("error") {
                    Err(gateway.http_error(&request, dialect, response.status, &response.headers, value.clone()))?;
                }
                finished |= match dialect {
                    "openai.responses" => matches!(value["type"].as_str(),
                        Some("response.completed" | "response.incomplete" | "response.failed")),
                    "anthropic.messages" => value["type"] == "message_stop",
                    "google.generate-content" => {
                        for (position, candidate) in value["candidates"].as_array().into_iter().flatten().enumerate() {
                            let index = match candidate.get("index") {
                                Some(v) => v.as_u64().ok_or_else(|| invalid("invalid Gemini candidate index"))?,
                                None => position as u64,
                            };
                            let terminal = candidate["finishReason"].as_str().is_some_and(|reason| !reason.is_empty());
                            *gemini_candidates.entry(index).or_insert(false) |= terminal;
                        }
                        value.pointer("/promptFeedback/blockReason").and_then(Value::as_str)
                            .is_some_and(|reason| !reason.is_empty())
                    }
                    _ => false,
                };
                yield serde_json::from_value(value).map_err(|_| invalid("invalid gateway event"))?;
            }
            if !gemini_candidates.is_empty() {
                finished = gemini_candidates.values().all(|terminal| *terminal);
            }
            if !finished {
                Err(invalid("gateway stream ended before its terminal event"))?;
            }
        })
    }
}

/// A gateway's `provider_not_served` body, in any of its dialect envelopes.
fn provider_not_served(
    detail: &Value,
    request: &HttpRequest,
) -> Option<tokedex_engine::ProviderNotServed> {
    let names = |value: &Value| -> Vec<String> {
        value
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| item.as_str().map(str::to_owned))
            .collect()
    };
    let providers = if detail["code"] == tokedex_engine::ProviderNotServed::CODE {
        names(&detail["providers"])
    } else {
        // Gemini's envelope carries the refusal as an ErrorInfo detail, its providers comma-separated.
        let info = detail["details"]
            .as_array()?
            .iter()
            .find(|item| item["reason"] == "PROVIDER_NOT_SERVED")?;
        info["metadata"]["providers"]
            .as_str()
            .filter(|joined| !joined.is_empty())
            .map(|joined| joined.split(',').map(str::to_owned).collect())
            .unwrap_or_default()
    };
    let requested = request
        .headers
        .get(tokedex_engine::PROVIDER_PIN_HEADER)
        .and_then(|header| tokedex_engine::provider_pin_from_header(header).ok())
        .unwrap_or_default();
    Some(tokedex_engine::ProviderNotServed {
        message: detail["message"]
            .as_str()
            .unwrap_or("none of the requested providers can serve this request")
            .to_owned(),
        requested,
        providers,
    })
}
