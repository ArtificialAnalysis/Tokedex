#![cfg(feature = "provider-http")]

use futures::StreamExt;
use std::{
    collections::BTreeMap,
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    time::Duration,
};
use tokedex_core::{
    errors::{NetworkErrorSubkind, RouterError},
    provider::RequestContext,
    transport::{HttpMethod, HttpRequest, HttpTransport, ReqwestTransport},
};

#[tokio::test]
#[ignore = "manual timing test"]
async fn buffered_body_deadline_remains_a_timeout() {
    body_deadline_remains_a_timeout(false).await;
}

#[tokio::test]
#[ignore = "manual timing test"]
async fn streamed_body_deadline_remains_a_timeout() {
    body_deadline_remains_a_timeout(true).await;
}

async fn body_deadline_remains_a_timeout(streaming: bool) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" {
                break;
            }
        }
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nx")
            .unwrap();
        stream.flush().unwrap();
        std::thread::sleep(Duration::from_millis(600));
    });
    let response = ReqwestTransport::new()
        .send(
            HttpRequest {
                method: HttpMethod::Post,
                provider: "fixture".into(),
                model: "fixture-model".into(),
                url: format!("http://{address}/provider"),
                headers: BTreeMap::new(),
                body: serde_json::Value::Null,
            },
            RequestContext {
                timeout: Some(Duration::from_millis(150)),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(response.status, 200, "the response headers already arrived");
    let error = if streaming {
        let mut body = response.body;
        loop {
            match body.next().await.expect("body must report its deadline") {
                Ok(_) => {}
                Err(error) => break error,
            }
        }
    } else {
        response
            .collect("fixture", "fixture-model")
            .await
            .unwrap_err()
    };
    server.join().unwrap();
    assert!(
        matches!(
            error,
            RouterError::Network {
                subkind: NetworkErrorSubkind::Timeout,
                ..
            }
        ),
        "body timeout was misclassified for streaming={streaming}: {error:?}"
    );
}

#[tokio::test]
async fn form_exchange_uses_exact_encoded_bytes_while_json_strings_remain_json() {
    use std::io::Read;
    for (content_type, expected) in [
        (
            "application/x-www-form-urlencoded",
            "grant_type=fixture%3Agrant&assertion=a.b_c-d",
        ),
        (
            "application/json",
            "\"grant_type=fixture%3Agrant&assertion=a.b_c-d\"",
        ),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut length = None;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" {
                    break;
                }
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = Some(value.trim().parse::<usize>().unwrap());
                }
            }
            let mut body = vec![0; length.unwrap()];
            reader.read_exact(&mut body).unwrap();
            assert_eq!(body, expected.as_bytes());
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .unwrap();
        });
        let response = ReqwestTransport::new()
            .send(
                HttpRequest {
                    method: HttpMethod::Post,
                    provider: "fixture".into(),
                    model: "fixture".into(),
                    url: format!("http://{address}/token"),
                    headers: BTreeMap::from([("content-type".into(), content_type.into())]),
                    body: serde_json::json!("grant_type=fixture%3Agrant&assertion=a.b_c-d"),
                },
                RequestContext::default(),
            )
            .await
            .unwrap();
        assert_eq!(response.collect("fixture", "fixture").await.unwrap(), "{}");
        server.join().unwrap();
    }
}
