//! Stop sequences the engine cuts the answer at itself, never sending them.
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, VecDeque};
use tokedex_core::schema_failure::is_schema_failure;

/// A reasoning model's native stop also matches inside its reasoning on many Chat
/// and Messages hosts, which then end the reply before any answer; some hosts
/// ignore it.
const REASONING_CONTRACTS: [&str; 4] = [
    "behavior.openai.chat-completions.reasoning.v1",
    "behavior.chat.reasoning-output-observation.v1",
    "behavior.anthropic.messages.reasoning.v1",
    "behavior.anthropic.messages.adaptive-reasoning.v1",
];

/// Whether the member's compiled `operation` has its stop sequences emulated:
/// Responses has no `stop`, a route that refuses stop sequences has none
/// either, and a reasoning member on Chat Completions or Messages may apply a
/// native stop to its reasoning too, unless reviewed live evidence shows its
/// host ends only the answer there.
pub(crate) fn emulates(operation: &Value) -> bool {
    let dialect = operation["providerDialectId"].as_str().unwrap_or("");
    if dialect == "openai.responses" || operation["stopSequencesRefused"] == true {
        return true;
    }
    if operation["stopSequencesAnswerOnly"] == true {
        return false;
    }
    matches!(dialect, "openai.chat-completions" | "anthropic.messages")
        && operation["effectiveBehaviorBindings"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|binding| {
                binding["behaviorContractId"]
                    .as_str()
                    .is_some_and(|id| REASONING_CONTRACTS.contains(&id))
            })
}

/// Whether the target member's selected operation has its stop sequences emulated.
pub(crate) fn emulates_member(deployment: &Value, slice: &Value) -> bool {
    deployment["operations"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|operation| operation["operationId"] == slice["operationId"])
        .is_some_and(emulates)
}

/// The request's stop sequences, empty ones left out.
pub(crate) fn stop_sequences(request: &Value) -> Vec<String> {
    match &request["stop"] {
        Value::String(sequence) => vec![sequence.clone()],
        Value::Array(sequences) => sequences
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
        _ => Vec::new(),
    }
    .into_iter()
    .filter(|sequence| !sequence.is_empty())
    .collect()
}

struct StopMatch {
    start: usize,
    sequence: String,
}

fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

// The match that ends first wins; of two ending together, the longer is removed.
fn earliest_match(text: &str, from: usize, stops: &[String]) -> Option<StopMatch> {
    let mut best: Option<StopMatch> = None;
    for sequence in stops {
        let Some(offset) = text
            .get(from..)
            .and_then(|rest| rest.find(sequence.as_str()))
        else {
            continue;
        };
        let start = from + offset;
        let end = start + sequence.len();
        if best.as_ref().is_none_or(|best| {
            let best_end = best.start + best.sequence.len();
            end < best_end || (end == best_end && start < best.start)
        }) {
            best = Some(StopMatch {
                start,
                sequence: sequence.clone(),
            });
        }
    }
    best
}

/// The tokens whose text lies wholly within the first `length` UTF-16 units.
fn logprobs_within(logprobs: &[Value], length: usize) -> Vec<Value> {
    let mut used = 0;
    logprobs
        .iter()
        .take_while(|entry| {
            used += units(entry["token"].as_str().unwrap_or(""));
            used <= length
        })
        .cloned()
        .collect()
}

/// Chat's own `logprobs` object, which a Chat decoder keeps verbatim beside
/// the tokens on a text part or delta and a Chat caller reads first.
fn chat_logprobs(node: &Value) -> Option<&Value> {
    node.pointer("/extensions/openai.chat/logprobs")
        .filter(|logprobs| logprobs.is_object())
}

/// Chat logprobs keeping only the tokens within the first `length` UTF-16 units.
fn chat_logprobs_within(logprobs: &Value, length: usize) -> Value {
    let mut kept = logprobs.clone();
    if let Some(content) = logprobs["content"].as_array() {
        kept["content"] = json!(logprobs_within(content, length));
    }
    kept
}

/// Several deltas' Chat logprobs as one delta's, their tokens in order.
fn joined_chat_logprobs(all: Vec<Value>) -> Option<Value> {
    if all.len() <= 1 {
        return all.into_iter().next();
    }
    let content: Vec<Value> = all
        .iter()
        .flat_map(|each| each["content"].as_array().into_iter().flatten().cloned())
        .collect();
    let mut joined = all[0].clone();
    joined["content"] = json!(content);
    Some(joined)
}

/// Replaces the node's Chat logprobs, or leaves them out when there are none.
fn set_chat_logprobs(node: &mut Value, logprobs: Option<Value>) {
    let Some(fields) = node.as_object_mut() else {
        return;
    };
    let mut extensions = match fields.remove("extensions") {
        Some(Value::Object(extensions)) => extensions,
        _ => serde_json::Map::new(),
    };
    let mut chat = match extensions.remove("openai.chat") {
        Some(Value::Object(chat)) => chat,
        _ => serde_json::Map::new(),
    };
    chat.remove("logprobs");
    if let Some(logprobs) = logprobs {
        chat.insert("logprobs".into(), logprobs);
    }
    if !chat.is_empty() {
        extensions.insert("openai.chat".into(), Value::Object(chat));
    }
    if !extensions.is_empty() {
        fields.insert("extensions".into(), Value::Object(extensions));
    }
}

