//! Owned public tool handles over a reviewed signed native continuation contract.
use crate::catalogue::single_wire_operation;
use crate::continuation::{
    MAX_RESPONSE_CONTINUATION_RECORD_BYTES, StoredResponse, validate_stored_response_size,
};
use crate::engine::CompiledEngine;
use crate::error::{EngineError, config};
use crate::preparation::Prepared;
use crate::routing::Target;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use tokedex_codecs::canonical::{
    items_without_cache_breakpoints, items_without_message_names, unsupported,
};
use tokedex_core::continuation::{ContinuationLeaseLookup, ContinuationLookupKey};
use tokedex_core::ir::{
    CanonicalResponse, CanonicalStreamEvent, ToolArgumentDefaults, declared_tool_argument_defaults,
    without_echoed_argument_defaults,
};

pub(super) const POLICY: &str = "public-tool-custody.v1";
const PREFIX: &str = "tokedex_public_tool_";
pub(super) const MAX_STREAM_BYTES: usize = 12_000_000;

fn refuse(message: &str) -> EngineError {
    unsupported("$.input", message).into()
}
fn rows(value: &Value) -> Vec<Value> {
    value
        .as_array()
        .cloned()
        .unwrap_or_else(|| vec![json!({"type":"message","role":"user","content":value})])
}
fn generated(id: &str) -> bool {
    if id.starts_with("msg_input_") || id.starts_with("item_input_") {
        return true;
    }
    id.rsplit_once('_').is_some_and(|(prefix, tail)| {
        matches!(prefix, "resp" | "msg" | "rs" | "call" | "item")
            && tail.len() == 32
            && tail.bytes().all(|c| c.is_ascii_hexdigit())
    })
}
fn parse_handle(id: &str) -> Result<Option<String>, EngineError> {
    let Some(suffix) = id.strip_prefix(PREFIX) else {
        return Ok(None);
    };
    let (record, ordinal) = suffix
        .rsplit_once('_')
        .ok_or_else(|| refuse("public tool custody handle is malformed"))?;
    if uuid::Uuid::parse_str(record).is_err()
        || ordinal
            .parse::<u64>()
            .ok()
            .is_none_or(|v| v.to_string() != ordinal || v > 9_007_199_254_740_991)
    {
        return Err(refuse("public tool custody handle is malformed"));
    }
    Ok(Some(record.to_owned()))
}
pub(super) fn has_handles(request: &Value) -> bool {
    rows(&request["input"]).iter().any(|item| {
        item["callId"]
            .as_str()
            .is_some_and(|id| id.starts_with(PREFIX))
    })
}
pub(super) fn requires(request: &Value) -> bool {
    request["tools"]
        .as_array()
        .is_some_and(|tools| !tools.is_empty())
        || request["input"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|item| {
                item["callId"]
                    .as_str()
                    .is_some_and(|id| id.starts_with(PREFIX))
            })
}
pub(super) fn supports(group: &Value) -> bool {
    // Custody retains one replay contract, so a Group on several wires has none.
    let Ok(operation) = single_wire_operation(group) else {
        return false;
    };
    matches!(
        group["clientDialectId"].as_str(),
        Some("openai.chat-completions" | "anthropic.messages")
    ) && operation["replayContractId"] == "google.generate-content.replay.v1"
        && operation["responseContractId"] == "google.generate-content.response.v1"
        && group["continuationPolicyId"] == "canonical-history"
        && [
            "behavior.google.generate-content.function-roundtrip.v1",
            "behavior.google.generate-content.opaque-signed-tool-continuation.v1",
        ]
        .iter()
        .all(|id| {
            operation["effectiveBehaviorBindings"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|binding| binding["behaviorContractId"] == *id)
        })
}
fn is_call(item: &Value) -> bool {
    matches!(
        item["type"].as_str(),
        Some("function_call" | "custom_tool_call")
    )
}

