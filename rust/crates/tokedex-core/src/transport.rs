//! HTTP boundary shared by native providers and compiled SDK execution.
#[doc(hidden)]
pub use crate::request_deadline::RequestDeadline;

use crate::errors::{NetworkErrorSubkind, ProviderErrorSubkind, RouterError};
use crate::provider::RequestContext;
use async_trait::async_trait;
use bytes::Bytes;
use futures::{Stream, StreamExt};
use serde_json::Value;
use std::{collections::BTreeMap, pin::Pin};

#[path = "request_authorization.rs"]
mod authorization;
pub use authorization::{
    FinalProviderRequest, NativeTransport, RequestAuthorizationContext, RequestAuthorizer,
    assert_final_provider_request_url, encode_model_segment, native_request_url,
};

pub type HttpBody = Pin<Box<dyn Stream<Item = Result<Bytes, RouterError>> + Send>>;

#[derive(Clone, Debug)]
pub struct HttpRequest {
    pub method: HttpMethod,
    pub provider: String,
    pub model: String,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    /// JSON body, or already encoded text with `application/x-www-form-urlencoded`.
    pub body: Value,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum HttpMethod {
    Get,
    Delete,
    #[default]
    Post,
}

pub struct HttpResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: HttpBody,
}

impl HttpResponse {
    pub fn bytes(status: u16, body: impl Into<Bytes>) -> Self {
        let body = body.into();
        Self {
            status,
            headers: BTreeMap::new(),
            body: Box::pin(futures::stream::once(async move { Ok(body) })),
        }
    }
    /// Apply the originating deadline and redact transport errors until the body is dropped.
    pub fn guard_body(
        mut self,
        deadline: RequestDeadline,
        context: RequestContext,
        request: &HttpRequest,
        secrets: Vec<String>,
    ) -> Self {
        let provider = request.provider.clone();
        let model = request.model.clone();
        let mut body = self.body;
        self.body = Box::pin(async_stream::try_stream! {
            while let Some(chunk) = deadline.wait(&context, &provider, &model, async {
                body.next().await.transpose()
            }).await.map_err(|error| crate::errors::redact_router_error(error, &secrets))? {
                yield chunk;
            }
        });
        self
    }

    /// At most `bound.maximum_bytes` of the body, read within `bound.deadline`, and whether
    /// that is the whole body. A transport error or the deadline ends the read early.
    pub async fn collect_bounded(self, bound: ErrorBodyBound) -> (Bytes, bool) {
        let mut incoming = self.body;
        let mut bytes = Vec::new();
        let limit = bound.maximum_bytes.saturating_add(1);
        let read = async {
            while let Some(chunk) = incoming.next().await {
                let Ok(chunk) = chunk else { return false };
                let room = limit.saturating_sub(bytes.len());
                bytes.extend_from_slice(&chunk[..chunk.len().min(room)]);
                if bytes.len() > bound.maximum_bytes {
                    return false;
                }
            }
            true
        };
        let complete = tokio::time::timeout(bound.deadline, read)
            .await
            .unwrap_or(false);
        bytes.truncate(bound.maximum_bytes);
        (Bytes::from(bytes), complete)
    }
    pub async fn collect(self, provider: &str, model: &str) -> Result<Bytes, RouterError> {
        let mut incoming = self.body;
        let mut bytes = Vec::new();
        while let Some(chunk) = incoming.next().await {
            let chunk = chunk?;
            bytes.try_reserve(chunk.len()).map_err(|_| {
                network_error(
                    provider,
                    model,
                    "insufficient memory to buffer the response",
                )
            })?;
            bytes.extend_from_slice(&chunk);
        }
        Ok(Bytes::from(bytes))
    }
}

#[async_trait]
pub trait HttpTransport: Send + Sync {
    async fn send(
        &self,
        request: HttpRequest,
        context: RequestContext,
    ) -> Result<HttpResponse, RouterError>;
}
impl std::fmt::Debug for dyn HttpTransport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("HttpTransport(<injected>)")
    }
}

#[derive(Clone)]
pub struct ReqwestTransport {
    client: reqwest::Client,
    document_dns: std::sync::Arc<dyn reqwest::dns::Resolve>,
    #[cfg(test)]
    document_builder: Option<std::sync::Arc<dyn Fn() -> reqwest::ClientBuilder + Send + Sync>>,
}

impl ReqwestTransport {
    pub fn new() -> Self {
        Self::default()
    }