fn cut_text_part(part: &Value, start: usize, logprobs: Option<Vec<Value>>) -> Value {
    let text = &part["text"].as_str().unwrap_or("")[..start];
    let length = units(text);
    let logprobs = logprobs.or_else(|| {
        part["logprobs"]
            .as_array()
            .map(|logprobs| logprobs_within(logprobs, length))
    });
    let mut cut = part.clone();
    let fields = cut.as_object_mut().expect("output text part");
    fields.remove("logprobs");
    fields.insert("text".into(), json!(text));
    let annotations: Vec<Value> = part["annotations"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|annotation| {
            annotation
                .get("endIndex")
                .or_else(|| annotation.get("index"))
                .and_then(Value::as_f64)
                .is_none_or(|end| end <= length as f64)
        })
        .cloned()
        .collect();
    fields.insert("annotations".into(), json!(annotations));
    if let Some(logprobs) = logprobs.filter(|logprobs| !logprobs.is_empty()) {
        fields.insert("logprobs".into(), json!(logprobs));
    }
    set_chat_logprobs(
        &mut cut,
        chat_logprobs(part).map(|logprobs| chat_logprobs_within(logprobs, length)),
    );
    cut
}

fn stopped_output(response: &Value, output: Vec<Value>, sequence: &str) -> Value {
    let mut stopped = response.clone();
    let fields = stopped.as_object_mut().expect("canonical response");
    fields.remove("incompleteDetails");
    fields.insert("status".into(), json!("completed"));
    fields.insert("output".into(), json!(output));
    fields.insert(
        "termination".into(),
        json!({"reason":"stop","stopSequence":sequence}),
    );
    stopped
}

fn completed_item(item: &Value, content: Value) -> Value {
    let mut item = item.clone();
    item["content"] = content;
    if item.get("status").is_some() {
        item["status"] = json!("completed");
    }
    item
}

/// The response cut at its first stop sequence; later items never happened.
pub(crate) fn stopped_response(response: &Value, stops: &[String]) -> Option<Value> {
    if !matches!(
        response["status"].as_str(),
        Some("completed" | "incomplete")
    ) {
        return None;
    }
    let output = response["output"].as_array()?;
    // A Chat caller reads every assistant text part as one answer, so a match may span parts.
    let mut segments: Vec<(usize, Option<usize>, usize)> = Vec::new();
    let mut joined = String::new();
    for (index, item) in output.iter().enumerate() {
        if item["type"] != "message" || item["role"] != "assistant" {
            continue;
        }
        if let Some(content) = item["content"].as_str() {
            segments.push((index, None, joined.len()));
            joined.push_str(content);
            continue;
        }
        for (position, part) in item["content"].as_array().into_iter().flatten().enumerate() {
            if part["type"] == "output_text" {
                segments.push((index, Some(position), joined.len()));
                joined.push_str(part["text"].as_str().unwrap_or(""));
            }
        }
    }
    let found = earliest_match(&joined, 0, stops)?;
    let (index, position, start) = *segments
        .iter()
        .rev()
        .find(|(_, _, start)| *start <= found.start)?;
    let item = &output[index];
    let offset = found.start - start;
    let content = match position {
        None => json!(&item["content"].as_str().unwrap_or("")[..offset]),
        Some(position) => {
            let parts = item["content"].as_array().map(Vec::as_slice).unwrap_or(&[]);
            let mut content = parts[..position].to_vec();
            content.push(cut_text_part(&parts[position], offset, None));
            json!(content)
        }
    };
    let mut kept = output[..index].to_vec();
    kept.push(completed_item(item, content));
    if is_schema_failure(&response["termination"]) {
        if output.iter().any(|item| {
            matches!(
                item["type"].as_str(),
                Some("function_call" | "custom_tool_call")
            )
        }) {
            return None;
        }
        let mut failed = response.clone();
        failed["output"] = json!(kept);
        return Some(failed);
    }
    Some(stopped_output(response, kept, &found.sequence))
}

/// Where the text that could still begin a stop sequence starts; all before it can be sent.
fn held_from(text: &str, from: usize, stops: &[String]) -> usize {
    text.char_indices()
        .map(|(index, _)| index)
        .filter(|index| *index >= from)
        .find(|index| {
            let rest = &text[*index..];
            stops
                .iter()
                .any(|sequence| sequence.len() > rest.len() && sequence.starts_with(rest))
        })
        .unwrap_or(text.len())
}

struct Pending {
    start: usize,
    end: usize,
    logprobs: Vec<Value>,
    /// The delta's Chat logprobs, kept verbatim.
    chat: Option<Value>,
}

impl Segment {
    /// The pending deltas wholly within `until`: their tokens and Chat logprobs.
    fn take_pending(&mut self, until: usize) -> (Vec<Value>, Vec<Value>) {
        let mut logprobs = Vec::new();
        let mut chat = Vec::new();
        while self.pending.front().is_some_and(|entry| entry.end <= until) {
            let entry = self.pending.pop_front().expect("pending tokens");
            logprobs.extend(entry.logprobs);
            chat.extend(entry.chat);
        }
        (logprobs, chat)
    }
}

/// One assistant text part, placed in the stream's joined text.
struct Segment {
    key: PartKey,
    response_id: Value,
    item_id: Value,
    start: usize,
    end: usize,
    ended: bool,
    /// Each delta's tokens, released with the last of its text.
    pending: VecDeque<Pending>,
    released: Vec<Value>,
    /// What followed this part's text, sent once all of that text is.
    after: Vec<Value>,
}

impl Segment {
    fn template(&self, sequence: &Value) -> Value {
        json!({"sequenceNumber":sequence,"responseId":self.response_id,"itemId":self.item_id,"outputIndex":self.key.0,"contentIndex":self.key.1})
    }
}

