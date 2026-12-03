//! Standalone NDJSON consumer for live Batch qualification through the public SDK.
//! Build from a temporary manifest with tokedex as a path dependency, plus
//! tokio (macros, rt-multi-thread), serde_json, and futures-util. This stays outside
//! the SDK crates so adding a smoke driver does not change their package hashes.

use tokedex::{
    BatchesResource, Router, BatchClientError, BatchFile, BatchItem, BatchOperation, BatchResult,
    BatchResultOptions, BatchSubmission,
};
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::io::{self, BufRead, Write};

fn failure(kind: &str, message: &str, status: Option<u16>) -> Value {
    let mut error = json!({"kind": kind, "message": message});
    if let Some(status) = status {
        error["status"] = status.into();
    }
    json!({"ok": false, "error": error})
}

fn sdk_error(error: BatchClientError) -> Value {
    let (kind, status) = match &error {
        BatchClientError::InvalidJobId => ("InvalidJobId", None),
        BatchClientError::Transport(_) => ("TransportError", None),
        BatchClientError::ProviderNotServed(refusal) => {
            let mut response = failure(
                "ProviderNotServed",
                &refusal.message,
                Some(tokedex::ProviderNotServed::STATUS),
            );
            response["error"]["code"] = json!(tokedex::ProviderNotServed::CODE);
            response["error"]["providers"] = json!(refusal.providers);
            return response;
        }
        BatchClientError::Response { status, .. } => ("BatchClientError", Some(*status)),
    };
    failure(kind, &error.to_string(), status)
}

fn required_string<'a>(input: &'a Value, name: &str) -> Result<&'a str, Value> {
    input
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| failure("InputError", &format!("{name} must be a string"), None))
}

fn submission(input: &Value) -> Result<BatchSubmission, Value> {
    let operation = match required_string(input, "operation")? {
        "chat.completions" => BatchOperation::ChatCompletions,
        "responses" => BatchOperation::Responses,
        "messages" => BatchOperation::Messages,
        "generateContent" => BatchOperation::GenerateContent,
        _ => {
            return Err(failure(
                "InputError",
                "Unknown native Batch operation",
                None,
            ));
        }
    };
    let items = input
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| failure("InputError", "items must be an array", None))?
        .iter()
        .map(|item| {
            Ok(BatchItem {
                custom_id: required_string(item, "customId")?.into(),
                body: item
                    .get("body")
                    .cloned()
                    .ok_or_else(|| failure("InputError", "item body is required", None))?,
            })
        })
        .collect::<Result<Vec<_>, Value>>()?;
    let client_dialect_id = input
        .get("clientDialectId")
        .map(|value| {
            value
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| failure("InputError", "clientDialectId must be a string", None))
        })
        .transpose()?;
    Ok(BatchSubmission {
        model: required_string(input, "model")?.into(),
        operation,
        items,
        client_dialect_id,
    })
}

async fn execute(client: &BatchesResource<'_>, input: &Value) -> Result<Value, Value> {
    let operation = required_string(input, "operation")?;
    if operation == "results" {
        let file = match input.get("file") {
            None | Some(Value::Null) => None,
            Some(Value::String(file)) if file == "output" => Some(BatchFile::Output),
            Some(Value::String(file)) if file == "errors" => Some(BatchFile::Errors),
            _ => return Err(failure("InputError", "file must be output or errors", None)),
        };
        let result = client
            .results(
                required_string(input, "id")?,
                BatchResultOptions {
                    file,
                    ..Default::default()
                },
            )
            .await
            .map_err(sdk_error)?;
        let result = match result {
            BatchResult::File { response } => {
                let mut body = response.body;
                let mut bytes = Vec::new();
                while let Some(chunk) = body.next().await {
                    bytes.extend_from_slice(&chunk.map_err(|_| {
                        failure("TransportError", "Batch result body failed", None)
                    })?);
                }
                let body = String::from_utf8(bytes).map_err(|_| {
                    failure("ResultBodyError", "Batch result body is not UTF-8", None)
                })?;
                json!({"kind": "file", "body": body})
            }
            BatchResult::Inline { data } => json!({"kind": "inline", "data": data}),
            BatchResult::Downloads { urls } => json!({"kind": "downloads", "urls": urls}),
        };
        return Ok(json!({"ok": true, "result": result}));
    }
    let job = match operation {
        "create" => {
            let input = input
                .get("submission")
                .ok_or_else(|| failure("InputError", "submission is required", None))?;
            client.create(&submission(input)?, Default::default()).await
        }
        "retrieve" => {
            client
                .retrieve(required_string(input, "id")?, Default::default())
                .await
        }
        "cancel" => {
            client
                .cancel(required_string(input, "id")?, Default::default())
                .await
        }
        _ => return Err(failure("InputError", "Unknown consumer operation", None)),
    }
    .map_err(sdk_error)?;
    Ok(json!({"ok": true, "job": {"id": job.id, "native": job.native}}))
}

#[tokio::main]
async fn main() -> io::Result<()> {
    let client = if std::env::var("TOKEDEX_BATCH_EMBEDDED").as_deref()==Ok("true") {
        Router::new(tokedex::RouterOptions {batch_owner:std::env::var("TOKEDEX_BATCH_OWNER").ok(),fireworks_account_id:std::env::var("FIREWORKS_ACCOUNT_ID").ok(),xiaomi_batch_origin:std::env::var("XIAOMI_BATCH_ORIGIN").ok(),..Default::default()})
            .map_err(|e|failure("ConfigurationError",&e.to_string(),None))
    } else {match (
        std::env::var("TOKEDEX_BATCH_BASE_URL"),
        std::env::var("TOKEDEX_BATCH_API_KEY"),
    ) {
        (Ok(base_url), Ok(api_key)) => Router::new(tokedex::GatewayOptions::new(&base_url, &api_key)).map_err(|e|failure("ConfigurationError",&e.to_string(),None)),
        _ => Err(failure(
            "ConfigurationError",
            "TOKEDEX_BATCH_BASE_URL and TOKEDEX_BATCH_API_KEY are required",
            None,
        )),
    }};
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line?;
        let output = match serde_json::from_str::<Value>(&line) {
            Err(_) => failure("InputError", "Command must be valid JSON", None),
            Ok(input) => match &client {
                Err(error) => error.clone(),
                Ok(client) => execute(&client.batches(), &input).await.unwrap_or_else(|error| error),
            },
        };
        serde_json::to_writer(&mut stdout, &output)?;
        stdout.write_all(b"\n")?;
        stdout.flush()?;
    }
    Ok(())
}
