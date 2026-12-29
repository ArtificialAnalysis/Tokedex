//! Request-bounded public HTTPS PDF materialization for inline-only provider wires.
use crate::{
    errors::{
        DocumentInputError, DocumentInputErrorSubkind, DocumentInputReason, DocumentLimitUnit,
        DocumentRequestLimit, RouterError,
    },
    provider::RequestContext,
    transport::{HttpMethod, HttpRequest, HttpTransport},
};
use base64::Engine as _;
use futures::StreamExt;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Duration,
};

pub const DEFAULT_MAX_DOCUMENTS: usize = 16;
pub const DEFAULT_MAX_DOCUMENT_BYTES: usize = 12_000_000;
pub const DEFAULT_MAX_TOTAL_DOCUMENT_BYTES: usize = 12_000_000;

#[cfg(test)]
#[expect(
    clippy::disallowed_methods,
    reason = "pinned_document_client refuses redirects for the builders these tests pass it"
)]
#[path = "../tests/support/document_transport_review.rs"]
mod transport_review;
#[derive(Clone, Debug)]
pub struct DocumentFetchOptions {
    pub max_document_bytes: usize,
    pub max_total_document_bytes: usize,
    pub max_documents: usize,
    pub timeout: Duration,
    pub max_redirects: usize,
}
impl Default for DocumentFetchOptions {
    fn default() -> Self {
        Self {
            max_document_bytes: DEFAULT_MAX_DOCUMENT_BYTES,
            max_total_document_bytes: DEFAULT_MAX_TOTAL_DOCUMENT_BYTES,
            max_documents: DEFAULT_MAX_DOCUMENTS,
            timeout: Duration::from_secs(30),
            max_redirects: 5,
        }
    }
}
fn refused(
    reason: DocumentInputReason,
    path: &str,
    status: Option<u16>,
    limit: Option<DocumentRequestLimit>,
) -> RouterError {
    DocumentInputError {
        attachment: None,
        subkind: DocumentInputErrorSubkind::InvalidDocument,
        reason: reason.clone(),
        message: format!("document at {path} could not be read: {reason:?}"),
        path: Some(path.into()),
        status_code: status,
        request_limit: limit,
    }
    .into()
}
fn abort() -> RouterError {
    crate::transport::abort_error("document", "")
}
fn total_limit(options: &DocumentFetchOptions, path: &str) -> RouterError {
    refused(
        DocumentInputReason::TooLarge,
        path,
        None,
        Some(DocumentRequestLimit {
            maximum: options.max_total_document_bytes as u64,
            unit: DocumentLimitUnit::Bytes,
        }),
    )
}
pub fn assert_public_document_url(value: &str, path: &str) -> Result<url::Url, RouterError> {
    let url = url::Url::parse(value)
        .map_err(|_| refused(DocumentInputReason::UrlRefused, path, None, None))?;
    let refused_url = || refused(DocumentInputReason::UrlRefused, path, None, None);
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return Err(refused_url());
    }
    match url.host() {
        Some(url::Host::Ipv4(address)) => {
            if !public_document_address(address.into()) {
                return Err(refused_url());
            }
        }
        Some(url::Host::Domain(host)) => {
            let host = host.trim_end_matches('.');
            if !host.contains('.')
                || [".localhost", ".internal", ".local"]
                    .into_iter()
                    .any(|suffix| host.ends_with(suffix))
            {
                return Err(refused_url());
            }
        }
        _ => return Err(refused_url()),
    };
    Ok(url)
}

fn public_document_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => {
            let address = u32::from(address);
            let networks: [(u32, u32); 15] = [
                (0, 8),
                (0x0a000000, 8),
                (0x64400000, 10),
                (0x7f000000, 8),
                (0xa9fe0000, 16),
                (0xac100000, 12),
                (0xc0000000, 24),
                (0xc0000200, 24),
                (0xc0586300, 24),
                (0xc0a80000, 16),
                (0xc6120000, 15),
                (0xc6336400, 24),
                (0xcb007100, 24),
                (0xe0000000, 4),
                (0xf0000000, 4),
            ];
            !networks
                .into_iter()
                .any(|(network, prefix)| address >> (32 - prefix) == network >> (32 - prefix))
        }
        IpAddr::V6(address) => {
            let segments = address.segments();
            // Global unicast only; exclude special-use, documentation, and
            // transition ranges, including embedded IPv4/Teredo/6to4 routes.
            segments[0] & 0xe000 == 0x2000
                && !(segments[0] == 0x2001 && segments[1] < 0x0200)
                && !(segments[0] == 0x2001 && segments[1] == 0x0db8)
                && segments[0] != 0x2002
                && !(segments[0] == 0x3fff && segments[1] & 0xf000 == 0)
        }
    }
}