    #[cfg(test)]
    pub(crate) fn document_test_transport(
        resolver: std::sync::Arc<dyn reqwest::dns::Resolve>,
        builder: std::sync::Arc<dyn Fn() -> reqwest::ClientBuilder + Send + Sync>,
    ) -> Self {
        Self {
            client: builder()
                .dns_resolver2(resolver.clone())
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .build()
                .unwrap(),
            document_dns: resolver,
            document_builder: Some(builder),
        }
    }
}
impl Default for ReqwestTransport {
    #[expect(clippy::disallowed_methods, reason = "this client refuses redirects")]
    fn default() -> Self {
        Self {
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .build()
                .expect("valid built-in HTTP transport"),
            document_dns: std::sync::Arc::new(crate::documents::SystemDocumentDns),
            #[cfg(test)]
            document_builder: None,
        }
    }
}

#[async_trait]
impl HttpTransport for ReqwestTransport {
    async fn send(
        &self,
        request: HttpRequest,
        context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let started = std::time::Instant::now();
        let client = if request.method == HttpMethod::Get && request.provider == "document" {
            let url = crate::documents::assert_public_document_url(&request.url, "$")?;
            let lookup =
                crate::documents::checked_document_addresses(&url, self.document_dns.as_ref());
            let addresses = tokio::select! {
                            () = context.cancel.cancelled() => return Err(abort_error(&request.provider, &request.model)),
                            addresses = async {
                                if let Some(timeout) = context.timeout {
                                    tokio::time::timeout(timeout, lookup).await.map_err(|_| RouterError::Network {
            admitted_fidelity: None,

                                        subkind: NetworkErrorSubkind::Timeout, provider: request.provider.clone(),
                                        model: request.model.clone(), message: "document DNS timed out".into(), source: None,
                                    })?
                                } else { lookup.await }
                            } => addresses?,
                        };
            #[expect(
                clippy::disallowed_methods,
                reason = "pinned_document_client refuses redirects"
            )]
            let builder = reqwest::Client::builder();
            #[cfg(test)]
            let builder = self
                .document_builder
                .as_ref()
                .map_or(builder, |builder| builder());
            crate::documents::pinned_document_client(builder, &url, &addresses)?
        } else {
            self.client.clone()
        };
        let mut post = match request.method {
            HttpMethod::Get => client.get(&request.url),
            HttpMethod::Delete => client.delete(&request.url),
            HttpMethod::Post => client.post(&request.url),
        };
        for (key, value) in &request.headers {
            post = post.header(key, value);
        }
        if request.method == HttpMethod::Post && !request.body.is_null() {
            let encoded = if request.headers.get("content-type").is_some_and(|value| {
                value == "application/x-www-form-urlencoded"
                    || value.starts_with("multipart/form-data;")
            }) {
                request
                    .body
                    .as_str()
                    .map(|body| body.as_bytes().to_vec())
                    .ok_or_else(|| {
                        network_error(
                            &request.provider,
                            &request.model,
                            "form request body must be encoded text",
                        )
                    })?
            } else {
                serde_json::to_vec(&request.body).map_err(|_| {
                    network_error(
                        &request.provider,
                        &request.model,
                        "cannot serialize provider request",
                    )
                })?
            };
            post = post.body(encoded);
        }
        if let Some(timeout) = context.timeout {
            post = post.timeout(timeout.saturating_sub(started.elapsed()));
        }
        let response = tokio::select! {
                    () = context.cancel.cancelled() => return Err(abort_error(&request.provider, &request.model)),
                    response = post.send() => response.map_err(|error| RouterError::Network {
        admitted_fidelity: None,

                        subkind: if error.is_timeout() { NetworkErrorSubkind::Timeout } else { NetworkErrorSubkind::Other },
                        provider: request.provider.clone(), model: request.model.clone(), message: "provider transport failed".into(), source: None,
                    })?,
                };
        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .filter_map(|(key, value)| {
                value
                    .to_str()
                    .ok()
                    .map(|value| (key.to_string(), value.to_owned()))
            })
            .collect();
        let provider = request.provider;
        let model = request.model;
        let mut incoming = response.bytes_stream();
        let body = async_stream::stream! {
                    loop {
                        let next = tokio::select! {
                            () = context.cancel.cancelled() => { yield Err(abort_error(&provider, &model)); break; }
                            next = incoming.next() => next,
                        };
                        match next {
                            Some(Ok(chunk)) => yield Ok(chunk),
                            Some(Err(error)) => {
                                yield Err(RouterError::Network {
        admitted_fidelity: None,

                                    subkind: if error.is_timeout() { NetworkErrorSubkind::Timeout } else { NetworkErrorSubkind::Other },
                                    provider: provider.clone(), model: model.clone(),
                                    message: "provider response stream failed".into(), source: None,
                                });
                                break;
                            }
                            None => break,
                        }
                    }
                };
        Ok(HttpResponse {
            status,
            headers,
            body: Box::pin(body),
        })
    }
}

