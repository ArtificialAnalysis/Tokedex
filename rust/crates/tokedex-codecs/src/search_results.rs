//! Search evidence shared by provider decoders and client projections.
use crate::canonical::unsupported;
use serde_json::{Value, json};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::create_canonical_id;

fn rows(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

pub(crate) fn public_url(value: &Value) -> Option<&str> {
    let text = value.as_str()?;
    let parsed = url::Url::parse(text).ok()?;
    (matches!(parsed.scheme(), "http" | "https")
        && parsed.has_host()
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && !text.contains(char::is_whitespace))
    .then_some(text)
}

fn invalid() -> RouterError {
    unsupported("$.content", "invalid search evidence")
}

fn sources<'a>(urls: impl Iterator<Item = &'a str>) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    urls.filter(|u| seen.insert(*u))
        .map(|url| json!({"type":"url","url":url}))
        .collect()
}

fn citation(entry: &Value, start: usize, end: usize) -> Result<Value, RouterError> {
    let url = public_url(&entry["url"]).ok_or_else(invalid)?;
    Ok(
        json!({"type":"url_citation","title":entry["title"].as_str().unwrap_or(url),"url":url,"startIndex":start,"endIndex":end}),
    )
}

fn hosted_action(meta: &Value) -> Result<Value, RouterError> {
    let args: Value = serde_json::from_str(meta["arguments"].as_str().ok_or_else(invalid)?)
        .map_err(|_| invalid())?;
    let action = if meta["name"] == "web_search" {
        let q = args["query"]
            .as_str()
            .filter(|q| !q.trim().is_empty())
            .ok_or_else(invalid)?;
        json!({"type":"search","query":q})
    } else {
        json!({"type":"open_page","url":public_url(&args["url"]).ok_or_else(invalid)?})
    };
    Ok(action)
}

