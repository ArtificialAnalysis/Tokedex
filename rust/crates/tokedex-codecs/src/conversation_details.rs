//! What a conversation can hold that only some APIs have a place for: what made a tool call, a
//! refusal's own part, a provider's search, a block that says which model answered. The caller
//! didn't choose any of it for this target. It is what an earlier turn returned, often from
//! another provider.
//!
//! Best effort sends the conversation without it, keeps every text in it as ordinary text and
//! names each place in the report. Strict refuses the target. The TypeScript reference is
//! `codecs/src/shared/conversation-details.ts`.
use crate::public_wire::web_search::history_marker;
use crate::request_fields::without_null_settings;
use crate::request_issues::{MESSAGES, RESPONSES, names_caller};
use crate::search_results::public_url;
use serde_json::{Value, json};
use std::borrow::Cow;
use std::collections::BTreeSet;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{
    FidelityIssue, FidelityPolicy, FidelityReport, apply_provider_degradations,
    merge_fidelity_reports, unsupported,
};

pub const FEATURE: &str = "input.conversation_detail";
/// The feature a compiled decision names for the same loss.
pub const SEMANTIC_FEATURE: &str = "operational.conversation-detail";
/// The one path a compiled degradation decision can name.
const PATH: &str = "$.input";
pub const NAME: &str = "conversation detail";

/// The annotations an earlier answer's text goes back with.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Citations {
    None,
    /// Claude's own, which every other API's codec answers for.
    Claude,
    /// All of them, and the text's log probabilities too.
    Every,
}

impl Citations {
    fn keeps(self, annotation: &Value) -> bool {
        match self {
            Self::None => false,
            Self::Claude => {
                annotation["type"] == "provider_citation" && annotation["dialect"] == MESSAGES
            }
            Self::Every => true,
        }
    }
}

/// What a target's API has a place for. Anything it doesn't name is left out.
#[derive(Clone, Copy)]
pub(crate) struct Places {
    /// The API whose own items go back as they came.
    pub(crate) dialect: &'static str,
    pub(crate) tool_callers: bool,
    pub(crate) refusals: bool,
    pub(crate) pdf_detail: bool,
    pub(crate) custom_tool_calls: bool,
    /// Whether a past call can name the namespace its tool is in.
    pub(crate) tool_namespaces: bool,
    pub(crate) searches: fn(&Value) -> bool,
    pub(crate) citations: Citations,
    /// For an API with a place for a message's reasoning, and for a provider's state on its text.
    pub(crate) reasoning_text: bool,
    pub(crate) text_state: bool,
    /// For an API that takes only text in a tool's result.
    pub(crate) text_tool_results: bool,
    /// For an API that takes no past tool call unless the request declares tools.
    pub(crate) tool_history_needs_tools: bool,
}

impl Places {
    /// An API with a place for none of it.
    pub(crate) const fn none(dialect: &'static str) -> Self {
        Self {
            dialect,
            tool_callers: false,
            refusals: false,
            pdf_detail: false,
            custom_tool_calls: false,
            tool_namespaces: false,
            searches: |_| false,
            citations: Citations::None,
            reasoning_text: false,
            text_state: false,
            text_tool_results: false,
            tool_history_needs_tools: false,
        }
    }

    /// The APIs that take a null setting, so one is sent as the caller wrote it.
    fn takes_null(&self) -> bool {
        matches!(self.dialect, RESPONSES | "xai.responses" | MESSAGES)
    }
}

/// Whether a past search holds Claude's own call and result, which an answer from it keeps beside
/// the search it became.
pub(crate) fn is_claude_search(item: &Value) -> bool {
    let own = &item["extensions"][MESSAGES];
    let (call, result) = (&own["call"], &own["result"]);
    call["type"] == "server_tool_use"
        && call["name"] == "web_search"
        && item["id"].is_string()
        && call["id"] == item["id"]
        && result["type"] == "web_search_tool_result"
        && result["tool_use_id"] == item["id"]
}