pub fn network_error(provider: &str, model: &str, message: &str) -> RouterError {
    RouterError::Network {
        admitted_fidelity: None,

        subkind: NetworkErrorSubkind::Other,
        provider: provider.into(),
        model: model.into(),
        message: message.into(),
        source: None,
    }
}
pub fn abort_error(provider: &str, model: &str) -> RouterError {
    RouterError::Network {
        admitted_fidelity: None,

        subkind: NetworkErrorSubkind::Abort,
        provider: provider.into(),
        model: model.into(),
        message: "request cancelled".into(),
        source: None,
    }
}

/// Native protocol classification supplied by the codec, before diagnostic redaction.
pub struct HttpErrorClassification {
    pub subkind: ProviderErrorSubkind,
    pub provider_code: Option<String>,
    pub provider_type: Option<String>,
    pub retry_after_ms: Option<u64>,
    pub credential_fault: bool,
    pub signed_state_rejected: bool,
    pub client_safe_detail: Option<String>,
    pub upstream: Option<Box<crate::errors::UpstreamErrorBody>>,
    pub request_id: Option<String>,
}
pub type HttpErrorClassifier =
    fn(u16, &Value, &str, &BTreeMap<String, String>, &[Option<&str>]) -> HttpErrorClassification;

/// How much of a failed body a protocol reads, and for how long, before classifying it.
#[derive(Clone, Copy, Debug)]
pub struct ErrorBodyBound {
    pub maximum_bytes: usize,
    pub deadline: std::time::Duration,
}

/// Classify a failed response from a bounded read of its body. Provider prose rides on
/// `upstream` only when the read is the whole body: a cut-off body can end in part of a
/// sent value that scrubbing cannot recognize.
pub async fn checked_bounded_response(
    response: HttpResponse,
    request: &HttpRequest,
    classify: HttpErrorClassifier,
    sensitive_values: &[String],
    bound: ErrorBodyBound,
) -> Result<HttpResponse, RouterError> {
    if (200..300).contains(&response.status) {
        return Ok(response);
    }
    let status = response.status;
    let headers = response.headers.clone();
    let (bytes, complete) = response.collect_bounded(bound).await;
    let text = String::from_utf8_lossy(&bytes);
    let raw = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    let mut error = classify_http_failure(
        request,
        status,
        &headers,
        &raw,
        &text,
        classify,
        sensitive_values,
    );
    if !complete && let RouterError::Provider { upstream, .. } = &mut error {
        *upstream = None;
    }
    Err(error)
}

pub async fn checked_response(
    response: HttpResponse,
    request: &HttpRequest,
    classify: HttpErrorClassifier,
    sensitive_values: &[String],
) -> Result<HttpResponse, RouterError> {
    if (200..300).contains(&response.status) {
        return Ok(response);
    }
    if response.status == 404 {
        let bound = ErrorBodyBound {
            maximum_bytes: 64 * 1024,
            deadline: std::time::Duration::from_millis(250),
        };
        return checked_bounded_response(response, request, classify, sensitive_values, bound)
            .await;
    }
    let status = response.status;
    let headers = response.headers.clone();
    let bytes = response.collect(&request.provider, &request.model).await?;
    let text = String::from_utf8_lossy(&bytes);
    let raw = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    Err(classify_http_failure(
        request,
        status,
        &headers,
        &raw,
        &text,
        classify,
        sensitive_values,
    ))
}

