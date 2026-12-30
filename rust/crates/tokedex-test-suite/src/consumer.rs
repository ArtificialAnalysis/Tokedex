//! Shared recording harness for public SDK and internal engine conformance executables.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::Value;

/// Materialize the bytes returned by a recorded provider fixture.
pub fn fixture_response_bytes(fixture: &Value) -> Vec<u8> {
    if let Some(encoded) = fixture["base64"].as_str() {
        STANDARD.decode(encoded).expect("base64 fixture")
    } else if let Some(text) = fixture["text"].as_str() {
        text.as_bytes().to_vec()
    } else {
        fixture["json"].to_string().into_bytes()
    }
}

/// Preserve binary Bedrock streams in the test consumer's JSON report.
pub fn captured_body(bytes: &[u8], content_type: Option<&String>) -> Value {
    if content_type.is_some_and(|value| value.contains("application/vnd.amazon.eventstream")) {
        serde_json::json!({ "base64": STANDARD.encode(bytes) })
    } else {
        serde_json::json!({ "text": String::from_utf8_lossy(bytes) })
    }
}

/// The longest wait a retry hint may name: an hour.
pub const RETRY_HINT_MAX_MS: u64 = 3_600_000;

/// Google's `google.rpc.RetryInfo.retryDelay` (`"37s"`) in an error body, in ms and bounded.
pub fn retry_info_ms(body: &str) -> Option<u64> {
    let value = serde_json::from_str::<Value>(body).ok()?;
    let entries = match value {
        Value::Array(entries) => entries,
        other => vec![other],
    };
    entries.iter().find_map(|entry| {
        entry["error"]["details"]
            .as_array()?
            .iter()
            .find_map(|detail| {
                let kind = detail["@type"].as_str()?;
                let seconds = detail["retryDelay"].as_str()?.strip_suffix('s')?;
                let (whole, fraction) = seconds.split_once('.').unwrap_or((seconds, "0"));
                let digits = |part: &str, most: usize| {
                    !part.is_empty()
                        && part.len() <= most
                        && part.bytes().all(|byte| byte.is_ascii_digit())
                };
                if !kind.ends_with("google.rpc.RetryInfo")
                    || !digits(whole, 7)
                    || !digits(fraction, 9)
                {
                    return None;
                }
                let ms = (seconds.parse::<f64>().ok()? * 1000.0).round() as u64;
                Some(ms.min(RETRY_HINT_MAX_MS))
            })
    })
}

