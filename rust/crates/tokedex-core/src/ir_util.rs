use super::*;
use std::collections::{BTreeMap, HashSet};

/// Concatenate the assistant's output text parts in response order.
pub fn output_text(response: &CanonicalResponse) -> String {
    content_text(response, output_parts, |part| match part {
        ContentPart::OutputText { text, .. } => Some(text),
        _ => None,
    })
}
/// Concatenate the assistant's refusal parts in response order.
pub fn refusal_text(response: &CanonicalResponse) -> String {
    content_text(response, output_parts, |part| match part {
        ContentPart::Refusal { refusal, .. } => Some(refusal),
        _ => None,
    })
}
/// Concatenate reasoning content across the response's reasoning items.
pub fn reasoning_text(response: &CanonicalResponse) -> String {
    content_text(
        response,
        |item| match item {
            OutputItemKind::Reasoning(reasoning) => &reasoning.content,
            _ => &[],
        },
        |part| match part {
            ContentPart::ReasoningText { text, .. } => Some(text),
            _ => None,
        },
    )
}
/// Concatenate reasoning summaries in response order.
pub fn reasoning_summary_text(response: &CanonicalResponse) -> String {
    content_text(
        response,
        |item| match item {
            OutputItemKind::Reasoning(reasoning) => &reasoning.summary,
            _ => &[],
        },
        |part| match part {
            ContentPart::SummaryText { text, .. } => Some(text),
            _ => None,
        },
    )
}
fn output_parts(item: &OutputItemKind) -> &[ContentPart] {
    match item {
        OutputItemKind::Message(AssistantMessageItem {
            content: MessageContent::Parts(parts),
            ..
        }) => parts,
        _ => &[],
    }
}
fn content_text(
    response: &CanonicalResponse,
    parts: fn(&OutputItemKind) -> &[ContentPart],
    text: fn(&ContentPart) -> Option<&str>,
) -> String {
    response
        .output
        .iter()
        .flat_map(|item| parts(&item.item))
        .filter_map(text)
        .collect()
}

/// A borrowed function-call output, retaining its item identity.
#[derive(Clone, Copy, Debug)]
pub struct FunctionCallRef<'a> {
    /// Identifier of the output item containing this call.
    pub id: &'a str,
    /// Typed call payload; also available through dereferencing this view.
    pub call: &'a FunctionCallItem,
}
impl std::ops::Deref for FunctionCallRef<'_> {
    type Target = FunctionCallItem;
    fn deref(&self) -> &Self::Target {
        self.call
    }
}

/// Borrow function-call outputs in response order, including their item IDs.
pub fn function_calls(response: &CanonicalResponse) -> Vec<FunctionCallRef<'_>> {
    response
        .output
        .iter()
        .filter_map(|item| match &item.item {
            OutputItemKind::FunctionCall(call) => Some(FunctionCallRef { id: &item.id, call }),
            _ => None,
        })
        .collect()
}

/// Secrets are transient capabilities, not serializable continuation data.
pub fn canonical_json<T: Serialize>(value: &T) -> Result<Value, RouterError> {
    let value =
        serde_json::to_value(value).map_err(|_| invalid("$", "value is not canonical JSON"))?;
    assert_json_structure_bounds(&value)?;
    let mut pending = vec![&value];
    while let Some(current) = pending.pop() {
        match current {
            Value::Object(object) => {
                if object.get("type").and_then(Value::as_str) == Some("sensitive_reference") {
                    return Err(invalid("$", "sensitive references cannot be serialized"));
                }
                pending.extend(object.values());
            }
            Value::Array(values) => pending.extend(values),
            _ => {}
        }
    }
    Ok(value)
}
pub fn canonical_stringify<T: Serialize>(value: &T) -> Result<String, RouterError> {
    serde_json::to_string(&canonical_json(value)?)
        .map_err(|_| invalid("$", "cannot serialize canonical JSON"))
}
pub fn tool_arguments_key(text: &str) -> String {
    serde_json::from_str::<Value>(text)
        .map(|value| tokedex_catalogue::canonical_json(&value))
        .unwrap_or_else(|_| text.to_owned())
}
pub fn same_tool_arguments(left: &str, right: &str) -> bool {
    left == right || tool_arguments_key(left) == tool_arguments_key(right)
}

