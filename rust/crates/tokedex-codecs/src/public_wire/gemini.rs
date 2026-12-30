//! Native Gemini caller-side admission and projection.
use super::{bad, fields, object, projection_error, serial, typed_request};
use crate::canonical::names_caller;
use crate::gemini_server_tools::{self, is_item};
use crate::shared::unknown_event::leave_out_event;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use tokedex_core::{
    errors::RouterError,
    ir::{CanonicalResponseRequest, CanonicalStreamEvent, ModelInvocationResult, ModelStreamEvent},
};

type Result<T> = std::result::Result<T, RouterError>;

fn only(v: &Value, allowed: &[&str]) -> Result<()> {
    if let Some(key) = object(v, "$")?
        .keys()
        .find(|k| !allowed.contains(&k.as_str()))
    {
        return Err(bad(key, "unsupported Gemini field"));
    }
    Ok(())
}
fn array(v: &Value) -> Result<&[Value]> {
    v.as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| bad("$", "expected an array"))
}
fn string(v: &Value) -> Result<&str> {
    v.as_str().ok_or_else(|| bad("$", "expected a string"))
}
fn id(prefix: &str) -> String {
    format!("{}_{}", prefix, uuid::Uuid::new_v4().simple())
}
fn integer(v: &Value) -> bool {
    v.as_f64().is_some_and(|n| n.fract() == 0.)
}