/// Expand the consumer harness beside its host-specific operation dispatcher.
#[macro_export]
macro_rules! sdk_consumer_support {
    ($build_router:expr) => {
struct RecordedTransport {
    fixtures: Mutex<VecDeque<Value>>,
    requests: Arc<Mutex<Vec<Value>>>,
    live: bool,
    capture_native_response: bool,
    transport_progress: bool,
}

// The parent keeps the command's monotonic clock. Flush even if the request
// never returns a result. No request or response data crosses this channel.
fn progress(phase: &str, index: usize) {
    println!("{}", json!({"transportProgress":phase,"index":index}));
    std::io::Write::flush(&mut io::stdout()).expect("flush transport progress");
}

// The SDK can drop a pending read at the deadline, without the transport
// returning an error. Stop accounting for upstream time on both paths.
struct PendingCapture(Option<usize>);

impl Drop for PendingCapture {
    fn drop(&mut self) {
        if let Some(index) = self.0 {
            progress("interrupted", index);
        }
    }
}

fn native_call_id(value: &Value) -> Option<Value> {
    if matches!(
        value["type"].as_str(),
        Some("function_call" | "custom_tool_call")
    ) && value["call_id"].is_string()
    {
        return Some(value["call_id"].clone());
    }
    if value["type"] == "tool_use" && value["id"].is_string() {
        return Some(value["id"].clone());
    }
    if let Some(calls) = value.get("tool_calls").and_then(Value::as_array)
        && let Some(id) = calls
            .iter()
            .find_map(|call| call.get("id").filter(|id| id.is_string()))
    {
        return Some(id.clone());
    }
    match value {
        Value::Array(values) => values.iter().find_map(native_call_id),
        Value::Object(values) => values.values().find_map(native_call_id),
        _ => None,
    }
}

fn substitute_native_call(value: &mut Value, call_id: &Option<Value>) {
    match value {
        Value::String(marker) if marker == "$nativeCallId" => {
            *value = call_id.clone().unwrap_or(Value::Null);
        }
        Value::Array(values) => values
            .iter_mut()
            .for_each(|value| substitute_native_call(value, call_id)),
        Value::Object(values) => values
            .values_mut()
            .for_each(|value| substitute_native_call(value, call_id)),
        _ => {}
    }
}
#[async_trait]
impl HttpTransport for RecordedTransport {
    async fn send(
        &self,
        request: HttpRequest,
        _context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let index = {
            let mut records = self.requests.lock().expect("requests");
            let index = records.len();
            let headers = request.headers.iter().filter(|(name,_)| {
                matches!(name.as_str(), "anthropic-beta" | "content-type")
                    || (!self.live && matches!(name.as_str(), "x-session-affinity" | "x-grok-conv-id"))
            }).collect::<BTreeMap<_,_>>();
            records.push(json!({"method":format!("{:?}",request.method).to_ascii_uppercase(),"url":request.url,"body":request.body,"headerNames":request.headers.keys().collect::<Vec<_>>(),"headers":headers}));
            index
        };
        if self.transport_progress {
            progress("dispatch", index);
        }
        if self.live {
            let response = tokedex_core::transport::ReqwestTransport::default()
                .send(request, _context)
                .await?;
            {
                let mut records = self.requests.lock().expect("requests");
                if let Some(record) = records.get_mut(index) {
                    record["status"] = json!(response.status);
                    record["requestId"] = response
                        .headers
                        .get("x-request-id")
                        .or_else(|| response.headers.get("request-id"))
                        .map(|id| json!(id))
                        .unwrap_or(Value::Null);
                    // How long a refusing provider asked to wait, for live-cell.mjs
                    // retryDelay: only a parsed, bounded number, and no body read.
                    if let Some(ms) = tokedex_core::retry::parse_retry_after_ms(
                        response.headers.get("retry-after").map(String::as_str),
                    ) {
                        record["retryHintMs"] = json!(ms.min($crate::RETRY_HINT_MAX_MS));
                    }
                }
            }
            return self.capture(response, index).await;
        }
        let fixture = self
            .fixtures
            .lock()
            .expect("fixtures")
            .pop_front()
            .ok_or_else(|| RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                message: "recorded transport refuses unexpected network egress".into(),
                source: None,
            })?;
        if let Some(delay) = fixture["wallDelayMs"].as_u64() {
            std::thread::sleep(std::time::Duration::from_millis(delay));
        }
        if let Some(delay) = fixture["delayMs"].as_u64() {
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        }
        let body = $crate::fixture_response_bytes(&fixture);
        let status = fixture["status"].as_u64().unwrap_or(200) as u16;
        let disconnect = fixture["disconnectAtByte"].as_u64();
        let mut response = if let Some(stall_at) = disconnect.or_else(|| fixture["stallAtByte"].as_u64()) {
            let stall = std::time::Duration::from_millis(fixture["stallMs"].as_u64().unwrap_or(0));
            let (first, last) = body.split_at(stall_at as usize);
            let first = HttpResponse::bytes(status, first.to_vec()).body;
            let last =
                HttpResponse::bytes(status, last.to_vec())
                    .body
                    .then(move |chunk| async move {
                        if disconnect.is_some() {
                            return Err(tokedex_core::transport::network_error("fixture", "fixture", "fixture body disconnected"));
                        }
                        tokio::time::sleep(stall).await;
                        chunk
                    });
            HttpResponse {
                status,
                headers: Default::default(),
                body: Box::pin(first.chain(last)),
            }
        } else {
            HttpResponse::bytes(status, body)
        };
        response.headers = fixture["headers"]
            .as_object()
            .map(|headers| {
                headers
                    .iter()
                    .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_owned())))
                    .collect()
            })
            .unwrap_or_default();
        self.capture(response, index).await
    }
}

