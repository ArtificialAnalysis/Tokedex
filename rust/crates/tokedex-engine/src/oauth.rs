//! Bounded invocation-independent OAuth exchanges; cancellation only detaches a waiter.
use crate::config::Clock;
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use futures::StreamExt;
use ring::{
    rand::SystemRandom,
    signature::{RSA_PKCS1_SHA256, RsaKeyPair},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokedex_core::{
    errors::{ConfigurationErrorSubkind, NetworkErrorSubkind, ProviderErrorSubkind, RouterError},
    provider::RequestContext,
    transport::{HttpMethod, HttpRequest, HttpTransport, abort_error},
};
use tokio::sync::watch;
use zeroize::Zeroizing;

const LIMIT: usize = 256;
const MAX_BYTES: usize = 64 * 1024;
pub(super) fn valid_profile(value: &Value) -> bool {
    Profile::parse(value).is_ok()
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Profile {
    #[serde(rename = "type")]
    kind: String,
    header: String,
    credential_format: String,
    token_endpoint: String,
    scope: String,
    assertion_lifetime_seconds: u64,
    refresh_skew_seconds: u64,
    exchange_timeout_seconds: u64,
}
impl Profile {
    fn parse(value: &Value) -> Result<Self, Failure> {
        let result: Self =
            serde_json::from_value(value.clone()).map_err(|_| Failure::Configuration)?;
        let endpoint =
            reqwest::Url::parse(&result.token_endpoint).map_err(|_| Failure::Configuration)?;
        if result.kind != "oauth2-jwt-bearer"
            || result.header != "authorization"
            || result.credential_format != "service-account-json.v1"
            || endpoint.scheme() != "https"
            || endpoint.as_str() != result.token_endpoint
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
            || result.scope.len() > 1024
            || !words(&result.scope)
            || !(60..=3600).contains(&result.assertion_lifetime_seconds)
            || result.refresh_skew_seconds >= result.assertion_lifetime_seconds
            || !(1..=120).contains(&result.exchange_timeout_seconds)
        {
            return Err(Failure::Configuration);
        }
        Ok(result)
    }
}
fn words(value: &str) -> bool {
    !value.is_empty()
        && value
            .split(' ')
            .all(|part| !part.is_empty() && part.bytes().all(|b| (0x21..=0x7e).contains(&b)))
}
fn identity(value: &str) -> bool {
    !value.is_empty()
        && value.encode_utf16().count() <= 4096
        && !value.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}
#[derive(Clone)]
struct Token {
    value: String,
    until: u64,
}
#[derive(Clone, Copy)]
pub(super) enum Failure {
    Configuration,
    Network,
    Timeout,
    Redirect,
    Malformed,
    Status(u16),
    /// A refused answer (400, 401 or 403) whose OAuth `error` was
    /// `temporarily_unavailable` (RFC 6749 section 5.2), where its exchange reads one.
    TemporarilyUnavailable(u16),
    Throttled(u16),
    /// An identity source yielded no usable token.
    SourceUnavailable,
    /// The identity token was already exchanged where the issuer accepts each once.
    IdentityTokenSpent,
}
impl Failure {
    pub(super) fn error(self) -> RouterError {
        let message = match self {
            Self::Configuration => "Request authorization is unavailable".into(),
            Self::Network => "credential exchange failed: network".into(),
            Self::Timeout => "credential exchange failed: timeout".into(),
            Self::Redirect => "credential exchange failed: redirect".into(),
            Self::Malformed => "credential exchange failed: malformed response".into(),
            Self::Status(status) => format!("credential exchange failed: http status {status}"),
            Self::Throttled(status) => {
                format!("credential exchange failed: http status {status} (throttled)")
            }
            Self::TemporarilyUnavailable(status) => {
                format!(
                    "credential exchange failed: http status {status} (temporarily unavailable)"
                )
            }
            Self::SourceUnavailable => {
                "credential exchange failed: identity source unavailable".into()
            }
            Self::IdentityTokenSpent => {
                "credential exchange failed: identity token already exchanged".into()
            }
        };
        if matches!(self, Self::Configuration) {
            return RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                message,
                source: None,
            };
        }
        let status = if let Self::Status(status) = self {
            status
        } else {
            0
        };
        if matches!(self, Self::Network | Self::Timeout) || status == 408 {
            return RouterError::Network {
                subkind: if matches!(self, Self::Timeout) || status == 408 {
                    NetworkErrorSubkind::Timeout
                } else {
                    NetworkErrorSubkind::Other
                },
                provider: "request-authorization".into(),
                model: String::new(),
                admitted_fidelity: None,
                message,
                source: None,
            };
        }
        // An identity source that yields no usable token leaves this credential unusable, as a refused one does.
        let credential_fault = matches!(self, Self::SourceUnavailable | Self::IdentityTokenSpent)
            || matches!(self, Self::Status(400 | 401 | 403));
        let subkind = match status {
            // A refusal whose own documented error says the issuer is briefly unavailable is transient, whatever its status.
            _ if matches!(self, Self::TemporarilyUnavailable(_)) => {
                ProviderErrorSubkind::ServiceUnavailable
            }
            _ if matches!(self, Self::Throttled(_)) => ProviderErrorSubkind::RateLimit,
            _ if credential_fault => ProviderErrorSubkind::Authentication,
            402 => ProviderErrorSubkind::BadRequest,
            429 => ProviderErrorSubkind::RateLimit,
            500..=599 => ProviderErrorSubkind::ServiceUnavailable,
            _ => ProviderErrorSubkind::ServerError,
        };
        RouterError::Provider {
            subkind,
            provider: "request-authorization".into(),
            model: String::new(),
            status_code: (status == 402).then_some(402),
            invalid_response: matches!(subkind, ProviderErrorSubkind::ServerError),
            credential_fault,
            signed_state_rejected: false,
            client_safe_detail: None,
            upstream: None,
            admitted_fidelity: None,
            message,
            provider_code: None,
            provider_type: None,
            retry_after_ms: None,
            request_id: None,
            raw: None,
        }
    }
}
#[derive(Default)]
struct Entry {
    token: Option<Token>,
    pending: Option<watch::Receiver<Option<Result<Token, Failure>>>>,
}
#[derive(Default)]
struct Cache {
    entries: BTreeMap<String, Arc<Mutex<Entry>>>,
    order: VecDeque<String>,
}
#[derive(Clone, Default)]
pub(super) struct TokenCache(Arc<Mutex<Cache>>);
impl TokenCache {
    pub(super) async fn token(
        &self,
        profile: &Value,
        scope: [&str; 4],
        material: String,
        transport: Arc<dyn HttpTransport>,
        now: Clock,
        context: &RequestContext,
    ) -> Result<String, RouterError> {
        if context.cancel.is_cancelled() {
            return Err(abort_error("request-authorization", ""));
        }
        let profile = Profile::parse(profile).map_err(Failure::error)?;
        if !scope.into_iter().all(identity)
            || material.trim().is_empty()
            || material.len() > MAX_BYTES
        {
            return Err(Failure::Configuration.error());
        }
        let digest = format!("{:x}", Sha256::digest(material.as_bytes()));
        let key = json!([scope, profile, digest]).to_string();
        let mut receive = {
            let mut cache = self
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let at = now();
            let entry = if let Some(entry) = cache.entries.get(&key) {
                entry.clone()
            } else {
                if cache.entries.len() >= LIMIT {
                    let expired = cache
                        .order
                        .iter()
                        .find(|id| {
                            cache.entries.get(*id).is_some_and(|entry| {
                                let entry = entry
                                    .lock()
                                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                                entry.pending.is_none()
                                    && entry.token.as_ref().is_none_or(|token| token.until <= at)
                            })
                        })
                        .cloned();
                    let idle = || {
                        cache
                            .order
                            .iter()
                            .find(|id| {
                                cache.entries.get(*id).is_some_and(|entry| {
                                    entry
                                        .lock()
                                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                                        .pending
                                        .is_none()
                                })
                            })
                            .cloned()
                    };
                    if let Some(old) = expired
                        .or_else(idle)
                        .or_else(|| cache.order.front().cloned())
                    {
                        cache.entries.remove(&old);
                        cache.order.retain(|id| id != &old);
                    }
                }
                let entry = Arc::new(Mutex::new(Entry::default()));
                cache.entries.insert(key.clone(), entry.clone());
                cache.order.push_back(key.clone());
                entry
            };
            let mut state = entry
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(token) = &state.token
                && at < token.until
            {
                return Ok(token.value.clone());
            }
            if let Some(pending) = &state.pending {
                pending.clone()
            } else {
                let (send, receive) = watch::channel(None);
                state.pending = Some(receive.clone());
                let weak = Arc::downgrade(&self.0);
                let pending_entry = entry.clone();
                tokio::spawn(async move {
                    let material = Zeroizing::new(material);
                    let result = exchange(profile, &material, transport, now).await;
                    if let Some(cache) = weak.upgrade() {
                        let mut cache = cache
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        let mut state = pending_entry
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        state.pending = None;
                        if let Ok(token) = &result {
                            state.token = Some(token.clone());
                        }
                        if result.is_err()
                            && cache
                                .entries
                                .get(&key)
                                .is_some_and(|entry| Arc::ptr_eq(entry, &pending_entry))
                        {
                            cache.entries.remove(&key);
                            cache.order.retain(|id| id != &key);
                        }
                    }
                    let _ = send.send(Some(result));
                });
                receive
            }
        };
        loop {
            if let Some(result) = receive.borrow_and_update().clone() {
                return result.map(|token| token.value).map_err(Failure::error);
            }
            tokio::select! {biased;()=context.cancel.cancelled()=>return Err(abort_error("request-authorization","")), result=receive.changed()=>if result.is_err(){return Err(Failure::Network.error());}}
        }
    }
}
fn assertion(profile: &Profile, material: &str, at: u64) -> Result<String, Failure> {
    let parsed: Value = serde_json::from_str(material).map_err(|_| Failure::Configuration)?;
    let email = parsed["client_email"]
        .as_str()
        .filter(|v| identity(v))
        .ok_or(Failure::Configuration)?;
    let id = parsed["private_key_id"]
        .as_str()
        .filter(|v| identity(v))
        .ok_or(Failure::Configuration)?;
    let pem = parsed["private_key"]
        .as_str()
        .ok_or(Failure::Configuration)?;
    if parsed["type"] != "service_account" || pem.len() > 16 * 1024 {
        return Err(Failure::Configuration);
    }
    let armored = pem
        .trim()
        .strip_prefix("-----BEGIN PRIVATE KEY-----")
        .and_then(|pem| pem.strip_suffix("-----END PRIVATE KEY-----"))
        .ok_or(Failure::Configuration)?;
    let encoded: Zeroizing<String> =
        Zeroizing::new(armored.chars().filter(|c| !c.is_whitespace()).collect());
    let der = Zeroizing::new(
        STANDARD
            .decode(encoded.as_bytes())
            .map_err(|_| Failure::Configuration)?,
    );
    let key = RsaKeyPair::from_pkcs8(&der).map_err(|_| Failure::Configuration)?;
    let header = URL_SAFE_NO_PAD.encode(json!({"alg":"RS256","typ":"JWT","kid":id}).to_string());
    let claims=URL_SAFE_NO_PAD.encode(json!({"iss":email,"scope":profile.scope,"aud":profile.token_endpoint,"iat":at,"exp":at+profile.assertion_lifetime_seconds}).to_string());
    let signed = format!("{header}.{claims}");
    let mut signature = vec![0; key.public().modulus_len()];
    key.sign(
        &RSA_PKCS1_SHA256,
        &SystemRandom::new(),
        signed.as_bytes(),
        &mut signature,
    )
    .map_err(|_| Failure::Configuration)?;
    Ok(format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature)))
}
async fn exchange(
    profile: Profile,
    material: &str,
    transport: Arc<dyn HttpTransport>,
    now: Clock,
) -> Result<Token, Failure> {
    let at = now() / 1000;
    let assertion = assertion(&profile, material, at)?;
    let body = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer")
        .append_pair("assertion", &assertion)
        .finish();
    let bytes = post_token_request(
        transport,
        &profile.token_endpoint,
        BTreeMap::from([
            (
                "content-type".into(),
                "application/x-www-form-urlencoded".into(),
            ),
            ("accept".into(), "application/json".into()),
        ]),
        Value::String(body),
        Duration::from_secs(profile.exchange_timeout_seconds),
        None,
    )
    .await?;
    let body: Value = serde_json::from_slice(&bytes).map_err(|_| Failure::Malformed)?;
    let token = body["access_token"]
        .as_str()
        .filter(|token| {
            !token.is_empty()
                && token.len() <= 8192
                && token.bytes().all(|b| (0x21..=0x7e).contains(&b))
        })
        .ok_or(Failure::Malformed)?;
    let expires = body["expires_in"]
        .as_u64()
        .filter(|expires| {
            *expires <= 9_007_199_254_740_991 && *expires > profile.refresh_skew_seconds
        })
        .ok_or(Failure::Malformed)?;
    if body.get("token_type").is_some_and(|kind| {
        !kind
            .as_str()
            .is_some_and(|kind| kind.eq_ignore_ascii_case("bearer"))
    }) {
        return Err(Failure::Malformed);
    }
    let until = (at + expires.min(profile.assertion_lifetime_seconds)
        - profile.refresh_skew_seconds)
        * 1000;
    if now() >= until {
        return Err(Failure::Malformed);
    }
    Ok(Token {
        value: token.to_owned(),
        until,
    })
}

