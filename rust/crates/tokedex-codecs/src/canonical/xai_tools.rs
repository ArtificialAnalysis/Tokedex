//! xAI receives all caller tools as functions. Its native custom calls already ran.
use serde_json::{Value, json};
use std::{borrow::Cow, collections::BTreeSet};

/// Separate document reads and their results before marking model reasoning.
pub(super) fn caller_output(items: &[Value]) -> (Vec<&Value>, Option<Value>) {
    let mut hidden = BTreeSet::new();
    let mut records = Vec::new();
    for call in items.iter().filter(|it| it["type"] == "custom_tool_call") {
        let mut record = json!({"id":call["id"],"callId":call["call_id"],"name":call["name"],"input":call["input"]});
        if let Some(status) = call.get("status") {
            record["status"] = status.clone();
        }
        if let Some(suffix) = call["id"].as_str().and_then(|s| s.strip_prefix("ctc_")) {
            let key = format!("tco_{suffix}");
            if let Some(item) = items
                .iter()
                .find(|it| it["type"] == "reasoning" && it["id"] == key)
            {
                record["output"] = json!(
                    item["content"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|part| part["text"].as_str())
                        .collect::<String>()
                );
                hidden.insert(key);
            }
        }
        records.push(record);
    }
    let output = items
        .iter()
        .filter(|it| {
            it["type"] != "custom_tool_call"
                && !(it["type"] == "reasoning"
                    && it["id"].as_str().is_some_and(|key| hidden.contains(key)))
        })
        .collect();
    let extensions =
        (!records.is_empty()).then(|| json!({"xai.responses":{"serverSideToolCalls":records}}));
    (output, extensions)
}

#[derive(Default)]
pub(super) struct DocumentToolStream {
    ids: BTreeSet<String>,
    indices: BTreeSet<u64>,
}

impl DocumentToolStream {
    /// Compact every event into its position in the caller-visible output.
    pub(super) fn accept<'a>(&mut self, raw: &'a Value) -> Option<Cow<'a, Value>> {
        let id = raw["item"]["id"]
            .as_str()
            .or_else(|| raw["item_id"].as_str());
        let index = raw["output_index"].as_u64();
        let server = raw["item"]["type"] == "custom_tool_call"
            || matches!(
                raw["type"].as_str(),
                Some(
                    "response.custom_tool_call_input.delta"
                        | "response.custom_tool_call_input.done"
                )
            );
        if server || id.is_some_and(|s| self.ids.contains(s)) {
            if let Some(id) = id {
                self.ids.insert(id.to_owned());
                if server && let Some(suffix) = id.strip_prefix("ctc_") {
                    self.ids.insert(format!("tco_{suffix}"));
                }
            }
            self.indices.extend(index);
            return None;
        }
        if let Some(index) = index {
            let removed = self.indices.range(..index).count() as u64;
            if removed > 0 {
                let mut shifted = raw.clone();
                shifted["output_index"] = json!(index - removed);
                return Some(Cow::Owned(shifted));
            }
        }
        Some(Cow::Borrowed(raw))
    }
}
