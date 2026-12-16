use super::*;
use serde_json::json;
use std::collections::BTreeMap;
#[cfg(feature = "openai-chat")]
use std::collections::BTreeSet;
use tokedex_core::ir::{CanonicalResponse, CanonicalStreamEvent};
/// Decode the native Chat grammar through its reviewed Chat ingress and canonical normalization.
#[cfg(feature = "openai-chat")]
pub fn decode_chat_request(original: &Value) -> Result<CanonicalResponseRequest, RouterError> {
    super::web_search::validate_search(original, "openai.chat-completions")?;
    let mut value = original.clone();
    object(&value, "$")?;
    let search = value.as_object_mut().unwrap().remove("web_search_options");
    let stream_options = value.as_object_mut().unwrap().remove("stream_options");
    let effort = value.as_object_mut().unwrap().remove("reasoning_effort");
    for m in value
        .get_mut("messages")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        if m["role"] == "assistant"
            && let Some(annotations) = m.as_object_mut().unwrap().remove("annotations")
        {
            for row in annotations
                .as_array()
                .ok_or_else(|| bad("$.messages.annotations", "expected citations"))?
            {
                let c = &row["url_citation"];
                if row["type"] != "url_citation"
                    || row.as_object().is_none_or(|o| o.len() != 2)
                    || c.as_object().is_none_or(|o| o.len() != 4)
                    || !c["title"].is_string()
                    || crate::search_results::public_url(&c["url"]).is_none()
                    || !matches!((c["start_index"].as_u64(),c["end_index"].as_u64(),m["content"].as_str()),(Some(a),Some(b),Some(t)) if a<b && b<=t.encode_utf16().count() as u64)
                {
                    return Err(bad("$.messages.annotations", "invalid citation"));
                }
            }
        }
    }
    let custom_ids = bridge_custom_tools(&mut value)?;
    let decoded = crate::openai_chat::decode_request::decode_request(value)
        .map_err(|error| bad("$", &error.to_string()))?;
    if decoded
        .provider_params
        .as_ref()
        .is_some_and(|params| !params.is_empty())
    {
        return Err(bad(
            "$",
            "Chat provider parameters are not installed on this surface",
        ));
    }
    let mut request = crate::canonical::chat_request(&decoded.request)?;
    restore_custom_history(&mut request, &custom_ids)?;
    if search.is_some_and(|s| !s.is_null()) {
        if request["tools"].is_null() {
            request["tools"] = json!([]);
        }
        request["tools"]
            .as_array_mut()
            .unwrap()
            .push(json!({"type":"web_search"}));
    }
    if original["tool_choice"]["type"] == "custom" {
        request["toolChoice"] =
            json!({"type":"custom","name":original["tool_choice"]["custom"]["name"]});
    }
    let mut echoed = false;
    let mut replayable = true;
    let mut unrepresentable = false;
    for assistant in decoded.raw_request["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|message| message["role"] == "assistant")
    {
        // A completed function call can echo the same index it had in the stream.
        if assistant["tool_calls"].as_array().is_some_and(|calls| {
            calls.iter().enumerate().any(|(position, call)| {
                call.get("index").is_some_and(|index| {
                    call["type"] != "function" || index.as_f64() != Some(position as f64)
                })
            })
        }) {
            unrepresentable = true;
        }
        for (field, value) in assistant.as_object().into_iter().flatten() {
            match field.as_str() {
                "role" | "content" | "tool_calls" | "refusal" => {}
                "reasoning_content" | "reasoning_text" | "reasoning_wire_field"
                    if value.is_string() =>
                {
                    echoed = true;
                    replayable &= field == "reasoning_content";
                }
                _ => unrepresentable = true,
            }
        }
    }
    if echoed || unrepresentable {
        request["extensions"]["tokedex.chat-public"] = if unrepresentable {
            json!({"unrepresentableAssistantFields":true})
        } else {
            json!({"unsignedReasoningEcho":true,"replayable":replayable})
        };
        for item in request["input"].as_array_mut().into_iter().flatten() {
            if item["type"] == "reasoning" {
                item["extensions"]["tokedex.chat-public"] = json!({"reasoningContentEcho":true});
            }
        }
    }
    if let (Some(tools), Some(authored)) = (
        request["tools"].as_array_mut(),
        original["tools"].as_array(),
    ) {
        for (tool, raw) in tools.iter_mut().zip(authored) {
            if raw["type"] == "custom" {
                *tool = raw["custom"].clone();
                tool["type"] = json!("custom");
                // Chat nests the grammar one level deeper than Responses.
                if let Some(format) = tool.get_mut("format").and_then(Value::as_object_mut)
                    && format.get("type").and_then(Value::as_str) == Some("grammar")
                    && let Some(grammar) = format.remove("grammar")
                {
                    let Value::Object(mut grammar) = grammar else {
                        return Err(bad("$.tools.custom.format.grammar", "expected an object"));
                    };
                    grammar.append(format);
                    *format = grammar;
                }
                continue;
            }
            if let Some(strict) = raw["function"]["strict"].as_bool() {
                tool["strict"] = json!(strict);
            }
            match raw["function"].get("parameters") {
                None => {
                    tool.as_object_mut()
                        .expect("function tool")
                        .remove("parameters");
                }
                Some(Value::Null) => tool["parameters"] = Value::Null,
                _ => {}
            }
        }
    }
    request["store"] = json!(false);
    if let Some(effort) = effort.filter(|value| !value.is_null()) {
        request["reasoning"] = json!({"effort":effort});
    }
    if let Some(options) = stream_options {
        if object(&options, "$.stream_options")?
            .keys()
            .any(|key| key != "include_usage")
        {
            return Err(bad("$.stream_options", "unsupported stream option"));
        }
        if let Some(include) = options.get("include_usage") {
            request["streamOptions"] = json!({"includeUsage":include});
        }
    }
    typed_request(request)
}

