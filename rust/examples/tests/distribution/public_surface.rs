//! The packaged public surface, compiled only inside the isolated consumer
//! crate that the distribution suite builds from the extracted archives.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex::telemetry::{TokedexTelemetryOptions, flush_telemetry, tokedex_telemetry};
use tokedex::*;
use tokedex_core as core;
use tokedex_core::{
    provider::{Provider, RequestContext},
    router::{Route, RouterConfig, create_router},
    transport::{HttpRequest, HttpResponse, HttpTransport},
};
use tokedex_openai::{self as openai, OpenAiOptions};
use tokedex_openai_compatible::{self as openai_compatible, OpenAiCompatibleOptions};
#[derive(Default)]
struct Recording(Mutex<Vec<HttpRequest>>);
#[async_trait]
impl HttpTransport for Recording {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let responses = request.url.ends_with("/responses");
        let batch = request.url.ends_with("/v1/batches");
        self.0.lock().unwrap().push(request);
        if batch {
            return Ok(HttpResponse::bytes(
                201,
                json!({"id":"fixture-job","native":{"status":"validating"}}).to_string(),
            ));
        }
        let raw = if responses {
            json!({"id":"native","model":"fixture","status":"completed","output":[{"type":"message","id":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"canonical-private-answer","annotations":[]}]}],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}})
        } else {
            json!({"id":"native","model":"fixture","choices":[{"index":0,"message":{"role":"assistant","content":"flat-private-answer"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}})
        };
        Ok(HttpResponse::bytes(200, serde_json::to_vec(&raw).unwrap()))
    }
}
#[derive(Default)]
struct Batches(Mutex<Vec<Value>>);
#[async_trait]
impl telemetry::TelemetryTransport for Batches {
    async fn send(
        &self,
        _: &str,
        token: Option<&str>,
        body: String,
    ) -> Result<(), core::errors::BoxError> {
        assert_eq!(token, Some("obvious-telemetry-key"));
        self.0.lock().unwrap().push(serde_json::from_str(&body)?);
        Ok(())
    }
}
// Use the archived public factory and its default HTTP implementation, rather
// than manufacturing a timeout through the injected transport seam.
async fn native_timeout_proof() -> Value {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        time::{Duration, Instant},
    };
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    listener.set_nonblocking(true).unwrap();
    let server = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut accepted = 0;
        while Instant::now() < deadline {
            match listener.accept() {
                Ok((mut socket, _)) => {
                    accepted += 1;
                    // Accepted sockets can inherit the listener's nonblocking mode on macOS.
                    socket.set_nonblocking(false).unwrap();
                    socket
                        .set_read_timeout(Some(Duration::from_secs(1)))
                        .unwrap();
                    let mut request = Vec::new();
                    let mut buffer = [0; 4096];
                    loop {
                        let count = socket.read(&mut buffer).unwrap();
                        assert!(count > 0, "HTTP request ended before its body");
                        request.extend_from_slice(&buffer[..count]);
                        assert!(request.len() < 65536);
                        if let Some(end) = request.windows(4).position(|bytes| bytes == b"\r\n\r\n")
                        {
                            let headers = String::from_utf8_lossy(&request[..end]);
                            let length = headers
                                .lines()
                                .filter_map(|line| line.split_once(':'))
                                .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
                                .unwrap()
                                .1
                                .trim()
                                .parse::<usize>()
                                .unwrap();
                            if request.len() >= end + 4 + length {
                                break;
                            }
                        }
                    }
                    assert!(request.starts_with(b"POST /v1/chat/completions HTTP/1.1\r\n"));
                    std::thread::sleep(Duration::from_millis(600));
                    let _ = socket.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                    break;
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(2))
                }
                Err(error) => panic!("local HTTP accept failed: {error}"),
            }
        }
        // Any unexpected retry is counted before the listener is closed.
        let until = Instant::now() + Duration::from_millis(40);
        while Instant::now() < until {
            match listener.accept() {
                Ok(_) => accepted += 1,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(2))
                }
                Err(error) => panic!("local HTTP accept failed: {error}"),
            }
        }
        accepted
    });
    let provider = openai_compatible::openai_compatible(OpenAiCompatibleOptions::new(format!(
        "http://{address}"
    )))
    .unwrap();
    let request = core::types::ChatRequest::builder()
        .model("timeout-fixture")
        .messages(vec![Message::User {
            content: MessageContent::Text("bounded timeout fixture".into()),
        }])
        .build();
    let result = provider
        .chat(
            request,
            RequestContext {
                timeout: Some(Duration::from_millis(150)),
                ..Default::default()
            },
        )
        .await;
    let accepted = server.join().unwrap();
    assert_eq!(accepted, 1, "a timeout must not redispatch");
    let error = result.unwrap_err();
    assert!(
        matches!(
            error,
            RouterError::Network {
                subkind: core::errors::NetworkErrorSubkind::Timeout,
                ..
            }
        ),
        "default transport must retain timeout classification"
    );
    json!({"classification":error.to_data(),"acceptedDispatches":accepted})
}
#[tokio::main]
async fn main() {
    let http = Arc::new(Recording::default());
    let mut opts = OpenAiOptions::new("obvious-provider-key");
    opts.transport = Some(http.clone());
    let provider = Arc::new(openai::openai(opts).unwrap());
    let native = Router::builder()
        .transport(http.clone())
        .custom_model(
            RouterCustomModel::new("fixture", "https://provider.example.test")
                .with_protocol(RouterCustomProtocol::Responses),
        )
        .build()
        .unwrap();
    let answer = native
        .responses()
        .create(wire::ResponsesRequest::new(
            "fixture",
            "canonical-private-prompt",
        ))
        .await
        .unwrap();
    assert_eq!(answer.output_text(), "canonical-private-answer");
    let batches = Arc::new(Batches::default());
    let mut config = TokedexTelemetryOptions::new()
        .collector_token("obvious-telemetry-key")
        .endpoint("https://collector.example.test/events");
    config.transport = Some(batches.clone());
    let telemetry = tokedex_telemetry(config).unwrap();
    let router = create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider,
            model: "fixture".into(),
            tags: None,
        }],
        sinks: vec![telemetry.sink()],
        ..Default::default()
    })
    .unwrap();
    let answer = core::chat::chat(&router, "flat-private-prompt", Default::default())
        .await
        .unwrap();
    assert_eq!(answer.text, "flat-private-answer");
    flush_telemetry(&telemetry).await;
    let batches = batches.0.lock().unwrap();
    assert_eq!(batches.len(), 1);
    telemetry::schema::validate_event_batch(&batches[0]).unwrap();
    let serialized = batches[0].to_string();
    for private in [
        "flat-private-prompt",
        "flat-private-answer",
        "canonical-private-prompt",
        "canonical-private-answer",
        "obvious-provider-key",
        "obvious-telemetry-key",
    ] {
        assert!(!serialized.contains(private));
    }
    let remote = Router::new(GatewayOptions {
        headers: Default::default(),
        on_response_headers: None,
        provider_order: Default::default(),
        base_url: "https://router.example.test".into(),
        api_key: "obvious-router-key".into(),
        transport: Some(http.clone()),
    })
    .unwrap();
    let job = remote
        .batches()
        .create(
            &BatchSubmission {
                model: "fixture".into(),
                operation: BatchOperation::Responses,
                items: vec![BatchItem {
                    custom_id: "question".into(),
                    body: json!({"input":"batch-private-prompt"}),
                }],
                client_dialect_id: None,
            },
            Default::default(),
        )
        .await
        .unwrap();
    assert_eq!(job.id, "fixture-job");
    let requests = http.0.lock().unwrap();
    assert_eq!(requests.len(), 3);
    assert_eq!(
        requests[2].headers["authorization"],
        "Bearer obvious-router-key"
    );
    assert_eq!(requests[2].body["items"][0]["customId"], "question");
    assert_eq!(batches[0]["events"].as_array().unwrap().len(), 2);
    drop(requests);
    drop(batches);
    if std::env::args().nth(1).as_deref() == Some("--native-timeout") {
        // Prepare the public SDK above before starting the real deadline.
        println!("{}", native_timeout_proof().await);
        return;
    }
    println!(
        "{}",
        json!({"ok":true,"nativeSdk":true,"integratorProvider":true,"nativeBatch":true,"telemetryEvents":2})
    );
}