fn part_source(part: &Value) -> Result<Value> {
    if part.get("text").is_some() {
        only(part, &["text"])?;
        return Ok(json!({"type":"input_text","text":string(&part["text"])?}));
    }
    let source = if let Some(data) = part.get("inlineData") {
        only(part, &["inlineData", "videoMetadata", "mediaResolution"])?;
        only(data, &["mimeType", "data"])?;
        json!({"type":"base64","data":string(&data["data"])?,"mediaType":string(&data["mimeType"])?})
    } else {
        only(part, &["fileData", "videoMetadata", "mediaResolution"])?;
        let data = &part["fileData"];
        only(data, &["mimeType", "fileUri"])?;
        let mut s = json!({"type":"url","url":string(&data["fileUri"])?});
        if let Some(m) = data.get("mimeType") {
            s["mediaType"] = json!(string(m)?);
        }
        s
    };
    // A Part's own media resolution, like a video's clip controls, rides its
    // Gemini extension, which only the Gemini encoder writes back on the Part.
    let mut extension = serde_json::Map::new();
    if let Some(resolution) = part.get("mediaResolution") {
        only(resolution, &["level"])?;
        if !resolution["level"]
            .as_str()
            .is_some_and(|level| MEDIA_RESOLUTIONS.contains(&level))
        {
            return Err(bad(
                "mediaResolution.level",
                "expected a MEDIA_RESOLUTION_* level",
            ));
        }
        extension.insert("mediaResolution".into(), resolution.clone());
    }
    if let Some(meta) = part.get("videoMetadata") {
        if !source["mediaType"]
            .as_str()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase()
            .starts_with("video/")
        {
            return Err(bad("videoMetadata", "expected video mime type"));
        }
        only(meta, &["fps", "startOffset", "endOffset"])?;
        if meta
            .get("fps")
            .is_some_and(|v| !v.as_f64().is_some_and(|n| n > 0.))
        {
            return Err(bad("videoMetadata.fps", "expected a positive number"));
        }
        for key in ["startOffset", "endOffset"] {
            if let Some(v) = meta.get(key) {
                let duration = string(v)?.strip_suffix('s').unwrap_or("");
                let (secs, frac) = duration
                    .split_once('.')
                    .map_or((duration, None), |(s, f)| (s, Some(f)));
                if secs.is_empty()
                    || !secs.bytes().all(|c| c.is_ascii_digit())
                    || frac.is_some_and(|f| {
                        f.is_empty() || f.len() > 9 || !f.bytes().all(|c| c.is_ascii_digit())
                    })
                {
                    return Err(bad("videoMetadata", "invalid duration"));
                }
            }
        }
        extension.insert("videoMetadata".into(), meta.clone());
        Ok(json!({"type":"input_video","source":source,"extensions":{"google.gemini":extension}}))
    } else if extension.is_empty() {
        Ok(json!({"type":"input_file","source":source}))
    } else {
        Ok(json!({"type":"input_file","source":source,"extensions":{"google.gemini":extension}}))
    }
}
const MEDIA_RESOLUTIONS: &[&str] = &[
    "MEDIA_RESOLUTION_UNSPECIFIED",
    "MEDIA_RESOLUTION_LOW",
    "MEDIA_RESOLUTION_MEDIUM",
    "MEDIA_RESOLUTION_HIGH",
    "MEDIA_RESOLUTION_ULTRA_HIGH",
];
/// Gemini's output controls: JSON output has a canonical home (`application/json`
/// alone is a JSON object, with `responseJsonSchema` a JSON Schema format). What
/// has none (an OpenAPI `responseSchema`, another MIME type, the text-only
/// `responseModalities`, media resolution and civic answers) rides the request's
/// Gemini generationConfig extension as the fields they are.
fn output_shape(config: &Value) -> Result<(Option<Value>, serde_json::Map<String, Value>)> {
    let mime = config.get("responseMimeType").map(string).transpose()?;
    let schema = config
        .get("responseSchema")
        .map(|v| object(v, "responseSchema").map(|_| v))
        .transpose()?;
    let json_schema = config
        .get("responseJsonSchema")
        .map(|v| object(v, "responseJsonSchema").map(|_| v))
        .transpose()?;
    if schema.is_some() && json_schema.is_some() {
        return Err(bad(
            "generationConfig",
            "responseSchema and responseJsonSchema are mutually exclusive",
        ));
    }
    if (schema.is_some() || json_schema.is_some()) && mime.is_none() {
        return Err(bad(
            "generationConfig.responseMimeType",
            "a response schema needs a responseMimeType",
        ));
    }
    let mut extra = serde_json::Map::new();
    let mut text = None;
    if mime == Some("application/json") {
        text = Some(match json_schema {
            None => json!({"format":{"type":"json_object"}}),
            Some(schema) => {
                json!({"format":{"type":"json_schema","name":"response","schema":schema}})
            }
        });
        if let Some(schema) = schema {
            extra.insert("responseSchema".into(), schema.clone());
        }
    } else if let Some(mime) = mime {
        extra.insert("responseMimeType".into(), json!(mime));
        for (key, value) in [
            ("responseSchema", schema),
            ("responseJsonSchema", json_schema),
        ] {
            if let Some(value) = value {
                extra.insert(key.into(), value.clone());
            }
        }
    }
    if let Some(modalities) = config.get("responseModalities") {
        if modalities != &json!(["TEXT"]) {
            return Err(bad(
                "generationConfig.responseModalities",
                "this gateway returns text only, so only [\"TEXT\"] is installed",
            ));
        }
        extra.insert("responseModalities".into(), json!(["TEXT"]));
    }
    if let Some(level) = config.get("mediaResolution") {
        if !level
            .as_str()
            .is_some_and(|level| MEDIA_RESOLUTIONS.contains(&level))
        {
            return Err(bad(
                "generationConfig.mediaResolution",
                "expected a MEDIA_RESOLUTION_* level",
            ));
        }
        extra.insert("mediaResolution".into(), level.clone());
    }
    if let Some(civic) = config.get("enableEnhancedCivicAnswers") {
        if !civic.is_boolean() {
            return Err(bad(
                "generationConfig.enableEnhancedCivicAnswers",
                "expected a boolean",
            ));
        }
        extra.insert("enableEnhancedCivicAnswers".into(), civic.clone());
    }
    Ok((text, extra))
}
fn signature(part: &Value, item: &mut Value) -> Result<()> {
    if let Some(sig) = part.get("thoughtSignature") {
        let sig = string(sig)?;
        if !sig.is_empty() {
            item["providerState"] =
                json!([{"type":"google.thought_signature","encoding":"base64","signature":sig}]);
        }
    }
    Ok(())
}
fn items(contents: &Value) -> Result<Vec<Value>> {
    let turns = array(contents)?;
    if turns.is_empty() {
        return Err(bad("contents", "expected at least one turn"));
    }
    let mut out = Vec::new();
    let mut calls = HashMap::new();
    let mut pending: HashMap<String, Vec<String>> = HashMap::new();
    let mut consumed = HashSet::new();
    for turn in turns {
        only(turn, &["role", "parts"])?;
        let role = turn.get("role").map(string).transpose()?.unwrap_or("user");
        let parts = array(&turn["parts"])?;
        if parts.is_empty() {
            return Err(bad("parts", "expected at least one part"));
        }
        match role {
            "user" => {
                let mut group = Vec::new();
                for part in parts {
                    if let Some(ret) = part.get("functionResponse") {
                        only(part, &["functionResponse"])?;
                        only(ret, &["name", "response", "id"])?;
                        if !group.is_empty() {
                            out.push(json!({"type":"message","role":"user","content":group}));
                            group.clear();
                        }
                        let name = string(&ret["name"])?;
                        object(&ret["response"], "response")?;
                        let ids = pending.entry(name.to_owned()).or_default();
                        let explicit = ret
                            .get("id")
                            .map(string)
                            .transpose()?
                            .filter(|s| !s.is_empty());
                        let call = match (explicit, ids.as_slice()) {
                            (Some(s), _) => s.to_owned(),
                            (None, [s]) => s.clone(),
                            _ => {
                                return Err(bad(
                                    "functionResponse.id",
                                    "missing or ambiguous call id",
                                ));
                            }
                        };
                        if !consumed.insert(call.clone())
                            || calls.get(&call).is_some_and(|n| n != name)
                        {
                            return Err(bad("functionResponse", "call id mismatch"));
                        }
                        ids.retain(|s| s != &call);
                        out.push(json!({"type":"function_call_output","name":name,"callId":call,"output":ret["response"].to_string(),"extensions":{"google.gemini":{"functionResponse":ret["response"],"functionResponseIdPresent":explicit.is_some()}}}));
                    } else {
                        group.push(part_source(part)?);
                    }
                }
                if !group.is_empty() {
                    out.push(json!({"type":"message","role":"user","content":group}));
                }
            }
            "model" => {
                let assistant = id("msg");
                for part in parts {
                    let mut item = if let Some(call) = part.get("functionCall") {
                        only(part, &["functionCall", "thoughtSignature"])?;
                        only(call, &["name", "id", "args"])?;
                        let name = string(&call["name"])?;
                        let provided = call.get("id").map(string).transpose()?;
                        let call_id = provided.map(str::to_owned).unwrap_or_else(|| id("call"));
                        if consumed.contains(&call_id)
                            || calls.insert(call_id.clone(), name.to_owned()).is_some()
                        {
                            return Err(bad("functionCall.id", "duplicate call"));
                        }
                        if provided.is_none() {
                            pending
                                .entry(name.to_owned())
                                .or_default()
                                .push(call_id.clone());
                        }
                        let args = call
                            .get("args")
                            .filter(|v| !v.is_null())
                            .cloned()
                            .unwrap_or_else(|| json!({}));
                        object(&args, "args")?;
                        let mut call = json!({"type":"function_call","id":id("call"),"name":name,"arguments":args.to_string(),"callId":call_id,"callIdSource":if provided.is_some(){"provider"}else{"router"}});
                        signature(part, &mut call)?;
                        call
                    } else if gemini_server_tools::is_part(part) {
                        // It goes back to Gemini whole, signature and all.
                        gemini_server_tools::item(part)
                            .ok_or_else(|| bad("parts", "invalid server-side tool part"))?
                    } else {
                        only(part, &["text", "thought", "thoughtSignature"])?;
                        let thought = part
                            .get("thought")
                            .map(|v| {
                                v.as_bool()
                                    .ok_or_else(|| bad("thought", "expected boolean"))
                            })
                            .transpose()?
                            .unwrap_or(false);
                        let mut p = json!({"type":if thought{"reasoning_text"}else{"output_text"},"text":string(&part["text"])?});
                        signature(part, &mut p)?;
                        if thought {
                            json!({"type":"reasoning","id":tokedex_core::ir::create_canonical_id("reasoning"),"summary":[],"content":[p]})
                        } else {
                            p["annotations"] = json!([]);
                            json!({"type":"message","id":id("msg"),"role":"assistant","content":[p]})
                        }
                    };
                    item["assistantMessageId"] = json!(assistant);
                    item["idSource"] = json!("router");
                    out.push(item);
                }
            }
            _ => return Err(bad("role", "expected user or model")),
        }
    }
    Ok(out)
}

