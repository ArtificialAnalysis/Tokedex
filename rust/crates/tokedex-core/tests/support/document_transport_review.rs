use super::*;
use crate::transport::{HttpResponse, ReqwestTransport};
use async_trait::async_trait;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use std::{
    net::{IpAddr, SocketAddr},
    sync::Mutex,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;

// Public test CA, leaf certificate, and test-only private key, with example.test SANs.
const ROOT: &[u8] = include_bytes!("../fixtures/document-test-root.der");
const CERTIFICATE: &[u8] = include_bytes!("../fixtures/document-test-server.der");
const KEY: &[u8] = include_bytes!("../fixtures/document-test-server-key.der");

struct FixtureDns {
    answers: Vec<IpAddr>,
    calls: Mutex<Vec<String>>,
}
impl Resolve for FixtureDns {
    fn resolve(&self, name: Name) -> Resolving {
        self.calls.lock().unwrap().push(name.as_str().to_owned());
        let answers = self
            .answers
            .iter()
            .map(|ip| SocketAddr::new(*ip, 0))
            .collect::<Vec<_>>();
        Box::pin(async move { Ok(Box::new(answers.into_iter()) as Addrs) })
    }
}

struct TlsServer {
    address: SocketAddr,
    observed: Arc<Mutex<Vec<(String, String)>>>,
    cancel: CancellationToken,
    task: tokio::task::JoinHandle<()>,
}
impl TlsServer {
    async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let config = rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(
                vec![rustls::pki_types::CertificateDer::from(
                    CERTIFICATE.to_vec(),
                )],
                rustls::pki_types::PrivatePkcs8KeyDer::from(KEY.to_vec()).into(),
            )
            .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let observed = Arc::new(Mutex::new(Vec::new()));
        let captured = observed.clone();
        let cancel = CancellationToken::new();
        let stop = cancel.clone();
        let task = tokio::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    _ = stop.cancelled() => break,
                    accepted = listener.accept() => accepted.unwrap(),
                };
                let Ok(Ok(mut connection)) =
                    tokio::time::timeout(Duration::from_secs(2), acceptor.accept(accepted.0)).await
                else {
                    continue;
                };
                let sni = connection
                    .get_ref()
                    .1
                    .server_name()
                    .unwrap_or("")
                    .to_owned();
                let mut bytes = Vec::new();
                while !bytes.ends_with(b"\r\n\r\n") && bytes.len() < 16_384 {
                    let mut byte = [0];
                    if connection.read(&mut byte).await.unwrap_or(0) == 0 {
                        break;
                    }
                    bytes.push(byte[0]);
                }
                captured
                    .lock()
                    .unwrap()
                    .push((sni, String::from_utf8(bytes).unwrap()));
                let _ = connection.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\n%PDF-123").await;
                let _ = connection.shutdown().await;
            }
        });
        Self {
            address,
            observed,
            cancel,
            task,
        }
    }
    async fn stop(self) -> Vec<(String, String)> {
        self.cancel.cancel();
        tokio::time::timeout(Duration::from_secs(3), self.task)
            .await
            .unwrap()
            .unwrap();
        self.observed.lock().unwrap().clone()
    }
}

fn fixture_transport(resolver: Arc<FixtureDns>) -> ReqwestTransport {
    ReqwestTransport::document_test_transport(
        resolver,
        Arc::new(|| {
            reqwest::Client::builder()
                .add_root_certificate(reqwest::Certificate::from_der(ROOT).unwrap())
                .no_proxy()
        }),
    )
}

fn document(url: String) -> Value {
    json!({"model":"fixture","input":[{"type":"message","role":"user","content":[{"type":"input_file","source":{"type":"url","url":url}}]}]})
}

#[tokio::test]
async fn default_document_dispatch_refuses_nonpublic_dns_answers() {
    refuse_dns_answers(&["127.0.0.1"]).await;
}

#[tokio::test]
async fn default_document_dispatch_refuses_mixed_dns_answers() {
    refuse_dns_answers(&["127.0.0.1", "8.8.8.8"]).await;
}

async fn refuse_dns_answers(answers: &[&str]) {
    let server = TlsServer::start().await;
    let resolver = Arc::new(FixtureDns {
        answers: answers.iter().map(|ip| ip.parse().unwrap()).collect(),
        calls: Mutex::new(Vec::new()),
    });
    let result = prepare_document_parts(
        &document(format!(
            "https://document.example.test:{}/report.pdf",
            server.address.port()
        )),
        Arc::new(fixture_transport(resolver.clone())),
        RequestContext::default(),
        DocumentFetchOptions {
            timeout: Duration::from_secs(2),
            ..Default::default()
        },
    )
    .await;
    let observed = server.stop().await;
    assert!(
        matches!(
            result,
            Err(RouterError::DocumentInput(DocumentInputError {
                reason: DocumentInputReason::UrlRefused,
                ..
            }))
        ),
        "nonpublic DNS destination was accepted: {result:?}; TLS requests: {observed:?}"
    );
    assert!(
        observed.is_empty(),
        "private service received a document request"
    );
    assert_eq!(*resolver.calls.lock().unwrap(), ["document.example.test"]);
}

struct RedirectThenDefault {
    inner: ReqwestTransport,
    destination: String,
}
#[async_trait]
impl HttpTransport for RedirectThenDefault {
    async fn send(
        &self,
        request: HttpRequest,
        context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        if url::Url::parse(&request.url).unwrap().host_str() == Some("public.example.test") {
            let mut response = HttpResponse::bytes(302, "");
            response
                .headers
                .insert("location".into(), self.destination.clone());
            return Ok(response);
        }
        self.inner.send(request, context).await
    }
}