fn is_result(item: &Value) -> bool {
    matches!(
        item["type"].as_str(),
        Some("function_call_output" | "custom_tool_call_output")
    )
}

// A custom input is a literal string. Only function arguments are JSON.
fn payload(item: &Value) -> &Value {
    if item["type"] == "custom_tool_call" {
        &item["input"]
    } else {
        &item["arguments"]
    }
}

fn normalize(input: &[Value], calls: &[Value]) -> Vec<Value> {
    let mut groups = BTreeMap::new();
    let mut result = Vec::new();
    for raw in input {
        let mut item = raw.clone();
        if item["id"].as_str().is_some_and(generated) {
            item.as_object_mut().unwrap().remove("id");
        }
        item.as_object_mut().unwrap().remove("idSource");
        if item["type"] == "function_call" {
            let recorded = calls
                .iter()
                .find(|call| call["publicCallId"] == item["callId"]);
            let arguments = item["arguments"].as_str().unwrap_or("");
            let defaults: Option<ToolArgumentDefaults> = recorded
                .and_then(|call| serde_json::from_value(call["argumentDefaults"].clone()).ok());
            let arguments = recorded.map_or_else(
                || arguments.to_owned(),
                |call| {
                    without_echoed_argument_defaults(
                        arguments,
                        call["arguments"].as_str().unwrap_or(""),
                        defaults.as_ref(),
                    )
                },
            );
            item["arguments"] = json!(
                serde_json::from_str::<Value>(&arguments)
                    .map(|v| v.to_string())
                    .unwrap_or(arguments)
            );
        }
        if item["type"] == "message" && item["content"].is_string() {
            item["content"] = if item["role"] == "assistant" {
                json!([{"type":"output_text","text":item["content"],"annotations":[]}])
            } else {
                json!([{"type":"input_text","text":item["content"]}])
            };
        }
        if is_result(&item) && item["output"].is_string() {
            item["output"] = json!([{"type":"input_text","text":item["output"]}]);
        }
        if let Some(id) = item["assistantMessageId"]
            .as_str()
            .filter(|id| generated(id))
        {
            let next = groups.len();
            let index = groups.entry(id.to_owned()).or_insert(next);
            item["assistantMessageId"] = json!(index.to_string());
        }
        result.push(item);
    }
    let mut index = 0;
    while index < result.len() {
        let mut end = index + 1;
        if !result[index]["assistantMessageId"].is_null() {
            while end < result.len()
                && result[index]["assistantMessageId"] == result[end]["assistantMessageId"]
            {
                end += 1;
            }
        }
        result[index..end].sort_by_key(Value::to_string);
        index = end;
    }
    result
}

/// Chat has one text per message, so text a call interrupted comes back from the caller joined and
/// before the calls. The recorded turn has to read the same way.
fn as_chat_turn(turn: Vec<Value>, assistant: &str) -> Vec<Value> {
    let (messages, calls): (Vec<_>, Vec<_>) =
        turn.into_iter().partition(|item| item["type"] == "message");
    let mut chat = Vec::with_capacity(calls.len() + 1);
    if !messages.is_empty() {
        let text: String = messages
            .iter()
            .filter_map(|message| message["content"].as_array())
            .flatten()
            .filter_map(|part| part["text"].as_str())
            .collect();
        chat.push(json!({"type":"message","role":"assistant","assistantMessageId":assistant,"content":[{"type":"output_text","text":text,"annotations":[]}]}));
    }
    chat.extend(calls);
    chat
}

/// The caller's history without what it can change between turns and Gemini is never sent: a
/// caching client moves its marks, and one that names its participants adds a name to the turn it
/// was answered with. Custody records and compares neither.
fn comparable(items: &[Value]) -> Vec<Value> {
    items_without_message_names(items_without_cache_breakpoints(items))
}