// The shared Chat decoder has only a function carrier. Keep the caller's
// family on the public wire until canonical admission can decide fidelity.
#[cfg(feature = "openai-chat")]
fn bridge_custom_tools(value: &mut Value) -> Result<BTreeSet<String>, RouterError> {
    for tool in value
        .get_mut("tools")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        if tool["type"] == "custom" {
            *tool = json!({"type":"function","function":{"name":tool["custom"]["name"]}});
        }
    }
    if value["tool_choice"]["type"] == "custom" {
        value["tool_choice"] =
            json!({"type":"function","function":{"name":value["tool_choice"]["custom"]["name"]}});
    }
    let mut seen = BTreeSet::new();
    let mut custom = BTreeSet::new();
    for message in value
        .get_mut("messages")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .filter(|m| m["role"] == "assistant")
    {
        for call in message
            .get_mut("tool_calls")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            let Some(id) = call["id"].as_str() else {
                continue;
            };
            let is_custom = call["type"] == "custom";
            if !seen.insert(id.to_owned()) && (is_custom || custom.contains(id)) {
                return Err(bad(
                    "$.messages",
                    "ambiguous custom assistant tool call identity",
                ));
            }
            if is_custom {
                let data = object(&call["custom"], "$.messages.tool_calls.custom")?;
                if data.len() != 2
                    || !call["custom"]["name"].is_string()
                    || !call["custom"]["input"].is_string()
                    || object(call, "$.messages.tool_calls")?.len() != 3
                {
                    return Err(bad(
                        "$.messages",
                        "custom tool_call requires only name and string input",
                    ));
                }
                custom.insert(id.to_owned());
                *call = json!({"type":"function","id":id,"function":{"name":data["name"],"arguments":data["input"]}});
            }
        }
    }
    Ok(custom)
}