/// Decode a GenerateContent body using the contract selected by the addressed group.
pub fn decode_gemini_request(
    body: &Value,
    model: &str,
    stream: bool,
    contract: &str,
) -> Result<CanonicalResponseRequest> {
    tokedex_core::ir::assert_json_structure_bounds(body)?;
    super::web_search::validate_search(body, "google.generate-content")?;
    only(
        body,
        &[
            "contents",
            "systemInstruction",
            "tools",
            "toolConfig",
            "generationConfig",
            "safetySettings",
        ],
    )?;
    let mut request = json!({"model":model,"stream":stream,"input":items(&body["contents"])?});
    if let Some(s) = body.get("systemInstruction") {
        only(s, &["role", "parts"])?;
        if s.get("role").is_some_and(|role| !role.is_string()) {
            return Err(bad("$.systemInstruction.role", "expected a string"));
        }
        let mut value = String::new();
        for p in array(&s["parts"])? {
            only(p, &["text"])?;
            value.push_str(string(&p["text"])?);
        }
        request["instructions"] = json!(value);
    }
    if let Some(config) = body.get("generationConfig") {
        only(
            config,
            &[
                "temperature",
                "topP",
                "topK",
                "seed",
                "presencePenalty",
                "frequencyPenalty",
                "maxOutputTokens",
                "candidateCount",
                "stopSequences",
                "thinkingConfig",
                "responseLogprobs",
                "logprobs",
                "responseMimeType",
                "responseSchema",
                "responseJsonSchema",
                "responseModalities",
                "mediaResolution",
                "enableEnhancedCivicAnswers",
            ],
        )?;
        for key in [
            "temperature",
            "topP",
            "presencePenalty",
            "frequencyPenalty",
            "maxOutputTokens",
            "candidateCount",
        ] {
            if let Some(v) = config.get(key) {
                if !v.is_number()
                    || (key == "candidateCount" && (!integer(v) || v.as_f64().unwrap_or(0.) < 1.))
                {
                    return Err(bad(key, "invalid numeric control"));
                }
                request[key] = if key == "candidateCount" {
                    json!(v.as_f64().unwrap() as u64)
                } else {
                    v.clone()
                };
            }
        }
        // Gemini's own types for these are integers; the typed request carries them as numbers.
        let whole = |key: &str| -> Result<Option<Value>> {
            config
                .get(key)
                .map(|v| match v.as_f64().filter(|_| integer(v)) {
                    Some(n) if n >= 0. => Ok(json!(n as u64)),
                    Some(n) => Ok(json!(n as i64)),
                    None => Err(bad(key, "expected an integer")),
                })
                .transpose()
        };
        for key in ["topK", "seed"] {
            if let Some(v) = whole(key)? {
                request[key] = v;
            }
        }
        let top_logprobs = whole("logprobs")?;
        let enabled = config.get("responseLogprobs");
        if enabled.is_some_and(|v| !v.is_boolean()) {
            return Err(bad("responseLogprobs", "expected a boolean"));
        }
        if top_logprobs.is_some() && enabled != Some(&json!(true)) {
            return Err(bad("logprobs", "needs responseLogprobs: true"));
        }
        if enabled.is_some() || top_logprobs.is_some() {
            request["logprobs"] = json!({"enabled":enabled == Some(&json!(true))});
            if let Some(top) = top_logprobs {
                request["logprobs"]["topLogprobs"] = top;
            }
        }
        let (text, extra) = output_shape(config)?;
        if let Some(text) = text {
            request["text"] = text;
        }
        if !extra.is_empty() {
            request["extensions"][crate::canonical::GEMINI_GENERATION_CONFIG_EXTENSION] =
                Value::Object(extra);
        }
        if let Some(s) = config.get("stopSequences") {
            if !array(s)?.iter().all(Value::is_string) {
                return Err(bad("stopSequences", "expected strings"));
            }
            request["stop"] = s.clone();
        }
        if let Some(t) = config.get("thinkingConfig") {
            let v2 = contract == "google.generate-content.request.v2";
            only(
                t,
                if v2 {
                    &["thinkingBudget", "includeThoughts", "thinkingLevel"]
                } else {
                    &["thinkingBudget", "includeThoughts"]
                },
            )?;
            if !v2 && (t.get("thinkingBudget").is_none() || t["includeThoughts"] != true)
                || object(t, "thinkingConfig")?.is_empty()
                || t.get("thinkingBudget").is_some() && t.get("thinkingLevel").is_some()
            {
                return Err(bad(
                    "thinkingConfig",
                    "invalid configuration for this route",
                ));
            }
            let mut r = json!({});
            if let Some(v) = t.get("thinkingBudget") {
                if !integer(v) {
                    return Err(bad("thinkingBudget", "expected integer"));
                }
                r["budgetTokens"] = json!(v.as_f64().unwrap() as i64);
            }
            if let Some(v) = t.get("thinkingLevel") {
                let raw = string(v)?;
                let level = raw.to_ascii_lowercase();
                if !["low", "medium", "high", "minimal", "xhigh"].contains(&level.as_str())
                    || raw != level && raw != raw.to_ascii_uppercase()
                {
                    return Err(bad("thinkingLevel", "unknown level"));
                }
                r["effort"] = json!(level);
            }
            if let Some(v) = t.get("includeThoughts") {
                let b = v
                    .as_bool()
                    .ok_or_else(|| bad("includeThoughts", "expected boolean"))?;
                if v2 {
                    r["includeThoughts"] = json!(b);
                }
            }
            request["reasoning"] = r;
        }
    }
    let mut tools = vec![];
    if let Some(groups) = body.get("tools") {
        for group in array(groups)? {
            if group == &json!({"googleSearch":{}}) {
                tools.push(json!({"type":"web_search","extensions":{"google.generate-content":{"googleSearch":{}}}}));
                continue;
            }
            only(group, &["functionDeclarations"])?;
            for d in array(&group["functionDeclarations"])? {
                only(
                    d,
                    &["name", "description", "parameters", "parametersJsonSchema"],
                )?;
                let mut tool = json!({"type":"function","name":string(&d["name"])?});
                if let Some(desc) = d.get("description") {
                    tool["description"] = json!(string(desc)?);
                }
                if d.get("parameters").is_some() && d.get("parametersJsonSchema").is_some() {
                    return Err(bad("functionDeclarations", "conflicting schemas"));
                }
                for key in ["parameters", "parametersJsonSchema"] {
                    if let Some(v) = d.get(key).filter(|v| key != "parameters" || !v.is_null()) {
                        object(v, key)?;
                        tool["parameters"] = v.clone();
                        tool["extensions"] =
                            json!({"google.gemini":{"functionParametersField":key}});
                    }
                }
                tools.push(tool);
            }
        }
    }
    if !tools.is_empty() {
        request["tools"] = json!(tools);
    }
    if let Some(tc) = body.get("toolConfig") {
        only(tc, &["functionCallingConfig"])?;
        let c = &tc["functionCallingConfig"];
        only(c, &["mode", "allowedFunctionNames"])?;
        let names = c
            .get("allowedFunctionNames")
            .map(|names| {
                array(names)?
                    .iter()
                    .map(|name| string(name).map(str::to_owned))
                    .collect::<Result<Vec<_>>>()
            })
            .transpose()?;
        if names
            .as_ref()
            .is_some_and(|names| names.iter().any(String::is_empty))
        {
            return Err(bad(
                "toolConfig.functionCallingConfig.allowedFunctionNames",
                "expected non-empty strings",
            ));
        }
        request["toolChoice"] = match (string(&c["mode"])?, names) {
            ("ANY", None) => json!("required"),
            ("AUTO", None) => json!("auto"),
            ("NONE", None) => json!("none"),
            ("ANY", Some(names)) if names.len() == 1 => {
                json!({"type":"function","name":names[0]})
            }
            ("ANY", Some(names)) => json!({
                "type":"allowed_tools",
                "mode":"required",
                "tools":names.iter().map(|name| json!({"type":"function","name":name})).collect::<Vec<_>>(),
            }),
            _ => return Err(bad("toolConfig", "unsupported mode or allowed names")),
        };
    }
    if let Some(settings) = body.get("safetySettings") {
        for setting in array(settings)? {
            only(setting, &["category", "threshold"])?;
            string(&setting["category"])?;
            string(&setting["threshold"])?;
        }
        request["providerOptions"] = json!({"google":{"safetySettings":settings}});
    }
    typed_request(request)
}