/// One of the caller's cache marks and one of its message names, back on its restored history.
/// Where they sit decides nothing: they are there for the encoder to report, or under strict to
/// refuse.
fn put_back_unsent_fields(history: &mut Vec<Value>, asked: &[Value]) {
    let Some(last) = history.iter().rposition(is_call) else {
        return;
    };
    if items_without_cache_breakpoints(asked) != asked {
        history[last]["promptCacheBreakpoint"] = json!({"type":"prompt_cache_breakpoint"});
    }
    let name = asked
        .iter()
        .filter(|item| item["type"] == "message")
        .find_map(|item| item["name"].as_str());
    if let Some(name) = name {
        // Where Chat ingress puts the name of a turn that is only calls: before the first of them.
        let group = history[last]["assistantMessageId"].clone();
        let first = history
            .iter()
            .position(|item| is_call(item) && item["assistantMessageId"] == group)
            .unwrap_or(last);
        history.insert(first, json!({"type":"message","role":"assistant","assistantMessageId":group,"name":name,"content":[]}));
    }
}

impl CompiledEngine {
    pub(super) async fn restore_public_tools(
        &self,
        request: &mut Value,
        dialect: Option<&str>,
    ) -> Result<Option<StoredResponse>, EngineError> {
        let asked = rows(&request["input"]);
        let public = comparable(&asked);
        let mut newest = None;
        for item in &public {
            if (is_call(item) || is_result(item))
                && let Some(id) = item["callId"].as_str()
                && let Some(record) = parse_handle(id)?
                && is_call(item)
            {
                newest = Some(record);
            }
        }
        let Some(newest) = newest else {
            if public.iter().any(|item| {
                item["callId"]
                    .as_str()
                    .is_some_and(|id| id.starts_with(PREFIX))
            }) {
                return Err(refuse("public tool result lacks its assistant call"));
            }
            return Ok(None);
        };
        let load = |id: String| async move {
            let record = self
                .inner
                .store
                .get(&id, (self.inner.now)())
                .await
                .filter(|record| {
                    record.continuation_policy == POLICY
                        && record.owner_key == self.inner.owner
                        && record.expires_at > (self.inner.now)()
                        && record.authority_digest
                            == self.inner.catalogue.compiled()["contentDigest"]
                                .as_str()
                                .unwrap_or("")
                        && record.response["dialect"].as_str() == dialect
                })
                .ok_or_else(|| {
                    refuse("public tool custody is missing, expired or outside this authority")
                })?;
            validate_stored_response_size(&id, &record)?;
            Ok::<_, EngineError>(record)
        };
        let record = load(newest.clone()).await?;
        if record.model != request["model"].as_str().unwrap_or("") {
            return Err(refuse("public tool custody is outside this model"));
        }
        let mut records = BTreeMap::new();
        for id in record.response["ancestry"].as_array().into_iter().flatten() {
            let id = id
                .as_str()
                .ok_or_else(|| refuse("invalid public tool custody ancestry"))?;
            if id == newest || records.contains_key(id) {
                return Err(refuse("invalid public tool custody ancestry"));
            }
            let ancestor = load(id.into()).await?;
            if ancestor.model != record.model
                || ancestor.deployment_id != record.deployment_id
                || ancestor.account_digest != record.account_digest
            {
                return Err(refuse("public tool custody ancestry authority changed"));
            }
            records.insert(id.to_owned(), ancestor);
        }
        records.insert(newest, record.clone());
        let visible = record.response["visibleHistory"]
            .as_array()
            .ok_or_else(|| refuse("invalid public tool custody history"))?;
        let calls: Vec<Value> = records
            .values()
            .flat_map(|record| {
                record.response["calls"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .cloned()
            })
            .collect();
        let latest_id = calls
            .iter()
            .find(|call| {
                record.response["calls"]
                    .as_array()
                    .is_some_and(|entries| entries.contains(call))
            })
            .and_then(|call| call["publicCallId"].as_str())
            .map(parse_handle)
            .transpose()?
            .flatten()
            .ok_or_else(|| refuse("invalid public tool custody mapping"))?;
        let ancestry: BTreeSet<String> = record.response["ancestry"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .chain(std::iter::once(latest_id))
            .collect();
        if ancestry != records.keys().cloned().collect() {
            return Err(refuse(
                "public tool custody ancestry differs from its retained history",
            ));
        }
        // A changed call is never a best-effort history loss: its exact public
        // shape and arguments must match before the preceding prefix is compared.
        for retained in records.values() {
            let expected = retained.response["visibleHistory"]
                .as_array()
                .ok_or_else(|| refuse("invalid public tool custody history"))?;
            let retained_calls = retained.response["calls"]
                .as_array()
                .ok_or_else(|| refuse("invalid public tool custody mapping"))?;
            let mut actual_group = None;
            let mut expected_group = None;
            for call in retained_calls {
                let matching: Vec<_> = public
                    .iter()
                    .filter(|item| is_call(item) && item["callId"] == call["publicCallId"])
                    .collect();
                if matching.len() != 1 {
                    return Err(refuse(
                        "public tool custody assistant call is missing or duplicated",
                    ));
                }
                let actual = matching[0];
                let stored = expected
                    .iter()
                    .find(|item| is_call(item) && item["callId"] == call["publicCallId"])
                    .ok_or_else(|| refuse("invalid public tool custody call"))?;
                if normalize(std::slice::from_ref(actual), &calls)
                    != normalize(std::slice::from_ref(stored), &calls)
                {
                    return Err(refuse(
                        "public tool custody call identity or arguments changed",
                    ));
                }
                if actual_group
                    .as_ref()
                    .is_some_and(|id| id != &actual["assistantMessageId"])
                {
                    return Err(refuse("public tool custody assistant turn was split"));
                }
                actual_group = Some(actual["assistantMessageId"].clone());
                expected_group = Some(stored["assistantMessageId"].clone());
            }
            let actual_turn: Vec<_> = public
                .iter()
                .filter(|item| Some(&item["assistantMessageId"]) == actual_group.as_ref())
                .cloned()
                .collect();
            let expected_turn: Vec<_> = expected
                .iter()
                .filter(|item| Some(&item["assistantMessageId"]) == expected_group.as_ref())
                .cloned()
                .collect();
            if normalize(&actual_turn, &calls) != normalize(&expected_turn, &calls) {
                return Err(refuse("public tool custody assistant turn changed"));
            }
        }
        if public.len() < visible.len()
            || normalize(&public[..visible.len()], &calls) != normalize(visible, &calls)
        {
            if request["fidelity"] == "best_effort" {
                return Ok(None);
            }
            return Err(refuse(
                "public tool custody history differs from its retained assistant turn",
            ));
        }
        let mut suffix = public[visible.len()..].to_vec();
        let mut seen = BTreeSet::new();
        let lookup: Vec<_> = calls
            .iter()
            .filter_map(|call| call["nativeCallId"].as_str())
            .map(|call| ContinuationLookupKey::ToolCall {
                call_id: call.into(),
            })
            .collect();
        let mut current = false;
        for item in &mut suffix {
            let id = item["callId"].as_str().unwrap_or("");
            if !is_result(item) || !id.starts_with(PREFIX) {
                current = true;
                continue;
            }
            if current {
                return Err(refuse("public tool results must precede current input"));
            }
            if let Some(call) = calls.iter().find(|call| call["publicCallId"] == id) {
                if (item["type"] == "custom_tool_call_output") != (call["custom"] == true) {
                    return Err(refuse("public tool custody result type changed"));
                }
                if !seen.insert(id.to_owned()) {
                    return Err(refuse("public tool custody has duplicate tool results"));
                }
                let native = call["nativeCallId"]
                    .as_str()
                    .ok_or_else(|| refuse("invalid public tool custody mapping"))?;
                if record
                    .history
                    .iter()
                    .any(|item| is_result(item) && item["callId"] == native)
                {
                    return Err(refuse("public tool custody result was already retained"));
                }
                item["callId"] = json!(native);
            } else {
                return Err(refuse(
                    "public tool result is outside its retained assistant turn",
                ));
            }
        }
        if seen.is_empty() {
            return Err(refuse(
                "public tool custody requires a result for its retained turn",
            ));
        }
        let leases = self
            .inner
            .lease_store
            .resolve(ContinuationLeaseLookup {
                owner_key: self.inner.owner.clone(),
                public_model_group: record.model.clone(),
                keys: lookup.clone(),
            })
            .await?;
        for key in lookup {
            if !leases.iter().any(|lease| {
                lease.keys.contains(&key)
                    && lease.expires_at > (self.inner.now)()
                    && lease.target.origin_deployment_id == record.deployment_id
            }) {
                return Err(refuse(
                    "public tool custody native lease is missing or expired",
                ));
            }
        }
        let mut history = record.history.clone();
        history.extend(suffix);
        put_back_unsent_fields(&mut history, &asked);
        request["input"] = json!(history);
        Ok(Some(record))
    }
}

pub(super) struct ToolCustody {
    record_id: String,
    reservation: crate::continuation::ResponseReservation,
    public_input: Vec<Value>,
    calls: Vec<Value>,
    native: Option<Value>,
    pub(super) buffered: Vec<CanonicalStreamEvent>,
    bytes: usize,
    pub(super) commit_started: bool,
}
impl ToolCustody {
    pub(super) async fn new(
        engine: &CompiledEngine,
        context: &tokedex_core::provider::RequestContext,
        prepared: &Prepared,
        target: &Target,
        client: Option<&str>,
    ) -> Result<Option<Self>, EngineError> {
        if client.is_none() || !supports(&target.group) || !requires(&prepared.request) {
            return Ok(None);
        }
        if serde_json::to_vec(&json!([prepared.public_input, prepared.history]))
            .map_err(|_| config("invalid tool custody history"))?
            .len()
            > MAX_RESPONSE_CONTINUATION_RECORD_BYTES
        {
            return Err(refuse(
                "public tool custody history exceeds its bounded record",
            ));
        }
        let record_id = uuid::Uuid::new_v4().to_string();
        let token = uuid::Uuid::new_v4().to_string();
        let now = (engine.inner.now)();
        let lease_ms = engine.inner.ttl.clamp(1, 300_000);
        if !engine
            .inner
            .store
            .reserve_new(
                &record_id,
                &token,
                &engine.inner.owner,
                now.saturating_add(lease_ms),
                now,
            )
            .await
        {
            return Err(crate::continuation::ContinuationStoreError::Capacity.into());
        }
        let reservation = crate::continuation::ResponseReservation::start(
            engine.inner.store.clone(),
            (record_id.clone(), token),
            prepared.public_model.clone(),
            engine.inner.now.clone(),
            now.saturating_add(lease_ms),
            lease_ms,
            context,
        );
        Ok(Some(Self {
            record_id,
            reservation,
            public_input: comparable(&prepared.public_input),
            calls: Vec::new(),
            native: None,
            buffered: Vec::new(),
            bytes: 0,
            commit_started: false,
        }))
    }
    pub(super) fn check_account(prepared: &Prepared, account: &str) -> Result<(), EngineError> {
        if prepared
            .public_tool_record
            .as_ref()
            .is_some_and(|record| record.account_digest != account)
        {
            return Err(refuse("public tool custody credential account changed"));
        }
        Ok(())
    }
    pub(super) fn buffer(&mut self, event: CanonicalStreamEvent) -> Result<(), EngineError> {
        self.reservation.check()?;
        self.bytes += serde_json::to_vec(&event)
            .map_err(|_| config("invalid tool custody event"))?
            .len();
        if self.bytes > MAX_STREAM_BYTES {
            return Err(refuse(
                "public tool custody stream exceeds its bounded record",
            ));
        }
        self.buffered.push(event);
        Ok(())
    }
    pub(super) async fn commit(
        &mut self,
        engine: &CompiledEngine,
        prepared: &Prepared,
        target: &Target,
        response: &CanonicalResponse,
        account: String,
    ) -> Result<CanonicalResponse, EngineError> {
        let raw =
            serde_json::to_value(response).map_err(|_| config("invalid tool custody response"))?;
        let output = raw["output"]
            .as_array()
            .ok_or_else(|| config("invalid response output"))?;
        let native_calls: Vec<_> = output
            .iter()
            .filter(|item| {
                item["type"] == "function_call"
                    || (target.group["clientDialectId"] == "openai.chat-completions"
                        && item["type"] == "custom_tool_call")
            })
            .collect();
        let public = self
            .buffered
            .iter()
            .rev()
            .find(|event| matches!(event.kind(), "response.completed" | "response.incomplete"))
            .and_then(CanonicalStreamEvent::response)
            .cloned()
            .unwrap_or_else(|| {
                let mut public = response.clone();
                tokedex_codecs::canonical::project_google_content(&mut public, true);
                public
            });
        if native_calls.is_empty() {
            self.reservation.close().await;
            return Ok(public);
        }
        let mut ids = BTreeSet::new();
        for (index, item) in native_calls.iter().enumerate() {
            if !ids.insert(item["callId"].as_str().unwrap_or("")) {
                return Err(refuse("public tool custody native calls are ambiguous"));
            }
            let schema = prepared.request["tools"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|tool| tool["type"] == "function" && tool["name"] == item["name"])
                .map(|tool| &tool["parameters"]);
            self.calls.push(json!({
                "publicCallId":format!("{PREFIX}{}_{index}",self.record_id),
                "nativeCallId":item["callId"],"name":item["name"],
                "custom":item["type"]=="custom_tool_call","arguments":payload(item),
                "argumentDefaults":schema.and_then(declared_tool_argument_defaults)
            }));
        }
        self.native = Some(raw.clone());
        let projected = self.project_response(json!(public))?;
        let assistant = tokedex_core::ir::create_canonical_id("msg");
        let mut visible = self.public_input.clone();
        for item in projected["output"].as_array().expect("canonical output") {
            if is_call(item) {
                let mut call = json!({"type":item["type"],"assistantMessageId":assistant,"callId":item["callId"],"callIdSource":"provider","name":item["name"]});
                let field = if item["type"] == "custom_tool_call" {
                    "input"
                } else {
                    "arguments"
                };
                call[field] = payload(item).clone();
                visible.push(call);
            } else if item["type"] == "message" {
                let mut parts = Vec::new();
                for part in item["content"].as_array().into_iter().flatten() {
                    if part["type"] != "output_text" {
                        return Err(refuse(
                            "public tool custody requires text and function calls",
                        ));
                    }
                    parts.push(json!({"type":"output_text","text":part["text"],"annotations":[]}));
                }
                visible.push(json!({"type":"message","role":"assistant","assistantMessageId":assistant,"content":parts}));
            } else if item["type"] != "reasoning" {
                return Err(refuse(
                    "public tool custody cannot project this output item",
                ));
            }
        }
        if target.group["clientDialectId"] == "openai.chat-completions" {
            let turn = visible.split_off(self.public_input.len());
            visible.extend(as_chat_turn(turn, &assistant));
        }
        let mut history = comparable(&prepared.history);
        history.extend(output.iter().cloned());
        let now = (engine.inner.now)();
        let mut expires_at = now.saturating_add(target.replay_ttl(engine.inner.ttl)).min(
            prepared
                .public_tool_record
                .as_ref()
                .map_or(u64::MAX, |record| record.expires_at),
        );
        let keys = self
            .calls
            .iter()
            .map(|call| ContinuationLookupKey::ToolCall {
                call_id: call["nativeCallId"].as_str().unwrap().into(),
            })
            .collect::<Vec<_>>();
        let leases = engine
            .inner
            .lease_store
            .resolve(ContinuationLeaseLookup {
                owner_key: engine.inner.owner.clone(),
                public_model_group: prepared.public_model.clone(),
                keys: keys.clone(),
            })
            .await?;
        for key in keys {
            let lease = leases
                .iter()
                .find(|lease| lease.keys.contains(&key))
                .ok_or_else(|| refuse("public tool custody native continuation is missing"))?;
            expires_at = expires_at.min(lease.expires_at);
        }
        if expires_at <= now {
            return Err(refuse("public tool custody native continuation is expired"));
        }
        let mut ancestry = prepared
            .public_tool_record
            .as_ref()
            .and_then(|record| record.response["ancestry"].as_array())
            .cloned()
            .unwrap_or_default();
        if let Some(record) = &prepared.public_tool_record {
            let id = record.response["calls"]
                .as_array()
                .and_then(|calls| calls.first())
                .and_then(|call| call["publicCallId"].as_str())
                .map(parse_handle)
                .transpose()?
                .flatten()
                .ok_or_else(|| refuse("invalid restored custody identity"))?;
            ancestry.push(json!(id));
        }
        let record = StoredResponse {
            owner_key: engine.inner.owner.clone(),
            model: prepared.public_model.clone(),
            deployment_id: target.deployment["deploymentId"].as_str().unwrap().into(),
            history,
            response: json!({"dialect":target.group["clientDialectId"],"groupId":target.group["groupId"],"visibleHistory":visible,"calls":self.calls,"ancestry":ancestry}),
            expires_at,
            authority_digest: engine.inner.catalogue.compiled()["contentDigest"]
                .as_str()
                .unwrap()
                .into(),
            account_digest: account,
            continuation_policy: POLICY.into(),
            compiled_authority: None,
        };
        validate_stored_response_size(&self.record_id, &record)?;
        // Validate every withheld packet before an immutable record becomes visible.
        self.events()?;
        self.reservation.check()?;
        self.commit_started = true;
        engine.inner.store.put(&self.record_id, record, now).await?;
        self.reservation.check()?;
        self.reservation.close().await;
        CanonicalResponse::from_value(projected).map_err(Into::into)
    }
    fn final_item(&self, id: &Value) -> Result<&Value, EngineError> {
        self.native
            .as_ref()
            .and_then(|raw| raw["output"].as_array())
            .and_then(|items| items.iter().find(|item| item["id"] == *id))
            .ok_or_else(|| refuse("stream item is absent from its committed response"))
    }
    fn strip_state(part: &mut Value, committed: &Value) -> Result<(), EngineError> {
        if let Some(state) = part.get("providerState") {
            if state.as_array().is_none_or(|states| {
                states.len() != 1 || states[0]["type"] != "google.thought_signature"
            }) || committed["providerState"] != *state
            {
                return Err(refuse(
                    "stream replay state differs from its committed response",
                ));
            }
            part.as_object_mut().unwrap().remove("providerState");
        }
        Ok(())
    }
    fn project_item(&self, mut item: Value) -> Result<Value, EngineError> {
        let final_item = self.final_item(&item["id"])?;
        if is_call(&item) {
            let call = self
                .calls
                .iter()
                .find(|call| call["nativeCallId"] == item["callId"])
                .ok_or_else(|| refuse("stream tool call is outside its committed response"))?;
            if item["name"] != call["name"]
                || (item["type"] == "custom_tool_call") != (call["custom"] == true)
                || payload(&item)
                    .as_str()
                    .is_none_or(|args| !call["arguments"].as_str().unwrap_or("").starts_with(args))
            {
                return Err(refuse(
                    "stream tool call differs from its committed response",
                ));
            }
            Self::strip_state(&mut item, final_item)?;
            item["callId"] = call["publicCallId"].clone();
        } else if matches!(item["type"].as_str(), Some("message" | "reasoning")) {
            if let Some(parts) = item["content"].as_array_mut() {
                for (index, part) in parts.iter_mut().enumerate() {
                    Self::strip_state(part, &final_item["content"][index])?;
                }
            }
            if item.get("providerState").is_some() {
                return Err(refuse("stream item state has no public carrier"));
            }
        } else if item.get("providerState").is_some() {
            return Err(refuse("stream item state has no public carrier"));
        }
        Ok(item)
    }
    fn project_response(&self, mut raw: Value) -> Result<Value, EngineError> {
        for item in raw["output"].as_array_mut().into_iter().flatten() {
            *item = self.project_item(item.clone())?;
        }
        Ok(raw)
    }
    pub(super) fn events(&self) -> Result<Vec<CanonicalStreamEvent>, EngineError> {
        if self.calls.is_empty() {
            return Ok(self.buffered.clone());
        }
        let mut result = Vec::new();
        let mut arguments: BTreeMap<String, String> = BTreeMap::new();
        let mut done = BTreeSet::new();
        for event in &self.buffered {
            let mut raw =
                serde_json::to_value(event).map_err(|_| config("invalid tool custody stream"))?;
            if raw["type"] == "response.provider_replay_state.added" {
                let item = self.final_item(&raw["itemId"])?;
                let state = raw["contentIndex"]
                    .as_u64()
                    .map_or(&item["providerState"], |index| {
                        &item["content"][index as usize]["providerState"]
                    });
                if state.as_array().is_none_or(|states| {
                    states.len() != 1
                        || states[0] != raw["state"]
                        || states[0]["type"] != "google.thought_signature"
                }) {
                    return Err(refuse(
                        "detached replay state differs from committed response",
                    ));
                }
                continue;
            }
            if matches!(
                raw["type"].as_str(),
                Some(
                    "response.function_call_arguments.delta"
                        | "response.custom_tool_call_input.delta"
                )
            ) {
                let id = raw["itemId"].as_str().unwrap_or("");
                if done.contains(id) {
                    return Err(refuse("tool argument delta follows completion"));
                }
                let next = arguments.entry(id.into()).or_default();
                next.push_str(
                    raw["delta"]
                        .as_str()
                        .ok_or_else(|| refuse("invalid tool argument delta"))?,
                );
                let item = self.final_item(&raw["itemId"])?;
                if (item["type"] == "custom_tool_call")
                    != (raw["type"] == "response.custom_tool_call_input.delta")
                    || payload(item)
                        .as_str()
                        .is_none_or(|args| !args.starts_with(next.as_str()))
                {
                    return Err(refuse(
                        "tool argument delta differs from committed response",
                    ));
                }
            }
            if matches!(
                raw["type"].as_str(),
                Some(
                    "response.function_call_arguments.done"
                        | "response.custom_tool_call_input.done"
                )
            ) {
                let item = self.final_item(&raw["itemId"])?;
                let id = raw["itemId"].as_str().unwrap_or("");
                if (item["type"] == "custom_tool_call")
                    != (raw["type"] == "response.custom_tool_call_input.done")
                    || raw["value"] != *payload(item)
                    || (item["type"] == "function_call" && raw["name"] != item["name"])
                    || arguments
                        .get(id)
                        .is_some_and(|args| *payload(item) != *args)
                {
                    return Err(refuse(
                        "completed tool arguments differ from committed response",
                    ));
                }
                done.insert(id.to_owned());
            }
            if let Some(item) = raw.get("item") {
                raw["item"] = self.project_item(item.clone())?;
            }
            if raw.get("part").is_some() {
                let committed = &self.final_item(&raw["itemId"])?["content"]
                    [raw["contentIndex"].as_u64().unwrap_or(0) as usize];
                Self::strip_state(&mut raw["part"], committed)?;
            }
            if let Some(response) = raw.get("response") {
                raw["response"] = self.project_response(response.clone())?;
            }
            result.push(CanonicalStreamEvent::from_value(raw)?);
        }
        Ok(result)
    }
}