impl RecordedTransport {
    async fn capture(
        &self,
        mut response: HttpResponse,
        index: usize,
    ) -> Result<HttpResponse, RouterError> {
        if !self.capture_native_response {
            return Ok(response);
        }
        let status = response.status;
        let headers = response.headers.clone();
        // Capture buffers the whole body before returning it to the SDK.
        if self.transport_progress {
            // Keep the status even if the deadline drops the pending read.
            self.requests.lock().expect("requests")[index]["nativeResponse"] =
                json!({"status":status, "complete":false});
            progress("response", index);
            response.body = Box::pin(futures::stream::unfold(response.body, move |mut body| async move {
                progress("waiting", index);
                let chunk = body.next().await?;
                if chunk.as_ref().is_ok_and(|bytes| !bytes.is_empty()) {
                    progress("progress", index);
                }
                Some((chunk, body))
            }));
        }
        let mut pending = PendingCapture(self.transport_progress.then_some(index));
        let bytes = response.collect("native-capture", "native-capture").await?;
        if let Some(index) = pending.0.take() {
            progress("complete", index);
        }
        let mut capture = $crate::captured_body(&bytes, headers.get("content-type"));
        capture["status"] = json!(status);
        capture["headers"] = json!(headers.iter().filter(|(name,_)| matches!(name.as_str(), "content-type" | "x-request-id" | "request-id")).collect::<BTreeMap<_,_>>());
        capture["complete"] = json!(true);
        self.requests.lock().expect("requests")[index]["nativeResponse"] = capture;
        let mut recorded = HttpResponse::bytes(status, bytes);
        recorded.headers = headers;
        Ok(recorded)
    }
}

#[derive(serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
#[allow(dead_code)]
struct Answer {
    ready: bool,
}
#[derive(serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
#[allow(dead_code)]
struct Lookup {
    key: String,
}
#[allow(dead_code)]
fn lookup_tool(
    executions: Arc<AtomicUsize>,
    delay_ms: u64,
    manual_clock: bool,
) -> tokedex_core::tools::ToolDef {
    tokedex_core::tools::tool::<Lookup, _, _, _, std::convert::Infallible>(
        "lookup",
        "Look up one fixture key.",
        move |input| {
            let executions = executions.clone();
            async move {
                executions.fetch_add(1, Ordering::SeqCst);
                if manual_clock {
                    tokio::time::advance(std::time::Duration::from_millis(delay_ms)).await;
                } else {
                    tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                }
                let _ = input.key;
                Ok("fixture answer")
            }
        },
    )
}

#[derive(Default)]
struct Decisions {
    observed: Arc<Mutex<Vec<Value>>>,
    answer_losses: Arc<Mutex<Vec<Value>>>,
    /// The providers `on_served` named, in order.
    served: Arc<Mutex<Vec<Value>>>,
    admitted: Arc<Mutex<Vec<Value>>>,
    tools: Arc<AtomicUsize>,
    requests: Arc<Mutex<Vec<Value>>>,
    transport: Option<Arc<dyn HttpTransport>>,
}