pub type ToolArgumentDefaults = BTreeMap<String, Value>;
pub fn declared_tool_argument_defaults(schema: &Value) -> Option<ToolArgumentDefaults> {
    fn collect(
        schema: &Value,
        prefix: &str,
        depth: usize,
        defaults: &mut ToolArgumentDefaults,
        bytes: &mut usize,
    ) -> bool {
        if depth > 32 {
            return false;
        }
        if let Some(items) = schema.get("items")
            && !collect(items, &format!("{prefix}/~2"), depth + 1, defaults, bytes)
        {
            return false;
        }
        let required = schema["required"].as_array();
        for (name, property) in schema["properties"].as_object().into_iter().flatten() {
            let path = format!("{prefix}/{}", name.replace('~', "~0").replace('/', "~1"));
            if !required.is_some_and(|required| required.contains(&Value::String(name.clone())))
                && let Some(value) = property.get("default")
            {
                *bytes += path.len() + value.to_string().len();
                defaults.insert(path.clone(), value.clone());
                if *bytes > 16 * 1024 || defaults.len() > 256 {
                    return false;
                }
            }
            if !collect(property, &path, depth + 1, defaults, bytes) {
                return false;
            }
        }
        true
    }
    let mut defaults = ToolArgumentDefaults::new();
    let mut bytes = 0;
    if !collect(schema, "", 0, &mut defaults, &mut bytes) || defaults.is_empty() {
        None
    } else {
        Some(defaults)
    }
}
pub fn is_tool_argument_defaults(value: &Value) -> bool {
    value.as_object().is_some_and(|object| {
        object.keys().all(|path| {
            path.starts_with('/')
                && path[1..].split('/').all(|segment| {
                    if segment == "~2" {
                        return true;
                    }
                    let mut chars = segment.chars();
                    while let Some(c) = chars.next() {
                        if c == '~' && !matches!(chars.next(), Some('0' | '1')) {
                            return false;
                        }
                    }
                    true
                })
        })
    })
}
pub fn without_echoed_argument_defaults(
    echoed: &str,
    recorded: &str,
    defaults: Option<&ToolArgumentDefaults>,
) -> String {
    fn strip(echoed: &mut Value, recorded: &Value, prefix: &str, defaults: &ToolArgumentDefaults) {
        match (echoed, recorded) {
            (Value::Array(echoed), Value::Array(recorded)) if echoed.len() == recorded.len() => {
                for (echoed, recorded) in echoed.iter_mut().zip(recorded) {
                    strip(echoed, recorded, &format!("{prefix}/~2"), defaults);
                }
            }
            (Value::Object(echoed), Value::Object(recorded)) => {
                echoed.retain(|name, value| {
                    let path = format!("{prefix}/{}", name.replace('~', "~0").replace('/', "~1"));
                    if let Some(recorded) = recorded.get(name) {
                        strip(value, recorded, &path, defaults);
                        true
                    } else {
                        defaults.get(&path).is_none_or(|default| {
                            !same_tool_arguments(&value.to_string(), &default.to_string())
                        })
                    }
                });
            }
            _ => {}
        }
    }
    let Some(defaults) = defaults else {
        return echoed.into();
    };
    let (Ok(mut parsed), Ok(recorded)) = (
        serde_json::from_str::<Value>(echoed),
        serde_json::from_str::<Value>(recorded),
    ) else {
        return echoed.into();
    };
    strip(&mut parsed, &recorded, "", defaults);
    parsed.to_string()
}

/// Whether the client sent back the call the provider signed.
///
/// A client that writes a call from its own tool schema fills in that schema's defaults, which
/// changes nothing about the call: the signed arguments are what goes back.
pub fn echoes_tool_call(item: &Value, name: &str, recorded: &str, tools: &Value) -> bool {
    let Some(echoed) = item["arguments"].as_str().filter(|_| item["name"] == name) else {
        return false;
    };
    if same_tool_arguments(echoed, recorded) {
        return true;
    }
    let defaults = tools
        .as_array()
        .into_iter()
        .flatten()
        .find(|tool| tool["type"] == "function" && tool["name"] == name)
        .and_then(|tool| declared_tool_argument_defaults(&tool["parameters"]));
    same_tool_arguments(
        &without_echoed_argument_defaults(echoed, recorded, defaults.as_ref()),
        recorded,
    )
}