/// Each kind of place once, with its position left open: a report travels in a header.
fn open_paths(paths: &[String]) -> Vec<String> {
    let mut open: Vec<String> = Vec::new();
    for path in paths {
        let mut kind = String::with_capacity(path.len());
        for (index, piece) in path.split('[').enumerate() {
            match piece.split_once(']') {
                Some((position, rest))
                    if index > 0
                        && !position.is_empty()
                        && position.bytes().all(|byte| byte.is_ascii_digit()) =>
                {
                    kind.push_str("[*]");
                    kind.push_str(rest);
                }
                _ => {
                    if index > 0 {
                        kind.push('[');
                    }
                    kind.push_str(piece);
                }
            }
        }
        if !open.contains(&kind) {
            open.push(kind);
        }
    }
    open
}

pub fn is_tool_item(item: &Value) -> bool {
    matches!(
        item["type"].as_str(),
        Some(
            "function_call"
                | "custom_tool_call"
                | "function_call_output"
                | "custom_tool_call_output"
        )
    )
}

fn is_custom(item: &Value) -> bool {
    item["type"]
        .as_str()
        .is_some_and(|kind| kind.starts_with("custom_"))
}

/// The past calls whose tool is in a namespace. The result of one may leave the namespace out.
pub fn namespaced_calls(request: &Value) -> BTreeSet<String> {
    ["instructions", "input"]
        .into_iter()
        .flat_map(|field| request[field].as_array().into_iter().flatten())
        .filter(|item| is_tool_item(item) && !item["namespace"].is_null())
        .filter_map(|item| item["callId"].as_str().map(str::to_owned))
        .collect()
}

fn spoken(item: &Value, content: Value) -> Value {
    let mut message = json!({"type":"message","role":"assistant","content":content});
    if let Some(group) = item.get("assistantMessageId") {
        message["assistantMessageId"] = group.clone();
    }
    message
}