fn lifecycle_value(event: &tokedex_core::observers::LifecycleEvent) -> Value {
    use tokedex_core::observers::LifecycleStage;
    let base = event.base();
    let stage = match event.stage() {
        LifecycleStage::RouteSelect => "route-select",
        LifecycleStage::CacheLookup => "cache-lookup",
        LifecycleStage::PreSubmit => "pre-submit",
        LifecycleStage::StreamStart => "stream-start",
        LifecycleStage::Chunk => "chunk",
        LifecycleStage::StreamEnd => "stream-end",
        LifecycleStage::Completion => "completion",
        LifecycleStage::Error => "error",
        LifecycleStage::RetryAttempt => "retry-attempt",
    };
    let mut value = json!({"stage":stage,"providerName":base.provider_name,"model":base.model,"attempt":base.attempt,"requestId":base.request_id,"at":base.at});
    if let tokedex_core::observers::LifecycleEvent::Canonical { event, .. } = event {
        value["protocol"] = json!("responses");
        value["routeIndex"] = json!(event.route_index);
        if let Some(id) = &event.deployment_id {
            value["deploymentId"] = json!(id);
        }
        if let Some(request) = &event.request {
            value["request"] = json!(request);
        }
        if let Some(result) = &event.result {
            value["result"] = json!(result);
        }
        if let Some(chunk) = &event.event {
            value["event"] = json!(chunk);
        }
        if let Some(error) = &event.error {
            value["error"] = json!(error);
        }
        if let Some(duration) = event.duration_ms {
            value["durationMs"] = json!(duration);
        }
        if let Some(backoff) = event.backoff_ms {
            value["backoffMs"] = json!(backoff);
        }
    }
    value
}