fn add_signature(item: &Value, part: &mut Value) {
    let state = &item["providerState"][0];
    if state["type"] == "google.thought_signature" {
        part["thoughtSignature"] = state["signature"].clone();
    }
}
fn function(item: &Value, args: &Value) -> Result<Value> {
    let text = string(args)?;
    let args: Value = serde_json::from_str(if text.is_empty() { "{}" } else { text })
        .map_err(|_| bad("arguments", "invalid JSON"))?;
    object(&args, "arguments")?;
    let mut p = json!({"functionCall":{"name":item["name"],"args":args}});
    if item["callIdSource"] == "provider" {
        p["functionCall"]["id"] = item["callId"].clone();
    }
    add_signature(item, &mut p);
    Ok(p)
}
/// Refuse an item no Gemini Part can say.
///
/// A function call has no field for the program that made it or for its namespace, and the client
/// could not send either back. A hosted search is told of in the text and its grounding.
fn check_has_part(item: &Value, index: u64) -> Result<()> {
    let feature = match item["type"].as_str() {
        Some("function_call") if item["namespace"].is_null() && !names_caller(item) => {
            return Ok(());
        }
        Some("function_call") => "function-call metadata outside Gemini functionCall".to_owned(),
        Some("message" | "reasoning" | "web_search_call") => return Ok(()),
        _ if is_item(item) => return Ok(()),
        kind => format!("{} output", kind.unwrap_or("unknown")),
    };
    Err(projection_error(&format!("$.output[{index}]"), &feature))
}
fn parts(output: &Value) -> Result<Vec<Value>> {
    let mut parts = vec![];
    for (index, item) in (0..).zip(array(output)?) {
        check_has_part(item, index)?;
        if item["type"] == "function_call" {
            parts.push(function(item, &item["arguments"])?);
        } else if is_item(item) {
            parts.push(item["data"].clone());
        } else if item["type"] == "reasoning" || item["role"] == "assistant" {
            for p in item["content"].as_array().into_iter().flatten() {
                let mut part = match p["type"].as_str() {
                    Some("output_text") => json!({"text":p["text"]}),
                    Some("reasoning_text") => json!({"text":p["text"],"thought":true}),
                    Some("output_media") => media_part(p)?,
                    _ => return Err(bad("output", "unsupported Gemini output part")),
                };
                add_signature(p, &mut part);
                parts.push(part);
            }
        }
    }
    Ok(parts)
}
fn media_part(part: &Value) -> Result<Value> {
    let source = &part["source"];
    match source["type"].as_str() {
        Some("base64") => {
            Ok(json!({"inlineData":{"mimeType":source["mediaType"],"data":source["data"]}}))
        }
        Some("url") => {
            let mut file = json!({"fileUri":source["url"]});
            fields(source, &mut file, &[("mediaType", "mimeType")]);
            Ok(json!({"fileData":file}))
        }
        _ => Err(bad("output", "unsupported Gemini output part")),
    }
}
fn add_usage(frame: &mut Value, usage: Option<&Value>, ext: &Value) -> Result<()> {
    if let Some(native) = ext.get("usageMetadata") {
        let native = crate::canonical::checked_google_usage_fields(native)?;
        if let Some(canonical) = usage.filter(|v| !v.is_null()) {
            let prompt = native["promptTokenCount"].as_u64();
            let candidates = native["candidatesTokenCount"].as_u64();
            let tool = native["toolUsePromptTokenCount"].as_u64();
            let thought = native["thoughtsTokenCount"].as_u64();
            let cached = native["cachedContentTokenCount"].as_u64();
            let total = native["totalTokenCount"].as_u64();
            let input = canonical["inputTokens"].as_u64();
            let output = canonical["outputTokens"].as_u64();
            if prompt.is_some_and(|p| p.checked_add(tool.unwrap_or(0)) != input)
                || candidates.is_some_and(|c| c.checked_add(thought.unwrap_or(0)) != output)
                || total.is_some_and(|t| Some(t) != canonical["totalTokens"].as_u64())
                || tool != canonical["inputTokensDetails"]["toolUseTokens"].as_u64()
                || thought != canonical["outputTokensDetails"]["reasoningTokens"].as_u64()
                || cached != canonical["inputTokensDetails"]["cachedTokens"].as_u64()
            {
                return Err(bad(
                    "usageMetadata",
                    "native usage metadata disagrees with canonical usage",
                ));
            }
        }
        frame["usageMetadata"] = native.into_owned();
        return Ok(());
    }
    if let Some(u) = usage.filter(|v| !v.is_null()) {
        let inp = &u["inputTokensDetails"];
        let out = &u["outputTokensDetails"];
        let mut meta = json!({"promptTokenCount":u["inputTokens"].as_u64().unwrap_or(0).saturating_sub(inp["toolUseTokens"].as_u64().unwrap_or(0)),
            "candidatesTokenCount":u["outputTokens"].as_u64().unwrap_or(0).saturating_sub(out["reasoningTokens"].as_u64().unwrap_or(0)), "totalTokenCount":u["totalTokens"]});
        fields(
            inp,
            &mut meta,
            &[
                ("toolUseTokens", "toolUsePromptTokenCount"),
                ("cachedTokens", "cachedContentTokenCount"),
            ],
        );
        fields(out, &mut meta, &[("reasoningTokens", "thoughtsTokenCount")]);
        frame["usageMetadata"] = meta;
    }
    Ok(())
}