/// Posts one token request and reads its whole body within `timeout`. The body
/// of a failed response is read only with `read_error`, only for a 400, 401 or
/// 403, bounded, and only for its OAuth `error`.
pub(super) async fn post_token_request(
    transport: Arc<dyn HttpTransport>,
    url: &str,
    headers: BTreeMap<String, String>,
    body: Value,
    timeout: Duration,
    read_error: Option<fn(u16, &[u8]) -> Failure>,
) -> Result<Vec<u8>, Failure> {
    let context = RequestContext {
        timeout: Some(timeout),
        ..Default::default()
    };
    let request = HttpRequest {
        method: HttpMethod::Post,
        provider: "request-authorization".into(),
        model: String::new(),
        url: url.to_owned(),
        headers,
        body,
    };
    let deadline = tokio::time::Instant::now() + timeout;
    let work = async {
        let response = transport
            .send(request, context.clone())
            .await
            .map_err(|error| {
                if matches!(
                    error,
                    RouterError::Network {
                        subkind: NetworkErrorSubkind::Timeout,
                        ..
                    }
                ) {
                    Failure::Timeout
                } else {
                    Failure::Network
                }
            })?;
        if (300..400).contains(&response.status) {
            return Err(Failure::Redirect);
        }
        if !(200..300).contains(&response.status) {
            if let Some(read_error) = read_error
                && matches!(response.status, 400 | 401 | 403)
            {
                let body = tokio::time::timeout_at(deadline, error_body(response.body)).await;
                if let Ok(Some(body)) = body {
                    return Err(read_error(response.status, &body));
                }
            }
            return Err(Failure::Status(response.status));
        }
        let mut stream = response.body;
        let mut bytes = Vec::new();
        let mut empty = 0;
        while let Some(chunk) = stream.next().await {
            if tokio::time::Instant::now() >= deadline {
                return Err(Failure::Timeout);
            }
            let chunk = chunk.map_err(|_| Failure::Network)?;
            if chunk.is_empty() {
                empty += 1;
                if empty > 1024 {
                    return Err(Failure::Malformed);
                }
            } else {
                empty = 0;
            }
            if bytes.len() + chunk.len() > MAX_BYTES {
                return Err(Failure::Malformed);
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    };
    let result = tokio::time::timeout_at(deadline, work)
        .await
        .unwrap_or(Err(Failure::Timeout));
    context.cancel.cancel();
    result
}

// Only this much of a refused answer is read, for its documented error.
const MAX_ERROR_BODY_BYTES: usize = 4 * 1024;

// A refused answer's body, or None when it does not arrive whole, small and unbroken.
async fn error_body(mut stream: tokedex_core::transport::HttpBody) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    let mut empty = 0;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.ok()?;
        if chunk.is_empty() {
            empty += 1;
            if empty > 1024 {
                return None;
            }
        }
        if bytes.len() + chunk.len() > MAX_ERROR_BODY_BYTES {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    Some(bytes)
}

// An OAuth error answer's `temporarily_unavailable` (RFC 6749 section 5.2); no other field or value is read.
pub(super) fn oauth_error(status: u16, body: &[u8]) -> Failure {
    if std::str::from_utf8(body)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .is_some_and(|value| value.get("error") == Some(&json!("temporarily_unavailable")))
    {
        Failure::TemporarilyUnavailable(status)
    } else {
        Failure::Status(status)
    }
}

#[cfg(test)]
#[path = "oauth_tests.rs"]
mod tests;