/// Classify a buffered HTTP failure using the selected protocol and its credential scope.
pub fn classify_http_failure(
    request: &HttpRequest,
    status: u16,
    headers: &BTreeMap<String, String>,
    raw: &Value,
    text: &str,
    classify: HttpErrorClassifier,
    sensitive_values: &[String],
) -> RouterError {
    // A beta name is not a secret, and an operator needs it when the provider refuses it.
    let sent = || {
        request
            .headers
            .iter()
            .filter(|(name, _)| !name.eq_ignore_ascii_case("anthropic-beta"))
            .map(|(_, value)| value.as_str())
    };
    let secrets = sensitive_values
        .iter()
        .map(|value| Some(value.as_str()))
        .chain(sent().map(Some))
        .chain(
            sent()
                .filter_map(|value| value.strip_prefix("Bearer "))
                .map(Some),
        )
        .collect::<Vec<_>>();
    // The protocol classifier can reshape xAI's flat error for diagnostics.
    let not_found = (status == 404).then(|| crate::errors::not_found_target(text, &request.model));
    let mut classification = classify(status, raw, text, headers, &secrets);
    if let Some(upstream) = &mut classification.upstream {
        upstream.not_found = not_found;
    }
    let request_id = classification
        .request_id
        .as_deref()
        .and_then(|value| safe_tag(value, &secrets, 128));
    // Untrusted prose may echo credentials or content. Keep structured classification only.
    let error = RouterError::Provider {
        admitted_fidelity: None,
        credential_fault: classification.credential_fault,
        signed_state_rejected: classification.signed_state_rejected,
        client_safe_detail: classification.client_safe_detail,
        upstream: classification.upstream,

        invalid_response: false,
        subkind: classification.subkind,
        provider: request.provider.clone(),
        model: request.model.clone(),
        status_code: Some(status),
        message: format!("provider request failed with HTTP {status}"),
        provider_code: classification
            .provider_code
            .as_deref()
            .and_then(|value| safe_tag(value, &secrets, 64)),
        provider_type: classification
            .provider_type
            .as_deref()
            .and_then(|value| safe_tag(value, &secrets, 64)),
        retry_after_ms: classification.retry_after_ms,
        request_id,
        raw: None,
    };
    // No field the classifier filled may carry a value this request sent.
    let sent = secrets
        .iter()
        .flatten()
        .map(|value| (*value).to_owned())
        .collect::<Vec<_>>();
    crate::errors::redact_router_error(error, &sent)
}