pub(crate) struct SystemDocumentDns;
impl reqwest::dns::Resolve for SystemDocumentDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let name = name.as_str().to_owned();
        Box::pin(async move {
            let addresses = tokio::net::lookup_host((name.as_str(), 0)).await?;
            Ok(Box::new(addresses.collect::<Vec<_>>().into_iter()) as reqwest::dns::Addrs)
        })
    }
}

pub(crate) async fn checked_document_addresses(
    url: &url::Url,
    resolver: &dyn reqwest::dns::Resolve,
) -> Result<Vec<SocketAddr>, RouterError> {
    let host = url
        .host_str()
        .ok_or_else(|| refused(DocumentInputReason::UrlRefused, "$", None, None))?;
    let addresses = if let Ok(address) = host.parse::<IpAddr>() {
        vec![SocketAddr::new(address, 0)]
    } else {
        resolver
            .resolve(
                host.parse()
                    .map_err(|_| refused(DocumentInputReason::UrlRefused, "$", None, None))?,
            )
            .await
            .map_err(|_| refused(DocumentInputReason::Unreachable, "$", None, None))?
            .collect::<Vec<_>>()
    };
    if addresses.is_empty()
        || addresses
            .iter()
            .any(|address| !public_document_address(address.ip()))
    {
        return Err(refused(DocumentInputReason::UrlRefused, "$", None, None));
    }
    Ok(addresses
        .into_iter()
        .map(|mut address| {
            address.set_port(url.port_or_known_default().unwrap_or(443));
            address
        })
        .collect())
}

pub(crate) fn pinned_document_client(
    builder: reqwest::ClientBuilder,
    url: &url::Url,
    addresses: &[SocketAddr],
) -> Result<reqwest::Client, RouterError> {
    // Static DNS overrides pin the connection while the original URL remains
    // the authority for HTTP Host, TLS SNI, and certificate verification.
    builder
        .https_only(true)
        .no_proxy()
        .dns_resolver(Arc::new(UnboundDocumentDns))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .http1_only()
        .pool_max_idle_per_host(0)
        .resolve_to_addrs(url.host_str().unwrap_or(""), addresses)
        .build()
        .map_err(|_| refused(DocumentInputReason::Unreachable, "$", None, None))
}