/// A past search as an assistant message: what was searched and the public pages it returned,
/// without the provider's own state. Its cache mark stays at the end of the text.
pub(crate) fn search_message(item: &Value) -> Value {
    let action = &item["action"];
    let mut fields = Vec::new();
    for key in ["type", "query"] {
        if action[key].is_string() {
            fields.push(format!(r#""{key}":{}"#, action[key]));
        }
    }
    if let Some(values) = action["queries"].as_array() {
        let queries: Vec<_> = values.iter().filter_map(Value::as_str).collect();
        fields.push(format!(r#""queries":{}"#, json!(queries)));
    }
    if public_url(&action["url"]).is_some() {
        fields.push(format!(r#""url":{}"#, action["url"]));
    }
    let urls: Vec<_> = action["sources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|source| public_url(&source["url"]))
        .collect();
    fields.push(format!(r#""urls":{}"#, json!(urls)));
    let status = item["status"].as_str().unwrap_or("completed");
    let mut message = spoken(
        item,
        json!(format!("Web search ({status}): {{{}}}", fields.join(","))),
    );
    // The text stands where both of Claude's blocks did, so it takes the later one's mark.
    if let Some(mark) = history_marker(item) {
        message["extensions"][MESSAGES]["cache_control"] = mark.clone();
    }
    message
}

/// A past tool call or its result as text, for a target that can't be sent one. Its cache mark
/// stays at the end of the text.
fn tool_text(item: &Value) -> Value {
    let mut message = tool_message(item);
    if let Some(mark) =
        crate::canonical::anthropic_cache_control(item).or_else(|| history_marker(item).cloned())
    {
        message["extensions"][MESSAGES]["cache_control"] = mark;
        if message["role"] == "user" && message["content"].is_string() {
            message["content"] = json!([{"type":"input_text","text":message["content"]}]);
        }
    }
    message
}

fn tool_message(item: &Value) -> Value {
    let id = item["callId"].as_str().unwrap_or_default();
    if matches!(
        item["type"].as_str(),
        Some("function_call" | "custom_tool_call")
    ) {
        let input = item[if is_custom(item) {
            "input"
        } else {
            "arguments"
        }]
        .as_str()
        .unwrap_or_default();
        let namespace = item["namespace"]
            .as_str()
            .map_or_else(String::new, |namespace| format!("{namespace}."));
        let name = item["name"].as_str().unwrap_or_default();
        return spoken(
            item,
            json!(format!("Tool call {id} ({namespace}{name}): {input}")),
        );
    }
    let failed = if item["isError"] == true {
        " (failed)"
    } else {
        ""
    };
    let label = format!("Tool result {id}{failed}: ");
    let content = match &item["output"] {
        Value::Array(parts) => std::iter::once(json!({"type":"input_text","text":label}))
            .chain(parts.iter().cloned())
            .collect(),
        output => json!(format!("{label}{}", output.as_str().unwrap_or_default())),
    };
    json!({"type":"message","role":"user","content":content})
}

/// The conversation with each past search and tool call that `as_text` names as ordinary text, and
/// where those were.
pub fn conversation_as_text(request: &mut Value, as_text: impl Fn(&Value) -> bool) -> Vec<String> {
    let mut paths = Vec::new();
    for field in ["instructions", "input"] {
        for (index, item) in request
            .get_mut(field)
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
            .enumerate()
        {
            let search = item["type"] == "web_search_call";
            if (search || is_tool_item(item)) && as_text(item) {
                paths.push(format!("$.{field}[{index}]"));
                *item = if search {
                    search_message(item)
                } else {
                    tool_text(item)
                };
            }
        }
    }
    open_paths(&paths)
}

/// Leaves a text with only the annotations `keeps` names, and the public pages the others cited
/// after it.
pub(crate) fn cite_pages(part: &mut Value, keeps: impl Fn(&Value) -> bool) {
    let text = part["text"].as_str().unwrap_or_default();
    let mut pages: Vec<String> = Vec::new();
    for entry in part["annotations"].as_array().into_iter().flatten() {
        if !keeps(entry)
            && entry["type"] == "url_citation"
            && let Some(url) = public_url(&entry["url"])
            && !text.contains(url)
            && !pages.iter().any(|page| page == url)
        {
            pages.push(url.to_owned());
        }
    }
    let text = std::iter::once(text.to_owned())
        .chain(pages)
        .collect::<Vec<_>>()
        .join("\n");
    part["text"] = json!(text);
    if let Some(entries) = part["annotations"].as_array_mut() {
        entries.retain(keeps);
    }
}

/// An earlier answer's part as this target is sent it: `None` where it is left out.
fn assistant_part(part: &Value, places: &Places, searched: bool) -> Option<Value> {
    match part["type"].as_str() {
        Some("reasoning_text") => return places.reasoning_text.then(|| part.clone()),
        Some("refusal") => {
            return Some(if places.refusals {
                part.clone()
            } else {
                json!({"type":"output_text","text":part["refusal"],"annotations":[]})
            });
        }
        Some("output_text") => {}
        _ => return Some(part.clone()),
    }
    let mut kept = part.clone();
    let fields = kept.as_object_mut().expect("text part");
    if !places.text_state {
        fields.remove("providerState");
    }
    if places.citations == Citations::Every {
        return Some(kept);
    }
    let probabilities = fields.remove("logprobs").is_some();
    let cited = kept["annotations"]
        .as_array()
        .is_some_and(|entries| entries.iter().any(|entry| !places.citations.keeps(entry)));
    if !cited && !probabilities {
        return Some(kept);
    }
    let keeps = |entry: &Value| places.citations.keeps(entry);
    if searched {
        // The search that goes back beside it names the pages.
        if let Some(entries) = kept["annotations"].as_array_mut() {
            entries.retain(keeps);
        }
    } else {
        cite_pages(&mut kept, keeps);
    }
    Some(kept)
}

/// Low and high pick the resolution a PDF's pages are read at. Auto leaves it to the provider.
pub(crate) fn asks_pdf_detail(part: &Value) -> bool {
    // A URL or file ID can name a PDF without declaring its type.
    let media = part["source"]["mediaType"].as_str().unwrap_or("");
    let media = media.split(';').next().unwrap_or("").trim();
    part["type"] == "input_file"
        && matches!(part["detail"].as_str(), Some("low" | "high"))
        && (media.is_empty()
            || media.eq_ignore_ascii_case("application/pdf")
            || media.eq_ignore_ascii_case("application/octet-stream"))
}

fn input_part(part: &Value, places: &Places, tool_result: bool) -> Value {
    if tool_result && places.text_tool_results && part["type"] != "input_text" {
        let kind = part["type"].as_str().unwrap_or_default();
        let kind = kind.strip_prefix("input_").unwrap_or(kind);
        return json!({"type":"input_text","text":format!(
            "[The tool also returned {kind} content that this model can't be sent in a tool result.]"
        )});
    }
    let mut part = part.clone();
    if !places.pdf_detail && asks_pdf_detail(&part) {
        part.as_object_mut().expect("file part").remove("detail");
    }
    part
}

/// Rewrites the parts of `list`, naming each one that changed.
fn rewrite_parts(
    list: &mut Value,
    path: &str,
    omitted: &mut Vec<String>,
    detail: bool,
    carried: impl Fn(&Value) -> Option<Value>,
) {
    let Some(parts) = list.as_array_mut() else {
        return;
    };
    let mut index = 0;
    parts.retain_mut(|part| {
        let place = if detail && part["type"] == "input_file" {
            ".detail"
        } else {
            ""
        };
        let next = carried(part);
        let changed = next.as_ref() != Some(&*part);
        if changed {
            omitted.push(format!("{path}[{index}]{place}"));
        }
        index += 1;
        match next {
            Some(next) => {
                *part = next;
                true
            }
            None => false,
        }
    });
}

struct Turn<'a> {
    places: &'a Places,
    /// The assistant turns whose search goes back beside their text.
    searched: BTreeSet<String>,
    /// The calls whose namespace this target has no field for.
    namespaced: &'a BTreeSet<String>,
}

impl Turn<'_> {
    /// Rewrites an item for the target. `false` leaves it out.
    fn carry(&self, item: &mut Value, path: &str, omitted: &mut Vec<String>) -> bool {
        let places = self.places;
        match item["type"].as_str() {
            Some("opaque") if item["dialect"] != places.dialect => {
                omitted.push(path.to_owned());
                false
            }
            Some("web_search_call") if !(places.searches)(item) => {
                omitted.push(path.to_owned());
                *item = search_message(item);
                true
            }
            Some("message") if item["role"] == "assistant" => {
                let searched = item["assistantMessageId"]
                    .as_str()
                    .is_some_and(|group| self.searched.contains(group));
                let before = omitted.len();
                rewrite_parts(
                    &mut item["content"],
                    &format!("{path}.content"),
                    omitted,
                    false,
                    |part| assistant_part(part, places, searched),
                );
                // A turn that held only what was left out isn't sent as an empty one.
                omitted.len() == before || item["content"].as_array().is_none_or(|c| !c.is_empty())
            }
            Some("message") => {
                rewrite_parts(
                    &mut item["content"],
                    &format!("{path}.content"),
                    omitted,
                    true,
                    |part| Some(input_part(part, places, false)),
                );
                true
            }
            _ if is_tool_item(item) => {
                let namespaced = item["callId"]
                    .as_str()
                    .is_some_and(|id| self.namespaced.contains(id));
                if is_custom(item) && !places.custom_tool_calls || namespaced {
                    omitted.push(path.to_owned());
                    *item = tool_text(item);
                    return true;
                }
                if !places.tool_callers && names_caller(item) {
                    omitted.push(format!("{path}.caller"));
                    item.as_object_mut().expect("tool item").remove("caller");
                }
                if item.get("output").is_some() {
                    rewrite_parts(
                        &mut item["output"],
                        &format!("{path}.output"),
                        omitted,
                        !places.text_tool_results,
                        |part| Some(input_part(part, places, true)),
                    );
                }
                true
            }
            _ => true,
        }
    }
}

/// Takes out of the conversation what the target has no place for, and names where it was.
fn carry(request: &mut Value, places: &Places) -> Vec<String> {
    let mut omitted = Vec::new();
    let untooled =
        places.tool_history_needs_tools && request["tools"].as_array().is_none_or(Vec::is_empty);
    let namespaced = if places.tool_namespaces {
        BTreeSet::new()
    } else {
        namespaced_calls(request)
    };
    for field in ["instructions", "input"] {
        let Some(items) = request.get_mut(field).and_then(Value::as_array_mut) else {
            continue;
        };
        let turn = Turn {
            places,
            searched: items
                .iter()
                .filter(|item| item["type"] == "web_search_call" && (places.searches)(item))
                .filter_map(|item| item["assistantMessageId"].as_str().map(str::to_owned))
                .collect(),
            namespaced: &namespaced,
        };
        let mut index = 0;
        items.retain_mut(|item| {
            let path = format!("$.{field}[{index}]");
            index += 1;
            if untooled && is_tool_item(item) {
                omitted.push(path);
                *item = tool_text(item);
                return true;
            }
            turn.carry(item, &path, &mut omitted)
        });
    }
    open_paths(&omitted)
}

/// The request with the conversation this target can be sent. Strict gets the request back as it
/// is: the codec then refuses each detail where it finds it.
pub(crate) fn carried<'a>(request: &'a Value, places: &Places) -> Cow<'a, Value> {
    let request = if places.takes_null() {
        Cow::Borrowed(request)
    } else {
        without_null_settings(request)
    };
    if request["fidelity"] != "best_effort" {
        return request;
    }
    let mut sent = request.clone().into_owned();
    if carry(&mut sent, places).is_empty() {
        request
    } else {
        Cow::Owned(sent)
    }
}

/// A codec's analysis of the conversation its target is sent, with what was left out of it.
pub(crate) fn analyzed(
    request: &Value,
    places: &Places,
    policy: FidelityPolicy,
    profile: impl FnOnce() -> Result<Value, RouterError>,
    analyze: impl FnOnce(&Value) -> Result<FidelityReport, RouterError>,
) -> Result<FidelityReport, RouterError> {
    let mut request = without_null_settings(request).into_owned();
    if policy != FidelityPolicy::BestEffort {
        return analyze(&request);
    }
    let related = carry(&mut request, places);
    let report = analyze(&request)?;
    if related.is_empty() {
        return Ok(report);
    }
    let profile = profile()?;
    let mut issue = unsupported(PATH, NAME, None);
    issue.related_paths = Some(related);
    if let Some(rule) = rule(&profile, FEATURE) {
        issue.code = rule["code"].as_str().map(str::to_owned);
        issue.reason = rule["reason"].as_str().map(str::to_owned);
    }
    with_loss(report, &profile, policy, FEATURE, issue)
}

/// The profile's reviewed rule for a feature.
pub(crate) fn rule<'a>(profile: &'a Value, feature: &str) -> Option<&'a Value> {
    let rules = profile["degradations"].as_array()?;
    rules.iter().find(|rule| {
        let all = rule["when"]["all"].as_array();
        all.is_some_and(|features| features.iter().any(|entry| entry == feature))
    })
}

/// An analysis of the request a target is sent, with what was left out of it before that.
pub(crate) fn with_loss(
    report: FidelityReport,
    profile: &Value,
    policy: FidelityPolicy,
    feature: &str,
    mut issue: FidelityIssue,
) -> Result<FidelityReport, RouterError> {
    issue.provider_profile_id = profile["id"].as_str().map(str::to_owned);
    let loss = apply_provider_degradations(
        profile,
        &BTreeSet::from([feature.to_owned()]),
        vec![issue],
        policy,
    )?;
    Ok(merge_fidelity_reports(&[loss, report]))
}

/// The reviewed rule for the profile of an API that keeps its own.
pub(crate) fn degradation(family: &str, target: &str) -> Value {
    json!({
        "code": format!("provider.degradation.{family}.conversation_detail_omitted"),
        "when": {"all": [FEATURE]}, "path": PATH, "namesRelatedPaths": true, "feature": NAME,
        "action": "omit", "semantic": "operational", "source": FEATURE,
        "target": "provider_default",
        "reason": format!("{target} has no field for this part of the conversation, so it is left out. Any text in it is sent as ordinary text, except reasoning."),
    })
}