fn frame(response: &Value, terminal: bool) -> Result<Value> {
    let ext = &response["extensions"]["google.gemini"];
    let mut cand = json!({"index":0});
    if !terminal {
        cand["content"] = json!({"role":"model","parts":parts(&response["output"])?});
    }
    let term = &response["termination"];
    if tokedex_core::schema_failure::is_schema_failure(term) {
        cand["finishReason"] = json!("MAX_TOKENS");
        cand["finishMessage"] = json!(tokedex_core::schema_failure::FINISH_MESSAGE);
    } else if let Some(r) = term["nativeReason"].as_str() {
        cand["finishReason"] = json!(r);
    } else if let Some(r) = term["reason"].as_str() {
        cand["finishReason"] = json!(match r {
            "stop" | "tool_calls" => "STOP",
            "length" => "MAX_TOKENS",
            "content_filter" => "SAFETY",
            _ => "OTHER",
        });
    }
    for &key in crate::canonical::GOOGLE_CANDIDATE_METADATA {
        if let Some(v) = ext.get(key) {
            cand[key] = v.clone();
        }
    }
    let mut frame = json!({"candidates":[cand]});
    for key in ["modelVersion", "modelStatus", "promptFeedback"] {
        if let Some(v) = ext.get(key) {
            frame[key] = v.clone();
        }
    }
    if !terminal && frame.get("modelVersion").is_none() {
        frame["modelVersion"] = response["model"].clone();
    }
    if let Some(id) = response.get("providerResponseId").filter(|v| !v.is_null()) {
        frame["responseId"] = id.clone();
    }
    add_usage(&mut frame, response.get("usage"), ext)?;
    Ok(frame)
}
/// Stateful projection of candidate deltas and completion metadata.
#[derive(Default)]
struct GeminiProjector {
    calls: HashMap<u64, Value>,
    signatures: HashMap<String, Value>,
}
impl GeminiProjector {
    /// Return native chunks for a single canonical event.
    pub fn project(&mut self, event: &CanonicalStreamEvent) -> Result<Vec<Value>> {
        let e = serial(event)?;
        let idx = e["outputIndex"].as_u64().unwrap_or(0);
        let id = e["itemId"].as_str().unwrap_or("");
        let part = match e["type"].as_str() {
            Some("response.created") => return Ok(vec![]),
            Some("response.output_item.added") => {
                check_has_part(&e["item"], idx)?;
                if e["item"]["type"] == "function_call" {
                    self.calls.insert(idx, e["item"].clone());
                }
                return Ok(vec![]);
            }
            Some("response.provider_replay_state.added")
                if e["state"]["type"] == "google.thought_signature" =>
            {
                self.signatures
                    .insert(id.to_owned(), e["state"]["signature"].clone());
                return Ok(vec![]);
            }
            Some(kind @ ("response.output_text.delta" | "response.reasoning_text.delta")) => {
                let mut p = json!({"text":e["delta"]});
                if kind == "response.reasoning_text.delta" {
                    p["thought"] = json!(true);
                }
                if let Some(sig) = self.signatures.remove(id) {
                    p["thoughtSignature"] = sig;
                }
                p
            }
            Some("response.function_call_arguments.done") => function(
                self.calls
                    .get(&idx)
                    .ok_or_else(|| bad("functionCall", "missing call"))?,
                &e["value"],
            )?,
            // A server-side tool's Part arrives whole, so it is sent as its item closes.
            Some("response.output_item.done") if is_item(&e["item"]) => e["item"]["data"].clone(),
            // Media arrives whole. Text and thoughts open empty and follow as deltas.
            Some("response.content_part.added") if e["part"]["type"] == "output_media" => {
                media_part(&e["part"])?
            }
            Some("opaque") => {
                leave_out_event(&e)?;
                return Ok(vec![]);
            }
            Some("response.completed" | "response.incomplete" | "response.failed") => {
                return Ok(vec![frame(&e["response"], true)?]);
            }
            _ => return Ok(vec![]),
        };
        Ok(vec![
            json!({"candidates":[{"index":0,"content":{"role":"model","parts":[part]}}]}),
        ])
    }
}