#[derive(Default)]
pub struct CanonicalStreamAccumulator {
    response: Option<Value>,
    output: Vec<Value>,
    added: HashSet<usize>,
    terminal: bool,
    errored: bool,
    response_id: Option<String>,
    sequence: Option<u64>,
}
impl CanonicalStreamAccumulator {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn apply(&mut self, event: &CanonicalStreamEvent) -> Result<(), RouterError> {
        validate_event(event)?;
        if self.terminal {
            return Err(invalid("$.stream", "event after terminal lifecycle"));
        }
        let value = serde_json::to_value(event)
            .map_err(|_| invalid("$.stream", "cannot serialize event"))?;
        let response_id = value["responseId"]
            .as_str()
            .ok_or_else(|| invalid("$.stream.responseId", "response identity is required"))?;
        if self
            .response_id
            .as_ref()
            .is_some_and(|id| id != response_id)
            || self
                .sequence
                .is_some_and(|sequence| sequence >= event.sequence_number)
        {
            return Err(invalid(
                "$.stream",
                "response identity changed or sequence did not increase",
            ));
        }
        self.response_id = Some(response_id.into());
        self.sequence = Some(event.sequence_number);
        let kind = event.kind();
        if matches!(
            kind,
            "response.created"
                | "response.queued"
                | "response.in_progress"
                | "response.completed"
                | "response.incomplete"
                | "response.failed"
        ) {
            if value["response"]["id"] != response_id {
                return Err(invalid(
                    "$.stream.response.id",
                    "lifecycle response identity differs",
                ));
            }
            let mut response = value["response"].clone();
            self.output = match response["output"].take() {
                Value::Array(output) => output,
                _ => Vec::new(),
            };
            self.added = (0..self.output.len()).collect();
            self.response = Some(response);
            self.terminal = matches!(
                kind,
                "response.completed" | "response.incomplete" | "response.failed"
            );
            return Ok(());
        }
        if kind == "error" {
            self.terminal = true;
            self.errored = true;
            return Ok(());
        }
        if kind == "opaque" {
            return Ok(());
        }
        let index = value["outputIndex"]
            .as_u64()
            .ok_or_else(|| invalid("$.stream.outputIndex", "coordinate is required"))?
            as usize;
        if kind == "response.output_item.added" {
            if index > self.output.len() || !self.added.insert(index) {
                return Err(invalid(
                    "$.stream.outputIndex",
                    "duplicate or sparse output item",
                ));
            }
            if index == self.output.len() {
                self.output.push(value["item"].clone());
            } else {
                self.output[index] = value["item"].clone();
            }
        } else {
            let item = self
                .output
                .get_mut(index)
                .ok_or_else(|| invalid("$.stream.outputIndex", "item was not added"))?;
            let id = if kind == "response.output_item.done" {
                &value["item"]["id"]
            } else {
                &value["itemId"]
            };
            if &item["id"] != id {
                return Err(invalid(
                    "$.stream.itemId",
                    "event does not address the selected item",
                ));
            }
            if kind == "response.output_item.done" {
                *item = value["item"].clone();
            } else if kind == "response.hosted_tool.progress" {
                return Ok(());
            } else if kind == "response.provider_replay_state.added" {
                if let Some(content) = value["contentIndex"].as_u64() {
                    let part = item["content"]
                        .as_array_mut()
                        .and_then(|parts| parts.get_mut(content as usize))
                        .ok_or_else(|| invalid("$.stream.contentIndex", "part does not exist"))?;
                    part["providerState"] = serde_json::json!([value["state"]]);
                } else {
                    item["providerState"] = serde_json::json!([value["state"]]);
                }
                validate_canonical_value("OutputItemSchema", item)?;
            } else if kind.contains("function_call_arguments")
                || kind.contains("custom_tool_call_input")
                || kind.contains("mcp_call_arguments")
                || kind.contains("code_interpreter_call_code")
            {
                let (expected, field) = if kind.contains("function_call_arguments") {
                    ("function_call", "arguments")
                } else if kind.contains("custom_tool_call_input") {
                    ("custom_tool_call", "input")
                } else if kind.contains("mcp_call_arguments") {
                    ("mcp_call", "arguments")
                } else {
                    ("code_interpreter_call", "code")
                };
                if item["type"] != expected
                    || (kind == "response.function_call_arguments.done"
                        && value["name"] != item["name"])
                {
                    return Err(invalid(
                        "$.stream",
                        "tool payload targets a different tool family or function",
                    ));
                }
                update_string(item, field, &value, "value", kind.ends_with(".delta"));
            } else {
                let summary = kind.contains("reasoning_summary");
                let list = if summary { "summary" } else { "content" };
                if summary && item["type"] != "reasoning" {
                    return Err(invalid("$.stream.summary", "item is not reasoning"));
                }
                let part_index = value
                    .get(if summary {
                        "summaryIndex"
                    } else {
                        "contentIndex"
                    })
                    .or_else(|| value.get("contentIndex"))
                    .and_then(Value::as_u64)
                    .ok_or_else(|| {
                        invalid("$.stream.contentIndex", "part coordinate is required")
                    })? as usize;
                let parts = item[list].as_array_mut().ok_or_else(|| {
                    invalid("$.stream.contentIndex", "item has no addressable parts")
                })?;
                if kind.starts_with("response.content_part.")
                    || kind.starts_with("response.reasoning_summary_part.")
                {
                    if part_index > parts.len() {
                        return Err(invalid("$.stream.contentIndex", "sparse content parts"));
                    }
                    if part_index == parts.len() {
                        parts.push(value["part"].clone());
                    } else {
                        parts[part_index] = value["part"].clone();
                    }
                } else {
                    let part = parts
                        .get_mut(part_index)
                        .ok_or_else(|| invalid("$.stream.contentIndex", "part was not added"))?;
                    let (expected, field, done_field) = if kind.starts_with("response.output_text.")
                    {
                        ("output_text", "text", "text")
                    } else if kind.starts_with("response.refusal.") {
                        ("refusal", "refusal", "refusal")
                    } else if kind.starts_with("response.reasoning_summary_text.") {
                        ("summary_text", "text", "text")
                    } else if kind.starts_with("response.reasoning_text.") {
                        ("reasoning_text", "text", "text")
                    } else if kind.starts_with("response.audio.transcript.") {
                        ("output_audio", "transcript", "transcript")
                    } else if kind.starts_with("response.audio.") {
                        ("output_audio", "data", "audio")
                    } else {
                        return Err(invalid(
                            "$.stream.type",
                            "event has no supported part mutation",
                        ));
                    };
                    if part["type"] != expected {
                        return Err(invalid(
                            "$.stream.contentIndex",
                            "event targets a different content family",
                        ));
                    }
                    if kind == "response.output_text.annotation.added" {
                        let annotations = part["annotations"].as_array_mut().ok_or_else(|| {
                            invalid("$.stream.annotation", "missing text annotations")
                        })?;
                        let at = value["annotationIndex"].as_u64().unwrap_or(u64::MAX) as usize;
                        if at > annotations.len() {
                            return Err(invalid("$.stream.annotationIndex", "sparse annotations"));
                        }
                        if at == annotations.len() {
                            annotations.push(value["annotation"].clone());
                        } else {
                            annotations[at] = value["annotation"].clone();
                        }
                    } else {
                        update_string(part, field, &value, done_field, kind.ends_with(".delta"));
                    }
                }
            }
        }
        Ok(())
    }
    pub fn current(&self) -> Option<CanonicalResponse> {
        self.snapshot()
            .and_then(|response| serde_json::from_value(response).ok())
    }
    fn snapshot(&self) -> Option<Value> {
        self.response.clone().map(|mut response| {
            response["output"] = Value::Array(self.output.clone());
            response
        })
    }
    pub fn value(&self) -> Result<CanonicalResponse, RouterError> {
        if !self.terminal || self.errored {
            return Err(invalid(
                "$.stream",
                "stream has not reached a successful response terminal",
            ));
        }
        CanonicalResponse::from_value(
            self.snapshot()
                .ok_or_else(|| invalid("$.stream", "missing response lifecycle"))?,
        )
    }
}
fn update_string(target: &mut Value, field: &str, event: &Value, done_field: &str, append: bool) {
    if let Some(text) = event[if append { "delta" } else { done_field }].as_str() {
        if append && let Some(Value::String(current)) = target.get_mut(field) {
            current.push_str(text);
        } else {
            target[field] = Value::String(text.into());
        }
    }
}