async fn run(input: Value) -> Value {
    let mut evidence = Decisions::default();
    let requests = evidence.requests.clone();
    let lifecycle = Arc::new(Mutex::new(Vec::new()));
    let mut options = RouterOptions {
        authority: input.get("authority").cloned(),
        ..Default::default()
    };
    if let Some(credentials) = input.get("credentials").and_then(Value::as_object) {
        let credentials: BTreeMap<_, _> = credentials
            .iter()
            .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_owned())))
            .collect();
        options.credentials = Some(Arc::new(move |name| credentials.get(name).cloned()));
    }
    let transport: Arc<dyn HttpTransport> = Arc::new(RecordedTransport {
        fixtures: Mutex::new(
            input["fixtures"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into(),
        ),
        requests: requests.clone(),
        live: input["live"] == true,
        capture_native_response: input["captureNativeResponse"] == true,
        transport_progress: input["transportProgress"] == true,
    });
    evidence.transport = Some(transport.clone());
    if input["live"] != true {
        // Fixtures explicitly replace both lanes; production provider wrappers
        // never inherit custody of attachment URL reads.
        options.document_transport = Some(transport.clone());
    }
    options.transport = Some(transport);
    if let Some(models) = input.get("customModels").and_then(Value::as_array) {
        for model in models {
            let mut custom = RouterCustomModel::new(
                model["model"].as_str().unwrap_or(""),
                model["baseUrl"].as_str().unwrap_or(""),
            );
            custom.protocol = Some(match model["protocol"].as_str() {
                None | Some("openai.chat-completions") => RouterCustomProtocol::ChatCompletions,
                Some("openai.responses") => RouterCustomProtocol::Responses,
                Some("anthropic.messages") => RouterCustomProtocol::Messages {
                    api_version: model["messages"]["apiVersion"]
                        .as_str()
                        .unwrap_or("")
                        .into(),
                    max_output_tokens: model["messages"]["maxOutputTokens"]
                        .as_u64()
                        .and_then(|value| value.try_into().ok())
                        .unwrap_or(0),
                },
                Some(_) => {
                    return json!({"ok":false,"error":{"kind":"Configuration","message":"unknown custom protocol"},"requests":[]});
                }
            });
            custom.upstream_model = model["upstreamModel"].as_str().map(str::to_owned);
            custom.api_key = model["apiKey"].as_str().map(Into::into);
            custom.listed = model["listed"].as_bool().unwrap_or(true);
            options.custom_models.push(custom);
        }
    }
    let heard = lifecycle.clone();
    options.observer = Some(Arc::new(
        move |event: &tokedex_core::observers::LifecycleEvent| {
            heard.lock().expect("events").push(lifecycle_value(event))
        },
    ));
    let result = match ($build_router)(&input,options) {
        Ok(router) => {
            if let Some(calls) = input.get("independentCalls").and_then(Value::as_array) {
                let mut outputs = Vec::new();
                for call in calls {
                    let result = execute(&router, call, &input, &evidence).await;
                    let mut output = match result {
                        Ok(result) => json!({"ok":true,"result":result}),
                        Err(problem) => json!({"ok":false,"error":error(problem)}),
                    };
                    output["requests"] =
                        json!(std::mem::take(&mut *requests.lock().expect("requests")));
                    output["lifecycle"] =
                        json!(std::mem::take(&mut *lifecycle.lock().expect("events")));
                    output["decisions"] = json!(std::mem::take(
                        &mut *evidence.observed.lock().expect("decisions")
                    ));
                    if input["observeAnswer"] == true {
                        output["answerLosses"] = json!(std::mem::take(
                            &mut *evidence.answer_losses.lock().expect("answer losses")
                        ));
                    }
                    output["served"] =
                        json!(std::mem::take(&mut *evidence.served.lock().expect("served")));
                    output["admissions"] = json!(std::mem::take(
                        &mut *evidence.admitted.lock().expect("admissions")
                    ));
                    output["toolExecutions"] = json!(evidence.tools.swap(0, Ordering::SeqCst));
                    outputs.push(output);
                }
                return json!({"ok":true,"independentOutputs":outputs});
            }
            if let Some(calls) = input.get("calls").and_then(Value::as_array) {
                let mut results = Vec::new();
                let mut previous = None;
                let mut transcript = Vec::new();
                let mut call_id = None;
                let mut unsigned_call = None;
                let mut failure = None;
                let mut previous_native_call = None;
                for call in calls {
                    let mut call = call.clone();
                    substitute_native_call(&mut call, &previous_native_call);
                    if let Some(items) = call
                        .pointer_mut("/input/input")
                        .and_then(Value::as_array_mut)
                    {
                        let mut expanded = Vec::new();
                        for item in items.drain(..) {
                            if item == "$transcript" {
                                expanded.extend(transcript.iter().cloned());
                            } else if item == "$unsignedCall" {
                                expanded.push(unsigned_call.clone().unwrap_or(Value::Null));
                            } else {
                                expanded.push(item);
                            }
                        }
                        *items = expanded;
                    }
                    if call.pointer("/input/previous_response_id") == Some(&json!("$previous")) {
                        call["input"]["previous_response_id"] =
                            previous.clone().unwrap_or(Value::Null);
                    }
                    if call.pointer("/input/previousResponseId") == Some(&json!("$previous")) {
                        call["input"]["previousResponseId"] =
                            previous.clone().unwrap_or(Value::Null);
                    }
                    if let Some(items) = call
                        .pointer_mut("/input/input")
                        .and_then(Value::as_array_mut)
                    {
                        for item in items {
                            if item.get("callId") == Some(&json!("$callId")) {
                                item["callId"] = call_id.clone().unwrap_or(Value::Null);
                            }
                        }
                    }
                    match execute(&router, &call, &input, &evidence).await {
                        Ok(result) => {
                            previous_native_call = native_call_id(&result).or(previous_native_call);
                            let response = if result.get("output").is_some() {
                                Some(&result)
                            } else if let Some(response) = result
                                .get("responses")
                                .and_then(Value::as_array)
                                .and_then(|responses| responses.first())
                            {
                                Some(response)
                            } else {
                                result.as_array().and_then(|events| {
                                    events.iter().rev().find_map(|event| {
                                        event.get("event").unwrap_or(event).get("response")
                                    })
                                })
                            };
                            if let Some(call) = response
                                .and_then(|response| response["output"].as_array())
                                .and_then(|items| {
                                    items
                                        .iter()
                                        .rev()
                                        .find(|item| item["type"] == "function_call")
                                })
                            {
                                let mut call = call.clone();
                                call.as_object_mut()
                                    .expect("function call")
                                    .remove("providerState");
                                unsigned_call = Some(call);
                            }
                            call_id = response
                                .and_then(|response| response["output"].as_array())
                                .and_then(|items| {
                                    items
                                        .iter()
                                        .rev()
                                        .find(|item| item["type"] == "function_call")
                                })
                                .and_then(|item| item.get("callId").cloned())
                                .or(call_id);
                            previous = response.and_then(|response| response.get("id").cloned());
                            transcript = response
                                .and_then(|response| response["output"].as_array().cloned())
                                .unwrap_or_default();
                            results.push(result);
                        }
                        Err(error) => {
                            failure = Some(error);
                            break;
                        }
                    }
                }
                match failure {
                    Some(error) => Err(error),
                    None => Ok(json!(results)),
                }
            } else {
                execute(&router, &input, &input, &evidence).await
            }
        }
        Err(error) => Err(error),
    };
    let mut output = match result {
        Ok(result) => json!({"ok":true,"result":result}),
        Err(problem) => json!({"ok":false,"error":error(problem)}),
    };
    output["requests"] = json!(*requests.lock().expect("requests"));
    output["lifecycle"] = json!(*lifecycle.lock().expect("events"));
    output["decisions"] = json!(*evidence.observed.lock().expect("decisions"));
    if input["observeAnswer"] == true {
        output["answerLosses"] = json!(*evidence.answer_losses.lock().expect("answer losses"));
    }
    output["served"] = json!(*evidence.served.lock().expect("served"));
    output["admissions"] = json!(*evidence.admitted.lock().expect("admissions"));
    output["toolExecutions"] = json!(evidence.tools.load(Ordering::SeqCst));
    output
}

