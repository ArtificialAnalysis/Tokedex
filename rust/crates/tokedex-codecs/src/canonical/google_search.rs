//! Responses search on an admitted GenerateContent member.
use super::{NativePolicy, create_canonical_id, unsupported};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{FidelityDecision, FidelityDegradationAction, FidelityPolicy};

pub(super) fn translated(policy: &NativePolicy, decision: &FidelityDecision) -> bool {
    policy.dialect == "google.generate-content"
        && policy.request_contract_id.as_deref() == Some("google.generate-content.request.v2")
        && search_admitted(decision)
}

pub(super) fn search_admitted(decision: &FidelityDecision) -> bool {
    decision.policy == FidelityPolicy::BestEffort
        && decision.degradations.iter().any(|loss| {
            loss.action == FidelityDegradationAction::Approximate
                && loss.path == "$.tools"
                && matches!(
                    loss.code.as_str(),
                    "provider.degradation.responses.cached_search_as_live_search"
                        | "provider.degradation.hosted_web_search_translated"
                        | "provider.degradation.hosted_web_search_unverified"
                )
        })
}

fn source(chunk: &Value) -> Option<(&str, &str)> {
    let web = &chunk["web"];
    let uri = web["uri"].as_str()?;
    let (scheme, _) = uri.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let url = url::Url::parse(uri).ok()?;
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let title = web["title"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(uri);
    Some((uri, title))
}

fn invalid() -> RouterError {
    unsupported(
        "$.candidates.content.parts",
        "invalid or unmatched Google Search invocation",
    )
}

struct Answer {
    output: usize,
    part: usize,
    bytes: std::ops::Range<usize>,
}

/// A native search pair becomes one item. Grounding is candidate-wide and
/// often arrives after the text, so retain part coordinates through finish.
#[derive(Default)]
pub(super) struct Searches {
    calls: BTreeMap<String, (usize, bool)>,
    last: Option<usize>,
    has_result: bool,
    next_part: usize,
    answers: Vec<Answer>,
}

impl Searches {
    pub(super) fn accept(
        &mut self,
        part: &Value,
        output: usize,
    ) -> Result<Option<Value>, RouterError> {
        self.next_part += 1;
        let call = part.get("toolCall").is_some();
        let kind = if call { "toolCall" } else { "toolResponse" };
        let body = &part[kind];
        let field = if call { "args" } else { "response" };
        if body["toolType"] != "GOOGLE_SEARCH_WEB"
            || body
                .as_object()
                .ok_or_else(invalid)?
                .keys()
                .any(|key| !matches!(key.as_str(), "toolType" | "id") && key != field)
            || part
                .as_object()
                .ok_or_else(invalid)?
                .keys()
                .any(|key| key != kind && key != "thoughtSignature")
            || part
                .get("thoughtSignature")
                .is_some_and(|s| s.as_str().is_none_or(str::is_empty))
        {
            return Err(invalid());
        }
        let id = body["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(invalid)?;
        if !call {
            let (_, completed) = self.calls.get_mut(id).ok_or_else(invalid)?;
            // Vertex can omit the inline response entirely.
            if *completed
                || body
                    .get("response")
                    .is_some_and(|value| !value.is_object() || value.get("error").is_some())
            {
                return Err(invalid());
            }
            *completed = true;
            self.has_result = true;
            return Ok(None);
        }
        let queries = body["args"]["queries"].as_array().ok_or_else(invalid)?;
        if queries.is_empty()
            || queries.iter().any(|q| q.as_str().is_none_or(str::is_empty))
            || self.calls.insert(id.to_owned(), (output, false)).is_some()
        {
            return Err(invalid());
        }
        self.last = Some(output);
        Ok(Some(json!({
            "type":"web_search_call","id":create_canonical_id("item"),"status":"in_progress",
            "action":{"type":"search","query":queries[0],"queries":queries},
            "extensions":{"google.gemini":{"toolType":"GOOGLE_SEARCH_WEB"}}
        })))
    }

    /// An unsigned text delta starting a new frame may continue the previous
    /// native part. Two text parts in the same frame always have distinct indices.
    pub(super) fn part(&mut self, part: &Value, output: usize, start: usize, continuation: bool) {
        if self.has_result
            && part["thought"] != true
            && let Some(text) = part["text"].as_str().filter(|s| !s.is_empty())
        {
            if continuation
                && let Some(previous) = self.answers.last_mut()
                && previous.part + 1 == self.next_part
                && previous.output == output
            {
                previous.bytes.end += text.len();
                return;
            }
            self.answers.push(Answer {
                output,
                part: self.next_part,
                bytes: start..start + text.len(),
            });
        }
        self.next_part += 1;
    }

    pub(super) fn finish(&self, output: &mut [Value], metadata: &Value) -> Result<(), RouterError> {
        for &(index, complete) in self.calls.values() {
            if !complete {
                return Err(invalid());
            }
            output[index]["status"] = json!("completed");
        }
        let Some(last) = self.last else { return Ok(()) };
        let chunks = metadata["groundingChunks"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let sources: Vec<_> = chunks
            .iter()
            .filter_map(source)
            .map(|(url, _)| json!({"type":"url","url":url}))
            .collect();
        if !sources.is_empty() {
            output[last]["action"]["sources"] = Value::Array(sources);
        }
        let mut seen = BTreeSet::new();
        for support in metadata["groundingSupports"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let segment = &support["segment"];
            let answer = match segment.get("partIndex") {
                None => self.answers.first(),
                Some(index) => self
                    .answers
                    .iter()
                    .find(|a| Some(a.part as u64) == index.as_u64()),
            };
            let Some(answer) = answer else { continue };
            let part = &mut output[answer.output]["content"][0];
            let Some(text) = part["text"].as_str() else {
                continue;
            };
            let Some(native) = text.get(answer.bytes.clone()) else {
                continue;
            };
            let (Some(start), Some(end), Some(quote)) = (
                segment.get("startIndex").map_or(Some(0), Value::as_u64),
                segment["endIndex"].as_u64(),
                segment["text"].as_str(),
            ) else {
                continue;
            };
            // Google indexes UTF-8 bytes. Responses uses UTF-16 code units.
            if start >= end || native.get(start as usize..end as usize) != Some(quote) {
                continue;
            }
            let start = text[..answer.bytes.start + start as usize]
                .encode_utf16()
                .count();
            let end = start + quote.encode_utf16().count();
            for index in support["groundingChunkIndices"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_u64)
            {
                if let Some((url, title)) = chunks.get(index as usize).and_then(source)
                    && seen.insert((answer.output, start, end, url))
                {
                    part["annotations"].as_array_mut().expect("text annotations").push(json!({
                        "type":"url_citation","url":url,"title":title,"startIndex":start,"endIndex":end,
                    }));
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_successful_matching_search_pairs_complete() {
        let call = json!({"toolCall":{"id":"one","toolType":"GOOGLE_SEARCH_WEB","args":{"queries":["q"]}}});
        let reply = json!({"toolResponse":{"id":"one","toolType":"GOOGLE_SEARCH_WEB"}});
        let mut searches = Searches::default();
        assert!(searches.accept(&reply, 0).is_err());
        let mut output = [searches.accept(&call, 0).unwrap().unwrap()];
        assert!(searches.finish(&mut output, &Value::Null).is_err());
        let mut failed = reply.clone();
        failed["toolResponse"]["response"] = json!({"error":"failed"});
        assert!(searches.accept(&failed, 1).is_err());
        assert!(searches.accept(&reply, 1).unwrap().is_none());
        assert!(searches.accept(&reply, 1).is_err());
        searches.finish(&mut output, &Value::Null).unwrap();
        assert_eq!(output[0]["status"], "completed");
        assert!(output[0]["action"].get("sources").is_none());
    }
}