/// Encode native candidates with their original provider coordinates and aggregate metadata.
pub fn encode_gemini_invocation(result: &ModelInvocationResult) -> Result<Value> {
    let raw = serial(result)?;
    let metadata = &raw["invocation"];
    let ext = &raw["extensions"]["google.gemini"];
    let first = &raw["responses"][0];
    let first_ext = &first["extensions"]["google.gemini"];
    let mut value = json!({});
    fields(
        metadata,
        &mut value,
        &[
            ("model", "modelVersion"),
            ("providerInvocationId", "responseId"),
        ],
    );
    fields(
        ext,
        &mut value,
        &[
            ("promptFeedback", "promptFeedback"),
            ("modelStatus", "modelStatus"),
        ],
    );
    fields(first_ext, &mut value, &[("modelVersion", "modelVersion")]);
    if let Some(id) = first.get("providerResponseId").filter(|id| !id.is_null()) {
        value["responseId"] = id.clone();
    }
    let mut candidates = Vec::with_capacity(result.responses.len());
    for (index, coordinate) in result.coordinates.iter().enumerate() {
        let response = raw["responses"]
            .get(index)
            .ok_or_else(|| bad("coordinates", "missing response"))?;
        let mut candidate = frame(response, false)?["candidates"][0].take();
        candidate["index"] = json!(coordinate.candidate_index);
        candidates.push(candidate);
    }
    if candidates.len() != result.responses.len() {
        return Err(bad("coordinates", "missing Gemini candidate coordinate"));
    }
    if !candidates.is_empty() {
        value["candidates"] = json!(candidates);
    }
    let usage = metadata.get("usage").or_else(|| {
        if result.responses.len() == 1 {
            first.get("usage")
        } else {
            None
        }
    });
    add_usage(
        &mut value,
        usage,
        if first_ext.get("usageMetadata").is_some() {
            first_ext
        } else {
            ext
        },
    )?;
    Ok(value)
}