struct UnboundDocumentDns;
impl reqwest::dns::Resolve for UnboundDocumentDns {
    fn resolve(&self, _name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async {
            Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "document connection has no approved DNS binding",
            )
            .into())
        })
    }
}
pub fn readable_document(part: &Value) -> bool {
    if part["type"] != "input_file" || part["source"]["type"] != "url" {
        return false;
    }
    let source = &part["source"];
    let mime = source["mediaType"]
        .as_str()
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if mime.is_empty() || mime == "application/pdf" {
        return true;
    }
    if mime != "application/octet-stream" {
        return false;
    }
    let url = url::Url::parse(source["url"].as_str().unwrap_or(""));
    let name = part["filename"]
        .as_str()
        .or_else(|| url.as_ref().ok().map(url::Url::path))
        .unwrap_or("");
    name.trim().to_ascii_lowercase().ends_with(".pdf")
}
#[derive(Clone)]
struct Located {
    pointer: String,
    path: String,
    url: String,
    mime: String,
}
pub type ImageUrlPassthrough = Arc<dyn Fn(&str) -> bool + Send + Sync>;
fn attachments(
    request: &Value,
    images: bool,
    sent_as_is: Option<&ImageUrlPassthrough>,
) -> Vec<Located> {
    let mut out = Vec::new();
    for root in ["instructions", "input"] {
        for (index, item) in request[root].as_array().into_iter().flatten().enumerate() {
            let carrier = match item["type"].as_str() {
                Some("message") => "content",
                Some("function_call_output" | "custom_tool_call_output") => "output",
                _ => continue,
            };
            for (part_index, part) in item[carrier].as_array().into_iter().flatten().enumerate() {
                let source = &part["source"];
                let image_url = source["type"] == "url"
                    && (part["type"] == "input_image"
                        || part["type"] == "input_file"
                            && source["mediaType"].as_str().is_some_and(|mime| {
                                mime.trim().to_ascii_lowercase().starts_with("image/")
                            }))
                    && !source["url"]
                        .as_str()
                        .is_some_and(|url| sent_as_is.is_some_and(|allows| allows(url)));
                if if images {
                    image_url
                } else {
                    readable_document(part)
                } {
                    out.push(Located {
                        pointer: format!("/{root}/{index}/{carrier}/{part_index}"),
                        path: format!("$.{root}[{index}].{carrier}[{part_index}]"),
                        url: part["source"]["url"].as_str().unwrap_or("").into(),
                        mime: part["source"]["mediaType"]
                            .as_str()
                            .unwrap_or("")
                            .split(';')
                            .next()
                            .unwrap_or("")
                            .trim()
                            .to_ascii_lowercase(),
                    });
                }
            }
        }
    }
    out
}
pub fn with_fetched_document_placeholders(request: &Value) -> Value {
    let mut result = request.clone();
    for located in attachments(request, false, None) {
        if let Some(part) = result.pointer_mut(&located.pointer) {
            part["source"] = json!({"type":"base64","mediaType":"application/pdf","data":""});
        }
    }
    result
}

/// Use the same ordered inventory as image preparation before allowing a request transform.
pub fn image_url_parts_require_fetch(
    request: &Value,
    sent_as_is: Option<&ImageUrlPassthrough>,
) -> bool {
    !attachments(request, true, sent_as_is).is_empty()
}