#[tokio::test]
async fn redirect_destination_dns_is_checked_before_the_next_connection() {
    let server = TlsServer::start().await;
    let resolver = Arc::new(FixtureDns {
        answers: vec!["127.0.0.1".parse().unwrap()],
        calls: Mutex::new(Vec::new()),
    });
    // The first public hop is recorded; the redirected hop uses the real reqwest DNS/TLS seam.
    let transport = RedirectThenDefault {
        inner: fixture_transport(resolver.clone()),
        destination: format!(
            "https://redirect.example.test:{}/private.pdf",
            server.address.port()
        ),
    };
    let result = prepare_document_parts(
        &document("https://public.example.test/start.pdf".into()),
        Arc::new(transport),
        RequestContext::default(),
        DocumentFetchOptions::default(),
    )
    .await;
    let observed = server.stop().await;
    assert!(
        matches!(
            result,
            Err(RouterError::DocumentInput(DocumentInputError {
                reason: DocumentInputReason::UrlRefused,
                ..
            }))
        ),
        "redirect reached a private DNS destination: {result:?}; TLS requests: {observed:?}"
    );
    assert!(observed.is_empty());
    assert_eq!(*resolver.calls.lock().unwrap(), ["redirect.example.test"]);
}

#[tokio::test]
async fn dns_admission_rejects_special_ipv4_and_ipv6_destinations() {
    let url = url::Url::parse("https://document.example.test/report.pdf").unwrap();
    for address in [
        "10.0.0.1",
        "100.64.0.1",
        "169.254.169.254",
        "::ffff:127.0.0.1",
        "fe80::1",
        "ff02::1",
        "2002:7f00:1::1",
        "2001:db8::1",
    ] {
        let resolver = FixtureDns {
            answers: vec![address.parse().unwrap()],
            calls: Mutex::new(Vec::new()),
        };
        assert!(
            matches!(
                checked_document_addresses(&url, &resolver).await,
                Err(RouterError::DocumentInput(DocumentInputError {
                    reason: DocumentInputReason::UrlRefused,
                    ..
                }))
            ),
            "special-use destination admitted: {address}"
        );
    }
    let resolver = FixtureDns {
        answers: vec![
            "8.8.8.8".parse().unwrap(),
            "2606:4700::1111".parse().unwrap(),
        ],
        calls: Mutex::new(Vec::new()),
    };
    let checked = checked_document_addresses(&url, &resolver).await.unwrap();
    assert_eq!(checked.len(), 2);
    assert!(checked.iter().all(|address| address.port() == 443));
}

#[tokio::test]
async fn pinned_connector_keeps_host_tls_and_does_not_resolve_again_or_use_a_proxy() {
    let server = TlsServer::start().await;
    let checked_resolver = FixtureDns {
        answers: vec!["8.8.8.8".parse().unwrap()],
        calls: Mutex::new(Vec::new()),
    };
    let rebound = Arc::new(FixtureDns {
        answers: vec!["127.0.0.1".parse().unwrap()],
        calls: Mutex::new(Vec::new()),
    });
    for host in ["document.example.test", "redirect.example.test"] {
        let url = url::Url::parse(&format!(
            "https://{host}:{}/report.pdf",
            server.address.port()
        ))
        .unwrap();
        let checked = checked_document_addresses(&url, &checked_resolver)
            .await
            .unwrap();
        assert_eq!(checked[0].ip().to_string(), "8.8.8.8");
        // Loopback enters only at this connector-only test boundary: address
        // admission above and the default dispatch tests independently reject it.
        let client = pinned_document_client(
            reqwest::Client::builder()
                .add_root_certificate(reqwest::Certificate::from_der(ROOT).unwrap())
                .dns_resolver2(rebound.clone())
                .proxy(reqwest::Proxy::all("http://127.0.0.1:9").unwrap()),
            &url,
            &[server.address],
        )
        .unwrap();
        let response = client.get(url).send().await.unwrap();
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"%PDF-123");
        let unbound = format!(
            "https://unbound.example.test:{}/report.pdf",
            server.address.port()
        );
        assert!(client.get(unbound).send().await.is_err());
    }
    let observed = server.stop().await;
    assert_eq!(observed.len(), 2);
    for ((sni, headers), host) in observed
        .iter()
        .zip(["document.example.test", "redirect.example.test"])
    {
        assert_eq!(sni, host);
        assert!(
            headers
                .to_ascii_lowercase()
                .contains(&format!("host: {host}:"))
        );
    }
    assert_eq!(
        *checked_resolver.calls.lock().unwrap(),
        ["document.example.test", "redirect.example.test"]
    );
    assert!(
        rebound.calls.lock().unwrap().is_empty(),
        "the admitted DNS result was resolved again"
    );
}

#[tokio::test]
async fn pinned_connector_still_verifies_certificates_and_hostname() {
    for trust_test_root in [false, true] {
        let server = TlsServer::start().await;
        let host = if trust_test_root {
            "wrong.example.test"
        } else {
            "document.example.test"
        };
        let url = url::Url::parse(&format!(
            "https://{host}:{}/report.pdf",
            server.address.port()
        ))
        .unwrap();
        let mut builder = reqwest::Client::builder();
        if trust_test_root {
            builder = builder.add_root_certificate(reqwest::Certificate::from_der(ROOT).unwrap());
        }
        let client = pinned_document_client(builder, &url, &[server.address]).unwrap();
        assert!(client.get(url).send().await.unwrap_err().is_connect());
        assert!(
            server.stop().await.is_empty(),
            "unverified TLS must not send HTTP"
        );
    }
}
