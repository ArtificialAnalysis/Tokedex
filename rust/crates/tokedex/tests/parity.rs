//! The Rust SDK parity driver.
//!
//! Every case of `conformance/parity` is replayed through the SDK's own
//! transport seam (`RouterOptions::transport`, `GatewayOptions::transport`) and
//! must reproduce the golden that curl recorded against the self-hosted
//! TypeScript gateway: the same upstream requests embedded, the golden's HTTP
//! requests pointed at a gateway, and the same normalised result or refusal.
//! `conformance/parity/README.md` is the contract. Each case and mode is one
//! libtest-mimic trial.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use futures::StreamExt;
use futures::future::BoxFuture;
use libtest_mimic::{Arguments, Failed, Trial};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokedex::{
    BatchCallOptions, BatchClientError, BatchFile, BatchResult, BatchResultOptions, Error,
    FidelityPolicy, GatewayOptions, RequestOptions, Router, RouterCustomModel, RouterCustomPrice,
    RouterCustomProtocol, RouterError, RouterOptions,
};
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpMethod, HttpRequest, HttpResponse, HttpTransport};

const GATEWAY_URL: &str = "http://gateway.parity.test";

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

fn corpus() -> PathBuf {
    root().join("conformance/parity")
}

fn read_json(path: &Path) -> Value {
    let text =
        std::fs::read_to_string(path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Every `.json` under `cases` or `goldens`, as ids relative to it.
fn corpus_ids(directory: &str) -> Vec<String> {
    fn walk(directory: &Path, base: &Path, ids: &mut Vec<String>) {
        for entry in std::fs::read_dir(directory).expect("corpus directory") {
            let path = entry.expect("case entry").path();
            if path.is_dir() {
                walk(&path, base, ids);
            } else if path
                .extension()
                .is_some_and(|extension| extension == "json")
            {
                let relative = path
                    .strip_prefix(base)
                    .expect("case path")
                    .with_extension("");
                ids.push(relative.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    let base = corpus().join(directory);
    let mut ids = Vec::new();
    walk(&base, &base, &mut ids);
    ids.sort();
    ids
}

/// `authorities.v1.json`, parsed once: each expansion copies the shared subtrees it needs.
fn packed_authorities() -> &'static Value {
    static PACKED: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    PACKED.get_or_init(|| read_json(&corpus().join("authorities.v1.json")))
}

/// What the goldens or authorities were not written from: a case file or the catalogue.
fn stale_corpus() -> Vec<String> {
    let mut stale = Vec::new();
    for (path, digest) in packed_authorities()["catalogue"]
        .as_object()
        .expect("catalogue digests")
    {
        if sha256(&std::fs::read(root().join(path)).expect("catalogue file"))
            != digest.as_str().unwrap_or_default()
        {
            stale.push(path.clone());
        }
    }
    let cases = corpus_ids("cases");
    if cases != corpus_ids("goldens") {
        stale.push("the set of case files".into());
    }
    for id in cases {
        let golden = corpus().join("goldens").join(format!("{id}.json"));
        let case = corpus().join("cases").join(format!("{id}.json"));
        if golden.exists()
            && read_json(&golden)["caseDigest"]
                != sha256(&std::fs::read(&case).expect("case")).as_str()
        {
            stale.push(format!("cases/{id}.json"));
        }
    }
    stale
}

/// Puts back the subtrees `authorities.v1.json` stores once under `shared`.
fn expand_shared(node: &Value, shared: &Value) -> Value {
    match node {
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| expand_shared(item, shared))
                .collect(),
        ),
        Value::Object(members) => match (members.len(), members.get("$shared")) {
            (1, Some(Value::String(key))) => expand_shared(
                shared
                    .get(key)
                    .unwrap_or_else(|| panic!("no shared authority subtree {key}")),
                shared,
            ),
            _ => Value::Object(
                members
                    .iter()
                    .map(|(key, child)| (key.clone(), expand_shared(child, shared)))
                    .collect(),
            ),
        },
        _ => node.clone(),
    }
}

// ── Normalisation ──────────────────────────────────────────────────────────

/// A member's replacement, or `None` to keep walking it.
type Replace<'a> =
    dyn FnMut(&Map<String, Value>, &str, &Value) -> Result<Option<Value>, String> + 'a;

struct Rules {
    normalize: Value,
    operations: BTreeMap<String, Value>,
    sdk_operations: Vec<String>,
}

fn rules() -> &'static Rules {
    static RULES: std::sync::OnceLock<Rules> = std::sync::OnceLock::new();
    RULES.get_or_init(|| {
        let file = read_json(&corpus().join("operations.v1.json"));
        let mut operations = BTreeMap::new();
        for row in file["operations"]
            .as_array()
            .into_iter()
            .chain(file["gatewayOnly"].as_array())
            .flatten()
        {
            operations.insert(
                row["id"].as_str().expect("operation id").to_owned(),
                row.clone(),
            );
        }
        let sdk_operations = file["operations"]
            .as_array()
            .expect("operations")
            .iter()
            .map(|row| row["id"].as_str().expect("operation id").to_owned())
            .collect();
        Rules {
            normalize: read_json(&corpus().join("normalize.v1.json")),
            operations,
            sdk_operations,
        }
    })
}

fn supplied_strings(exchanges: &[Value]) -> BTreeSet<String> {
    fn collect(node: &Value, supplied: &mut BTreeSet<String>) {
        match node {
            Value::String(text) => {
                supplied.insert(text.clone());
            }
            Value::Array(values) => values.iter().for_each(|value| collect(value, supplied)),
            Value::Object(values) => values.values().for_each(|value| collect(value, supplied)),
            _ => {}
        }
    }
    let mut supplied = BTreeSet::new();
    for exchange in exchanges {
        collect(&exchange["json"], &mut supplied);
        for line in exchange["text"].as_str().unwrap_or_default().split('\n') {
            if let Some(data) = line.strip_prefix("data:")
                && let Ok(value) = serde_json::from_str::<Value>(data)
            {
                collect(&value, &mut supplied);
            }
        }
    }
    supplied
}

/// Host identities to `$identity-<n>` in first-visit order (keys in code-point order), host clocks to `$clock`.
fn normalize_result(
    value: &Value,
    supplied: &BTreeSet<String>,
    clocks: &[String],
) -> Result<Value, String> {
    let identity_rules = &rules().normalize["identities"];
    let keys: Vec<&str> = identity_rules["keys"]
        .as_array()
        .expect("identity keys")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let reasoning = &identity_rules["routerReasoning"];
    let pattern = regex_lite_reasoning(reasoning["pattern"].as_str().expect("reasoning pattern"));
    let placeholder = identity_rules["placeholder"].as_str().expect("placeholder");
    let clock = rules().normalize["clocks"]["placeholder"].clone();
    let mut identities: BTreeMap<String, String> = BTreeMap::new();
    let mut order = 0usize;
    fn visit(node: &Value, context: &mut Replace<'_>) -> Result<Value, String> {
        Ok(match node {
            Value::Array(values) => Value::Array(
                values
                    .iter()
                    .map(|value| visit(value, context))
                    .collect::<Result<_, _>>()?,
            ),
            Value::Object(record) => {
                let mut keys: Vec<&String> = record.keys().collect();
                keys.sort();
                let mut result = Map::new();
                for key in keys {
                    let child = &record[key];
                    let value = match context(record, key, child)? {
                        Some(replaced) => replaced,
                        None => visit(child, context)?,
                    };
                    result.insert(key.clone(), value);
                }
                Value::Object(result)
            }
            other => other.clone(),
        })
    }
    visit(value, &mut |record, key, child| {
        if keys.contains(&key)
            && let Value::String(identity) = child
            && !supplied.contains(identity)
        {
            if identity.is_empty() {
                return Err("a host-minted identity must be nonempty".into());
            }
            let replaced = identities
                .entry(identity.clone())
                .or_insert_with(|| {
                    let next = placeholder.replace("{n}", &order.to_string());
                    order += 1;
                    next
                })
                .clone();
            let router = key == reasoning["key"].as_str().unwrap_or_default()
                && record.get("type").and_then(Value::as_str) == reasoning["whenType"].as_str()
                && pattern(identity);
            return Ok(Some(Value::String(if router {
                format!(
                    "{}{replaced}",
                    reasoning["prefix"].as_str().unwrap_or_default()
                )
            } else {
                replaced
            })));
        }
        let object = record.get("object").and_then(Value::as_str);
        if (object == Some("response") && clocks.iter().any(|clock| clock == key))
            || (object.is_some_and(|object| object.starts_with("chat.completion"))
                && key == "created")
        {
            if !child.is_number() {
                return Err(format!("clock {key} must be a number"));
            }
            return Ok(Some(clock.clone()));
        }
        Ok(None)
    })
}

/// The router reasoning id pattern, `^rs_tokedex_[0-9a-f]{32}$`, without a regex dependency.
fn regex_lite_reasoning(pattern: &str) -> impl Fn(&str) -> bool {
    assert_eq!(
        pattern, "^rs_tokedex_[0-9a-f]{32}$",
        "normalize.v1.json changed its reasoning pattern"
    );
    |value: &str| {
        value.strip_prefix("rs_tokedex_").is_some_and(|hex| {
            hex.len() == 32
                && hex
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
    }
}

fn multipart_body(content_type: &str, text: &str) -> Value {
    let boundary = content_type
        .split(';')
        .find_map(|part| part.trim().strip_prefix("boundary="))
        .map(|value| value.trim_matches('"'))
        .expect("a multipart body names its boundary");
    let mut parts = Vec::new();
    for chunk in text.split(&format!("--{boundary}")).skip(1) {
        if chunk.starts_with("--") {
            break;
        }
        let (head, body) = chunk.split_once("\r\n\r\n").expect("multipart part");
        let body = body.strip_suffix("\r\n").unwrap_or(body);
        let header = |name: &str| {
            head.trim().split("\r\n").find_map(|line| {
                let (field, value) = line.split_once(':')?;
                field
                    .trim()
                    .eq_ignore_ascii_case(name)
                    .then(|| value.trim().to_owned())
            })
        };
        let disposition = header("content-disposition").unwrap_or_default();
        let quoted = |field: &str| {
            disposition.split(';').find_map(|part| {
                part.trim()
                    .strip_prefix(&format!("{field}="))
                    .map(|value| value.trim_matches('"').to_owned())
            })
        };
        let mut part = Map::new();
        part.insert("name".into(), json!(quoted("name").unwrap_or_default()));
        if let Some(filename) = quoted("filename") {
            part.insert("filename".into(), json!(filename));
        }
        if let Some(content) = header("content-type") {
            part.insert("contentType".into(), json!(content));
        }
        part.insert("text".into(), json!(body));
        parts.push(Value::Object(part));
    }
    json!({ "$multipart": parts })
}

fn normalize_upstream_request(
    method: &str,
    url: &str,
    body: Value,
    raw: &BTreeMap<String, String>,
) -> Value {
    let rule = &rules().normalize["upstreamRequest"];
    let mut headers: BTreeMap<String, String> = raw
        .iter()
        .map(|(name, value)| (name.to_ascii_lowercase(), value.clone()))
        .collect();
    if headers.get("content-type").is_some_and(|value| {
        value
            .to_ascii_lowercase()
            .starts_with("multipart/form-data")
    }) {
        headers.insert(
            "content-type".into(),
            "multipart/form-data; boundary=$boundary".into(),
        );
    }
    let values: Map<String, Value> = rule["headerValues"]
        .as_array()
        .expect("header values")
        .iter()
        .filter_map(Value::as_str)
        .filter_map(|name| {
            headers
                .get(name)
                .map(|value| (name.to_owned(), json!(value)))
        })
        .collect();
    let dropped: Vec<&str> = rule["headerNamesDropped"]
        .as_array()
        .expect("dropped")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let names: Vec<&String> = headers
        .keys()
        .filter(|name| !dropped.contains(&name.as_str()))
        .collect();
    json!({ "method": method, "url": url, "body": body, "headers": values, "headerNames": names })
}

// ── Repeated text ──────────────────────────────────────────────────────────

/// `{"$repeat": "a", "count": 3}` stands for `"aaa"` in a case's bodies and upstream JSON.
fn as_repeat(node: &Value) -> Option<(&str, usize)> {
    let record = node.as_object()?;
    if record.len() != 2 {
        return None;
    }
    Some((
        record.get("$repeat")?.as_str()?,
        record.get("count")?.as_u64()? as usize,
    ))
}

fn repeats_of(value: &Value, found: &mut Vec<(String, usize)>) {
    if let Some((text, count)) = as_repeat(value) {
        found.push((text.to_owned(), count));
        return;
    }
    match value {
        Value::Array(values) => values.iter().for_each(|value| repeats_of(value, found)),
        Value::Object(values) => values.values().for_each(|value| repeats_of(value, found)),
        _ => {}
    }
}

fn expand_repeats(value: &Value) -> Value {
    if let Some((text, count)) = as_repeat(value) {
        return Value::String(text.repeat(count));
    }
    match value {
        Value::Array(values) => Value::Array(values.iter().map(expand_repeats).collect()),
        Value::Object(values) => Value::Object(
            values
                .iter()
                .map(|(key, value)| (key.clone(), expand_repeats(value)))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn compress_repeats(value: &Value, repeats: &[(String, usize)]) -> Value {
    if repeats.is_empty() {
        return value.clone();
    }
    match value {
        Value::String(text) => repeats
            .iter()
            .find(|(unit, count)| text.len() == unit.len() * count && *text == unit.repeat(*count))
            .map_or_else(
                || value.clone(),
                |(unit, count)| json!({ "$repeat": unit, "count": count }),
            ),
        Value::Array(values) => Value::Array(
            values
                .iter()
                .map(|value| compress_repeats(value, repeats))
                .collect(),
        ),
        Value::Object(values) => Value::Object(
            values
                .iter()
                .map(|(key, value)| (key.clone(), compress_repeats(value, repeats)))
                .collect(),
        ),
        other => other.clone(),
    }
}

// ── Native wire types ──────────────────────────────────────────────────────

fn check_wire(operation: &str, result: &Value) -> Result<(), String> {
    let row = &rules().operations[operation];
    let Some(name) = row["wire"].as_str() else {
        return Ok(());
    };
    static SCHEMA: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    let schema = SCHEMA.get_or_init(|| read_json(&root().join("conformance/native-wire.v1.json")));
    let definition = json!({ "$schema": schema["$schema"], "$defs": schema["$defs"], "$ref": format!("#/$defs/{name}") });
    let validator = jsonschema::validator_for(&definition).map_err(|error| error.to_string())?;
    let value = if row["parsed"] == true {
        &result["response"]
    } else {
        result
    };
    let payloads: Vec<&Value> = if row["streaming"] == true {
        value.as_array().into_iter().flatten().collect()
    } else {
        vec![value]
    };
    for payload in payloads {
        let errors: Vec<String> = validator
            .iter_errors(payload)
            .take(5)
            .map(|error| error.to_string())
            .collect();
        if !errors.is_empty() {
            return Err(format!(
                "{operation} violates the public wire type {name}: {errors:?}"
            ));
        }
    }
    Ok(())
}

// ── Replay transports ──────────────────────────────────────────────────────

fn method_name(method: HttpMethod) -> &'static str {
    match method {
        HttpMethod::Get => "GET",
        HttpMethod::Delete => "DELETE",
        HttpMethod::Post => "POST",
    }
}

/// JSON does not distinguish `8` from `8.0`: an integral float compares as its integer, as in the other drivers.
fn numbers_by_value(value: &Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(float) if number.is_f64() && float.fract() == 0.0 && float.abs() < 9.0e15 => {
                json!(float as i64)
            }
            _ => value.clone(),
        },
        Value::Array(values) => Value::Array(values.iter().map(numbers_by_value).collect()),
        Value::Object(values) => Value::Object(
            values
                .iter()
                .map(|(key, value)| (key.clone(), numbers_by_value(value)))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn compact(value: &Value) -> Vec<u8> {
    serde_json::to_vec(value).expect("JSON")
}

/// A text body seven bytes at a time, disconnecting or stalling where the exchange says.
fn chunked(status: u16, bytes: Vec<u8>, exchange: &Value) -> HttpResponse {
    let disconnect = exchange["disconnectAtByte"].as_u64().map(|at| at as usize);
    let boundary = disconnect.or_else(|| exchange["stallAtByte"].as_u64().map(|at| at as usize));
    let stall = Duration::from_millis(exchange["stallMs"].as_u64().unwrap_or(0));
    let mut chunks = Vec::new();
    let mut offset = 0;
    while offset < bytes.len() {
        let limit = match boundary {
            Some(at) if offset < at => at,
            _ => bytes.len(),
        };
        let end = (offset + 7).min(limit).min(bytes.len());
        chunks.push((offset, bytes[offset..end].to_vec()));
        offset = end;
    }
    if disconnect == Some(bytes.len()) {
        chunks.push((bytes.len(), Vec::new()));
    }
    let body = futures::stream::iter(chunks).then(move |(offset, chunk)| async move {
        if boundary.is_some_and(|at| offset == at) {
            if disconnect.is_some() {
                return Err(tokedex_core::transport::network_error(
                    "fixture",
                    "fixture",
                    "fixture body disconnected",
                ));
            }
            tokio::time::sleep(stall).await;
        }
        Ok(bytes::Bytes::from(chunk))
    });
    HttpResponse {
        status,
        headers: BTreeMap::new(),
        body: Box::pin(body),
    }
}

#[derive(Default)]
struct UpstreamReplay {
    exchanges: Mutex<VecDeque<Value>>,
    requests: Arc<Mutex<Vec<Value>>>,
    issuers: BTreeSet<String>,
}

#[async_trait]
impl HttpTransport for UpstreamReplay {
    async fn send(
        &self,
        request: HttpRequest,
        _context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        // Credential exchanges must never consume a recorded provider reply.
        if self.issuers.contains(&request.url) {
            let token =
                json!({"access_token":"fixture-token","expires_in":3600,"token_type":"Bearer"});
            let mut response = HttpResponse::bytes(200, compact(&token));
            response
                .headers
                .insert("content-type".into(), "application/json".into());
            return Ok(response);
        }
        let content_type = request
            .headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("content-type"))
            .map(|(_, value)| value.clone())
            .unwrap_or_default();
        let media = content_type
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let body = match (&request.body, media.as_str()) {
            (Value::Null, _) => Value::Null,
            (Value::String(text), "multipart/form-data") => multipart_body(&content_type, text),
            (value, "application/json") => value.clone(),
            _ => Value::Null,
        };
        self.requests
            .lock()
            .expect("requests")
            .push(normalize_upstream_request(
                method_name(request.method),
                &request.url,
                body,
                &request.headers,
            ));
        let exchange = self
            .exchanges
            .lock()
            .expect("exchanges")
            .pop_front()
            .ok_or_else(|| RouterError::Configuration {
                subkind: tokedex_core::errors::ConfigurationErrorSubkind::InvalidConfig,
                message: "the parity replay refuses an unrecorded upstream request".into(),
                source: None,
            })?;
        if let Some(delay) = exchange["wallDelayMs"].as_u64() {
            std::thread::sleep(Duration::from_millis(delay));
        }
        if let Some(delay) = exchange["delayMs"].as_u64() {
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
        let status = exchange["status"].as_u64().unwrap_or(200) as u16;
        let mut headers: BTreeMap<String, String> = exchange["headers"]
            .as_object()
            .map(|headers| {
                headers
                    .iter()
                    .filter_map(|(name, value)| {
                        value
                            .as_str()
                            .map(|value| (name.to_ascii_lowercase(), value.to_owned()))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let mut response = if let Some(encoded) = exchange["base64"].as_str() {
            let data = STANDARD.decode(encoded).expect("base64 exchange");
            if exchange.get("disconnectAtByte").is_some() {
                chunked(status, data, &exchange)
            } else {
                HttpResponse::bytes(status, data)
            }
        } else if exchange.get("json").is_some() {
            headers.insert("content-type".into(), "application/json".into());
            HttpResponse::bytes(status, compact(&exchange["json"]))
        } else {
            headers
                .entry("content-type".into())
                .or_insert_with(|| "text/event-stream".into());
            chunked(
                status,
                exchange["text"]
                    .as_str()
                    .unwrap_or_default()
                    .as_bytes()
                    .to_vec(),
                &exchange,
            )
        };
        response.headers = headers;
        Ok(response)
    }
}

fn serialize_sse(records: &[Value]) -> String {
    records
        .iter()
        .map(|record| {
            let prefix = record["event"]
                .as_str()
                .map(|event| format!("event: {event}\n"))
                .unwrap_or_default();
            let data = match &record["data"] {
                Value::String(text) => text.clone(),
                value => String::from_utf8(compact(value)).expect("UTF-8"),
            };
            format!("{prefix}data: {data}\n\n")
        })
        .collect()
}

struct GatewayReplay {
    exchanges: Mutex<VecDeque<Value>>,
    sent: Arc<Mutex<Vec<Value>>>,
}

#[async_trait]
impl HttpTransport for GatewayReplay {
    async fn send(
        &self,
        request: HttpRequest,
        _context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let rule = &rules().normalize["gatewayRequest"];
        let credential = |name: &str| {
            rule["credentialHeaders"]
                .as_array()
                .expect("credential headers")
                .iter()
                .any(|value| value == name)
        };
        let reviewed = |name: &str| {
            rule["headerValues"]
                .as_array()
                .expect("header values")
                .iter()
                .any(|value| value == name)
        };
        let placeholder = rule["credentialPlaceholder"].as_str().expect("placeholder");
        let mut headers = Map::new();
        for (name, value) in &request.headers {
            let lower = name.to_ascii_lowercase();
            if credential(&lower) {
                headers.insert(
                    lower.clone(),
                    json!(if lower == "authorization" {
                        format!("Bearer {placeholder}")
                    } else {
                        placeholder.to_owned()
                    }),
                );
            } else if reviewed(&lower) {
                headers.insert(lower, json!(value));
            }
        }
        // The path and query the client put on the wire, after the gateway origin.
        let path = request
            .url
            .strip_prefix(GATEWAY_URL)
            .unwrap_or(&request.url)
            .to_owned();
        let body = match &request.body {
            Value::String(text) if text.is_empty() => Value::Null,
            Value::String(text) => {
                serde_json::from_str(text).unwrap_or(Value::String(text.clone()))
            }
            other => other.clone(),
        };
        self.sent.lock().expect("sent").push(json!({ "method": method_name(request.method), "path": path, "headers": headers, "body": body }));
        let exchange = self
            .exchanges
            .lock()
            .expect("exchanges")
            .pop_front()
            .ok_or_else(|| RouterError::Configuration {
                subkind: tokedex_core::errors::ConfigurationErrorSubkind::InvalidConfig,
                message: "the SDK sent a gateway request the golden does not record".into(),
                source: None,
            })?;
        let response = &expand_repeats(&exchange["response"]);
        let bytes = if let Some(events) = response["events"].as_array() {
            serialize_sse(events).into_bytes()
        } else if response.get("body").is_some() {
            compact(&response["body"])
        } else {
            response["text"]
                .as_str()
                .unwrap_or_default()
                .as_bytes()
                .to_vec()
        };
        let mut reply =
            HttpResponse::bytes(response["status"].as_u64().unwrap_or(200) as u16, bytes);
        reply.headers = response["headers"]
            .as_object()
            .map(|headers| {
                headers
                    .iter()
                    .filter_map(|(name, value)| {
                        value.as_str().map(|value| (name.clone(), value.to_owned()))
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(reply)
    }
}

// ── The SDK as an application calls it ─────────────────────────────────────

#[derive(serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct Answer {
    ready: bool,
}

fn invalid(error: impl std::fmt::Display) -> Error {
    RouterError::Configuration {
        subkind: tokedex_core::errors::ConfigurationErrorSubkind::InvalidConfig,
        message: error.to_string(),
        source: None,
    }
    .into()
}

fn batch_error(error: BatchClientError) -> Error {
    RouterError::Configuration {
        subkind: tokedex_core::errors::ConfigurationErrorSubkind::InvalidConfig,
        message: error.to_string(),
        source: Some(Box::new(error)),
    }
    .into()
}

fn request<T: serde::de::DeserializeOwned>(body: Value) -> Result<T, Error> {
    serde_json::from_value(body).map_err(invalid)
}

async fn collect<S, T>(mut stream: S) -> Result<Value, Error>
where
    S: futures::Stream<Item = Result<T, Error>> + Unpin,
    T: serde::Serialize,
{
    let mut events = Vec::new();
    while let Some(event) = stream.next().await {
        events.push(json!(event?));
    }
    Ok(Value::Array(events))
}

fn without(mut body: Value, key: &str) -> (Option<Value>, Value) {
    let removed = body.as_object_mut().and_then(|object| object.remove(key));
    (removed, body)
}

type Method = fn(Router, Value, RequestOptions) -> BoxFuture<'static, Result<Value, Error>>;

/// Each operation's SDK method. A closure that named a method the SDK lacks would not compile.
const METHODS: &[(&str, Method)] = &[
    ("responses.create", |router, body, options| {
        Box::pin(async move {
            Ok(json!(
                router
                    .with_options(options)
                    .responses()
                    .create(body)
                    .await?
            ))
        })
    }),
    ("responses.stream", |router, body, options| {
        Box::pin(
            async move { collect(router.with_options(options).responses().stream(body)).await },
        )
    }),
    ("responses.parse", |router, body, options| {
        Box::pin(async move {
            let (_, body) = without(body, "text");
            let parsed = router
                .with_options(options)
                .responses()
                .parse::<Answer>(request(body)?)
                .await?;
            Ok(json!({ "response": parsed.response, "output_parsed": parsed.output_parsed }))
        })
    }),
    ("messages.create", |router, body, options| {
        Box::pin(async move {
            Ok(json!(
                router.with_options(options).messages().create(body).await?
            ))
        })
    }),
    ("messages.stream", |router, body, options| {
        Box::pin(async move { collect(router.with_options(options).messages().stream(body)).await })
    }),
    ("messages.count_tokens", |router, body, options| {
        Box::pin(async move {
            Ok(json!(
                router
                    .with_options(options)
                    .messages()
                    .count_tokens(body)
                    .await?
            ))
        })
    }),
    ("chat.completions.create", |router, body, options| {
        Box::pin(async move {
            Ok(json!(
                router
                    .with_options(options)
                    .chat()
                    .completions()
                    .create(body)
                    .await?
            ))
        })
    }),
    ("chat.completions.stream", |router, body, options| {
        Box::pin(async move {
            collect(
                router
                    .with_options(options)
                    .chat()
                    .completions()
                    .stream(body),
            )
            .await
        })
    }),
    ("generate_content.create", |router, body, options| {
        Box::pin(async move {
            let (model, body) = without(body, "model");
            let model = model
                .and_then(|model| model.as_str().map(str::to_owned))
                .unwrap_or_default();
            Ok(json!(
                router
                    .with_options(options)
                    .generate_content()
                    .create(&model, body)
                    .await?
            ))
        })
    }),
    ("generate_content.stream", |router, body, options| {
        Box::pin(async move {
            let (model, body) = without(body, "model");
            let model = model
                .and_then(|model| model.as_str().map(str::to_owned))
                .unwrap_or_default();
            collect(
                router
                    .with_options(options)
                    .generate_content()
                    .stream(&model, body),
            )
            .await
        })
    }),
    ("models.list", |router, _body, _options| {
        Box::pin(async move { Ok(json!(router.models().list().await?)) })
    }),
    ("models.discover", |router, _body, _options| {
        Box::pin(async move { Ok(json!(router.models().discover().await?)) })
    }),
    ("models.retrieve", |router, body, _options| {
        Box::pin(async move {
            let model = body["model"].as_str().unwrap_or_default().to_owned();
            Ok(json!(router.models().retrieve(&model).await?))
        })
    }),
    ("limits.retrieve", |router, _body, _options| {
        Box::pin(async move { Ok(json!(router.limits().retrieve().await?)) })
    }),
    ("batches.create", |router, body, _options| {
        Box::pin(async move {
            Ok(json!(
                router
                    .batches()
                    .create(&request(body)?, BatchCallOptions::default())
                    .await
                    .map_err(batch_error)?
            ))
        })
    }),
    ("batches.retrieve", |router, body, _options| {
        Box::pin(async move {
            Ok(json!(
                router
                    .batches()
                    .retrieve(
                        body["id"].as_str().unwrap_or_default(),
                        BatchCallOptions::default()
                    )
                    .await
                    .map_err(batch_error)?
            ))
        })
    }),
    ("batches.cancel", |router, body, _options| {
        Box::pin(async move {
            Ok(json!(
                router
                    .batches()
                    .cancel(
                        body["id"].as_str().unwrap_or_default(),
                        BatchCallOptions::default()
                    )
                    .await
                    .map_err(batch_error)?
            ))
        })
    }),
    ("batches.results", |router, body, _options| {
        Box::pin(async move {
            let file = match body["file"].as_str() {
                Some("errors") => Some(BatchFile::Errors),
                Some("output") => Some(BatchFile::Output),
                _ => None,
            };
            let id = body["id"].as_str().unwrap_or_default();
            Ok(
                match router
                    .batches()
                    .results(
                        id,
                        BatchResultOptions {
                            file,
                            ..Default::default()
                        },
                    )
                    .await
                    .map_err(batch_error)?
                {
                    BatchResult::File { response } => {
                        json!({ "kind": "file", "body": String::from_utf8_lossy(&response.collect("tokedex", "batch").await?) })
                    }
                    BatchResult::Inline { data } => json!({ "kind": "inline", "data": data }),
                    BatchResult::Downloads { urls } => json!({ "kind": "downloads", "urls": urls }),
                },
            )
        })
    }),
];

fn method(operation: &str) -> Method {
    METHODS
        .iter()
        .find(|(id, _)| *id == operation)
        .map(|(_, method)| *method)
        .unwrap_or_else(|| panic!("no SDK method for {operation}"))
}

/// Every native tool-call id of a buffered result or an event list, in order.
fn native_call_ids(operation: &str, result: &Value) -> Vec<String> {
    let ids: Vec<&str> = if operation.starts_with("chat.completions") {
        if operation.ends_with(".stream") {
            result
                .as_array()
                .into_iter()
                .flatten()
                .flat_map(|event| event["choices"].as_array().into_iter().flatten())
                .flat_map(|choice| {
                    choice["delta"]["tool_calls"]
                        .as_array()
                        .into_iter()
                        .flatten()
                })
                .filter_map(|call| call["id"].as_str())
                .collect()
        } else {
            result["choices"][0]["message"]["tool_calls"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|call| call["id"].as_str())
                .collect()
        }
    } else if operation.starts_with("messages") {
        if operation.ends_with(".stream") {
            result
                .as_array()
                .into_iter()
                .flatten()
                .filter(|event| {
                    event["type"] == "content_block_start"
                        && event["content_block"]["type"] == "tool_use"
                })
                .filter_map(|event| event["content_block"]["id"].as_str())
                .collect()
        } else {
            result["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|block| block["type"] == "tool_use")
                .filter_map(|block| block["id"].as_str())
                .collect()
        }
    } else if operation.starts_with("responses") {
        if operation.ends_with(".stream") {
            result
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|event| event["item"]["call_id"].as_str())
                .collect()
        } else {
            result["output"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|item| item["call_id"].as_str())
                .collect()
        }
    } else {
        Vec::new()
    };
    let mut unique: Vec<String> = Vec::new();
    for id in ids {
        if !id.is_empty() && !unique.iter().any(|seen| seen == id) {
            unique.push(id.to_owned());
        }
    }
    unique
}

fn response_id(result: &Value) -> Option<String> {
    match result {
        Value::Array(events) => events
            .iter()
            .rev()
            .find_map(|event| event["response"]["id"].as_str())
            .map(str::to_owned),
        Value::Object(record) if record.contains_key("output_parsed") => {
            record["response"]["id"].as_str().map(str::to_owned)
        }
        Value::Object(record) => record.get("id").and_then(Value::as_str).map(str::to_owned),
        _ => None,
    }
}

fn substitute(body: &Value, previous: &BTreeMap<String, String>) -> Value {
    fn visit(node: &Value, previous: &BTreeMap<String, String>) -> Value {
        match node {
            Value::String(marker) if marker == "$nativeCallId" => {
                json!(previous.get("nativeCallId"))
            }
            // `$nativeCallId:N`: the previous step's N-th native call, counting from 0.
            Value::String(marker) if marker.starts_with("$nativeCallId:") => {
                json!(previous.get(&marker[1..]))
            }
            Value::String(marker) if marker == "$batch" => json!(previous.get("batchId")),
            Value::Array(values) => {
                Value::Array(values.iter().map(|value| visit(value, previous)).collect())
            }
            Value::Object(values) => Value::Object(
                values
                    .iter()
                    .map(|(key, value)| (key.clone(), visit(value, previous)))
                    .collect(),
            ),
            other => other.clone(),
        }
    }
    let mut resolved = visit(body, previous);
    if resolved["previous_response_id"] == "$previous" {
        resolved["previous_response_id"] = json!(previous.get("responseId"));
    }
    resolved
}

fn gateway_error_record(gateway: &tokedex_engine::GatewayError) -> Value {
    let mut record = json!({ "kind": gateway.kind, "message": gateway.message });
    if let Some(code) = &gateway.code {
        record["code"] = json!(code);
    }
    record
}

fn error_record(error: &Error) -> Value {
    let mut record = json!({ "message": error.to_string() });
    match error {
        Error::Routing(gateway) => return gateway_error_record(gateway),
        Error::ProviderNotServed(refused) => {
            record["kind"] = json!("ProviderNotServed");
            record["status"] = json!(tokedex::ProviderNotServed::STATUS);
            record["code"] = json!(tokedex::ProviderNotServed::CODE);
            record["message"] = json!(refused.message);
        }
        Error::Router(router) => {
            if let Some(gateway) = tokedex::router::gateway_error(router) {
                return gateway_error_record(gateway);
            }
            match router.as_ref() {
                RouterError::FidelityError(fidelity) => {
                    record["kind"] = json!("FidelityError");
                    record["phase"] = json!(fidelity.phase);
                    record["issues"] = json!(fidelity.issues);
                }
                RouterError::Provider {
                    message,
                    status_code,
                    raw,
                    subkind,
                    ..
                } => {
                    record["kind"] = json!("Provider");
                    record["subkind"] = json!(subkind);
                    record["message"] = json!(message);
                    if let Some(status) = status_code {
                        record["status"] = json!(status);
                    }
                    if let Some(code) = raw
                        .as_deref()
                        // A Responses error event has no `error` envelope.
                        .and_then(|body| body.pointer("/error/code").or_else(|| body.get("code")))
                        .filter(|code| !code.is_null())
                    {
                        record["code"] = code.clone();
                    }
                    if let Some(report) = raw
                        .as_deref()
                        .and_then(|body| body.get("x-tokedex-fidelity-v1"))
                    {
                        record["projectionReport"] = report.clone();
                    }
                }
                RouterError::Configuration {
                    message, source, ..
                } => {
                    record["kind"] = json!("Configuration");
                    if let Some(BatchClientError::Response { status, code, .. }) =
                        source.as_ref().and_then(|source| source.downcast_ref())
                    {
                        record["kind"] = json!("BatchClientError");
                        record["status"] = json!(status);
                        if let Some(code) = code {
                            record["code"] = json!(code);
                        }
                    }
                    record["message"] = json!(message);
                }
                other => {
                    record["kind"] = json!(
                        format!("{other:?}")
                            .split(['(', ' ', '{'])
                            .next()
                            .unwrap_or("Router")
                    )
                }
            }
        }
        other => {
            record["kind"] = json!(
                format!("{other:?}")
                    .split(['(', ' ', '{'])
                    .next()
                    .unwrap_or("Error")
            )
        }
    }
    record
}

/// The refusal a streamed event reports, as the reference reads the gateway's stream.
fn stream_error(packet: &Value) -> Option<Value> {
    let record = packet.as_object()?;
    let errored = record.get("error").is_some_and(|error| !error.is_null())
        || matches!(
            record.get("type").and_then(Value::as_str),
            Some("error" | "response.failed")
        );
    if !errored {
        return None;
    }
    let mut found = record
        .get("error")
        .filter(|error| !error.is_null())
        .or_else(|| packet.pointer("/response/error"))
        .unwrap_or(packet)
        .clone();
    if let Some(report) = record.get("x-tokedex-fidelity-v1") {
        found["projectionReport"] = report.clone();
    }
    Some(found)
}

/// The case's Router provider order by model id, in both modes.
fn router_provider_order(case: &Value) -> BTreeMap<String, Vec<String>> {
    case["router"]["providerOrder"]
        .as_object()
        .map(|orders| {
            orders
                .iter()
                .map(|(model, ids)| {
                    let ids = ids.as_array().into_iter().flatten();
                    (
                        model.clone(),
                        ids.filter_map(Value::as_str).map(str::to_owned).collect(),
                    )
                })
                .collect()
        })
        .unwrap_or_default()
}

fn call_options(step: &Value) -> Result<RequestOptions, Error> {
    let mut options = RequestOptions::default();
    if let Some(headers) = step["headers"].as_object() {
        options.headers = headers
            .iter()
            .filter_map(|(name, value)| {
                value.as_str().map(|value| (name.clone(), value.to_owned()))
            })
            .collect();
    }
    if let Some(fidelity) = step.get("fidelity") {
        options.fidelity =
            Some(serde_json::from_value::<FidelityPolicy>(fidelity.clone()).map_err(invalid)?);
    }
    if let Some(providers) = step["providers"].as_array() {
        options = options.providers(
            providers
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned),
        );
    }
    if let Some(order) = step["providerOrder"].as_array() {
        options = options.provider_order(order.iter().filter_map(Value::as_str).map(str::to_owned));
    }
    Ok(options)
}

enum StepFailure {
    Sdk(Error),
    Stream { reported: Value, events: Value },
}

/// Both fixture sources pass previous IDs through the same JSON boundary.
async fn observe_step(
    router: &Router,
    step: &Value,
    previous: &mut BTreeMap<String, String>,
    options: RequestOptions,
) -> Result<Value, StepFailure> {
    let operation = step["operation"].as_str().expect("operation");
    let body = substitute(&step["body"], previous);
    let result = method(operation)(router.clone(), body, options)
        .await
        .map_err(StepFailure::Sdk)?;
    let result: Value = serde_json::from_str(&result.to_string()).expect("JSON round trip");
    if let Some(reported) = result
        .as_array()
        .into_iter()
        .flatten()
        .find_map(stream_error)
    {
        return Err(StepFailure::Stream {
            reported,
            events: result,
        });
    }
    if let Some(id) = response_id(&result) {
        previous.insert("responseId".to_owned(), id);
    }
    let call_ids = native_call_ids(operation, &result);
    if let Some(first) = call_ids.first() {
        previous.insert("nativeCallId".to_owned(), first.clone());
    }
    for (index, id) in call_ids.into_iter().enumerate() {
        previous.insert(format!("nativeCallId:{index}"), id);
    }
    if operation.starts_with("batches.")
        && let Some(id) = result["id"].as_str()
    {
        previous.insert("batchId".to_owned(), id.to_owned());
    }
    Ok(result)
}

/// Runs a case's steps; a refusal's record, plus everything the error hands the
/// caller (`Debug` includes a provider's raw body), searched for sensitive values.
async fn observe(router: Router, case: &Value) -> (Result<(), Value>, Vec<Value>, String) {
    let mut results = Vec::new();
    let mut previous: BTreeMap<String, String> = BTreeMap::new();
    for step in case["steps"].as_array().expect("steps") {
        let outcome = match call_options(step) {
            Ok(options) => observe_step(&router, step, &mut previous, options).await,
            Err(error) => Err(StepFailure::Sdk(error)),
        };
        match outcome {
            Ok(result) => results.push(result),
            Err(StepFailure::Stream { reported, events }) => {
                let mut refusal = json!({ "kind": "StreamError", "message": reported["message"].as_str().unwrap_or_default() });
                if reported["code"].is_string() || reported["code"].is_number() {
                    refusal["code"] = reported["code"].clone();
                }
                if !reported["projectionReport"].is_null() {
                    refusal["projectionReport"] = reported["projectionReport"].clone();
                }
                // The failed stream is no result, but what it exposed is searched for secrets.
                return (Err(refusal), results, events.to_string());
            }
            Err(StepFailure::Sdk(error)) => {
                return (Err(error_record(&error)), results, format!("{error:?}"));
            }
        }
    }
    (Ok(()), results, String::new())
}

fn check_refusal(case: &Value, golden: &Value, error: &Value, mode: &str) -> Result<(), String> {
    let expected = &case["expect"];
    let outcome = &golden["outcome"];
    let reference = &outcome["error"];
    let message = error["message"].as_str().unwrap_or_default();
    let fail = |what: &str| Err(format!("{what}: {error}"));
    if !reference["projectionReport"].is_null()
        && numbers_by_value(&error["projectionReport"])
            != numbers_by_value(&reference["projectionReport"])
    {
        return fail("the refusal discloses the same fidelity report");
    }
    if mode == "gateway-client" {
        if error["status"] != outcome["status"] {
            return fail("gateway HTTP status");
        }
        if !reference["code"].is_null() && error["code"] != reference["code"] {
            return fail("gateway error code");
        }
        if expected.get("streamErrorCode").is_some()
            && message != reference["message"].as_str().unwrap_or_default()
        {
            return fail("in-stream error message");
        }
        for fragment in [&expected["issuePath"], &expected["messageIncludes"]]
            .into_iter()
            .filter_map(Value::as_str)
        {
            if !message.contains(fragment) {
                return fail(&format!("message names {fragment}"));
            }
        }
        return Ok(());
    }
    let http = case["steps"].as_array().into_iter().flatten().any(|step| {
        rules().operations[step["operation"].as_str().unwrap_or_default()]["embeddedErrors"]
            == "http"
    });
    if http
        && (error["status"] != outcome["status"]
            || error["code"] != reference["code"]
            || message != reference["message"].as_str().unwrap_or_default())
    {
        return fail("the gateway refusal, embedded");
    }
    let issue = |path: &Value| {
        error["issues"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|issue| &issue["path"] == path)
    };
    if expected.get("streamErrorCode").is_some()
        && (error["kind"] != "FidelityError"
            || error["phase"] != "response"
            || !issue(&expected["streamIssuePath"]))
    {
        return fail("response-phase fidelity refusal");
    }
    if let Some(fragment) = expected["messageIncludes"].as_str()
        && !message.contains(fragment)
    {
        return fail(&format!("message names {fragment}"));
    }
    if !expected["issuePath"].is_null() && !issue(&expected["issuePath"]) {
        return fail("issue path");
    }
    if !expected["providerSubkind"].is_null() && error["subkind"] != expected["providerSubkind"] {
        return fail("the provider's error");
    }
    Ok(())
}

async fn run_case(id: &str, declared: &Value, mode: &str) -> Result<(), String> {
    let golden = read_json(&corpus().join("goldens").join(format!("{id}.json")));
    // Bodies and answers run written out; comparisons fold them back.
    let mut repeats = Vec::new();
    repeats_of(
        &json!([declared["steps"], declared["upstream"]]),
        &mut repeats,
    );
    let mut case = declared.clone();
    case["steps"] = expand_repeats(&declared["steps"]);
    case["upstream"] = expand_repeats(&declared["upstream"]);
    let upstream = Arc::new(Mutex::new(Vec::new()));
    let sent = Arc::new(Mutex::new(Vec::new()));
    let router = if mode == "embedded" {
        let credentials: BTreeMap<String, String> = case["credentials"]
            .as_object()
            .expect("credentials")
            .iter()
            .filter_map(|(name, value)| {
                value.as_str().map(|value| (name.clone(), value.to_owned()))
            })
            .collect();
        let packed = packed_authorities();
        let name = case["authority"].as_str().expect("authority");
        let mut options = RouterOptions {
            authority: Some(expand_shared(
                &packed["authorities"][name],
                &packed["shared"],
            )),
            ..Default::default()
        };
        options.credentials = Some(Arc::new(move |name| credentials.get(name).cloned()));
        // The parity gateway defaults to 2026-01-02 UTC.
        let now = case["router"]["nowMs"]
            .as_u64()
            .unwrap_or(1_767_312_000_000);
        options.now = Some(Arc::new(move || now));
        options.continuation.owner_key = case["router"]["ownerKey"].as_str().map(str::to_owned);
        options.batch_receipt_secret = case["router"]["batch"]["receiptSecret"]
            .as_str()
            .map(str::to_owned);
        options.xiaomi_batch_origin = case["router"]["batch"]["xiaomiBatchOrigin"]
            .as_str()
            .map(str::to_owned);
        options.custom_models = custom_models(&case);
        options.provider_order = router_provider_order(&case);
        let transport: Arc<dyn HttpTransport> = Arc::new(UpstreamReplay {
            exchanges: Mutex::new(
                case["upstream"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                    .into(),
            ),
            requests: upstream.clone(),
            ..Default::default()
        });
        options.document_transport = Some(transport.clone());
        options.transport = Some(transport);
        Router::with_custom_model_prices(options, custom_model_prices(&case))
    } else {
        let mut options = GatewayOptions::new(GATEWAY_URL, "parity-gateway-key");
        options.provider_order = router_provider_order(&case);
        options.transport = Some(Arc::new(GatewayReplay {
            exchanges: Mutex::new(
                golden["exchanges"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                    .into(),
            ),
            sent: sent.clone(),
        }));
        Router::new(options)
    };
    let (outcome, results, exposed) = match router {
        Ok(router) => observe(router, &case).await,
        Err(error) => (Err(error_record(&error)), Vec::new(), format!("{error:?}")),
    };
    let accepted = golden["outcome"]["accepted"] == true;
    if outcome.is_ok() != accepted {
        return Err(format!("outcome: {outcome:?}"));
    }
    if mode == "embedded" {
        let made = numbers_by_value(&compress_repeats(
            &Value::Array(upstream.lock().expect("requests").clone()),
            &repeats,
        ));
        if made != numbers_by_value(&golden["upstream"]) {
            return Err(format!(
                "upstream requests:\n  sdk:    {made}\n  golden: {}",
                golden["upstream"]
            ));
        }
    } else {
        let decode = |requests: &Value| -> Value {
            Value::Array(
                requests
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|request| {
                        let mut request = request.clone();
                        let path = request["path"].as_str().unwrap_or_default();
                        request["path"] =
                            json!(percent_encoding::percent_decode_str(path).decode_utf8_lossy());
                        request
                    })
                    .collect(),
            )
        };
        let made = numbers_by_value(&decode(&compress_repeats(
            &Value::Array(sent.lock().expect("sent").clone()),
            &repeats,
        )));
        let expected = numbers_by_value(&decode(&Value::Array(
            golden["exchanges"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|exchange| exchange["request"].clone())
                .collect(),
        )));
        if made != expected {
            return Err(format!(
                "gateway requests:\n  sdk:    {made}\n  golden: {expected}"
            ));
        }
    }
    match &outcome {
        Ok(()) => {
            for (step, result) in case["steps"]
                .as_array()
                .expect("steps")
                .iter()
                .zip(&results)
            {
                check_wire(step["operation"].as_str().unwrap_or_default(), result)?;
            }
            let mut supplied = supplied_strings(
                case["upstream"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or_default(),
            );
            supplied.extend(
                case["supplied"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_owned),
            );
            let clocks: Vec<String> = case["generatedClocks"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            let value = if results.len() > 1 {
                Value::Array(results.clone())
            } else {
                results[0].clone()
            };
            let normalized = numbers_by_value(&normalize_result(
                &compress_repeats(&value, &repeats),
                &supplied,
                &clocks,
            )?);
            if normalized != numbers_by_value(&golden["outcome"]["result"]) {
                return Err(format!(
                    "normalised result:\n  sdk:    {normalized}\n  golden: {}",
                    golden["outcome"]["result"]
                ));
            }
        }
        Err(error) => check_refusal(&case, &golden, error, mode)?,
    }
    let observed = format!("{results:?} {outcome:?} {exposed}");
    for secret in case["sensitiveValues"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if observed.contains(secret) {
            return Err("a sensitive value was retained".into());
        }
    }
    Ok(())
}

// ── The corpus and its trials ──────────────────────────────────────────────

fn run_modes(case: &Value) -> Vec<String> {
    let modes: Vec<String> = case["modes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    let skip = &case["skip"]["rust"];
    if skip.is_null() {
        return modes;
    }
    let skipped: Vec<&str> = skip["modes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if skip["modes"].is_null() {
        return Vec::new();
    }
    modes
        .into_iter()
        .filter(|mode| !skipped.contains(&mode.as_str()))
        .collect()
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime")
}

fn vectors() -> Result<(), Failed> {
    let vectors = read_json(&corpus().join("normalize/vectors.v1.json"));
    for vector in vectors["results"].as_array().expect("results") {
        let supplied: BTreeSet<String> = vector["supplied"]
            .as_array()
            .expect("supplied")
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let clocks: Vec<String> = vector["generatedClocks"]
            .as_array()
            .expect("clocks")
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let outcome = normalize_result(&vector["input"], &supplied, &clocks);
        match (vector["error"] == true, outcome) {
            (true, Err(_)) => {}
            (false, Ok(value)) if value == vector["expected"] => {}
            (_, outcome) => return Err(format!("{}: {outcome:?}", vector["name"]).into()),
        }
    }
    for vector in vectors["upstreamRequests"].as_array().expect("requests") {
        let input = &vector["input"];
        let headers: BTreeMap<String, String> = input["headers"]
            .as_object()
            .expect("headers")
            .iter()
            .map(|(name, value)| (name.clone(), value.as_str().unwrap_or_default().to_owned()))
            .collect();
        let normalized = normalize_upstream_request(
            input["method"].as_str().unwrap_or_default(),
            input["url"].as_str().unwrap_or_default(),
            input["body"].clone(),
            &headers,
        );
        if normalized != vector["expected"] {
            return Err(format!("{}: {normalized}", vector["name"]).into());
        }
    }
    for vector in vectors["supplied"].as_array().expect("supplied") {
        let supplied: Vec<String> =
            supplied_strings(vector["upstream"].as_array().expect("upstream"))
                .into_iter()
                .collect();
        if json!(supplied) != vector["expected"] {
            return Err(format!("{}: {supplied:?}", vector["name"]).into());
        }
    }
    Ok(())
}

#[path = "parity/call_options.rs"]
mod call_options;
#[path = "parity/canonical_requests.rs"]
mod canonical_requests;
#[path = "parity/catalogue.rs"]
mod catalogue;
#[path = "parity/provider_answers.rs"]
mod provider_answers;
#[path = "parity/request_fields.rs"]
mod request_fields;

fn main() {
    let arguments = Arguments::from_args();
    if arguments.filter.as_deref() == Some("catalogue-matrix") {
        libtest_mimic::run(&arguments, catalogue::trials()).exit();
    }
    let ids = corpus_ids("cases");
    let cases: BTreeMap<String, Value> = ids
        .iter()
        .map(|id| {
            (
                id.clone(),
                read_json(&corpus().join("cases").join(format!("{id}.json"))),
            )
        })
        .collect();
    let cases = Arc::new(cases);
    let planned_corpus: Vec<String> = ids
        .iter()
        .filter(|id| !run_modes(&cases[*id]).is_empty())
        .cloned()
        .collect();
    let mut trials = vec![
        Trial::test("the corpus is current", || {
            let stale = stale_corpus();
            if stale.is_empty() {
                Ok(())
            } else {
                Err(format!("The parity corpus is stale ({}). Regenerate it: pnpm -C typescript exec vitest run --update --project parity:gateway", stale.join(", ")).into())
            }
        }),
        Trial::test(
            "the Rust normaliser passes the shared normalisation vectors",
            vectors,
        ),
        Trial::test("every operation has a method", || {
            let missing: Vec<&String> = rules()
                .sdk_operations
                .iter()
                .filter(|operation| METHODS.iter().all(|(id, _)| id != operation))
                .collect();
            if missing.is_empty() {
                Ok(())
            } else {
                Err(format!("no SDK method for {missing:?}").into())
            }
        }),
        {
            let cases = cases.clone();
            let planned = planned_corpus.clone();
            Trial::test(
                "every operation has an accepted and a refused case",
                move || {
                    for operation in &rules().sdk_operations {
                        let named: Vec<&Value> = planned
                            .iter()
                            .map(|id| &cases[id])
                            .filter(|case| {
                                case["steps"]
                                    .as_array()
                                    .into_iter()
                                    .flatten()
                                    .any(|step| &step["operation"] == operation)
                            })
                            .collect();
                        if !named.iter().any(|case| case["expect"]["accepted"] == true) {
                            return Err(format!("{operation} has no accepted case").into());
                        }
                        if !named.iter().any(|case| case["expect"]["accepted"] == false) {
                            return Err(format!("{operation} has no refused case").into());
                        }
                    }
                    Ok(())
                },
            )
        },
        {
            let cases = cases.clone();
            let planned = planned_corpus.clone();
            Trial::test(
                "the planned cases are the goldens less curl-only cases and skips",
                move || {
                    let expected: Vec<String> = corpus_ids("goldens")
                        .into_iter()
                        .filter(|id| {
                            cases
                                .get(id)
                                .is_some_and(|case| !run_modes(case).is_empty())
                        })
                        .collect();
                    if expected == planned {
                        Ok(())
                    } else {
                        Err("the planned cases differ from the goldens".into())
                    }
                },
            )
        },
    ];
    for id in planned_corpus {
        for mode in run_modes(&cases[&id]) {
            let cases = Arc::clone(&cases);
            let id = id.clone();
            trials.push(Trial::test(format!("{id} {mode}"), move || {
                runtime()
                    .block_on(run_case(&id, &cases[&id], &mode))
                    .map_err(Failed::from)
            }));
        }
    }
    trials.extend(request_fields::trials());
    trials.extend(call_options::trials());
    trials.extend(canonical_requests::trials());
    trials.extend(provider_answers::trials());
    // A recorded difference still runs, and must still differ: one that stops
    // reproducing fails, so its skip and ledger row are removed with the fix.
    for id in ids {
        let case = &cases[&id];
        let skip = &case["skip"]["rust"];
        if skip.is_null() {
            continue;
        }
        let runs = run_modes(case);
        for mode in case["modes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|mode| !runs.iter().any(|run| run == mode))
        {
            let cases = Arc::clone(&cases);
            let id = id.clone();
            let mode = mode.to_owned();
            let ledger = skip["ledger"].as_str().unwrap_or_default().to_owned();
            trials.push(Trial::test(format!("{id} {mode} differs ({ledger})"), move || {
                match runtime().block_on(run_case(&id, &cases[&id], &mode)) {
                    Err(_) => Ok(()),
                    Ok(()) => Err(format!("the recorded difference \"{ledger}\" no longer reproduces: remove its skip and update the ledger row").into()),
                }
            }));
        }
    }
    libtest_mimic::run(&arguments, trials).exit();
}

/// The custom models a case declares to its Router beside the authority: native
/// endpoints on a server URL, or models a catalogue provider hosts.
fn custom_model_rows(case: &Value) -> impl Iterator<Item = &Value> {
    case["router"]["customModels"]
        .as_array()
        .into_iter()
        .flatten()
}

fn custom_model_prices(case: &Value) -> BTreeMap<(String, String), RouterCustomPrice> {
    custom_model_rows(case)
        .filter_map(|row| {
            let price = row.get("price")?;
            let rates = if price["free"] == true {
                RouterCustomPrice::Free
            } else {
                RouterCustomPrice::tokens(
                    price["input"].as_str().expect("custom input rate"),
                    price["output"].as_str().expect("custom output rate"),
                )
            };
            Some((
                (
                    row["model"].as_str().expect("public model").into(),
                    row["provider"].as_str().expect("hosted provider").into(),
                ),
                rates,
            ))
        })
        .collect()
}

fn custom_models(case: &Value) -> Vec<RouterCustomModel> {
    custom_model_rows(case)
        .map(|row| {
            let model = row["model"].as_str().unwrap_or_default();
            let mut custom = match row["provider"].as_str() {
                Some(provider) => RouterCustomModel::on_provider(
                    model,
                    provider,
                    row["upstreamModel"].as_str().unwrap_or_default(),
                ),
                None => RouterCustomModel::new(model, row["baseUrl"].as_str().unwrap_or_default()),
            };
            custom.protocol = Some(match row["protocol"].as_str() {
                Some("openai.responses") => RouterCustomProtocol::Responses,
                Some("google.generate-content") => RouterCustomProtocol::GoogleGenerateContent,
                Some("bedrock.converse") => RouterCustomProtocol::BedrockConverse,
                Some("anthropic.messages") => RouterCustomProtocol::Messages {
                    // A provider-hosted declaration may leave the installed version implied.
                    api_version: row["messages"]["apiVersion"]
                        .as_str()
                        .unwrap_or(if row["provider"].is_string() {
                            "2023-06-01"
                        } else {
                            ""
                        })
                        .into(),
                    max_output_tokens: row["messages"]["maxOutputTokens"]
                        .as_u64()
                        .and_then(|value| value.try_into().ok())
                        .unwrap_or(0),
                },
                _ => RouterCustomProtocol::ChatCompletions,
            });
            custom.upstream_model = row["upstreamModel"].as_str().map(str::to_owned);
            custom.api_key = row["apiKey"].as_str().map(Into::into);
            custom.listed = row["listed"].as_bool().unwrap_or(true);
            custom
        })
        .collect()
}
