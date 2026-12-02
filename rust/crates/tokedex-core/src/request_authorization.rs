//! Authorization sees the exact immutable request; only its headers may change.
use crate::errors::{ConfigurationErrorSubkind, RouterError};
use futures::{FutureExt, future::BoxFuture};
use std::{
    collections::BTreeMap,
    future::Future,
    panic::AssertUnwindSafe,
    sync::{Arc, Mutex},
};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug)]
pub struct FinalProviderRequest {
    pub method: String,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub body: String,
}

#[derive(Clone)]
pub struct RequestAuthorizationContext {
    pub cancel: CancellationToken,
    sensitive_values: Arc<Mutex<Vec<String>>>,
}
impl RequestAuthorizationContext {
    pub fn register_sensitive_value(&self, value: impl Into<String>) {
        let value = value.into();
        if !value.is_empty() {
            self.sensitive_values
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push(value);
        }
    }
}

type Authorize = dyn Fn(
        FinalProviderRequest,
        RequestAuthorizationContext,
    ) -> BoxFuture<'static, Result<BTreeMap<String, String>, RouterError>>
    + Send
    + Sync;

#[derive(Clone)]
pub struct RequestAuthorizer(Arc<Authorize>);
impl std::fmt::Debug for RequestAuthorizer {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("RequestAuthorizer(<callback>)")
    }
}
impl RequestAuthorizer {
    pub fn new<F, Fut>(authorize: F) -> Self
    where
        F: Fn(FinalProviderRequest, RequestAuthorizationContext) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<BTreeMap<String, String>, RouterError>> + Send + 'static,
    {
        Self(Arc::new(move |request, context| {
            Box::pin(authorize(request, context))
        }))
    }

    pub(crate) async fn headers(
        &self,
        request: FinalProviderRequest,
        cancel: CancellationToken,
    ) -> Result<(BTreeMap<String, String>, Vec<String>), RouterError> {
        let sensitive_values = Arc::new(Mutex::new(Vec::new()));
        let context = RequestAuthorizationContext {
            cancel: cancel.clone(),
            sensitive_values: sensitive_values.clone(),
        };
        let original = request.headers.clone();
        let future = std::panic::catch_unwind(AssertUnwindSafe(|| (self.0)(request, context)))
            .map_err(|_| unavailable())?;
        let headers = tokio::select! {
            _ = cancel.cancelled() => return Err(crate::transport::abort_error("authorization", "request")),
            result = AssertUnwindSafe(future).catch_unwind() => result.map_err(|_| unavailable())?.map_err(|_| unavailable())?,
        };
        let mut values = sensitive_values
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        let mut normalized = BTreeMap::new();
        for (name, value) in headers {
            let name = reqwest::header::HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| unavailable())?
                .as_str()
                .to_owned();
            reqwest::header::HeaderValue::from_str(&value).map_err(|_| unavailable())?;
            if original
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case(&name))
                .map(|(_, old)| old)
                != Some(&value)
            {
                values.push(value.clone());
            }
            if normalized.insert(name, value).is_some() {
                return Err(unavailable());
            }
        }
        Ok((normalized, values))
    }
}

pub fn assert_final_provider_request_url(
    url: &str,
    trusted_base_url: &str,
) -> Result<(), RouterError> {
    let parsed = reqwest::Url::parse(url).map_err(|_| unavailable())?;
    let trusted = reqwest::Url::parse(trusted_base_url).map_err(|_| unavailable())?;
    if parsed.as_str() != url
        || parsed.origin() != trusted.origin()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(unavailable());
    }
    Ok(())
}

#[derive(Clone, Debug)]
pub struct NativeTransport {
    pub base_path: String,
    pub request_path: String,
    pub stream_path: Option<String>,
}

/// Encode one model identifier as a single URI component.
pub fn encode_model_segment(segment: &str) -> String {
    use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
    const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    utf8_percent_encode(segment, COMPONENT).to_string()
}

pub fn native_request_url(
    base: &str,
    transport: &NativeTransport,
    model_segments: &[String],
    streaming: bool,
) -> String {
    let model = model_segments
        .iter()
        .map(|segment| encode_model_segment(segment))
        .collect::<Vec<_>>()
        .join("/");
    let path = if streaming {
        transport
            .stream_path
            .as_deref()
            .unwrap_or(&transport.request_path)
    } else {
        &transport.request_path
    };
    format!(
        "{}{}{}",
        base.trim_end_matches('/'),
        transport.base_path,
        path.replacen("{model}", &model, 1)
    )
}

fn unavailable() -> RouterError {
    RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::InvalidConfig,
        message: "Request authorization is unavailable".into(),
        source: None,
    }
}