/// The response a stream completes with once a stop sequence is found.
struct Cut {
    snapshot: Value,
    output: Vec<Value>,
    sequence: String,
    sequence_number: u64,
    response_id: Value,
}

type PartKey = (u64, u64);

fn delta_event(template: &Value, delta: &str, logprobs: Vec<Value>, chat: Vec<Value>) -> Value {
    let mut event = json!({
        "type":"response.output_text.delta",
        "sequenceNumber":template["sequenceNumber"],
        "responseId":template["responseId"],
        "itemId":template["itemId"],
        "outputIndex":template["outputIndex"],
        "contentIndex":template["contentIndex"],
        "delta":delta,
    });
    if !logprobs.is_empty() {
        event["logprobs"] = json!(logprobs);
    }
    set_chat_logprobs(&mut event, joined_chat_logprobs(chat));
    event
}

/// Holds text that could begin a stop sequence, across part boundaries too;
/// what follows a part waits for its last text.
pub(crate) struct StoppedStream {
    stops: Vec<String>,
    snapshot: Option<Value>,
    added: BTreeMap<u64, Value>,
    finished: BTreeMap<u64, Value>,
    parts: HashMap<PartKey, Value>,
    segments: Vec<Segment>,
    text: String,
    sent: usize,
    last: Option<u64>,
    cut: Option<Cut>,
    stopped: Option<Value>,
    whole: bool,
}

impl StoppedStream {
    pub(crate) fn new(stops: Vec<String>) -> Self {
        Self {
            stops,
            snapshot: None,
            added: BTreeMap::new(),
            finished: BTreeMap::new(),
            parts: HashMap::new(),
            segments: Vec::new(),
            text: String::new(),
            sent: 0,
            last: None,
            cut: None,
            stopped: None,
            whole: false,
        }
    }

    // One upstream event can become several, so events are renumbered.
    fn numbered(&mut self, mut event: Value) -> Value {
        let sequence = event["sequenceNumber"].as_u64().unwrap_or(0);
        let number = self.last.map_or(sequence, |last| sequence.max(last + 1));
        self.last = Some(number);
        event["sequenceNumber"] = json!(number);
        event
    }

    /// The joined text up to `up_to`; a finished part's followers come after its text.
    fn release(&mut self, sequence: &Value, up_to: usize) -> Vec<Value> {
        let mut out = Vec::new();
        for index in 0..self.segments.len() {
            let segment = &mut self.segments[index];
            let until = up_to.min(segment.end);
            let (logprobs, chat) = segment.take_pending(until);
            segment.released.extend(logprobs.iter().cloned());
            let delta = if until > self.sent {
                self.text[self.sent.max(segment.start)..until].to_owned()
            } else {
                String::new()
            };
            self.sent = self.sent.max(until);
            let template = segment.template(sequence);
            let finished = up_to >= segment.end && segment.ended;
            let after = if finished {
                std::mem::take(&mut segment.after)
            } else {
                Vec::new()
            };
            if !delta.is_empty() || !logprobs.is_empty() || !chat.is_empty() {
                let event = delta_event(&template, &delta, logprobs, chat);
                out.push(self.numbered(event));
            }
            if !finished {
                break;
            }
            for follower in after {
                out.push(self.numbered(follower));
            }
        }
        out
    }

    /// Sends `event` unless text before it is still held, in which case it waits behind that text.
    fn pass(&mut self, event: Value, mut out: Vec<Value>) -> Vec<Value> {
        let sent = self.sent;
        match self
            .segments
            .iter_mut()
            .rev()
            .find(|segment| segment.ended && segment.end > sent)
        {
            Some(waiting) => waiting.after.push(event),
            None => out.push(self.numbered(event)),
        }
        out
    }