#[tokio::main]
async fn main() {
    for line in io::stdin().lock().lines() {
        match line {
            Ok(line) if !line.trim().is_empty() => {
                let result = match serde_json::from_str::<Value>(&line) {
                    Ok(input) => {
                        let manual_clock = input["manualClock"] == true;
                        if manual_clock && input["live"] == true {
                            json!({"ok":false,"error":{"kind":"Input","message":"manual clock requires recorded transport"}})
                        } else if manual_clock {
                            tokio::task::spawn_blocking(move || {
                                tokio::runtime::Builder::new_current_thread()
                                    .enable_all()
                                    .start_paused(true)
                                    .build()
                                    .expect("manual clock runtime")
                                    .block_on(run(input))
                            })
                            .await
                            .expect("manual clock consumer")
                        } else {
                            run(input).await
                        }
                    }
                    Err(error) => {
                        json!({"ok":false,"error":{"kind":"Input","message":error.to_string()}})
                    }
                };
                println!("{result}");
            }
            Ok(_) => {}
            Err(_) => break,
        }
    }
}

    };
}

#[cfg(test)]
mod tests {
    use super::retry_info_ms;

    #[test]
    fn a_retry_hint_is_read_from_google_retry_info_and_only_a_plain_delay() {
        let info = |delay: &str, kind: &str| {
            serde_json::json!({"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.QuotaFailure"},{"@type":kind,"retryDelay":delay}]}}).to_string()
        };
        let retry_info = "type.googleapis.com/google.rpc.RetryInfo";
        assert_eq!(retry_info_ms(&info("37s", retry_info)), Some(37_000));
        assert_eq!(
            retry_info_ms(&format!("[{}]", info("2.5s", retry_info))),
            Some(2_500)
        );
        assert_eq!(
            retry_info_ms(&info("9999999s", retry_info)),
            Some(3_600_000),
            "bounded"
        );
        for delay in ["soon", "s", "1..5s", "-3s", "1e3s", "37"] {
            assert_eq!(retry_info_ms(&info(delay, retry_info)), None, "{delay}");
        }
        assert_eq!(
            retry_info_ms(&info("37s", "type.googleapis.com/google.rpc.Help")),
            None
        );
        assert_eq!(retry_info_ms("not json"), None);
    }
}