/// An upstream code, type or request id is kept only when it is a short token
/// that carries none of the values this request sent; otherwise it is dropped.
fn safe_tag(value: &str, secrets: &[Option<&str>], limit: usize) -> Option<String> {
    if value.is_empty()
        || crate::errors::redact_secrets(value, secrets) != value
        || value.len() > limit
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:+-".contains(&byte))
    {
        return None;
    }
    Some(value.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
    };
    const HEADER_VALUE: &str = "tenant-sentinel-111111111111";
    const LEASED: &str = "leased-sentinel-222222222222";
    fn echoing_classifier(
        _: u16,
        _: &Value,
        _: &str,
        _: &BTreeMap<String, String>,
        _: &[Option<&str>],
    ) -> HttpErrorClassification {
        HttpErrorClassification {
            subkind: ProviderErrorSubkind::Authentication,
            provider_code: Some(HEADER_VALUE.into()),
            provider_type: Some(format!("type-{LEASED}")),
            retry_after_ms: None,
            credential_fault: false,
            signed_state_rejected: false,
            client_safe_detail: Some(format!("detail {HEADER_VALUE}")),
            upstream: None,
            request_id: Some(LEASED.into()),
        }
    }
    fn keeping_classifier(
        _: u16,
        _: &Value,
        _: &str,
        _: &BTreeMap<String, String>,
        _: &[Option<&str>],
    ) -> HttpErrorClassification {
        HttpErrorClassification {
            provider_code: Some("invalid_api_key".into()),
            provider_type: Some("authentication_error".into()),
            client_safe_detail: None,
            request_id: Some("req_fixture-1".into()),
            ..echoing_classifier(401, &Value::Null, "", &BTreeMap::new(), &[])
        }
    }
    #[test]
    fn a_classified_http_failure_carries_no_sent_value_in_any_field() {
        let request = HttpRequest {
            method: HttpMethod::Post,
            provider: "fixture".into(),
            model: "fixture-model".into(),
            url: "https://fixture.invalid/v1".into(),
            headers: [("x-invented-tenant".to_owned(), HEADER_VALUE.to_owned())].into(),
            body: Value::Null,
        };
        let sensitive = [LEASED.to_owned()];
        let headers = BTreeMap::new();
        let error = classify_http_failure(
            &request,
            401,
            &headers,
            &Value::Null,
            "",
            echoing_classifier,
            &sensitive,
        );
        let text = format!(
            "{error:?} {error} {}",
            serde_json::to_string(&error.to_data()).unwrap()
        );
        for secret in [HEADER_VALUE, LEASED] {
            assert!(!text.contains(secret), "a sent value survived: {text}");
        }
        let kept = classify_http_failure(
            &request,
            401,
            &headers,
            &Value::Null,
            "",
            keeping_classifier,
            &sensitive,
        );
        let RouterError::Provider {
            provider_code,
            provider_type,
            request_id,
            ..
        } = kept
        else {
            panic!("expected a provider error");
        };
        assert_eq!(provider_code.as_deref(), Some("invalid_api_key"));
        assert_eq!(provider_type.as_deref(), Some("authentication_error"));
        assert_eq!(request_id.as_deref(), Some("req_fixture-1"));
    }
    #[test]
    fn only_the_anthropic_beta_value_is_left_unredacted_when_nothing_was_registered() {
        const BEARER_KEY: &str = "bearer-sentinel-333333333333";
        const API_KEY: &str = "api-key-sentinel-444444444444";
        const ANTHROPIC_SECRET: &str = "anthropic-sentinel-555555555555";
        const BETA: &str = "oauth-2025-04-20,files-api-2025-04-14";
        fn echoing_every_sent_value(
            status: u16,
            raw: &Value,
            text: &str,
            headers: &BTreeMap<String, String>,
            secrets: &[Option<&str>],
        ) -> HttpErrorClassification {
            HttpErrorClassification {
                client_safe_detail: Some(format!(
                    "detail {BEARER_KEY} {API_KEY} {ANTHROPIC_SECRET} {BETA}"
                )),
                ..echoing_classifier(status, raw, text, headers, secrets)
            }
        }
        let request = HttpRequest {
            method: HttpMethod::Post,
            provider: "fixture".into(),
            model: "fixture-model".into(),
            url: "https://fixture.invalid/v1".into(),
            headers: [
                ("authorization".to_owned(), format!("Bearer {BEARER_KEY}")),
                ("x-api-key".to_owned(), API_KEY.to_owned()),
                (
                    "anthropic-invented-key".to_owned(),
                    ANTHROPIC_SECRET.to_owned(),
                ),
                ("anthropic-beta".to_owned(), BETA.to_owned()),
            ]
            .into(),
            body: Value::Null,
        };
        let error = classify_http_failure(
            &request,
            400,
            &BTreeMap::new(),
            &Value::Null,
            "",
            echoing_every_sent_value,
            &[],
        );
        let text = format!(
            "{error:?} {error} {}",
            serde_json::to_string(&error.to_data()).unwrap()
        );
        for secret in [BEARER_KEY, API_KEY, ANTHROPIC_SECRET] {
            assert!(!text.contains(secret), "a sent value survived: {text}");
        }
        assert!(text.contains(BETA), "the beta list was redacted: {text}");
    }
    #[tokio::test]
    async fn post_serialization_has_exactly_one_content_type_and_the_encoded_body() {
        use std::io::BufRead;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = std::io::BufReader::new(stream.try_clone().unwrap());
            let mut headers = Vec::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" {
                    break;
                }
                headers.push(line);
            }
            let length = headers
                .iter()
                .find_map(|line| {
                    line.to_ascii_lowercase()
                        .strip_prefix("content-length:")
                        .and_then(|value| value.trim().parse::<usize>().ok())
                })
                .unwrap();
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let mut stream = stream;
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .unwrap();
            (headers, body)
        });
        let body = serde_json::json!({"input":"fixture","model":"fixture-model","stream":false});
        let response = ReqwestTransport::default()
            .send(
                HttpRequest {
                    method: HttpMethod::Post,
                    provider: "fixture".into(),
                    model: "fixture-model".into(),
                    url: format!("http://{address}/provider"),
                    headers: BTreeMap::from([("content-type".into(), "application/json".into())]),
                    body: body.clone(),
                },
                RequestContext::new(),
            )
            .await
            .unwrap();
        assert_eq!(response.status, 200);
        let (headers, encoded) = server.join().unwrap();
        assert_eq!(
            headers
                .iter()
                .filter(|line| line.to_ascii_lowercase().starts_with("content-type:"))
                .count(),
            1
        );
        assert_eq!(serde_json::from_slice::<Value>(&encoded).unwrap(), body);
    }
    #[tokio::test]
    async fn default_transport_observes_redirect_without_forwarding_credentials() {
        let target = TcpListener::bind("127.0.0.1:0").unwrap();
        target.set_nonblocking(true).unwrap();
        let redirect = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = redirect.local_addr().unwrap();
        let location = target.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = redirect.accept().unwrap();
            let mut bytes = [0; 2048];
            let _ = stream.read(&mut bytes).unwrap();
            write!(stream,"HTTP/1.1 302 Found\r\nLocation: http://{location}/credential-target\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
        });
        let response = ReqwestTransport::default()
            .send(
                HttpRequest {
                    method: HttpMethod::Post,
                    provider: "fixture".into(),
                    model: "fixture-model".into(),
                    url: format!("http://{address}/provider"),
                    headers: BTreeMap::from([(
                        "authorization".into(),
                        "Bearer fixture-secret".into(),
                    )]),
                    body: serde_json::json!({}),
                },
                RequestContext::new(),
            )
            .await
            .unwrap();
        assert_eq!(response.status, 302);
        assert_eq!(
            target.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
        server.join().unwrap();
    }
}