pub fn accumulate_canonical_stream(
    events: impl IntoIterator<Item = Value>,
) -> Result<Vec<CanonicalResponse>, RouterError> {
    let events: Vec<Value> = events.into_iter().collect();
    if events
        .iter()
        .any(|event| event["event"]["type"] == "invocation.completed")
    {
        return Err(invalid(
            "$.stream",
            "canonical accumulation requires candidate lifecycle events",
        ));
    }
    let result = accumulate_model_invocation_stream(events)?;
    Ok(result.responses)
}
/// Incremental invocation reconstruction shared by streaming execution and replay.
#[derive(Default)]
pub struct ModelInvocationStreamAccumulator {
    responses: BTreeMap<u64, (ResponseCoordinate, CanonicalStreamAccumulator)>,
    invocation: Option<JsonObject>,
    terminal: Option<Value>,
}
impl ModelInvocationStreamAccumulator {
    pub fn apply(&mut self, event: &Value) -> Result<(), RouterError> {
        validate_canonical_value("ModelStreamEventSchema", event)?;
        if self.terminal.is_some() {
            return Err(invalid("$.stream", "event after invocation terminal"));
        }
        if event["event"]["type"] == "invocation.completed" {
            if !self.responses.is_empty() {
                return Err(invalid(
                    "$.stream",
                    "cannot mix candidate and invocation terminals",
                ));
            }
            validate_canonical_value("ModelInvocationResultSchema", &event["event"]["result"])?;
            self.terminal = Some(event["event"]["result"].clone());
            return Ok(());
        }
        let coordinate = ResponseCoordinate {
            response_index: event["responseIndex"].as_u64().unwrap_or(0),
            input_index: event["inputIndex"].as_u64().unwrap_or(0),
            candidate_index: event["candidateIndex"].as_u64().unwrap_or(0),
        };
        if let Some(delta) = event["invocation"].as_object() {
            let current = self.invocation.get_or_insert_with(JsonObject::new);
            for key in ["id", "providerInvocationId", "model", "createdAt"] {
                if let (Some(prior), Some(next)) = (current.get(key), delta.get(key))
                    && prior != next
                {
                    return Err(invalid(
                        "$.stream.invocation",
                        "invocation identity changed",
                    ));
                }
            }
            current.extend(delta.clone());
            if !current.get("id").is_some_and(Value::is_string) {
                return Err(invalid(
                    "$.stream.invocation.id",
                    "invocation id must precede metadata",
                ));
            }
        }
        let (prior, accumulator) = self
            .responses
            .entry(coordinate.response_index)
            .or_insert_with(|| (coordinate.clone(), CanonicalStreamAccumulator::new()));
        if *prior != coordinate {
            return Err(invalid(
                "$.stream.coordinate",
                "response coordinate changed",
            ));
        }
        accumulator.apply(&CanonicalStreamEvent::from_value(event["event"].clone())?)?;
        Ok(())
    }
    pub fn value(self) -> Result<ModelInvocationResult, RouterError> {
        if let Some(terminal) = self.terminal {
            return serde_json::from_value(terminal)
                .map_err(|_| invalid("$.stream", "invalid invocation result"));
        }
        if self.responses.len() > 1 && self.invocation.is_none() {
            return Err(invalid(
                "$.stream.invocation",
                "multi-response invocation requires metadata",
            ));
        }
        let mut result = ModelInvocationResult {
            invocation: self.invocation,
            fidelity: None,
            responses: Vec::new(),
            coordinates: Vec::new(),
            extensions: None,
        };
        for (_, (coordinate, accumulator)) in self.responses {
            result.coordinates.push(coordinate);
            result.responses.push(accumulator.value()?);
        }
        validate_canonical_value(
            "ModelInvocationResultSchema",
            &serde_json::to_value(&result)
                .map_err(|_| invalid("$", "invalid invocation result"))?,
        )?;
        Ok(result)
    }
}
pub fn accumulate_model_invocation_stream(
    events: impl IntoIterator<Item = Value>,
) -> Result<ModelInvocationResult, RouterError> {
    let mut accumulator = ModelInvocationStreamAccumulator::default();
    for event in events {
        accumulator.apply(&event)?;
    }
    accumulator.value()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn stream_delta_cannot_change_a_refusal_into_text() {
        let mut stream = CanonicalStreamAccumulator::new();
        let response = json!({"id":"response","object":"response","provider":"fixture","model":"model","createdAt":0,"status":"in_progress","output":[]});
        stream.apply(&CanonicalStreamEvent::from_value(json!({"type":"response.created","responseId":"response","sequenceNumber":0,"response":response})).unwrap()).unwrap();
        stream.apply(&CanonicalStreamEvent::from_value(json!({"type":"response.output_item.added","responseId":"response","sequenceNumber":1,"outputIndex":0,"item":{"id":"message","assistantMessageId":"assistant","type":"message","role":"assistant","content":[{"type":"refusal","refusal":""}]}})).unwrap()).unwrap();
        let delta = CanonicalStreamEvent::from_value(json!({"type":"response.output_text.delta","responseId":"response","sequenceNumber":2,"outputIndex":0,"contentIndex":0,"itemId":"message","delta":"unsafe"})).unwrap();
        assert!(stream.apply(&delta).is_err());
        assert!(stream.value().is_err());
    }
    #[test]
    fn argument_tolerance_only_removes_captured_optional_defaults() {
        let defaults = declared_tool_argument_defaults(&json!({"type":"object","properties":{"replace_all":{"type":"boolean","default":false},"items":{"type":"array","items":{"type":"object","properties":{"name":{"default":"x"}}}}}})).unwrap();
        assert!(same_tool_arguments(
            "{\"n\":1.0,\"s\":\"\\u0061\"}",
            "{\"s\":\"a\",\"n\":1}"
        ));
        assert_eq!(
            without_echoed_argument_defaults("{\"replace_all\":false}", "{}", Some(&defaults)),
            "{}"
        );
        assert_ne!(
            without_echoed_argument_defaults("{\"replace_all\":true}", "{}", Some(&defaults)),
            "{}"
        );
        assert_eq!(
            without_echoed_argument_defaults(
                "{\"items\":[{\"name\":\"x\"}]}",
                "{\"items\":[{}]}",
                Some(&defaults)
            ),
            "{\"items\":[{}]}"
        );
    }
}