#[cfg(feature = "openai-chat")]
fn restore_custom_history(request: &mut Value, ids: &BTreeSet<String>) -> Result<(), RouterError> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut pending = ids.clone();
    for item in request["input"].as_array_mut().into_iter().flatten() {
        let Some(id) = item["callId"].as_str().filter(|id| ids.contains(*id)) else {
            continue;
        };
        match item["type"].as_str() {
            Some("function_call") => {
                pending.remove(id);
                item["type"] = json!("custom_tool_call");
                let fields = item.as_object_mut().expect("canonical function call");
                let input = fields.remove("arguments").expect("function arguments");
                fields.insert("input".into(), input);
            }
            Some("function_call_output") => {
                if pending.contains(id) {
                    return Err(bad(
                        "$.messages",
                        "custom tool result precedes its assistant call",
                    ));
                }
                item["type"] = json!("custom_tool_call_output");
            }
            _ => {}
        }
    }
    Ok(())
}

fn now_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
/// `streamed`: the chunks were already sent in the order they arrived, so text after a tool call
/// and plain reasoning after text kept their place.
fn validate_projection(response: &Value, streamed: bool) -> Result<(), RouterError> {
    if response.get("error").is_some_and(|value| !value.is_null()) {
        return Err(bad("$.error", "response error has no Chat carrier"));
    }
    let mut lane = 0;
    let mut signatures = 0;
    for item in response["output"].as_array().into_iter().flatten() {
        if item["extensions"]
            .as_object()
            .is_some_and(|value| !value.is_empty())
        {
            return Err(bad(
                "$.output.extensions",
                "item extensions have no Chat carrier",
            ));
        }
        let allowed: &[&str] =
            match item["type"].as_str() {
                Some("reasoning") => {
                    let plain = item.get("providerState").is_none()
                        && item.get("encryptedContent").is_none()
                        && item["summary"].as_array().is_none_or(Vec::is_empty);
                    if lane > 0 && !(streamed && plain) {
                        return Err(bad("$.output", "interleaved reasoning has no Chat carrier"));
                    }
                    if item.get("encryptedContent").is_some() {
                        return Err(bad(
                            "$.encryptedContent",
                            "encrypted reasoning has no Chat carrier",
                        ));
                    }
                    let text =
                        |key: &str| {
                            item[key].as_array().into_iter().flatten().any(|part| {
                                part["text"].as_str().is_some_and(|text| !text.is_empty())
                            })
                        };
                    if text("content") && text("summary") {
                        return Err(bad(
                            "$.summary",
                            "simultaneous reasoning content and summary",
                        ));
                    }
                    if item.get("providerState").is_some() {
                        signatures += 1;
                    }
                    &["anthropic.thinking", "minimax.thinking"]
                }
                Some("message") if item["role"] == "assistant" => {
                    if lane > 1 && !streamed || item.get("name").is_some() {
                        return Err(bad("$.output", "message order or name has no Chat carrier"));
                    }
                    lane = 1;
                    let mut text = false;
                    let mut refusal = false;
                    for part in item["content"].as_array().into_iter().flatten() {
                        text |= part["type"] == "output_text";
                        refusal |= part["type"] == "refusal";
                        if part["annotations"]
                            .as_array()
                            .is_some_and(|annotations| !annotations.is_empty())
                        {
                            return Err(bad("$.annotations", "annotations have no Chat carrier"));
                        }
                        if part["extensions"].as_object().is_some_and(|extensions| {
                            extensions.keys().any(|key| key != "openai.chat")
                        }) {
                            return Err(bad(
                                "$.extensions",
                                "foreign content extensions have no Chat carrier",
                            ));
                        }
                        if part["logprobs"].as_array().is_some_and(|tokens| {
                            !tokens.is_empty()
                                && crate::canonical::chat_logprobs_from_tokens(tokens).is_none()
                        }) && part.pointer("/extensions/openai.chat/logprobs").is_none()
                        {
                            return Err(bad(
                                "$.logprobs",
                                "token probabilities lack the native Chat carrier",
                            ));
                        }
                    }
                    if text && refusal {
                        return Err(bad(
                            "$.content",
                            "interleaved text and refusal have no Chat carrier",
                        ));
                    }
                    &[]
                }
                Some("function_call") => {
                    lane = 2;
                    &["google.thought_signature"]
                }
                Some("custom_tool_call") => {
                    lane = 2;
                    &[]
                }
                _ => return Err(bad("$.output", "item has no Chat carrier")),
            };
        if let Some(states) = item.get("providerState").and_then(Value::as_array)
            && (states.len() != 1 || !allowed.contains(&states[0]["type"].as_str().unwrap_or("")))
        {
            return Err(bad("$.providerState", "replay state has no Chat carrier"));
        }
    }
    if signatures > 1 {
        return Err(bad(
            "$.output",
            "multiple reasoning signatures have no Chat carrier",
        ));
    }
    Ok(())
}
fn usage(value: &Value) -> Value {
    let mut usage = json!({"prompt_tokens":value["inputTokens"].as_u64().unwrap_or(0),"completion_tokens":value["outputTokens"].as_u64().unwrap_or(0),"total_tokens":value["totalTokens"].as_u64().unwrap_or(0)});
    if let Some(cached) = value["inputTokensDetails"].get("cachedTokens") {
        usage["prompt_tokens_details"] = json!({"cached_tokens":cached});
    }
    if let Some(written) = value["inputTokensDetails"].get("cacheWriteTokens") {
        usage["prompt_tokens_details"]["cache_write_tokens"] = written.clone();
    }
    if let Some(reasoning) = value["outputTokensDetails"].get("reasoningTokens") {
        usage["completion_tokens_details"] = json!({"reasoning_tokens":reasoning});
    }
    usage
}
fn finish(response: &Value) -> &'static str {
    match response["termination"]["reason"].as_str() {
        Some("length") => "length",
        Some("content_filter") => "content_filter",
        Some("tool_calls") => "tool_calls",
        Some("error" | "cancelled") => "stop",
        _ if response["output"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|item| {
                matches!(
                    item["type"].as_str(),
                    Some("function_call" | "custom_tool_call")
                )
            }) =>
        {
            "tool_calls"
        }
        _ => "stop",
    }
}
/// A buffered call's arguments as the gateway's Chat encoder writes them: parsed
/// and written back compactly (empty as `{}`), or kept as sent when not JSON.
fn call_arguments(arguments: &Value) -> Value {
    let Some(text) = arguments.as_str() else {
        return arguments.clone();
    };
    let parsed = if text.is_empty() {
        Ok(json!({}))
    } else {
        serde_json::from_str::<Value>(text)
    };
    match parsed {
        Ok(Value::String(inner)) => Value::String(inner),
        Ok(parsed) => Value::String(crate::shared::json::js_json_stringify(&parsed)),
        Err(_) => arguments.clone(),
    }
}
fn call(item: &Value) -> Result<Value, RouterError> {
    let mut call = match item["type"].as_str() {
        Some("function_call") => {
            json!({"id":item["callId"],"type":"function","function":{"name":item["name"],"arguments":call_arguments(&item["arguments"])}})
        }
        Some("custom_tool_call") => {
            json!({"id":item["callId"],"type":"custom","custom":{"name":item["name"],"input":item["input"]}})
        }
        _ => return Err(bad("$.output", "not a Chat tool call")),
    };
    for state in item["providerState"].as_array().into_iter().flatten() {
        if state["type"] != "google.thought_signature" {
            return Err(bad("$.providerState", "foreign Chat tool replay state"));
        }
        call["extra_content"] = json!({"google":{"thought_signature":state["signature"]}});
    }
    if item.get("namespace").is_some() || item.get("caller").is_some() {
        return Err(bad("$.output", "tool metadata has no Chat carrier"));
    }
    Ok(call)
}
/// Encode native Chat without discarding custom calls or reordering canonical items.
pub fn encode_chat_response(
    response: &CanonicalResponse,
    model: &str,
) -> Result<ChatCompletion, RouterError> {
    let mut value = serial(response)?;
    let (annotations, appendix) = crate::search_results::chat_projection(
        value["output"]
            .as_array_mut()
            .ok_or_else(|| bad("$.output", "invalid output"))?,
    )?;
    validate_projection(&value, false)?;
    let mut refusal = String::new();
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut calls = Vec::new();
    let mut group = None;
    let mut logprobs = Value::Null;
    let mut tokens = Vec::new();
    for item in value["output"].as_array().into_iter().flatten() {
        if let Some(id) = item["assistantMessageId"].as_str() {
            if group.is_some_and(|g| g != id) {
                return Err(bad(
                    "$.output",
                    "multiple assistant turns have no Chat carrier",
                ));
            }
            group = Some(id);
        }
        match item["type"].as_str() {
            Some("message") => {
                if let Some(content) = item["content"].as_str() {
                    text.push_str(content);
                } else {
                    for part in item["content"].as_array().into_iter().flatten() {
                        match part["type"].as_str() {
                            Some("output_text") => {
                                text.push_str(part["text"].as_str().unwrap_or(""));
                                if let Some(probs) =
                                    part.pointer("/extensions/openai.chat/logprobs")
                                    && logprobs.is_null()
                                {
                                    logprobs = probs.clone();
                                }
                                tokens.extend(
                                    part["logprobs"].as_array().into_iter().flatten().cloned(),
                                );
                            }
                            Some("refusal") => {
                                refusal.push_str(part["refusal"].as_str().unwrap_or(""))
                            }
                            _ => return Err(bad("$.content", "part has no Chat carrier")),
                        }
                    }
                }
            }
            Some("reasoning") => {
                let parts = if item["content"].as_array().is_some_and(|p| {
                    p.iter()
                        .any(|p| p["text"].as_str().is_some_and(|s| !s.is_empty()))
                }) {
                    &item["content"]
                } else {
                    &item["summary"]
                };
                reasoning.extend(
                    parts
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|p| p["text"].as_str()),
                );
            }
            Some("function_call" | "custom_tool_call") => calls.push(call(item)?),
            _ => return Err(bad("$.output", "item has no Chat carrier")),
        }
    }
    // Chat's one choice carries every text part's tokens, in order.
    if logprobs.is_null()
        && let Some(mapped) =
            crate::canonical::chat_logprobs_from_tokens(&tokens).filter(|_| !tokens.is_empty())
    {
        logprobs = mapped;
    }
    text.push_str(&appendix);
    let mut message = json!({"role":"assistant","content":if text.is_empty()&&(!calls.is_empty()||!refusal.is_empty()){Value::Null}else{json!(text)}});
    if !annotations.is_empty() {
        message["annotations"] = json!(annotations);
    }
    if !refusal.is_empty() {
        message["refusal"] = json!(refusal);
    }
    if !reasoning.is_empty() {
        message["reasoning_content"] = json!(reasoning);
    }
    let reason = finish(&value);
    if !calls.is_empty() {
        message["tool_calls"] = json!(calls);
    }
    decode(
        json!({"id":value.get("providerResponseId").filter(|value| !value.is_null()).unwrap_or(&value["id"]),"object":"chat.completion","created":now_seconds(),"model":model,"choices":[{"index":0,"message":message,"finish_reason":reason,"logprobs":logprobs}],"usage":usage(&value["usage"])}),
    )
}
/// Stateful native Chat stream projection.
pub struct ChatProjector {
    model: String,
    id: Option<String>,
    created: u64,
    terminal: bool,
    opening_usage: Option<Value>,
    calls: BTreeMap<String, (u64, bool)>,
    /// Text parts, by item and content index, whose token logprobs have been sent.
    logprobs: std::collections::BTreeSet<(String, u64)>,
}
impl ChatProjector {
    /// Create a projector for one public Chat operation.
    pub fn new(model: impl Into<String>) -> Self {
        Self {
            model: model.into(),
            id: None,
            created: now_seconds(),
            terminal: false,
            opening_usage: None,
            calls: BTreeMap::new(),
            logprobs: std::collections::BTreeSet::new(),
        }
    }
    /// A text event's logprobs as Chat's: verbatim from Chat, else mapped per token.
    fn part_logprobs(
        &mut self,
        event: &Value,
        verbatim: Option<&Value>,
    ) -> Result<Option<Value>, RouterError> {
        let tokens = event["logprobs"]
            .as_array()
            .filter(|tokens| !tokens.is_empty());
        let logprobs = verbatim.cloned().or_else(|| {
            tokens.and_then(|tokens| crate::canonical::chat_logprobs_from_tokens(tokens))
        });
        if logprobs.is_none() && tokens.is_some() {
            return Err(tokedex_core::errors::FidelityError::new(
                vec![tokedex_core::ir::unsupported(
                    "$.stream.logprobs",
                    "logprobs",
                    Some("These logprobs have no exact Chat carrier"),
                )],
                tokedex_core::errors::FidelityPhase::Response,
            )
            .into());
        }
        if logprobs.is_some() {
            self.logprobs.insert((
                event["itemId"].as_str().unwrap_or("").to_owned(),
                event["contentIndex"].as_u64().unwrap_or(0),
            ));
        }
        Ok(logprobs)
    }
    fn chunk(&self, delta: Value, reason: Option<&str>) -> Result<ChatChunk, RouterError> {
        decode(
            json!({"id":self.id,"object":"chat.completion.chunk","created":self.created,"model":self.model,"choices":[{"index":0,"delta":delta,"finish_reason":reason}]}),
        )
    }
    /// Project one ordered canonical event into native Chat chunks.
    pub fn project(&mut self, event: &CanonicalStreamEvent) -> Result<Vec<ChatChunk>, RouterError> {
        let value = serial(event)?;
        let kind = value["type"].as_str().unwrap_or("");
        let mut out = Vec::new();
        if self.terminal {
            return Err(bad("$.stream", "event after terminal"));
        }
        if kind == "response.created" {
            if self.id.is_some() {
                return Err(bad("$.stream", "duplicate response.created"));
            }
            self.id = value["responseId"].as_str().map(str::to_owned);
            if value["response"]["usage"]["inputTokens"]
                .as_u64()
                .is_some_and(|tokens| tokens > 0)
            {
                self.opening_usage = Some(usage(&value["response"]["usage"]));
            }

            out.push(self.chunk(json!({"role":"assistant"}), None)?);
            return Ok(out);
        }
        if self.id.as_deref() != value["responseId"].as_str() {
            return Err(bad("$.stream", "unexpected response identity"));
        }
        if crate::search_results::pending_search_event(&value) {
            return Ok(vec![]);
        }
        match kind {
            "response.output_text.delta" => {
                out.push(self.chunk(json!({"content":value["delta"]}), None)?);
                let verbatim = value
                    .pointer("/extensions/openai.chat/logprobs")
                    .filter(|probs| probs.is_object());
                if let Some(logprobs) = self.part_logprobs(&value, verbatim)? {
                    let mut chunk = self.chunk(json!({}), None)?;
                    chunk.choices[0].logprobs = Some(logprobs);
                    out.push(chunk);
                }
            }
            // Done repeats its deltas' tokens; send them only if no delta did.
            "response.output_text.done" => {
                let key = (
                    value["itemId"].as_str().unwrap_or("").to_owned(),
                    value["contentIndex"].as_u64().unwrap_or(0),
                );
                if !self.logprobs.contains(&key)
                    && let Some(logprobs) = self.part_logprobs(&value, None)?
                {
                    let mut chunk = self.chunk(json!({}), None)?;
                    chunk.choices[0].logprobs = Some(logprobs);
                    out.push(chunk);
                }
            }
            "response.refusal.delta" => {
                out.push(self.chunk(json!({"refusal":value["delta"]}), None)?)
            }
            "response.reasoning_text.delta" | "response.reasoning_summary_text.delta" => {
                out.push(self.chunk(json!({"reasoning_content":value["delta"]}), None)?)
            }
            "response.output_item.added" => {
                let item = &value["item"];
                match item["type"].as_str() {
                    Some("function_call" | "custom_tool_call") => {
                        let index = self.calls.len() as u64;
                        let custom = item["type"] == "custom_tool_call";
                        self.calls
                            .insert(item["id"].as_str().unwrap_or("").into(), (index, custom));
                        let mut call = call(item)?;
                        if custom {
                            call["custom"].as_object_mut().unwrap().remove("input");
                        } else {
                            call["function"]
                                .as_object_mut()
                                .unwrap()
                                .remove("arguments");
                        }
                        call["index"] = json!(index);
                        out.push(self.chunk(json!({"tool_calls":[call]}), None)?);
                    }
                    Some("message" | "reasoning" | "web_search_call") => {}
                    _ => return Err(bad("$.stream.item", "item has no Chat carrier")),
                }
            }
            "response.function_call_arguments.delta" | "response.custom_tool_call_input.delta" => {
                let (index, custom) = self
                    .calls
                    .get(value["itemId"].as_str().unwrap_or(""))
                    .ok_or_else(|| bad("$.stream", "delta for unknown tool call"))?;
                let nested = if *custom { "custom" } else { "function" };
                let field = if *custom { "input" } else { "arguments" };
                out.push(self.chunk(
                    json!({"tool_calls":[{"index":index,nested:{field:value["delta"]}}]}),
                    None,
                )?);
            }
            "response.provider_replay_state.added" => {
                let state = &value["state"];
                if state["type"] == "google.thought_signature" {
                    if value.get("contentIndex").is_some() {
                        return Ok(out);
                    }
                    let (index, _) = self
                        .calls
                        .get(value["itemId"].as_str().unwrap_or(""))
                        .ok_or_else(|| bad("$.stream", "signature for unknown call"))?;
                    out.push(self.chunk(json!({"tool_calls":[{"index":index,"function":{},"extra_content":{"google":{"thought_signature":state["signature"]}}}]}),None)?);
                } else if !matches!(
                    state["type"].as_str(),
                    Some("anthropic.thinking" | "minimax.thinking")
                ) {
                    return Err(bad("$.stream.state", "state has no Chat carrier"));
                }
            }
            "response.completed" | "response.incomplete" => {
                let response = &value["response"];
                let mut projected = response.clone();
                let (annotations, appendix) = crate::search_results::chat_projection(
                    projected["output"]
                        .as_array_mut()
                        .ok_or_else(|| bad("$.output", "invalid output"))?,
                )?;
                validate_projection(&projected, true)?;
                if !appendix.is_empty() {
                    out.push(self.chunk(json!({"content":appendix}), None)?)
                }
                if !annotations.is_empty() {
                    out.push(self.chunk(json!({"annotations":annotations}), None)?)
                }
                let reason = finish(response);
                out.push(self.chunk(json!({}), Some(reason))?);
                if response.get("usage").is_some_and(|usage| !usage.is_null()) {
                    out.push(decode(json!({"id":self.id,"object":"chat.completion.chunk","created":self.created,"model":self.model,"choices":[],"usage":usage(&response["usage"])}))?);
                }
                self.terminal = true;
            }
            "error" | "response.failed" => {
                self.terminal = true;
                return Err(bad("$.stream", "unsuccessful Chat response"));
            }
            "response.in_progress"
            | "response.output_text.annotation.added"
            | "response.output_item.done"
            | "response.content_part.added"
            | "response.content_part.done"
            | "response.reasoning_text.done"
            | "response.reasoning_summary_text.done"
            | "response.reasoning_summary_part.added"
            | "response.reasoning_summary_part.done"
            | "response.refusal.done"
            | "response.function_call_arguments.done"
            | "response.custom_tool_call_input.done" => {}
            _ => return Err(bad("$.stream", "event has no Chat carrier")),
        }
        if !out.is_empty()
            && !self.terminal
            && let Some(usage) = self.opening_usage.take()
        {
            out.insert(1, decode(json!({"id":self.id,"object":"chat.completion.chunk","created":self.created,"model":self.model,"choices":[],"usage":usage}))?);
        }
        Ok(out)
    }
}