async fn prepare_attachments(
    request: &Value,
    transport: Arc<dyn HttpTransport>,
    context: RequestContext,
    options: DocumentFetchOptions,
    images: bool,
    sent_as_is: Option<ImageUrlPassthrough>,
) -> Result<Value, RouterError> {
    if options.max_documents == 0
        || options.max_document_bytes == 0
        || options.max_total_document_bytes == 0
        || options.timeout.is_zero()
    {
        return Err(crate::errors::RouterError::Configuration {
            subkind: crate::errors::ConfigurationErrorSubkind::InvalidConfig,
            message: "document bounds must be positive".into(),
            source: None,
        });
    }
    let located = attachments(request, images, sent_as_is.as_ref());
    if located.len() > options.max_documents {
        return Err(refused(
            DocumentInputReason::TooLarge,
            &located[options.max_documents].path,
            None,
            Some(DocumentRequestLimit {
                maximum: options.max_documents as u64,
                unit: DocumentLimitUnit::Documents,
            }),
        ));
    }
    let mut groups: Vec<Vec<Located>> = Vec::new();
    let mut indices = HashMap::new();
    for located in located {
        let key = (
            if images {
                String::new()
            } else {
                located.mime.clone()
            },
            located.url.clone(),
        );
        if let Some(index) = indices.get(&key).copied() {
            let group: &mut Vec<Located> = &mut groups[index];
            group.push(located);
        } else {
            indices.insert(key, groups.len());
            groups.push(vec![located]);
        }
    }
    let mut result = request.clone();
    let mut remaining = options.max_total_document_bytes;
    for group in groups {
        let first = &group[0];
        let read = async {
            let mut url = assert_public_document_url(&first.url, &first.path)?;
            for hop in 0..=options.max_redirects {
                if context.cancel.is_cancelled() {
                    return Err(abort());
                }
                let response = transport
                    .send(
                        HttpRequest {
                            method: HttpMethod::Get,
                            provider: "document".into(),
                            model: request["model"].as_str().unwrap_or("").into(),
                            url: url.to_string(),
                            headers: BTreeMap::from([(
                                "accept".into(),
                                if images {
                                    "image/png,image/jpeg,image/gif,image/webp"
                                } else {
                                    "application/pdf, */*;q=0.1"
                                }
                                .into(),
                            )]),
                            body: Value::Null,
                        },
                        context.clone(),
                    )
                    .await
                    .map_err(|error| {
                        if context.cancel.is_cancelled() {
                            abort()
                        } else {
                            match error {
                                RouterError::DocumentInput(mut error) => {
                                    error.path = Some(first.path.clone());
                                    RouterError::DocumentInput(error)
                                }
                                _ => refused(
                                    DocumentInputReason::Unreachable,
                                    &first.path,
                                    None,
                                    None,
                                ),
                            }
                        }
                    })?;
                if matches!(response.status, 301 | 302 | 303 | 307 | 308)
                    && let Some(location) = response.headers.get("location")
                {
                    if hop == options.max_redirects {
                        return Err(refused(
                            DocumentInputReason::Unreachable,
                            &first.path,
                            Some(response.status),
                            None,
                        ));
                    }
                    let redirected = url.join(location).map_err(|_| {
                        refused(
                            DocumentInputReason::Unreachable,
                            &first.path,
                            Some(response.status),
                            None,
                        )
                    })?;
                    url = assert_public_document_url(redirected.as_str(), &first.path)?;
                    continue;
                }
                if !(200..300).contains(&response.status) {
                    return Err(refused(
                        DocumentInputReason::Unreachable,
                        &first.path,
                        Some(response.status),
                        None,
                    ));
                }
                if let Some(declared) = response
                    .headers
                    .get("content-length")
                    .and_then(|value| value.parse::<usize>().ok())
                {
                    if declared > options.max_document_bytes {
                        return Err(refused(
                            DocumentInputReason::TooLarge,
                            &first.path,
                            None,
                            None,
                        ));
                    }
                    if declared.saturating_mul(group.len()) > remaining {
                        return Err(total_limit(&options, &first.path));
                    }
                }
                let mut body = response.body;
                let mut bytes = Vec::new();
                while let Some(chunk) = body.next().await {
                    let chunk = chunk.map_err(|_| {
                        refused(DocumentInputReason::Unreachable, &first.path, None, None)
                    })?;
                    if bytes.len().saturating_add(chunk.len()) > options.max_document_bytes {
                        return Err(refused(
                            DocumentInputReason::TooLarge,
                            &first.path,
                            None,
                            None,
                        ));
                    }
                    let charge = chunk.len().saturating_mul(group.len());
                    if charge > remaining {
                        return Err(total_limit(&options, &first.path));
                    }
                    remaining -= charge;
                    bytes.extend_from_slice(&chunk);
                }
                let media = if images {
                    image_mime(&bytes)
                } else {
                    bytes.starts_with(b"%PDF-").then_some("application/pdf")
                };
                if media.is_none() {
                    return Err(refused(
                        DocumentInputReason::UnsupportedType,
                        &first.path,
                        None,
                        None,
                    ));
                }
                return Ok((
                    media.expect("checked"),
                    base64::engine::general_purpose::STANDARD.encode(bytes),
                ));
            }
            Err(refused(
                DocumentInputReason::Unreachable,
                &first.path,
                None,
                None,
            ))
        };
        let (media, encoded) = tokio::select! {()=context.cancel.cancelled()=>return Err(abort()),result=tokio::time::timeout(options.timeout,read)=>result.map_err(|_|refused(DocumentInputReason::Unreachable,&first.path,None,None))??};
        for located in group {
            if let Some(part) = result.pointer_mut(&located.pointer) {
                part["source"] = json!({"type":"base64","mediaType":media,"data":encoded});
            }
        }
    }
    Ok(result)
}

fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}
pub async fn prepare_document_parts(
    request: &Value,
    transport: Arc<dyn HttpTransport>,
    context: RequestContext,
    options: DocumentFetchOptions,
) -> Result<Value, RouterError> {
    prepare_attachments(request, transport, context, options, false, None).await
}
/// Read only public HTTPS image URLs through the same pinned and bounded GET boundary as PDFs.
pub async fn prepare_image_url_parts(
    request: &Value,
    transport: Arc<dyn HttpTransport>,
    context: RequestContext,
    options: DocumentFetchOptions,
    sent_as_is: Option<ImageUrlPassthrough>,
) -> Result<Value, RouterError> {
    prepare_attachments(request, transport, context, options, true, sent_as_is)
        .await
        .map_err(|error| match error {
            RouterError::DocumentInput(mut error) => {
                error.attachment = Some(crate::errors::DocumentInputAttachment::Image);
                RouterError::DocumentInput(error)
            }
            error => error,
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::HttpResponse;
    use async_trait::async_trait;
    use std::{
        collections::VecDeque,
        sync::{
            Mutex,
            atomic::{AtomicUsize, Ordering},
        },
    };
    struct Replay {
        responses: Mutex<VecDeque<HttpResponse>>,
        calls: AtomicUsize,
    }
    #[async_trait]
    impl HttpTransport for Replay {
        async fn send(
            &self,
            request: HttpRequest,
            _context: RequestContext,
        ) -> Result<HttpResponse, RouterError> {
            assert_eq!(request.method, HttpMethod::Get);
            assert!(!request.headers.contains_key("authorization"));
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(self
                .responses
                .lock()
                .unwrap()
                .pop_front()
                .expect("no unexpected egress"))
        }
    }
    fn request(urls: &[&str]) -> Value {
        json!({"model":"fixture","input":[{"type":"message","role":"user","content":urls.iter().map(|url|json!({"type":"input_file","source":{"type":"url","url":url}})).collect::<Vec<_>>()}]})
    }
    #[tokio::test]
    async fn redirect_to_private_address_never_dispatches_second_hop() {
        let mut redirect = HttpResponse::bytes(302, "");
        redirect
            .headers
            .insert("location".into(), "https://127.0.0.1/secret".into());
        let transport = Arc::new(Replay {
            responses: Mutex::new(VecDeque::from([redirect])),
            calls: AtomicUsize::new(0),
        });
        let error = prepare_document_parts(
            &request(&["https://fixture.example/a.pdf"]),
            transport.clone(),
            RequestContext::default(),
            DocumentFetchOptions::default(),
        )
        .await
        .unwrap_err();
        assert!(matches!(
            error,
            RouterError::DocumentInput(DocumentInputError {
                reason: DocumentInputReason::UrlRefused,
                ..
            })
        ));
        assert_eq!(transport.calls.load(Ordering::SeqCst), 1);
    }
    #[tokio::test]
    async fn duplicate_pdf_is_fetched_once_but_every_copy_is_charged() {
        let transport = Arc::new(Replay {
            responses: Mutex::new(VecDeque::from([
                HttpResponse::bytes(200, "%PDF-123"),
                HttpResponse::bytes(200, "%PDF-123"),
            ])),
            calls: AtomicUsize::new(0),
        });
        let input = request(&[
            "https://fixture.example/a.pdf",
            "https://fixture.example/a.pdf",
        ]);
        let options = DocumentFetchOptions {
            max_total_document_bytes: 15,
            ..Default::default()
        };
        assert!(matches!(
            prepare_document_parts(
                &input,
                transport.clone(),
                RequestContext::default(),
                options
            )
            .await,
            Err(RouterError::DocumentInput(DocumentInputError {
                reason: DocumentInputReason::TooLarge,
                ..
            }))
        ));
        let prepared = prepare_document_parts(
            &input,
            transport.clone(),
            RequestContext::default(),
            DocumentFetchOptions::default(),
        )
        .await
        .unwrap();
        assert_eq!(transport.calls.load(Ordering::SeqCst), 2);
        assert_eq!(
            prepared["input"][0]["content"][0]["source"],
            prepared["input"][0]["content"][1]["source"]
        );
        assert_eq!(
            prepared["input"][0]["content"][0]["source"]["data"],
            "JVBERi0xMjM="
        );
    }
    #[tokio::test]
    async fn pdf_header_does_not_admit_invalid_bytes() {
        let mut response = HttpResponse::bytes(200, "not a PDF");
        response
            .headers
            .insert("content-type".into(), "application/pdf".into());
        let transport = Arc::new(Replay {
            responses: Mutex::new(VecDeque::from([response])),
            calls: AtomicUsize::new(0),
        });
        assert!(matches!(
            prepare_document_parts(
                &request(&["https://fixture.example/a.pdf"]),
                transport,
                RequestContext::default(),
                DocumentFetchOptions::default()
            )
            .await,
            Err(RouterError::DocumentInput(DocumentInputError {
                reason: DocumentInputReason::UnsupportedType,
                ..
            }))
        ));
    }
}