/// Project interleaved candidate streams without sharing their function-call or thought state.
#[derive(Default)]
pub struct GeminiInvocationProjector {
    states: HashMap<u64, GeminiProjector>,
}
impl GeminiInvocationProjector {
    /// Project a candidate event or an invocation-level prompt block.
    pub fn project(&mut self, wrapped: &ModelStreamEvent) -> Result<Vec<Value>> {
        let wrapped = match wrapped {
            ModelStreamEvent::Completed(terminal) => {
                let value = encode_gemini_invocation(&terminal.event.result)?;
                if value.get("promptFeedback").is_none() {
                    return Err(bad("promptFeedback", "missing blocked prompt feedback"));
                }
                return Ok(vec![value]);
            }
            ModelStreamEvent::Response(response) => response,
        };
        let kind = wrapped.event.kind();
        if kind == "response.created"
            && self
                .states
                .insert(wrapped.response_index, GeminiProjector::default())
                .is_some()
        {
            return Err(bad("stream", "duplicate Gemini candidate"));
        }
        let state = self
            .states
            .get_mut(&wrapped.response_index)
            .ok_or_else(|| bad("stream", "event outside candidate lifecycle"))?;
        let mut frames = state.project(&wrapped.event)?;
        for value in &mut frames {
            value["candidates"][0]["index"] = json!(wrapped.candidate_index);
        }
        if matches!(
            kind,
            "response.completed" | "response.failed" | "response.incomplete"
        ) {
            self.states.remove(&wrapped.response_index);
            if let Some(usage) = wrapped.invocation.as_ref().and_then(|inv| inv.get("usage")) {
                let raw = serial(&wrapped.event)?;
                add_usage(
                    &mut frames[0],
                    Some(usage),
                    &raw["response"]["extensions"]["google.gemini"],
                )?;
            }
        }
        Ok(frames)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_an_item_no_gemini_part_can_say() {
        let call = |extra: Value| {
            let mut item = json!({"type":"function_call","id":"fc","idSource":"provider","callId":"c","callIdSource":"router","name":"lookup","arguments":"{}","assistantMessageId":"m"});
            item.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            item
        };
        let direct = call(json!({"caller":{"type":"direct"}}));
        assert_eq!(
            parts(&json!([direct])).unwrap(),
            [json!({"functionCall":{"name":"lookup","args":{}}})]
        );
        for (item, feature) in [
            (
                call(json!({"caller":{"type":"program","caller_id":"p"}})),
                "function-call metadata",
            ),
            (call(json!({"namespace":"crm"})), "function-call metadata"),
            (
                json!({"type":"custom_tool_call","id":"ct","idSource":"provider","callId":"c","callIdSource":"router","name":"n","input":"x","assistantMessageId":"m"}),
                "custom_tool_call output",
            ),
        ] {
            let error = parts(&json!([item])).unwrap_err().to_string();
            assert!(error.contains(feature), "{error}");
            let event = serde_json::from_value(json!({"type":"response.output_item.added","sequenceNumber":1,"responseId":"r","outputIndex":0,"item":item})).unwrap();
            let error = GeminiProjector::default()
                .project(&event)
                .unwrap_err()
                .to_string();
            assert!(error.contains(feature), "{error}");
        }
    }

    #[test]
    fn failed_schema_names_the_reason_on_the_last_candidate() {
        let response = json!({"termination":{"reason":"length","nativeReason":"schema_enforcement_failed"},"output":[]});
        for streamed in [false, true] {
            let wire = frame(&response, streamed).unwrap();
            let candidate = &wire["candidates"][0];
            assert_eq!(candidate["finishReason"], "MAX_TOKENS");
            assert!(
                candidate["finishMessage"]
                    .as_str()
                    .unwrap()
                    .starts_with("schema_enforcement_failed:")
            );
        }
    }
}