    /// The events a decoded upstream event becomes.
    pub(crate) fn push(&mut self, event: Value) -> Vec<Value> {
        if self.stopped.is_some() {
            return Vec::new();
        }
        let kind = event["type"].as_str().unwrap_or("").to_owned();
        if self.cut.is_some() {
            // The provider bills the rest, so it is drained unsent for usage.
            if !matches!(
                kind.as_str(),
                "response.completed" | "response.incomplete" | "response.failed"
            ) {
                return Vec::new();
            }
            let cut = self.cut.take().expect("stream cut");
            if is_schema_failure(&event["response"]["termination"]) {
                let mut event = event;
                self.stopped = stopped_response(&event["response"], &self.stops);
                if let Some(response) = &self.stopped {
                    event["response"] = response.clone();
                }
                return vec![self.numbered(event)];
            }
            let mut snapshot = cut.snapshot;
            if let Some(usage) = event["response"]
                .get("usage")
                .filter(|usage| !usage.is_null())
            {
                snapshot["usage"] = usage.clone();
            }
            let response = stopped_output(&snapshot, cut.output, &cut.sequence);
            self.stopped = Some(response.clone());
            let completed = json!({"type":"response.completed","sequenceNumber":cut.sequence_number,"responseId":cut.response_id,"response":response});
            return vec![self.numbered(completed)];
        }
        let key = (
            event["outputIndex"].as_u64().unwrap_or(0),
            event["contentIndex"].as_u64().unwrap_or(0),
        );
        match kind.as_str() {
            "response.created" | "response.queued" | "response.in_progress" => {
                self.snapshot = Some(event["response"].clone());
            }
            "response.output_item.added" => {
                self.added.insert(key.0, event["item"].clone());
            }
            "response.output_item.done" => {
                self.finished.insert(key.0, event["item"].clone());
            }
            "response.content_part.added" | "response.content_part.done" => {
                self.parts.insert(key, event["part"].clone());
            }
            "response.output_text.annotation.added" => {
                if let Some(part) = self.parts.get_mut(&key)
                    && part["type"] == "output_text"
                {
                    let index = event["annotationIndex"].as_u64().unwrap_or(0) as usize;
                    let mut annotations =
                        part["annotations"].as_array().cloned().unwrap_or_default();
                    if annotations.len() <= index {
                        annotations.resize(index + 1, Value::Null);
                    }
                    annotations[index] = event["annotation"].clone();
                    part["annotations"] = json!(annotations);
                }
            }
            "response.output_text.delta" | "response.output_text.done" => {
                if let Some(events) = self.text(&event, key) {
                    return events;
                }
            }
            _ => {}
        }
        let sequence = event["sequenceNumber"].clone();
        if matches!(
            kind.as_str(),
            "response.completed" | "response.incomplete" | "response.failed"
        ) {
            // Held text is released before the response ends.
            let mut out = self.release(&sequence, self.text.len());
            // A response whose text arrived only whole is cut whole.
            if kind != "response.failed"
                && self.segments.is_empty()
                && let Some(response) = stopped_response(&event["response"], &self.stops)
            {
                let mut event = event;
                event["type"] = if response["status"] == "incomplete" {
                    json!("response.incomplete")
                } else {
                    json!("response.completed")
                };
                event["response"] = response.clone();
                self.stopped = Some(response);
                self.whole = true;
                out.push(self.numbered(event));
                return out;
            }
            out.push(self.numbered(event));
            return out;
        }
        // Anything but an annotation ends the part streaming; its held text then
        // waits only on a possible match.
        let mut out = Vec::new();
        if kind != "response.output_text.annotation.added"
            && let Some(active) = self.segments.last_mut()
            && !active.ended
        {
            active.ended = true;
            let held = held_from(&self.text, self.sent, &self.stops);
            out = self.release(&sequence, held);
        }
        self.pass(event, out)
    }

    fn text(&mut self, event: &Value, key: PartKey) -> Option<Vec<Value>> {
        let item = self.added.get(&key.0)?;
        if self.snapshot.is_none() || item["type"] != "message" || item["role"] != "assistant" {
            return None;
        }
        let delta = event["type"] == "response.output_text.delta";
        if self
            .segments
            .last()
            .is_none_or(|segment| segment.key != key)
        {
            if let Some(previous) = self.segments.last_mut() {
                previous.ended = true;
            }
            self.segments.push(Segment {
                key,
                response_id: event["responseId"].clone(),
                item_id: event["itemId"].clone(),
                start: self.text.len(),
                end: self.text.len(),
                ended: false,
                pending: VecDeque::new(),
                released: Vec::new(),
                after: Vec::new(),
            });
        }
        let segment = self.segments.last_mut().expect("text segment");
        let seen = &self.text[segment.start..segment.end];
        let arriving = if delta {
            event["delta"].as_str().unwrap_or("")
        } else {
            event["text"]
                .as_str()
                .and_then(|whole| whole.strip_prefix(seen))
                .unwrap_or("")
        };
        let start = self.text.len();
        self.text.push_str(arriving);
        segment.end = self.text.len();
        let tokens = event["logprobs"]
            .as_array()
            .filter(|tokens| !tokens.is_empty());
        let chat = chat_logprobs(event).cloned();
        if delta && (tokens.is_some() || chat.is_some()) {
            segment.pending.push_back(Pending {
                start,
                end: self.text.len(),
                logprobs: tokens.cloned().unwrap_or_default(),
                chat,
            });
        }
        if let Some(found) = earliest_match(&self.text, self.sent, &self.stops) {
            return Some(self.stop(&event["sequenceNumber"], found));
        }
        let sequence = event["sequenceNumber"].clone();
        let held = held_from(&self.text, self.sent, &self.stops);
        let out = self.release(&sequence, held);
        if delta {
            return Some(out);
        }
        if let Some(segment) = self.segments.last_mut() {
            segment.ended = true;
        }
        Some(self.pass(event.clone(), out))
    }