pub(crate) fn chat(
    message: &Value,
    tool: &str,
    output: &mut Vec<Value>,
) -> Result<(), RouterError> {
    let mut actions = Vec::<(&str, Value)>::new();
    let mut citations = Vec::new();
    let mut urls = Vec::new();
    let text = message["content"].as_str().unwrap_or_default();
    if tool == "deepseek_web_search" {
        for call in rows(&message["server_tool_calls"]).flat_map(|s| rows(&s["calls"])) {
            if call["type"] != tool
                || call["status"] != "completed"
                || call["action"]["type"] != "search"
            {
                continue;
            }
            let Some(id) = call["id"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            let queries = &call["action"]["queries"];
            if queries
                .as_array()
                .is_none_or(|a| a.is_empty() || !a.iter().all(Value::is_string))
            {
                continue;
            }
            let links = sources(rows(&call["sources"]).filter_map(|s| public_url(&s["url"])));
            actions.push((
                id,
                json!({"type":"search","queries":queries,"query":queries[0],"sources":links}),
            ));
        }
    }
    for row in rows(&message["annotations"]) {
        let meta = &row["tool_use"];
        if tool == "orchestrated"
            && row["type"] == "tool_use"
            && meta["status"] == "completed"
            && let Some(id) = meta["call_id"].as_str().filter(|s| !s.is_empty())
            && matches!(meta["name"].as_str(), Some("web_search" | "web_fetch"))
        {
            let action = hosted_action(meta)?;
            actions.push((id, action));
        }
        if row["type"] != "url_citation" {
            continue;
        }
        let entry = if tool == "web_search" {
            row
        } else {
            &row["url_citation"]
        };
        let Some(url) = public_url(&entry["url"]) else {
            continue;
        };
        let (start, end) = if tool == "web_search" {
            urls.push(url);
            let Some(pos) = text.find(url) else { continue };
            let start = text[..pos].encode_utf16().count();
            (start, start + url.encode_utf16().count())
        } else {
            let (Some(start), Some(end)) =
                (entry["start_index"].as_u64(), entry["end_index"].as_u64())
            else {
                continue;
            };
            (start as usize, end as usize)
        };
        if start < end && end <= text.encode_utf16().count() {
            let c = citation(entry, start, end)?;
            if !citations.contains(&c) {
                citations.push(c);
            }
        }
    }
    if !urls.is_empty() {
        actions.push((
            "aggregate",
            json!({"type":"search","sources":sources(urls.into_iter())}),
        ))
    }
    for item in output.iter_mut().filter(|i| i["type"] == "message") {
        for part in item["content"]
            .as_array_mut()
            .into_iter()
            .flatten()
            .filter(|p| p["type"] == "output_text")
        {
            part["annotations"] = json!(citations);
        }
    }
    let mut seen = std::collections::HashSet::new();
    output.splice(0..0,actions.into_iter().filter(|(id,_)|seen.insert(*id)).map(|(_,action)|json!({"type":"web_search_call","action":action,"id":create_canonical_id("item"),"status":"completed"})));
    Ok(())
}

pub(crate) fn pending_search_event(event: &Value) -> bool {
    let item = &event["item"];
    (event["type"] == "response.hosted_tool.progress" && event["family"] == "web_search_call")
        || (event["type"] == "response.output_item.added"
            && item["type"] == "opaque"
            && item["dialect"] == "openai.responses"
            && item["nativeType"] == "web_search_call"
            && item["data"]["status"] == "in_progress")
}

fn search_input(action: &Value) -> Result<Value, RouterError> {
    if !action.is_object() {
        return Err(invalid());
    }
    match action
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("search")
    {
        "open_page" | "find_in_page" => {
            let mut input = json!({"type":action["type"], "url":public_url(&action["url"]).ok_or_else(invalid)?});
            if action["type"] == "find_in_page" {
                input["pattern"] = json!(action["pattern"].as_str().ok_or_else(invalid)?);
            }
            Ok(input)
        }
        "search" => {
            let valid = |q: &Value| q.as_str().is_some_and(|s| !s.trim().is_empty());
            let mut input = json!({});
            if let Some(query) = action.get("query") {
                if !valid(query) {
                    return Err(invalid());
                }
                input["query"] = query.clone();
            }
            if let Some(queries) = action.get("queries") {
                if !queries.as_array().is_some_and(|qs| qs.iter().all(valid)) {
                    return Err(invalid());
                }
                input["queries"] = queries.clone();
            }
            Ok(input)
        }
        _ => Err(invalid()),
    }
}

pub(crate) fn messages(
    blocks: &[Value],
    protect: Option<&crate::canonical::SearchHandle>,
) -> Result<Vec<Value>, RouterError> {
    paired_messages(blocks, false, false, protect)
}

/// An answer's searches, each holding Claude's own call and result for the next turn.
pub(crate) fn kept_messages(blocks: &[Value]) -> Result<Vec<Value>, RouterError> {
    paired_messages(blocks, false, true, None)
}

pub(crate) fn message_history(blocks: &[Value]) -> Result<Vec<Value>, RouterError> {
    paired_messages(blocks, true, true, None)
}

fn paired_messages(
    blocks: &[Value],
    history: bool,
    keep: bool,
    protect: Option<&crate::canonical::SearchHandle>,
) -> Result<Vec<Value>, RouterError> {
    let signed = history
        && blocks.iter().any(|block| {
            block["type"] == "redacted_thinking"
                || block["type"] == "thinking"
                    && block["signature"].as_str().is_some_and(|s| !s.is_empty())
        });
    let mut calls = std::collections::HashMap::new();
    let mut seen = std::collections::HashSet::new();
    let mut result = vec![];
    for (index, block) in blocks.iter().enumerate() {
        match block["type"].as_str() {
            Some("server_tool_use") if block["name"] == "web_search" => {
                let id = block["id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(invalid)?;
                if !seen.insert(id) {
                    return Err(invalid());
                }
                calls.insert(id, (index, block));
            }
            Some("web_search_tool_result") => {
                let id = block["tool_use_id"].as_str().ok_or_else(invalid)?;
                let (call_index, call) = calls.remove(id).ok_or_else(invalid)?;
                // Collapsing a non-adjacent pair would move the signed call.
                if signed && call_index + 1 != index {
                    return Err(unsupported(
                        "$.messages.content",
                        "signed web search history requires adjacent calls and results",
                    ));
                }
                let input = &call["input"];
                let mut action = search_input(input)?;
                if !history
                    && (input.get("type").is_some_and(|t| t != "search")
                        || (action.get("query").is_none()
                            && !action["queries"]
                                .as_array()
                                .is_some_and(|qs| !qs.is_empty())))
                {
                    return Err(invalid());
                }
                if action.get("type").is_none() {
                    action["type"] = json!("search");
                }
                let status = if let Some(items) = block["content"].as_array() {
                    let mut links = vec![];
                    for row in items {
                        if row["type"] != "web_search_result" {
                            return Err(invalid());
                        }
                        links.push(json!({"type":"url","url":public_url(&row["url"]).ok_or_else(invalid)?}));
                    }
                    action["sources"] = json!(links);
                    "completed"
                } else if block["content"]["type"] == "web_search_tool_result_error" {
                    "failed"
                } else {
                    return Err(invalid());
                };
                let mut item =
                    json!({"type":"web_search_call","status":status,"id":id,"action":action});
                if let Some(handle) = protect {
                    item["id"] = json!(handle(&item, call, block)?);
                } else if keep {
                    item["extensions"] = json!({"anthropic.messages":{"call":call,"result":block}});
                }
                result.push(item);
            }
            Some("web_search_call") => return Err(invalid()),
            _ => result.push(block.clone()),
        }
    }
    if !calls.is_empty() {
        return Err(invalid());
    }
    Ok(result)
}

pub(crate) fn message_annotation(row: &Value, text: &Value) -> Result<Value, RouterError> {
    citation(
        row,
        0,
        text.as_str().ok_or_else(invalid)?.encode_utf16().count(),
    )
}

pub(crate) fn location(a: &Value) -> Result<Value, RouterError> {
    Ok(
        json!({"type":"web_search_result_location","url":public_url(&a["url"]).ok_or_else(invalid)?,"title":a["title"],"encrypted_index":"","cited_text":""}),
    )
}

pub(crate) fn blocks(item: &Value) -> Result<[Value; 2], RouterError> {
    let action = &item["action"];
    let input = search_input(action)?;
    let content = match item["status"].as_str() {
        Some("failed") => json!({"type":"web_search_tool_result_error","error_code":"unavailable"}),
        Some("completed") => {
            let mut rows_out = vec![];
            for row in rows(&action["sources"]) {
                let url = public_url(&row["url"]).ok_or_else(invalid)?;
                rows_out.push(json!({"type":"web_search_result","title":row["title"].as_str().unwrap_or(url),"url":url,"encrypted_content":"","page_age":null}));
            }
            json!(rows_out)
        }
        _ => return Err(invalid()),
    };
    Ok([
        json!({"type":"server_tool_use","name":"web_search","id":item["id"],"input":input,"caller":{"type":"direct"}}),
        json!({"type":"web_search_tool_result","tool_use_id":item["id"],"content":content,"caller":{"type":"direct"}}),
    ])
}

/// Convert canonical source offsets to Chat's single assistant string.
pub(crate) fn chat_projection(
    output: &mut Vec<Value>,
) -> Result<(Vec<Value>, String), RouterError> {
    if !output.iter().any(|item| item["type"] == "web_search_call") {
        return Ok((vec![], String::new()));
    }
    let mut completed = false;
    for item in output
        .iter()
        .filter(|item| item["type"] == "web_search_call")
    {
        match item["status"].as_str() {
            Some("completed") => completed = true,
            Some("failed") => (),
            _ => return Err(invalid()),
        }
    }
    let mut urls = Vec::<String>::new();
    let mut cited = std::collections::HashSet::new();
    let mut annotations = vec![];
    let mut text = String::new();
    for item in output.iter_mut() {
        if item["type"] == "web_search_call" && item["status"] == "completed" {
            let action = &item["action"];
            for row in std::iter::once(action).chain(rows(&action["sources"])) {
                if let Some(url) = public_url(&row["url"]) {
                    urls.push(url.to_owned())
                }
            }
        }
        if item["type"] != "message" {
            continue;
        }
        for part in item["content"].as_array_mut().into_iter().flatten() {
            if part["type"] != "output_text" {
                continue;
            }
            let part_text = part["text"].as_str().unwrap_or_default();
            for a in rows(&part["annotations"]) {
                if !completed || a["type"] != "url_citation" {
                    return Err(invalid());
                }
                let url = public_url(&a["url"]).ok_or_else(invalid)?;
                let offset = text.encode_utf16().count() as u64;
                let start = a["startIndex"].as_u64().ok_or_else(invalid)?;
                let end = a["endIndex"].as_u64().ok_or_else(invalid)?;
                if start >= end || end > part_text.encode_utf16().count() as u64 {
                    urls.push(url.to_owned());
                    continue;
                }
                cited.insert(url.to_owned());
                annotations.push(json!({"type":"url_citation","url_citation":{"url":url,"title":a["title"],"start_index":offset+start,"end_index":offset+end}}));
            }
            text.push_str(part_text);
            part["annotations"] = json!([]);
        }
    }
    output.retain(|i| i["type"] != "web_search_call");
    let mut appendix = String::new();
    for url in urls {
        if !cited.insert(url.clone()) {
            continue;
        }
        let start = if let Some(i) = text.find(&url) {
            text[..i].encode_utf16().count()
        } else {
            if appendix.is_empty() {
                if !text.is_empty() {
                    appendix.push_str("\n\n")
                }
                appendix.push_str("Sources:\n")
            } else {
                appendix.push('\n')
            }
            let offset = text.encode_utf16().count() + appendix.encode_utf16().count();
            appendix.push_str(&url);
            offset
        };
        annotations.push(json!({"type":"url_citation","url_citation":{"url":url,"title":url,"start_index":start,"end_index":start+url.encode_utf16().count()}}));
    }
    Ok((annotations, appendix))
}

/// Server calls can span several frames. Keep them out of the client's
/// function-call lane until the provider supplies its own completion evidence.
#[derive(Default)]
pub(crate) struct Stream {
    pub completed_search: bool,
    pub answer: Option<usize>,
    pub citations: std::collections::BTreeMap<String, Vec<Value>>,
    pub chat: Value,
    pub pending: std::collections::BTreeMap<String, (Value, String)>,
    round: std::collections::BTreeMap<u64, Value>,
    resumed: Vec<Value>,
    seen: std::collections::HashSet<String>,
    pub slots: Vec<usize>,
    pub usage: Value,
    awaiting: bool,
    has_client_calls: bool,
}

impl Stream {
    pub fn observe(
        &mut self,
        delta: &Value,
        orchestrated: bool,
        reason: &Value,
    ) -> Result<Vec<Value>, RouterError> {
        if self.awaiting {
            if delta["role"] != "assistant" {
                return Err(invalid());
            }
            self.resumed = std::mem::take(&mut self.round)
                .into_values()
                .filter(|call| {
                    self.seen
                        .insert(call["call_id"].as_str().unwrap().to_owned())
                })
                .collect();
            self.awaiting = false;
            self.has_client_calls = false;
            self.chat["annotations"] = json!([]);
        }
        for key in ["annotations", "server_tool_calls"] {
            if let Some(entries) = delta[key].as_array() {
                if self.chat[key].is_null() {
                    self.chat[key] = json!([])
                }
                self.chat[key]
                    .as_array_mut()
                    .unwrap()
                    .extend(entries.iter().cloned());
            }
        }
        let mut client = Vec::new();
        for call in rows(&delta["tool_calls"]) {
            if !orchestrated {
                client.push(call.clone());
                continue;
            }
            let index = call["index"].as_u64().ok_or_else(invalid)?;
            let name = &call["function"]["name"];
            if matches!(name.as_str(), Some("web_search" | "web_fetch"))
                && !self.round.contains_key(&index)
            {
                let id = call["id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(invalid)?;
                self.round
                    .insert(index, json!({"name":name,"call_id":id,"arguments":""}));
            }
            if let Some(pending) = self.round.get_mut(&index) {
                if name
                    .as_str()
                    .is_some_and(|n| !n.is_empty() && pending["name"] != n)
                    || call["id"]
                        .as_str()
                        .is_some_and(|v| !v.is_empty() && pending["call_id"] != v)
                {
                    return Err(invalid());
                }
                pending["arguments"] = json!(
                    pending["arguments"].as_str().unwrap().to_owned()
                        + call["function"]["arguments"].as_str().unwrap_or("")
                );
            } else {
                client.push(call.clone())
            }
        }
        self.has_client_calls |= !client.is_empty();
        if !reason.is_null() && !self.round.is_empty() {
            if reason == "tool_calls" && !self.has_client_calls {
                self.awaiting = true
            } else {
                self.round.clear()
            }
        }
        Ok(client)
    }

    pub fn awaiting(&self) -> bool {
        self.awaiting
    }

    pub fn opening(&self) -> Result<Vec<Value>, RouterError> {
        self.resumed.iter().map(|call| Ok(json!({"type":"web_search_call","id":create_canonical_id("item"),"action":hosted_action(call)?,"status":"in_progress"}))).collect()
    }

    pub fn total_usage(&self, current: &Value) -> Result<Value, RouterError> {
        fn add_counts(previous: &Value, combined: &mut Value) -> Result<(), RouterError> {
            for (key, count) in previous.as_object().into_iter().flatten() {
                if let Some(n) = count.as_u64() {
                    combined[key] = json!(
                        n.checked_add(combined[key].as_u64().unwrap_or(0))
                            .ok_or_else(invalid)?
                    );
                } else if matches!(key.as_str(), "inputTokensDetails" | "outputTokensDetails") {
                    add_counts(count, &mut combined[key])?;
                }
            }
            Ok(())
        }
        let mut combined = current.clone();
        add_counts(&self.usage, &mut combined)?;
        // Rounds without a reasoning breakdown contribute only to the total.
        // The answer count must remain recoverable from the combined totals.
        if let Some(reasoning) = combined["outputTokensDetails"]["reasoningTokens"].as_u64() {
            combined["outputTokensDetails"]["answerTokens"] = json!(
                combined["outputTokens"]
                    .as_u64()
                    .and_then(|n| n.checked_sub(reasoning))
                    .ok_or_else(invalid)?
            );
        }
        Ok(combined)
    }

    pub fn finish_chat(&mut self, tool: &str, text: &Value) -> Result<Vec<Value>, RouterError> {
        self.chat["content"] = text.clone();
        let mut visible = self.chat.clone();
        if let Some(rows) = visible["annotations"].as_array_mut() {
            rows.retain(|row| {
                !row["tool_use"]["call_id"]
                    .as_str()
                    .is_some_and(|id| self.seen.contains(id))
            });
        }
        let mut result = vec![
            json!({"type":"message","content":[{"type":"output_text","text":text,"annotations":[]}]}),
        ];
        chat(&visible, tool, &mut result)?;
        let links = &mut result.last_mut().unwrap()["content"][0]["annotations"];
        let mut calls = self.opening()?;
        for (call, item) in self.resumed.iter().zip(&mut calls) {
            let mut matches = rows(&self.chat["annotations"])
                .filter(|row| {
                    row["type"] == "tool_use" && row["tool_use"]["call_id"] == call["call_id"]
                })
                .map(|row| &row["tool_use"])
                .peekable();
            let confirmed = if matches.peek().is_some() {
                matches.all(|meta| {
                    meta["status"] == "completed"
                        && meta["name"] == call["name"]
                        && hosted_action(meta).is_ok_and(|a| a == item["action"])
                })
            } else {
                // A single unlabelled citation cannot identify concurrent searches.
                self.resumed.len() == 1
                    && rows(links)
                        .any(|a| call["name"] == "web_search" || item["action"]["url"] == a["url"])
            };
            item["status"] = json!(if confirmed { "completed" } else { "failed" });
        }
        if !calls.is_empty() && calls.iter().all(|call| call["status"] == "failed") {
            *links = json!([]);
        }
        calls.extend(result);
        Ok(calls)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_calls_require_paired_evidence_and_never_replay_opaque_data() {
        let call =
            json!({"type":"server_tool_use","id":"s","name":"web_search","input":{"query":"news"}});
        let result = json!({"type":"web_search_tool_result","tool_use_id":"s","content":[
            {"type":"web_search_result","url":"https://example.org/news","encrypted_content":"opaque"}]});
        assert!(messages(std::slice::from_ref(&call), None).is_err());
        assert!(messages(std::slice::from_ref(&result), None).is_err());
        let mut items = messages(&[call, result], None).unwrap();
        assert_eq!(items[0]["status"], "completed");
        crate::public_wire::web_search::visible_history(&mut items[0]).unwrap();
        assert_eq!(items[0]["role"], "assistant");
        assert!(
            items[0]["content"]
                .as_str()
                .unwrap()
                .contains("https://example.org/news")
        );
        assert!(!items[0].to_string().contains("opaque"));
    }

    #[test]
    fn search_stream_internal_functions_need_independent_completion() {
        let mut state = Stream::default();
        let start = json!({"tool_calls":[{"index":0,"id":"s","function":{"name":"web_search","arguments":"{\"query\":"}}]});
        let end = json!({"tool_calls":[{"index":0,"function":{"arguments":"\"news\"}"}}]});
        assert!(
            state
                .observe(&start, true, &Value::Null)
                .unwrap()
                .is_empty()
        );
        assert!(
            state
                .observe(&end, true, &json!("tool_calls"))
                .unwrap()
                .is_empty()
        );
        assert!(state.awaiting());
        state
            .observe(&json!({"role":"assistant"}), true, &Value::Null)
            .unwrap();
        let items = state.finish_chat("orchestrated", &json!("text")).unwrap();
        assert_eq!(items[0]["status"], "failed");
        assert_eq!(items[0]["action"]["query"], "news");
    }

    #[test]
    fn search_citations_keep_utf16_offsets_and_exclude_private_state() {
        let annotation = json!({"type":"url_citation","url_citation":{"title":"news","url":"https://example.org/news","start_index":3,"end_index":7}});
        let mut state = Stream::default();
        let evidence = json!({"annotations":[annotation],"server_tool_calls":[{"calls":[
            {"id":"s","type":"deepseek_web_search","action":{"type":"search","queries":["news"]},"status":"completed","sources":[{"url":"file:///secret"},{"url":"https://example.org/news"}]}
        ]}]});
        state.observe(&evidence, false, &Value::Null).unwrap();
        state.observe(&evidence, false, &json!("stop")).unwrap();
        let mut items = state
            .finish_chat("deepseek_web_search", &json!("🍉 news"))
            .unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["action"]["sources"].as_array().unwrap().len(), 1);
        assert_eq!(
            chat_projection(&mut items).unwrap(),
            (vec![annotation], String::new())
        );
    }

    #[test]
    fn search_history_accepts_public_actions_without_weakening_provider_checks() {
        let url = "https://example.org/article";
        for mut action in [
            json!({"type":"search"}),
            json!({"type":"search","queries":["a","b"]}),
            json!({"type":"search","query":"a","queries":["a","b"]}),
            json!({"type":"open_page","url":url}),
            json!({"type":"find_in_page","url":url,"pattern":"news"}),
        ] {
            action["sources"] = json!([{"type":"url","url":url}]);
            let pair = blocks(&json!({"id":"s","status":"completed","action":action})).unwrap();
            if action.get("queries").is_some() {
                assert_eq!(messages(&pair, None).unwrap()[0]["action"], action);
            } else {
                assert!(messages(&pair, None).is_err());
            }
            let request = crate::public_wire::decode_messages_request(
                &json!({"model":"fixture","max_tokens":10,"messages":[
                {"role":"assistant","content":pair},{"role":"user","content":"More"}]}),
            )
            .unwrap();
            assert_eq!(json!(request)["input"][0]["action"], action);
        }
    }

    #[test]
    fn search_page_input_requires_a_public_url() {
        for url in [
            "file:///private",
            "https://user@example.org/",
            "https://example.org/a b",
        ] {
            assert!(
                blocks(
                    &json!({"id":"s","status":"completed","action":{"type":"open_page","url":url}})
                )
                .is_err()
            );
        }
    }

    #[test]
    fn search_projection_rejects_pending() {
        let mut items = vec![
            json!({"type":"web_search_call","status":"in_progress","action":{"type":"search"}}),
        ];
        assert!(chat_projection(&mut items).is_err());
    }

    #[test]
    fn search_projection_rejects_ungrounded_citations() {
        let mut items = vec![json!({"type":"web_search_call","action":{"type":"search"}})];
        items[0]["status"] = json!("failed");
        items.push(json!({"type":"message","content":[{"type":"output_text","text":"news","annotations":[{"type":"url_citation","url":"https://example.org/","title":"source","startIndex":0,"endIndex":4}]}]}));
        assert!(chat_projection(&mut items).is_err());
    }
}