#[derive(Clone, Copy, Debug)]
pub enum RequestBoundsReason {
    Depth,
    Items,
    Keys,
    Number,
    Token,
    Total,
}
pub fn request_bounds_message(reason: RequestBoundsReason, maximum: usize) -> String {
    match reason {
        RequestBoundsReason::Depth => format!("nesting is deeper than {maximum} levels"),
        RequestBoundsReason::Keys => format!("has more than {maximum} keys"),
        RequestBoundsReason::Number => "number must be finite".into(),
        RequestBoundsReason::Token => "token id must be a non-negative safe integer".into(),
        RequestBoundsReason::Items => format!("has more than {maximum} items"),
        RequestBoundsReason::Total => format!(
            "brings the request past {maximum} list items in all, including any conversation history restored for this request"
        ),
    }
}
#[derive(Clone)]
pub struct CanonicalIdGenerator {
    random_uuid: Arc<dyn Fn() -> String + Send + Sync>,
}
impl Default for CanonicalIdGenerator {
    fn default() -> Self {
        Self::with_generator(Arc::new(|| uuid::Uuid::new_v4().to_string()))
    }
}
impl CanonicalIdGenerator {
    pub fn with_generator(random_uuid: Arc<dyn Fn() -> String + Send + Sync>) -> Self {
        Self { random_uuid }
    }
    pub fn next(&self, kind: &str) -> String {
        let prefix = canonical_id_prefix(kind);
        format!("{prefix}_{}", (self.random_uuid)().replace('-', ""))
    }
}
pub fn create_canonical_id_generator() -> CanonicalIdGenerator {
    CanonicalIdGenerator::default()
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IngressRequestContext {
    pub dialect: String,
    pub client_profile: String,
    pub endpoint: String,
    pub transport: String,
    #[serde(default)]
    pub fidelity_policy: FidelityPolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fidelity_policy_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub beta_features: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CanonicalInvocationRequest {
    pub request: CanonicalResponseRequest,
    pub ingress: IngressRequestContext,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<WireExtensions>,
}
pub fn assert_canonical_invocation_request(
    value: Value,
) -> Result<CanonicalInvocationRequest, RouterError> {
    let invocation: CanonicalInvocationRequest =
        serde_json::from_value(value).map_err(|_| invalid("$", "malformed invocation request"))?;
    validate_request(&invocation.request)?;
    let ingress = &invocation.ingress;
    if !matches!(
        ingress.dialect.as_str(),
        "openai.responses"
            | "openai.chat_completions"
            | "openai.completions"
            | "anthropic.messages"
    ) || !matches!(ingress.transport.as_str(), "json" | "sse" | "websocket")
        || ingress.endpoint.is_empty()
        || ingress.client_profile.is_empty()
    {
        return Err(invalid("$.ingress", "invalid protocol ingress context"));
    }
    if ingress.dialect != "openai.completions"
        && (!invocation.request.best_of.is_absent()
            && !matches!(invocation.request.best_of, Presence::Null)
            || !invocation.request.echo.is_absent()
                && !matches!(invocation.request.echo, Presence::Null)
            || !invocation.request.suffix.is_absent()
                && !matches!(invocation.request.suffix, Presence::Null))
    {
        return Err(invalid(
            "$.request",
            "legacy Completion controls require openai.completions ingress",
        ));
    }
    Ok(invocation)
}

pub(super) fn validate_semantic_schema(name: &str, value: &Value) -> Result<(), RouterError> {
    fn assistant_groups(items: &Value) -> Result<(), RouterError> {
        let mut closed = HashSet::new();
        let mut current = None;
        for item in items.as_array().into_iter().flatten() {
            let next = item["assistantMessageId"].as_str();
            if item["type"] == "tool_search_output"
                && item["execution"] != "server"
                && next.is_some()
            {
                return Err(invalid(
                    "$.assistantMessageId",
                    "only provider-executed search output belongs to an assistant message",
                ));
            }
            if next != current {
                if let Some(current) = current {
                    closed.insert(current);
                }
                current = next;
                if next.is_some_and(|next| closed.contains(next)) {
                    return Err(invalid(
                        "$.assistantMessageId",
                        "assistant message groups must be contiguous",
                    ));
                }
            }
        }
        Ok(())
    }
    match name {
        "CanonicalResponseRequestSchema" => {
            assistant_groups(&value["input"])?;
            if !value["previousResponseId"].is_null() && !value["conversation"].is_null() {
                return Err(invalid(
                    "$",
                    "previousResponseId and conversation are mutually exclusive",
                ));
            }
            if value["candidateCount"].as_u64() == Some(0) {
                return Err(invalid("$.candidateCount", "must be positive"));
            }
            if !value["logprobs"]["topLogprobs"].is_null() && value["logprobs"]["enabled"] != true {
                return Err(invalid(
                    "$.logprobs.topLogprobs",
                    "requires logprobs.enabled",
                ));
            }
            if !value["audio"].is_null()
                && !value["modalities"]
                    .as_array()
                    .is_some_and(|modes| modes.contains(&Value::String("audio".into())))
            {
                return Err(invalid("$.audio", "requires audio modality"));
            }
            let choice = &value["toolChoice"];
            if choice.is_object() {
                let targets = if choice["type"] == "allowed_tools" {
                    choice["tools"].as_array().cloned().unwrap_or_default()
                } else {
                    vec![choice.clone()]
                };
                for target in targets {
                    let found = value["tools"].as_array().into_iter().flatten().any(|tool| {
                        if tool["type"] != target["type"] {
                            return false;
                        }
                        match target["type"].as_str() {
                            Some("function" | "custom") => tool["name"] == target["name"],
                            Some("mcp") => tool["serverLabel"] == target["serverLabel"],
                            _ => true,
                        }
                    });
                    if !found {
                        return Err(invalid("$.toolChoice", "must name a declared tool"));
                    }
                }
            }
        }
        "CanonicalResponseSchema" => assistant_groups(&value["output"])?,
        "ModelInvocationResultSchema" => {
            let responses = value["responses"]
                .as_array()
                .ok_or_else(|| invalid("$.responses", "required response list"))?;
            let coordinates = value["coordinates"]
                .as_array()
                .ok_or_else(|| invalid("$.coordinates", "required coordinates"))?;
            if responses.len() != coordinates.len() {
                return Err(invalid(
                    "$.coordinates",
                    "must contain one coordinate per response",
                ));
            }
            if responses.len() > 1
                && (value.get("invocation").is_none()
                    || responses
                        .iter()
                        .any(|response| !response["usage"].is_null()))
            {
                return Err(invalid(
                    "$.invocation",
                    "multiple responses require invocation-owned aggregate usage",
                ));
            }
            let mut seen = HashSet::new();
            for (index, coordinate) in coordinates.iter().enumerate() {
                if coordinate["responseIndex"].as_u64() != Some(index as u64)
                    || !seen.insert((
                        coordinate["inputIndex"].as_u64(),
                        coordinate["candidateIndex"].as_u64(),
                    ))
                {
                    return Err(invalid(
                        "$.coordinates",
                        "coordinates must be dense, indexed and unique",
                    ));
                }
            }
            for response in responses {
                CanonicalResponse::from_value(response.clone())?;
            }
        }
        "ModelStreamEventSchema" => {
            let event = &value["event"];
            if event["type"] == "invocation.completed" {
                let result = &event["result"];
                if event["sequenceNumber"] != 0
                    || result.get("invocation").is_none()
                    || !result["responses"].as_array().is_some_and(Vec::is_empty)
                    || !result["coordinates"].as_array().is_some_and(Vec::is_empty)
                    || result["extensions"]
                        .as_object()
                        .is_none_or(|extensions| extensions.is_empty())
                {
                    return Err(invalid(
                        "$.event",
                        "invocation terminal must contain only codec-owned aggregate metadata",
                    ));
                }
                validate_semantic_schema("ModelInvocationResultSchema", result)?;
            } else {
                CanonicalStreamEvent::from_value(event.clone())?;
            }
        }
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
mod public_contract_tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn canonical_invocation_rejects_legacy_controls_on_chat_ingress() {
        assert!(assert_canonical_invocation_request(json!({"request":{"model":"fixture","input":"hi","bestOf":2},"ingress":{"dialect":"openai.chat_completions","clientProfile":"fixture","endpoint":"/v1/chat/completions","transport":"json"}})).is_err());
    }
    #[test]
    fn invocation_terminal_cannot_duplicate_candidate_responses() {
        assert!(validate_canonical_value("ModelStreamEventSchema",&json!({"event":{"type":"invocation.completed","sequenceNumber":1,"result":{"invocation":{"id":"fixture"},"responses":[],"coordinates":[]}}})).is_err());
    }
    #[test]
    fn injected_id_generator_preserves_kind_and_source() {
        let ids = CanonicalIdGenerator::with_generator(Arc::new(|| "fixture-uuid".into()));
        assert_eq!(ids.next("message"), "msg_fixtureuuid");
        assert_eq!(ids.next("reasoning"), "rs_tokedex_fixtureuuid");
        assert!(is_router_reasoning_id(&create_canonical_id("reasoning")));
        assert!(is_router_reasoning_id(
            &CanonicalIdGenerator::default().next("reasoning")
        ));
    }
}