    /// The events that end the matched part and its item there.
    fn stop(&mut self, sequence: &Value, found: StopMatch) -> Vec<Value> {
        // The match begins in this part or one before it whose tail was held.
        let position = self
            .segments
            .iter()
            .rposition(|segment| segment.start <= found.start)
            .expect("matched segment");
        let start = self.segments[position].start;
        let mut released = self.release(sequence, start);
        let mut events = Vec::new();
        let segment = &mut self.segments[position];
        let delta = self.text[self.sent.max(segment.start)..found.start].to_owned();
        let (mut logprobs, mut chat) = segment.take_pending(found.start);
        if let Some(straddling) = segment.pending.front()
            && straddling.start < found.start
        {
            let length = units(&self.text[straddling.start..found.start]);
            logprobs.extend(logprobs_within(&straddling.logprobs, length));
            chat.extend(
                straddling
                    .chat
                    .as_ref()
                    .map(|raw| chat_logprobs_within(raw, length)),
            );
        }
        let all: Vec<Value> = segment.released.iter().chain(&logprobs).cloned().collect();
        let key = segment.key;
        let template = segment.template(sequence);
        let seen = self.text[segment.start..segment.end].to_owned();
        let offset = found.start - segment.start;
        if !delta.is_empty() || !logprobs.is_empty() || !chat.is_empty() {
            events.push(delta_event(&template, &delta, logprobs, chat));
        }
        let mut current = self
            .parts
            .get(&key)
            .filter(|part| part["type"] == "output_text")
            .cloned()
            .unwrap_or_else(|| json!({"type":"output_text","annotations":[]}));
        current["text"] = json!(seen);
        let part = cut_text_part(&current, offset, Some(all.clone()));
        let base = |kind: &str| json!({"type":kind,"sequenceNumber":template["sequenceNumber"],"responseId":template["responseId"],"itemId":template["itemId"],"outputIndex":key.0,"contentIndex":key.1});
        let mut done = base("response.output_text.done");
        done["text"] = part["text"].clone();
        if !all.is_empty() {
            done["logprobs"] = json!(all);
        }
        events.push(done);
        let mut part_done = base("response.content_part.done");
        part_done["part"] = part.clone();
        events.push(part_done);
        let mut content: Vec<Value> = (0..key.1)
            .filter_map(|index| self.parts.get(&(key.0, index)).cloned())
            .collect();
        content.push(part);
        let item = completed_item(&self.added[&key.0], json!(content));
        events.push(json!({"type":"response.output_item.done","sequenceNumber":template["sequenceNumber"],"responseId":template["responseId"],"outputIndex":key.0,"item":item}));
        let mut output: Vec<Value> = (0..key.0)
            .filter_map(|index| {
                self.finished
                    .get(&index)
                    .or_else(|| self.added.get(&index))
                    .cloned()
            })
            .collect();
        output.push(item);
        self.cut = Some(Cut {
            snapshot: self.snapshot.clone().expect("stream snapshot"),
            output,
            sequence: found.sequence,
            sequence_number: template["sequenceNumber"].as_u64().unwrap_or(0),
            response_id: template["responseId"].clone(),
        });
        for event in events {
            let event = self.numbered(event);
            released.push(event);
        }
        released
    }

    /// The final response once the stream ended at a stop sequence.
    pub(crate) fn finish(&self, response: &Value) -> Option<Value> {
        if self.whole {
            return stopped_response(response, &self.stops);
        }
        self.stopped.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn operation(dialect: &str, contracts: &[&str], facts: Value) -> Value {
        let mut operation = json!({
            "providerDialectId": dialect,
            "effectiveBehaviorBindings": contracts.iter().map(|id| json!({"behaviorContractId": id})).collect::<Vec<_>>(),
        });
        for (key, value) in facts.as_object().into_iter().flatten() {
            operation[key] = value.clone();
        }
        operation
    }

    #[test]
    fn the_member_s_own_slice_decides_whether_its_stops_are_emulated() {
        let mut responses = operation("openai.responses", &[], json!({}));
        responses["operationId"] = json!("responses");
        let group = json!({"operations": [{"operationId": "chat"}, {"operationId": "responses"}]});
        let deployment = json!({"operations": [responses]});
        assert!(emulates_member(&deployment, &group["operations"][1]));
        assert!(!emulates_member(&deployment, &group["operations"][0]));
    }

    #[test]
    fn emulates_on_responses_a_refusing_route_and_a_reasoning_member_unless_its_host_ends_only_the_answer()
     {
        assert!(emulates(&operation("openai.responses", &[], json!({}))));
        assert!(emulates(&operation(
            "openai.chat-completions",
            &[],
            json!({"stopSequencesRefused": true})
        )));
        for (dialect, contract) in [
            (
                "openai.chat-completions",
                "behavior.openai.chat-completions.reasoning.v1",
            ),
            (
                "openai.chat-completions",
                "behavior.chat.reasoning-output-observation.v1",
            ),
            (
                "anthropic.messages",
                "behavior.anthropic.messages.reasoning.v1",
            ),
            (
                "anthropic.messages",
                "behavior.anthropic.messages.adaptive-reasoning.v1",
            ),
        ] {
            assert!(
                emulates(&operation(
                    dialect,
                    &["behavior.chat.history.v1", contract],
                    json!({})
                )),
                "{contract}"
            );
            assert!(
                !emulates(&operation(
                    dialect,
                    &[contract],
                    json!({"stopSequencesAnswerOnly": true})
                )),
                "{contract}"
            );
        }
        assert!(!emulates(&operation(
            "openai.chat-completions",
            &["behavior.chat.history.v1"],
            json!({})
        )));
        assert!(!emulates(&operation(
            "google.generate-content",
            &["behavior.anthropic.messages.reasoning.v1"],
            json!({})
        )));
        assert!(emulates(&operation(
            "openai.chat-completions",
            &[],
            json!({"stopSequencesRefused": true, "stopSequencesAnswerOnly": true})
        )));
    }

    const RESPONSE_ID: &str = "response-fixture";

    fn stops(sequences: &[&str]) -> Vec<String> {
        sequences
            .iter()
            .map(|sequence| (*sequence).to_owned())
            .collect()
    }

    fn response(output: Value, status: &str) -> Value {
        json!({"id":RESPONSE_ID,"object":"response","provider":"fixture","model":"fixture-model","createdAt":1,"status":status,"output":output,"usage":{"inputTokens":3,"outputTokens":9,"totalTokens":12},"termination":{"reason":"stop"}})
    }

    fn message(text: &str) -> Value {
        json!({"type":"message","role":"assistant","id":"message-item","assistantMessageId":"assistant","status":"completed","content":[{"type":"output_text","text":text,"annotations":[]}]})
    }

    fn call() -> Value {
        json!({"type":"function_call","id":"call-item","assistantMessageId":"assistant","callId":"call-1","callIdSource":"provider","name":"lookup","arguments":"{\"q\":\"END\"}","status":"completed"})
    }

    /// A Responses-shaped stream of one text item whose text arrives in `deltas`.
    fn text_stream(deltas: &[&str], trailing: &[Value]) -> Vec<Value> {
        let text = deltas.concat();
        let item = message(&text);
        let base = json!({"responseId":RESPONSE_ID,"itemId":"message-item","outputIndex":0,"contentIndex":0});
        let with = |fields: Value| {
            let mut event = base.clone();
            event
                .as_object_mut()
                .unwrap()
                .extend(fields.as_object().unwrap().clone());
            event
        };
        let mut created = response(json!([]), "in_progress");
        created.as_object_mut().unwrap().remove("usage");
        created.as_object_mut().unwrap().remove("termination");
        let n = deltas.len() as u64;
        let mut events = vec![
            json!({"type":"response.created","sequenceNumber":0,"responseId":RESPONSE_ID,"response":created}),
            json!({"type":"response.output_item.added","sequenceNumber":1,"responseId":RESPONSE_ID,"outputIndex":0,"item":{"type":"message","role":"assistant","id":"message-item","assistantMessageId":"assistant","status":"in_progress","content":[]}}),
            with(
                json!({"type":"response.content_part.added","sequenceNumber":2,"part":{"type":"output_text","text":"","annotations":[]}}),
            ),
        ];
        for (index, delta) in deltas.iter().enumerate() {
            events.push(with(json!({"type":"response.output_text.delta","sequenceNumber":3 + index as u64,"delta":delta})));
        }
        events.push(with(
            json!({"type":"response.output_text.done","sequenceNumber":3 + n,"text":text}),
        ));
        events.push(with(json!({"type":"response.content_part.done","sequenceNumber":4 + n,"part":{"type":"output_text","text":text,"annotations":[]}})));
        events.push(json!({"type":"response.output_item.done","sequenceNumber":5 + n,"responseId":RESPONSE_ID,"outputIndex":0,"item":item}));
        for (index, entry) in trailing.iter().enumerate() {
            let index = index as u64;
            events.push(json!({"type":"response.output_item.added","sequenceNumber":6 + n + index * 2,"responseId":RESPONSE_ID,"outputIndex":1 + index,"item":entry}));
            events.push(json!({"type":"response.output_item.done","sequenceNumber":7 + n + index * 2,"responseId":RESPONSE_ID,"outputIndex":1 + index,"item":entry}));
        }
        let mut output = vec![item];
        output.extend(trailing.iter().cloned());
        events.push(json!({"type":"response.completed","sequenceNumber":100,"responseId":RESPONSE_ID,"response":response(json!(output), "completed")}));
        events
    }

    /// A Responses-shaped stream of one text item with a text part per entry.
    fn parts_stream(part_deltas: &[&[&str]], trailing: &[Value]) -> Vec<Value> {
        let texts: Vec<String> = part_deltas.iter().map(|deltas| deltas.concat()).collect();
        let mut item = message("");
        item["content"] = json!(
            texts
                .iter()
                .map(|text| json!({"type":"output_text","text":text,"annotations":[]}))
                .collect::<Vec<_>>()
        );
        let mut created = response(json!([]), "in_progress");
        created.as_object_mut().unwrap().remove("usage");
        created.as_object_mut().unwrap().remove("termination");
        let mut events = vec![
            json!({"type":"response.created","responseId":RESPONSE_ID,"response":created}),
            json!({"type":"response.output_item.added","responseId":RESPONSE_ID,"outputIndex":0,"item":{"type":"message","role":"assistant","id":"message-item","assistantMessageId":"assistant","status":"in_progress","content":[]}}),
        ];
        for (index, deltas) in part_deltas.iter().enumerate() {
            let base = json!({"responseId":RESPONSE_ID,"itemId":"message-item","outputIndex":0,"contentIndex":index});
            let with = |fields: Value| {
                let mut event = base.clone();
                event
                    .as_object_mut()
                    .unwrap()
                    .extend(fields.as_object().unwrap().clone());
                event
            };
            let part = json!({"type":"output_text","text":texts[index],"annotations":[]});
            events.push(with(json!({"type":"response.content_part.added","part":{"type":"output_text","text":"","annotations":[]}})));
            for delta in *deltas {
                events.push(with(
                    json!({"type":"response.output_text.delta","delta":delta}),
                ));
            }
            events.push(with(
                json!({"type":"response.output_text.done","text":texts[index]}),
            ));
            events.push(with(
                json!({"type":"response.content_part.done","part":part}),
            ));
        }
        events.push(json!({"type":"response.output_item.done","responseId":RESPONSE_ID,"outputIndex":0,"item":item}));
        for (index, entry) in trailing.iter().enumerate() {
            for kind in ["response.output_item.added", "response.output_item.done"] {
                events.push(json!({"type":kind,"responseId":RESPONSE_ID,"outputIndex":1 + index,"item":entry}));
            }
        }
        let mut output = vec![item];
        output.extend(trailing.iter().cloned());
        events.push(json!({"type":"response.completed","responseId":RESPONSE_ID,"response":response(json!(output), "completed")}));
        for (number, event) in events.iter_mut().enumerate() {
            event["sequenceNumber"] = json!(number);
        }
        events
    }

    fn run(stream: &mut StoppedStream, events: Vec<Value>) -> Vec<Value> {
        events
            .into_iter()
            .flat_map(|event| stream.push(event))
            .collect()
    }

    fn deltas(events: &[Value]) -> Vec<&str> {
        events
            .iter()
            .filter(|event| event["type"] == "response.output_text.delta")
            .map(|event| event["delta"].as_str().unwrap())
            .collect()
    }

    fn message_text(response: &Value) -> String {
        response["output"][0]["content"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|part| part["text"].as_str())
            .collect()
    }

    fn token(text: &str, logprob: f64) -> Value {
        json!({"token":text,"logprob":logprob,"bytes":text.as_bytes(),"topLogprobs":[]})
    }

    #[test]
    fn cuts_a_buffered_answer_at_the_earliest_match_and_drops_what_follows_it() {
        let full = response(
            json!([message("one two END three STOP"), call()]),
            "completed",
        );
        let cut =
            stopped_response(&full, &stops(&["STOP", "END"])).expect("a stop sequence matched");
        assert_eq!(message_text(&cut), "one two ");
        assert_eq!(
            cut["termination"],
            json!({"reason":"stop","stopSequence":"END"})
        );
        assert_eq!(cut["status"], "completed");
        assert_eq!(cut["output"].as_array().unwrap().len(), 1);
        assert_eq!(cut["usage"], full["usage"]);
    }

    #[test]
    fn leaves_a_buffered_answer_without_a_match_untouched() {
        let full = response(json!([message("nothing to stop"), call()]), "completed");
        assert_eq!(stopped_response(&full, &stops(&["END"])), None);
    }

    #[test]
    fn keeps_only_the_annotations_and_tokens_within_a_cut_part() {
        let mut item = message("one two END three");
        item["content"][0]["annotations"] = json!([
            {"type":"url_citation","startIndex":0,"endIndex":3,"url":"https://example.test/a","title":"a"},
            {"type":"url_citation","startIndex":4,"endIndex":12,"url":"https://example.test/b","title":"b"}
        ]);
        item["content"][0]["logprobs"] =
            json!([token("one", -0.1), token(" two", -0.2), token(" END", -0.3)]);
        let mut full = response(json!([item]), "incomplete");
        full["incompleteDetails"] = json!({"reason":"max_output_tokens"});
        let cut = stopped_response(&full, &stops(&["END"])).expect("a stop sequence matched");
        let part = &cut["output"][0]["content"][0];
        assert_eq!(part["annotations"].as_array().unwrap().len(), 1);
        assert_eq!(
            part["logprobs"],
            json!([token("one", -0.1), token(" two", -0.2)])
        );
        assert_eq!(cut.get("incompleteDetails"), None);
        assert_eq!(cut["status"], "completed");
    }

    #[test]
    fn sends_each_deltas_chat_logprobs_with_its_text_and_none_past_the_stop() {
        let chat = |tokens: &[&str]| json!({"openai.chat":{"logprobs":{"content":tokens.iter().map(|token| json!({"token":token,"logprob":-1.0,"bytes":null,"top_logprobs":[]})).collect::<Vec<_>>(),"refusal":null}}});
        // 'one ' arrives whole; 'EN' could begin the stop and is held; 'D hidden' completes it.
        let mut events = text_stream(&["one ", "EN", "D hidden"], &[]);
        for (index, tokens) in [&["one", " "][..], &["EN"], &["D", " hidden"]]
            .into_iter()
            .enumerate()
        {
            events[3 + index]["extensions"] = chat(tokens);
        }
        let mut stream = StoppedStream::new(stops(&["END"]));
        let sent = run(&mut stream, events);
        assert_eq!(deltas(&sent).concat(), "one ");
        let tokens: Vec<&str> = sent
            .iter()
            .filter(|event| event["type"] == "response.output_text.delta")
            .filter_map(|event| event.pointer("/extensions/openai.chat/logprobs/content"))
            .flat_map(|content| content.as_array().unwrap())
            .map(|entry| entry["token"].as_str().unwrap())
            .collect();
        assert_eq!(tokens, ["one", " "]);
    }

    #[test]
    fn streams_up_to_the_match_ends_the_response_there_and_reports_the_usage_the_provider_bills() {
        let mut stream = StoppedStream::new(stops(&["END"]));
        let events = run(
            &mut stream,
            text_stream(&["Hello wor", "ld. END more", " text"], &[call()]),
        );
        assert_eq!(deltas(&events).concat(), "Hello world. ");
        let last = events.last().unwrap();
        assert_eq!(last["type"], "response.completed");
        let terminal = &last["response"];
        assert_eq!(message_text(terminal), "Hello world. ");
        assert_eq!(
            terminal["termination"],
            json!({"reason":"stop","stopSequence":"END"})
        );
        assert_eq!(terminal["output"].as_array().unwrap().len(), 1);
        assert_eq!(
            terminal["usage"],
            json!({"inputTokens":3,"outputTokens":9,"totalTokens":12})
        );
        assert!(!events.iter().any(
            |event| event["type"] == "response.output_item.added" && event["outputIndex"] != 0
        ));
        let numbers: Vec<u64> = events
            .iter()
            .map(|event| event["sequenceNumber"].as_u64().unwrap())
            .collect();
        assert!(
            numbers.windows(2).all(|pair| pair[0] < pair[1]),
            "{numbers:?}"
        );
        assert_eq!(stream.finish(&json!({})).as_ref(), Some(terminal));
    }

    #[test]
    fn a_turn_that_failed_its_schema_never_becomes_a_finished_answer() {
        let mut failed = response(json!([message("one END two")]), "incomplete");
        failed["termination"] =
            json!({"reason":"length","nativeReason":"schema_enforcement_failed"});
        assert!(
            !stopped_response(&failed, &stops(&["END"]))
                .unwrap()
                .to_string()
                .contains("END")
        );

        let mut packets = text_stream(&["one END two"], &[]);
        let last = packets.last_mut().unwrap();
        last["type"] = json!("response.incomplete");
        last["response"] = failed.clone();
        let mut stream = StoppedStream::new(stops(&["END"]));
        let events = run(&mut stream, packets);
        assert_eq!(deltas(&events).concat(), "one ");
        let terminal = events.last().unwrap();
        assert_eq!(terminal["type"], "response.incomplete");
        assert_eq!(terminal["response"]["termination"], failed["termination"]);
        assert_eq!(
            stream.finish(&failed).unwrap()["termination"],
            failed["termination"]
        );
    }

    #[test]
    fn finds_a_sequence_split_across_deltas_without_sending_its_first_half() {
        let mut stream = StoppedStream::new(stops(&["STOP"]));
        let events = run(&mut stream, text_stream(&["abc ST", "O", "P def"], &[]));
        assert_eq!(deltas(&events), ["abc "]);
        let terminal = &events.last().unwrap()["response"];
        assert_eq!(message_text(terminal), "abc ");
        assert_eq!(terminal["termination"]["stopSequence"], "STOP");
    }

    #[test]
    fn cuts_a_buffered_answer_at_a_match_that_spans_two_text_parts() {
        let mut item = message("");
        item["content"] = json!([
            {"type":"output_text","text":"Hello ST","annotations":[]},
            {"type":"output_text","text":"OP suffix","annotations":[]}
        ]);
        let full = response(json!([item, call()]), "completed");
        let cut = stopped_response(&full, &stops(&["STOP"])).expect("a stop sequence matched");
        assert_eq!(message_text(&cut), "Hello ");
        assert_eq!(
            cut["termination"],
            json!({"reason":"stop","stopSequence":"STOP"})
        );
        assert_eq!(cut["output"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn streams_up_to_a_match_that_spans_two_text_parts() {
        let mut stream = StoppedStream::new(stops(&["STOP"]));
        let events = run(
            &mut stream,
            parts_stream(&[&["Hello ST"], &["OP suffix"]], &[call()]),
        );
        assert_eq!(deltas(&events).concat(), "Hello ");
        let terminal = &events.last().unwrap()["response"];
        assert_eq!(message_text(terminal), "Hello ");
        assert_eq!(
            terminal["termination"],
            json!({"reason":"stop","stopSequence":"STOP"})
        );
        assert_eq!(terminal["output"].as_array().unwrap().len(), 1);
        assert!(
            !events
                .iter()
                .any(|event| event["type"] == "response.content_part.added"
                    && event["contentIndex"] != 0)
        );
        assert_eq!(stream.finish(&json!({})).as_ref(), Some(terminal));
    }

    #[test]
    fn sends_the_next_parts_events_once_a_held_part_end_begins_no_match() {
        let mut stream = StoppedStream::new(stops(&["STOP"]));
        let source = parts_stream(&[&["Hello ST"], &["ART here"]], &[call()]);
        let upstream = source.last().unwrap()["response"].clone();
        let events = run(&mut stream, source);
        assert_eq!(deltas(&events).concat(), "Hello START here");
        let order: Vec<String> = events
            .iter()
            .map(|event| match event["delta"].as_str() {
                Some(delta) => format!("delta:{delta}"),
                None => event["type"].as_str().unwrap().to_owned(),
            })
            .collect();
        let from = order.iter().position(|entry| entry == "delta:ST").unwrap();
        let to = order
            .iter()
            .position(|entry| entry == "delta:ART here")
            .unwrap();
        assert_eq!(
            order[from..=to],
            [
                "delta:ST",
                "response.output_text.done",
                "response.content_part.done",
                "response.content_part.added",
                "delta:ART here"
            ]
        );
        assert_eq!(&events.last().unwrap()["response"], &upstream);
        assert_eq!(stream.finish(&upstream), None);
    }

    #[test]
    fn releases_held_text_when_the_part_ends_without_a_match() {
        let mut stream = StoppedStream::new(stops(&["STOP"]));
        let source = text_stream(&["no st", "op here", " ST"], &[call()]);
        let upstream = source.last().unwrap()["response"].clone();
        let events = run(&mut stream, source);
        assert_eq!(deltas(&events).concat(), "no stop here ST");
        let terminal = &events.last().unwrap()["response"];
        assert_eq!(terminal, &upstream);
        assert_eq!(terminal["termination"], json!({"reason":"stop"}));
        assert_eq!(stream.finish(&upstream), None);
    }

    #[test]
    fn cuts_a_streamed_answer_whose_text_arrives_only_whole() {
        let mut stream = StoppedStream::new(stops(&["END"]));
        let completed = response(
            json!([message("Hello world. END more"), call()]),
            "completed",
        );
        let source = text_stream(&[], &[]);
        let mut events = vec![source[0].clone()];
        events.push(json!({"type":"response.completed","sequenceNumber":1,"responseId":RESPONSE_ID,"response":completed}));
        let events = run(&mut stream, events);
        let terminal = &events.last().unwrap()["response"];
        assert_eq!(message_text(terminal), "Hello world. ");
        assert_eq!(terminal["output"].as_array().unwrap().len(), 1);
        assert_eq!(stream.finish(&completed).as_ref(), Some(terminal));
    }
}
