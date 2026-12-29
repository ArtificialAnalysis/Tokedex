//! Provider-managed Messages admission, selected-attempt observation and owned history custody.
use crate::catalogue::member_slice;
use crate::{
    config::CallOptions,
    engine::CompiledEngine,
    error::{EngineError, config},
    routing::Target,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};
use tokedex_catalogue::Catalogue;
use tokedex_codecs::{
    canonical::unsupported,
    public_wire::{MessagesFallbackIntent, MessagesRequestSnapshot},
};
use tokedex_core::{
    continuation::{
        ContinuationLeaseLookup, ContinuationLookupKey, ContinuationNativeWitness,
        ContinuationNativeWitnessBlock, ContinuationReason, ProviderContinuationLease,
        ProviderContinuationTarget, continuation_key_id,
    },
    ir::CanonicalResponse,
    schema_failure::can_leave_call_open,
};

const MAX_BYTES: usize = 8 * crate::continuation::MAX_RESPONSE_CONTINUATION_RECORD_BYTES;
/// Refuses stop sequences a provider-managed fallback cannot keep on `member`,
/// the primary or a model the chain names. The provider applies a stop to
/// whichever model serves, and a model whose host matches one in its reasoning
/// ends the answer there; a delegated reply is published as the provider sent
/// it, so the Router cannot cut it instead. A named chain keeps the stop only
/// when every model in it ends just its answer at one; a default or credited
/// fallback serves a model the request does not name, which no reviewed fact covers.
fn refuse_fallback_stop(kind: Kind, member: &Target) -> Result<(), EngineError> {
    if kind != Kind::Named || member.emulates_stops() {
        return Err(refusal(
            "$.stop",
            "stop sequences with provider-managed fallback",
        ));
    }
    Ok(())
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Named,
    Default,
    Credit,
}
pub(super) struct MessagesPolicy {
    kind: Kind,
    primary: Target,
    targets: Vec<Target>,
    snapshot: Arc<MessagesRequestSnapshot>,
    namespace: String,
    previous: Vec<ContinuationNativeWitnessBlock>,
    serving: String,
    start: Option<String>,
    observed: BTreeSet<String>,
    boundaries: usize,
    blocks: BTreeMap<u64, Value>,
    /// The block started last, until it stops.
    open: Option<u64>,
    usage: Value,
    usage_history: Vec<Value>,
    buffered: Option<Value>,
    pending_frames: Vec<Value>,
    terminal_frames: Vec<Value>,
    response_id: Option<String>,
    stop_reason: Option<String>,
    stopped: bool,
    bytes: usize,
    pub(super) commit_started: bool,
}
fn refusal(path: &str, reason: &str) -> EngineError {
    unsupported(path, reason).into()
}
fn digest(value: &Value) -> Result<String, EngineError> {
    let bytes = tokedex_catalogue::canonical_json(value);
    if bytes.len() > MAX_BYTES {
        return Err(refusal(
            "$.messages",
            "native witness exceeds bounded proof capacity",
        ));
    }
    Ok(format!("sha256:{:x}", Sha256::digest(bytes.as_bytes())))
}
fn owned(block: &Value) -> bool {
    matches!(
        block["type"].as_str(),
        Some("thinking" | "redacted_thinking" | "tool_use")
    )
}
fn proof(
    block: &Value,
    prefix: &Value,
    messages: &[Value],
    preceding: &[Value],
) -> Result<(String, String, String), EngineError> {
    let block_digest = digest(block)?;
    let mut body = prefix.clone();
    let mut history = messages.to_vec();
    history.push(json!({"role":"assistant","content":preceding}));
    for message in &mut history {
        if let Some(content) = message["content"].as_array_mut() {
            content.retain(|block| block["type"] != "fallback");
        }
    }
    body["messages"] = json!(history);
    let prefix_digest = digest(&body)?;
    let handle = format!(
        "native-witness:{}",
        digest(&json!({"blockDigest":block_digest,"echoPrefixDigest":prefix_digest}))?
    );
    Ok((handle, block_digest, prefix_digest))
}
fn account(deployment: &Value) -> Value {
    let mut value = json!({});
    for key in [
        "providerApiId",
        "providerApiOrigin",
        "providerTenantId",
        "credentialResolverRef",
    ] {
        value[key] = deployment[key].clone();
    }
    if let Some(slots) = deployment.get("slots") {
        value["slots"] = slots.clone();
        value["slotResolverRefs"] = deployment["slotResolverRefs"].clone();
    }
    value
}
fn same_account(a: &Value, b: &Value) -> bool {
    [
        "providerApiId",
        "providerApiOrigin",
        "providerTenantId",
        "credentialResolverRef",
        "slotResolverRefs",
    ]
    .iter()
    .all(|key| a[*key] == b[*key])
}
impl CompiledEngine {
    pub(super) fn native_messages_target(&self, target: &Target) -> ProviderContinuationTarget {
        let mut identity = self.continuation_target(target);
        identity.provider_profile_id = "anthropic:messages".into();
        identity.continuation_domain = identity.origin_deployment_id.clone();
        identity
    }
    pub(super) fn supports_messages_capability(&self, target: &Target, capability: &str) -> bool {
        target.slice().is_ok_and(|slice| {
            supports_capability(&self.inner.catalogue, target, slice, capability)
        })
    }
    pub(super) fn fallback_passed_over(
        &self,
        target: &Target,
        snapshot: &MessagesRequestSnapshot,
    ) -> Result<Option<(String, &'static str)>, EngineError> {
        fallback_passed_over(&self.inner.catalogue, target, target.slice()?, snapshot)
    }
    pub(super) async fn messages_policy(
        &self,
        target: &Target,
        request: &Value,
        options: &CallOptions,
    ) -> Result<Option<MessagesPolicy>, EngineError> {
        let Some(snapshot) = &options.messages_request else {
            return Ok(None);
        };
        let slice = target.slice()?;
        let native = target.custom.is_none()
            && target.group["clientDialectId"] == "anthropic.messages"
            && slice["providerDialectId"] == "anthropic.messages";
        if snapshot.has_message_effort()
            && (!native
                || !self.supports_messages_capability(target, "reasoning.per-message-effort"))
        {
            return Err(refusal(
                "$.messages.output_config",
                "per-message effort lacks exact native capability",
            ));
        }
        let Some(intent) = snapshot.fallback_intent() else {
            if slice["providerDialectId"] != "anthropic.messages" {
                snapshot.assert_cross_dialect_controls()?;
            }
            return Ok(None);
        };
        if !native {
            return Err(refusal(
                "$.fallbacks",
                "provider-managed policy requires an installed native Messages operation",
            ));
        }
        let kind = match intent {
            MessagesFallbackIntent::Named(_) => Kind::Named,
            MessagesFallbackIntent::Default => Kind::Default,
            MessagesFallbackIntent::Credit => Kind::Credit,
        };
        let stopped = snapshot.request().stop.as_ref().is_some_and(|stop| {
            !crate::stop_emulation::stop_sequences(&json!({ "stop": stop })).is_empty()
        });
        if stopped {
            refuse_fallback_stop(kind, target)?;
        }
        let model_group = self
            .inner
            .catalogue
            .model_groups()
            .iter()
            .find(|group| group["publicModelId"] == request["model"]);
        let selected = if model_group.is_some() {
            self.targets_for_dialect(
                request["model"].as_str().unwrap_or(""),
                false,
                Some(request),
                None,
                Some("anthropic.messages"),
                Some("high"),
            )?
        } else {
            Vec::new()
        };
        let filtered = model_group.is_some_and(|group| {
            group["modelGroupStrategy"]["strategy"]["pipeline"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|step| step.get("filter").is_some())
        });
        let excluded = model_group.is_some_and(|group| {
            group["models"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|member| {
                    !selected
                        .iter()
                        .any(|target| target.deployment["modelId"] == member["modelId"])
                })
        });
        if kind == Kind::Default {
            if let Some(group) = model_group
                && !crate::routing::provider_layers(group, &target.deployment["modelId"]).is_empty()
            {
                return Err(crate::routing::provider_confined(
                    group["publicModelId"].as_str().unwrap_or(""),
                ));
            }
            if !self
                .supports_messages_capability(target, "routing.provider-managed-fallback.default")
            {
                return Err(refusal(
                    "$.fallbacks",
                    "provider-managed default policy is not reviewed",
                ));
            }
            if filtered || excluded {
                return Err(refusal(
                    "$.fallbacks",
                    "provider-default delegation cannot enforce ModelGroup selection",
                ));
            }
        }
        let mut targets = Vec::new();
        if let MessagesFallbackIntent::Named(entries) = intent {
            let allowed = native_fallback_targets(&self.inner.catalogue, target, slice)?;
            let own = member_fallback_targets(&self.inner.catalogue, target, slice)?;
            let mut seen = BTreeSet::from([target.deployment["upstreamModelId"]
                .as_str()
                .unwrap_or("")
                .to_owned()]);
            for (index, entry) in entries.iter().enumerate() {
                let path = format!("$.fallbacks[{index}]");
                let model = entry["model"].as_str().unwrap_or("");
                if !seen.insert(model.into()) {
                    return Err(refusal(&path, "repeated primary or fallback model"));
                }
                let mut matches = BTreeMap::new();
                for group in self.inner.catalogue.compiled()["deploymentGroups"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|group| {
                        group["enabled"] == true
                            && group["addressable"] != false
                            && group["tenantId"] == target.group["tenantId"]
                            && group["clientDialectId"] == "anthropic.messages"
                            && group["operations"].as_array().is_some_and(|slices| {
                                slices.iter().any(|other| {
                                    [
                                        "providerDialectId",
                                        "nativeOperationId",
                                        "requestContractId",
                                        "replayContractId",
                                    ]
                                    .iter()
                                    .all(|key| other[*key] == slice[*key])
                                })
                            })
                    })
                {
                    for id in group["deploymentIds"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                    {
                        let Some(deployment) = self.inner.catalogue.deployment(id) else {
                            continue;
                        };
                        if deployment["enabled"] == true
                            && deployment["upstreamModelId"] == model
                            && same_account(&target.deployment, deployment)
                            && member_slice(group, deployment).is_ok_and(|other| {
                                other["providerDialectId"] == slice["providerDialectId"]
                            })
                        {
                            matches.entry(id.to_owned()).or_insert(Target {
                                deployment: deployment.clone(),
                                group: group.clone(),
                                custom: None,
                                fallback_path: Vec::new(),
                                ranked_effort: Default::default(),
                            });
                        }
                    }
                }
                if matches.len() != 1 {
                    return Err(refusal(
                        &path,
                        "fallback target is outside unique admitted account authority",
                    ));
                }
                let candidate = matches.into_values().next().unwrap();
                if stopped {
                    refuse_fallback_stop(kind, &candidate)?;
                }
                if !allowed.contains(candidate.deployment["modelId"].as_str().unwrap_or(""))
                    || !own.contains(candidate.deployment["modelId"].as_str().unwrap_or(""))
                {
                    return Err(refusal(
                        &path,
                        "fallback target is not in the reviewed model domain",
                    ));
                }
                if let Some(group) = model_group {
                    if !crate::routing::provider_allowed(
                        &crate::routing::provider_layers(group, &candidate.deployment["modelId"]),
                        &candidate.deployment,
                    ) {
                        return Err(crate::routing::provider_confined(
                            group["publicModelId"].as_str().unwrap_or(""),
                        ));
                    }
                    let listed = group["models"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|member| member["modelId"] == candidate.deployment["modelId"]);
                    if (listed || filtered)
                        && !selected.iter().any(|target| {
                            target.deployment["modelId"] == candidate.deployment["modelId"]
                        })
                    {
                        return Err(refusal(
                            &path,
                            "ModelGroup strategy excludes native fallback target",
                        ));
                    }
                }
                let maximum = request["maxOutputTokens"]
                    .as_number()
                    .or_else(|| target.deployment["limits"]["maxOutputTokens"].as_number())
                    .ok_or_else(|| refusal(&path, "primary has no output ceiling"))?;
                let mut effective = snapshot.fallback_request(index, maximum)?;
                effective["fidelity"] = json!("strict");
                self.prepare_member_request(&effective, &candidate, true, true)?;
                if effective["reasoning"]["budgetTokens"]
                    .as_f64()
                    .is_some_and(|budget| {
                        effective["maxOutputTokens"]
                            .as_f64()
                            .or_else(|| candidate.deployment["limits"]["maxOutputTokens"].as_f64())
                            .is_none_or(|maximum| budget >= maximum)
                    })
                {
                    return Err(refusal(
                        &path,
                        "fallback thinking budget must be below the effective output maximum",
                    ));
                }
                if snapshot.has_message_effort()
                    && !self
                        .supports_messages_capability(&candidate, "reasoning.per-message-effort")
                {
                    return Err(refusal(
                        &path,
                        "fallback target lacks per-message effort capability",
                    ));
                }
                if self.endpoint(&candidate.deployment).is_none()
                    || (self.inner.credentials)(
                        candidate.deployment["credentialResolverRef"]["reference"]
                            .as_str()
                            .unwrap_or(""),
                    )
                    .is_none_or(|value| value.trim().is_empty())
                {
                    return Err(refusal(&path, "fallback target is unavailable"));
                }
                targets.push(candidate);
            }
        }
        let serving = target.deployment["upstreamModelId"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let mut plan = MessagesPolicy {
            kind,
            primary: target.clone(),
            targets,
            snapshot: snapshot.clone(),
            namespace: request["model"].as_str().unwrap_or("").into(),
            previous: Vec::new(),
            serving,
            start: None,
            observed: BTreeSet::new(),
            boundaries: 0,
            blocks: BTreeMap::new(),
            open: None,
            usage: json!({}),
            usage_history: Vec::new(),
            buffered: None,
            pending_frames: Vec::new(),
            terminal_frames: Vec::new(),
            response_id: None,
            stop_reason: None,
            stopped: false,
            bytes: 0,
            commit_started: false,
        };
        plan.admit_history(self).await?;
        snapshot.begin_native_output();
        Ok(Some(plan))
    }
}

impl MessagesPolicy {
    pub(super) fn owns_history(&self) -> bool {
        true
    }
    async fn admit_history(&mut self, engine: &CompiledEngine) -> Result<(), EngineError> {
        if engine.inner.ttl == 0 {
            return Err(refusal(
                "$.messages",
                "native custody needs a positive lifetime",
            ));
        }
        if self.kind == Kind::Credit {
            let references =
                tokedex_core::ir::continuation_lookup_references(self.snapshot.request());
            if references.is_empty() {
                return Ok(());
            }
            let leases = engine
                .inner
                .lease_store
                .resolve(tokedex_core::ir::continuation_lookup(
                    &engine.inner.owner,
                    &self.namespace,
                    &references,
                ))
                .await?;
            let native_target = engine.native_messages_target(&self.primary);
            let ordinary_target = engine.continuation_target(&self.primary);
            for reference in references {
                let matches = leases
                    .iter()
                    .filter(|lease| lease.keys.contains(&reference.key))
                    .collect::<Vec<_>>();
                if matches.len() != 1
                    || matches[0].owner_key != engine.inner.owner
                    || matches[0].public_model_group != self.namespace
                    || matches[0].expires_at <= (engine.inner.now)()
                    || (matches[0].target != native_target && matches[0].target != ordinary_target)
                {
                    return Err(refusal(
                        "$.messages",
                        "credit history lacks consistent owned dispatch authority",
                    ));
                }
            }
            return Ok(());
        }
        let (prefix, messages) = self.snapshot.witness_history();
        let Some(last) = messages.iter().rposition(|message| {
            message["role"] == "assistant"
                && message["content"]
                    .as_array()
                    .is_some_and(|blocks| blocks.iter().any(owned))
        }) else {
            return Ok(());
        };
        let mut preceding = Vec::new();
        let mut proofs = Vec::new();
        for block in messages[last]["content"].as_array().into_iter().flatten() {
            if owned(block) {
                proofs.push(proof(block, &prefix, &messages[..last], &preceding)?);
            }
            preceding.push(block.clone());
        }
        if proofs.len() > 64 {
            return Err(refusal(
                "$.messages",
                "native fallback custody ceiling reached",
            ));
        }
        let keys = proofs
            .iter()
            .map(|(handle, _, _)| ContinuationLookupKey::ProviderHandle {
                provider: "anthropic".into(),
                handle: handle.clone(),
            })
            .collect::<Vec<_>>();
        let leases = engine
            .inner
            .lease_store
            .resolve(ContinuationLeaseLookup {
                owner_key: engine.inner.owner.clone(),
                public_model_group: self.namespace.clone(),
                keys,
            })
            .await?;
        let dispatch = engine.native_messages_target(&self.primary);
        let account = digest(&account(&self.primary.deployment))?;
        for (handle, block_digest, prefix_digest) in proofs {
            let matches=leases.iter().filter(|lease|lease.keys.iter().any(|key|matches!(key,ContinuationLookupKey::ProviderHandle{handle:key,..} if key==&handle))).collect::<Vec<_>>();
            let lease = matches.first().copied();
            let witness = lease.and_then(|lease| lease.native_witness.as_ref());
            let block = witness.and_then(|witness| {
                witness
                    .blocks
                    .iter()
                    .find(|block| block.lookup_handle == handle)
            });
            let recorded = |target: &ProviderContinuationTarget| {
                target.provider == "anthropic"
                    && target.provider_profile_id == "anthropic:messages"
                    && !target.model.trim().is_empty()
                    && target.model.len() <= 8192
            };
            if matches.len() != 1
                || lease.is_none_or(|lease| {
                    lease.owner_key != engine.inner.owner
                        || lease.public_model_group != self.namespace
                        || lease.expires_at <= (engine.inner.now)()
                        || !recorded(&lease.target)
                })
                || witness.is_none_or(|witness| {
                    witness.dispatch_target != dispatch
                        || witness.authority_digest
                            != engine.inner.catalogue.compiled()["contentDigest"]
                                .as_str()
                                .unwrap_or("")
                        || witness.account_digest != account
                })
                || block.is_none_or(|block| {
                    block.block_digest != block_digest
                        || block.echo_prefix_digest != prefix_digest
                        || !recorded(&block.segment_target)
                })
            {
                return Err(refusal(
                    "$.messages",
                    "native continuation lacks current owned exact-prefix authority",
                ));
            }
            self.previous.push(block.unwrap().clone());
        }
        Ok(())
    }
    fn model(&self, model: &str) -> Result<(), EngineError> {
        if model.trim().is_empty()
            || model.len() > 8192
            || self.kind != Kind::Default
                && model
                    != self.primary.deployment["upstreamModelId"]
                        .as_str()
                        .unwrap_or("")
                && !self
                    .targets
                    .iter()
                    .any(|target| target.deployment["upstreamModelId"] == model)
        {
            return Err(refusal(
                "$.response.model",
                "unadmitted native fallback serving identity",
            ));
        }
        Ok(())
    }
    fn boundary(&mut self, block: &Value, index: u64, stream: bool) -> Result<(), EngineError> {
        let from = block["from"]["model"]
            .as_str()
            .ok_or_else(|| refusal("$.content", "missing fallback source model"))?;
        let to = block["to"]["model"]
            .as_str()
            .ok_or_else(|| refusal("$.content", "missing fallback destination model"))?;
        self.model(to)?;
        let pre_output = stream
            && self.boundaries == 0
            && index == 0
            && from
                == self.primary.deployment["upstreamModelId"]
                    .as_str()
                    .unwrap_or("")
            && Some(to) == self.start.as_deref()
            && to == self.serving;
        let rank = |model: &str| {
            self.targets
                .iter()
                .position(|target| target.deployment["upstreamModelId"] == model)
                .map(|index| index as i64)
                .unwrap_or(-1)
        };
        if !pre_output && from != self.serving
            || to == from
            || self.kind != Kind::Default && !pre_output && rank(to) <= rank(&self.serving)
        {
            return Err(refusal(
                "$.content",
                "inconsistent or unordered fallback boundary",
            ));
        }
        self.observed.insert(from.into());
        self.observed.insert(to.into());
        self.serving = to.into();
        self.boundaries += 1;
        Ok(())
    }
    fn iterations(&self, usage: &Value, terminal: bool) -> Result<(), EngineError> {
        for iteration in usage["iterations"].as_array().into_iter().flatten() {
            if !matches!(
                iteration["type"].as_str(),
                Some("message" | "fallback_message")
            ) {
                continue;
            }
            if iteration["type"] == "message" && iteration["model"].is_null() {
                continue;
            }
            let model = iteration["model"]
                .as_str()
                .ok_or_else(|| refusal("$.usage.iterations", "missing iteration model"))?;
            self.model(model)?;
            let rank = |model: &str| {
                self.targets
                    .iter()
                    .position(|target| target.deployment["upstreamModelId"] == model)
                    .map(|index| index as i64)
                    .unwrap_or(-1)
            };
            if terminal
                && (self.kind != Kind::Default && rank(model) > rank(&self.serving)
                    || self.boundaries == 0
                        && self.serving
                            != self.primary.deployment["upstreamModelId"]
                                .as_str()
                                .unwrap_or("")
                        && iteration["type"] == "message"
                        && model
                            == self.primary.deployment["upstreamModelId"]
                                .as_str()
                                .unwrap_or(""))
            {
                return Err(refusal(
                    "$.usage.iterations",
                    "iteration contradicts final serving model",
                ));
            }
            if terminal && !self.observed.contains(model)
                || self.kind != Kind::Default
                    && iteration["type"] == "fallback_message"
                    && !self
                        .targets
                        .iter()
                        .any(|target| target.deployment["upstreamModelId"] == model)
                || terminal && iteration["type"] == "fallback_message" && model != self.serving
            {
                return Err(refusal(
                    "$.usage.iterations",
                    "iteration contradicts observed serving segments",
                ));
            }
        }
        Ok(())
    }
    pub(super) fn observe(&mut self, raw: &Value, stream: bool) -> Result<(), EngineError> {
        tokedex_codecs::public_wire::validate_messages_policy_response(raw, stream)?;
        self.bytes += raw.to_string().len() + 16;
        if self.bytes > MAX_BYTES || self.stopped {
            return Err(refusal("$.response", "native observation bound exceeded"));
        }
        if !stream {
            let model = raw["model"]
                .as_str()
                .ok_or_else(|| refusal("$.model", "missing serving model"))?;
            self.model(model)?;
            self.observed.insert(model.into());
            for (index, block) in raw["content"].as_array().into_iter().flatten().enumerate() {
                if block["type"] == "fallback" {
                    self.boundary(block, index as u64, false)?;
                }
                self.blocks.insert(index as u64, block.clone());
            }
            if self.boundaries > 0 && self.serving != model {
                return Err(refusal(
                    "$.model",
                    "buffered final serving identity mismatch",
                ));
            }
            self.serving = model.into();
            self.start = Some(model.into());
            self.iterations(&raw["usage"], true)?;
            self.buffered = Some(raw.clone());
            self.stopped = true;
            return Ok(());
        }
        if !matches!(raw["type"].as_str(), Some("ping" | "error")) {
            if raw["type"] == "message_stop" {
                self.terminal_frames.push(raw.clone());
            } else {
                self.pending_frames.push(raw.clone());
            }
        }
        match raw["type"].as_str().unwrap_or("") {
            "message_start" => {
                if self.start.is_some() {
                    return Err(refusal("$.event", "repeated message start"));
                }
                let model = raw["message"]["model"]
                    .as_str()
                    .ok_or_else(|| refusal("$.model", "missing serving model"))?;
                self.model(model)?;
                self.serving = model.into();
                self.start = Some(model.into());
                self.observed.insert(model.into());
                self.usage = raw["message"]["usage"].clone();
                self.usage_history.push(self.usage.clone());
                self.iterations(&self.usage, false)?;
            }
            "content_block_start" => {
                let index = raw["index"]
                    .as_u64()
                    .ok_or_else(|| refusal("$.index", "missing block coordinate"))?;
                let block = &raw["content_block"];
                if block["type"] == "fallback" {
                    self.boundary(block, index, true)?;
                }
                if self.blocks.insert(index, block.clone()).is_some() {
                    return Err(refusal("$.index", "repeated block coordinate"));
                }
                self.open = Some(index);
            }
            "content_block_delta" => {
                let index = raw["index"]
                    .as_u64()
                    .ok_or_else(|| refusal("$.index", "missing block coordinate"))?;
                let block = self
                    .blocks
                    .get_mut(&index)
                    .ok_or_else(|| refusal("$.index", "unknown block coordinate"))?;
                let delta = &raw["delta"];
                if delta["type"] == "citations_delta" {
                    if block["type"] != "text" {
                        return Err(refusal("$.delta", "citation delta has no text block"));
                    }
                    if block["citations"].is_null() {
                        block["citations"] = json!([]);
                    }
                    block["citations"]
                        .as_array_mut()
                        .unwrap()
                        .push(delta["citation"].clone());
                    return Ok(());
                }
                let expected = match delta["type"].as_str() {
                    Some("text_delta") => "text",
                    Some("thinking_delta" | "signature_delta") => "thinking",
                    Some("input_json_delta") => "tool_use",
                    _ => "",
                };
                if block["type"] != expected {
                    return Err(refusal("$.delta", "native delta and block disagree"));
                }
                let (source, target) = match delta["type"].as_str() {
                    Some("text_delta") => ("text", "text"),
                    Some("thinking_delta") => ("thinking", "thinking"),
                    Some("signature_delta") => ("signature", "signature"),
                    Some("input_json_delta") => ("partial_json", "_arguments"),
                    _ => return Ok(()),
                };
                let previous = block[target].as_str().unwrap_or("");
                block[target] = json!(format!(
                    "{previous}{}",
                    delta[source].as_str().unwrap_or("")
                ));
            }
            "content_block_stop" => {
                self.open = None;
                if let Some(block) = raw["index"]
                    .as_u64()
                    .and_then(|index| self.blocks.get_mut(&index))
                    && let Some(arguments) = block.as_object_mut().unwrap().remove("_arguments")
                {
                    block["input"] = serde_json::from_str(arguments.as_str().unwrap_or("{}"))
                        .map_err(|_| refusal("$.input", "invalid streamed tool input"))?;
                }
            }
            "message_delta" => {
                if let Some(reason) = raw["delta"]["stop_reason"].as_str() {
                    self.stop_reason = Some(reason.into());
                    // The decoded response leaves an interrupted call out.
                    if can_leave_call_open(reason)
                        && let Some(index) = self.open.take()
                        && self.blocks[&index]["type"] == "tool_use"
                    {
                        self.blocks.remove(&index);
                    }
                }
                if self.start.is_none() {
                    return Err(refusal("$.event", "usage before message start"));
                }
                self.usage_history.push(raw["usage"].clone());
                self.iterations(&raw["usage"], false)?;
                for (key, value) in raw["usage"].as_object().into_iter().flatten() {
                    if !value.is_null() {
                        self.usage[key] = value.clone();
                    }
                }
            }
            "message_stop" => {
                if self.start.is_none() || self.stop_reason.is_none() {
                    return Err(refusal("$.event", "message stop before start"));
                }
                for usage in &self.usage_history {
                    self.check_observed_iterations(usage)?;
                }
                self.iterations(&self.usage, true)?;
                self.stopped = true;
            }
            _ => {}
        }
        Ok(())
    }
    fn check_observed_iterations(&self, usage: &Value) -> Result<(), EngineError> {
        for iteration in usage["iterations"].as_array().into_iter().flatten() {
            if matches!(
                iteration["type"].as_str(),
                Some("message" | "fallback_message")
            ) && let Some(model) = iteration["model"].as_str()
                && !self.observed.contains(model)
            {
                return Err(refusal(
                    "$.usage.iterations",
                    "iteration names an unobserved serving segment",
                ));
            }
        }
        Ok(())
    }
    pub(super) fn publish_events(&mut self, response_id: Option<&str>) {
        if let Some(id) = response_id {
            self.response_id.get_or_insert_with(|| id.to_owned());
        }
        for frame in &mut self.pending_frames {
            if frame["type"] == "message_start"
                && let Some(id) = &self.response_id
            {
                frame["message"]["id"] = json!(id);
            }
        }
        self.snapshot
            .publish_native_events(std::mem::take(&mut self.pending_frames));
    }
    fn publish_terminal(&mut self, response: &CanonicalResponse) {
        if let Some(mut wire) = self.buffered.take() {
            wire["id"] = json!(response.id);
            wire["model"] = json!(self.serving);
            self.snapshot.publish_native_response(wire);
        }
        self.snapshot
            .publish_native_events(std::mem::take(&mut self.terminal_frames));
    }
    pub(super) async fn commit(
        &mut self,
        engine: &CompiledEngine,
        response: &CanonicalResponse,
    ) -> Result<(), EngineError> {
        if !self.stopped {
            return Err(refusal(
                "$.response",
                "fallback stream has no terminal observation",
            ));
        }
        let actual = tokedex_codecs::public_wire::messages_native_blocks(response)?;
        let expected = self
            .blocks
            .values()
            .cloned()
            .map(|mut value| {
                if value["type"] == "text"
                    && (value["citations"].is_null()
                        || value["citations"].as_array().is_some_and(Vec::is_empty))
                {
                    value.as_object_mut().unwrap().remove("citations");
                }
                if value["type"] == "tool_use" {
                    value.as_object_mut().unwrap().remove("caller");
                    value.as_object_mut().unwrap().remove("toolset_name");
                }
                value
            })
            .collect::<Vec<_>>();
        if actual != expected {
            return Err(refusal(
                "$.content",
                "decoded content differs from selected native observation",
            ));
        }
        if !tokedex_core::ir::continuable_terminal_response(response) {
            self.publish_terminal(response);
            return Ok(());
        }
        if self.kind == Kind::Credit {
            if let Some(open) =
                tokedex_core::ir::open_continuation_from_response(response, "anthropic")
            {
                let now = (engine.inner.now)();
                let lease = ProviderContinuationLease {
                    schema_version: 1,
                    lease_id: uuid::Uuid::new_v4().to_string(),
                    owner_key: engine.inner.owner.clone(),
                    public_model_group: self.namespace.clone(),
                    target: engine.native_messages_target(&self.primary),
                    reason: open.reason,
                    keys: open.keys,
                    replay_items: (!open.replay_items.is_empty()).then_some(open.replay_items),
                    native_witness: None,
                    created_at: now,
                    expires_at: now.saturating_add(engine.inner.ttl),
                };
                bounded_lease(&lease)?;
                self.commit_started = true;
                engine.inner.lease_store.put(lease).await?;
            }
            self.publish_terminal(response);
            return Ok(());
        }
        let (prefix, history) = self.snapshot.witness_history();
        let blocks = self.blocks.values().cloned().collect::<Vec<_>>();
        let boundary = blocks.iter().rposition(|block| block["type"] == "fallback");
        let serving = self
            .targets
            .iter()
            .find(|target| target.deployment["upstreamModelId"] == self.serving)
            .unwrap_or(&self.primary);
        let mut serving_target = engine.native_messages_target(serving);
        serving_target.model = self.serving.clone();
        let mut keys = Vec::new();
        let mut records = Vec::new();
        let mut before = Vec::new();
        for (index, block) in blocks.iter().enumerate() {
            if boundary.is_some_and(|boundary| index <= boundary) && owned(block) {
                continue;
            }
            if owned(block) {
                let (handle, block_digest, echo_prefix_digest) =
                    proof(block, &prefix, &history, &before)?;
                records.push(ContinuationNativeWitnessBlock {
                    lookup_handle: handle,
                    segment_target: serving_target.clone(),
                    block_digest,
                    echo_prefix_digest,
                });
                if let Some(call) = block["id"].as_str().filter(|_| block["type"] == "tool_use") {
                    keys.push(ContinuationLookupKey::ToolCall {
                        call_id: call.into(),
                    });
                }
            }
            before.push(block.clone());
        }
        if records.is_empty() {
            records = self.previous.clone();
        }
        for block in &records {
            keys.push(ContinuationLookupKey::ProviderHandle {
                provider: block.segment_target.provider.clone(),
                handle: block.lookup_handle.clone(),
            });
        }
        if keys.is_empty() {
            self.publish_terminal(response);
            return Ok(());
        }
        let now = (engine.inner.now)();
        let lease = ProviderContinuationLease {
            schema_version: 1,
            lease_id: uuid::Uuid::new_v4().to_string(),
            owner_key: engine.inner.owner.clone(),
            public_model_group: self.namespace.clone(),
            target: serving_target,
            reason: if keys
                .iter()
                .any(|key| matches!(key, ContinuationLookupKey::ToolCall { .. }))
            {
                ContinuationReason::ClientToolCalls
            } else {
                ContinuationReason::ProviderContinuationHandle
            },
            keys,
            replay_items: None,
            native_witness: Some(ContinuationNativeWitness {
                version: 1,
                dispatch_target: engine.native_messages_target(&self.primary),
                authority_digest: engine.inner.catalogue.compiled()["contentDigest"]
                    .as_str()
                    .unwrap_or("")
                    .into(),
                account_digest: digest(&account(&self.primary.deployment))?,
                blocks: records,
            }),
            created_at: now,
            expires_at: now.saturating_add(engine.inner.ttl),
        };
        bounded_lease(&lease)?;
        self.commit_started = true;
        engine.inner.lease_store.put(lease).await?;
        self.publish_terminal(response);
        Ok(())
    }
}

fn bounded_lease(lease: &ProviderContinuationLease) -> Result<(), EngineError> {
    tokedex_core::ir::assert_continuation_native_witness_lease(lease)?;
    let mut value = serde_json::to_value(lease).map_err(|_| config("invalid native custody"))?;
    value["keys"] = json!([]);
    let mut bytes = value.to_string().len() + lease.lease_id.len();
    for key in &lease.keys {
        let id = continuation_key_id(key);
        let json = serde_json::to_string(key).map_err(|_| config("invalid custody key"))?;
        if id.len() > 8192 || json.len() > 8192 {
            return Err(refusal("$.messages", "native custody key exceeds capacity"));
        }
        bytes += id.len() + json.len();
    }
    if lease.keys.is_empty() || lease.keys.len() > 64 || bytes > 64 * 1024 {
        return Err(refusal(
            "$.messages",
            "native custody exceeds bounded capacity",
        ));
    }
    Ok(())
}

pub(crate) fn binds_capability(catalogue: &Catalogue, slice: &Value, capability: &str) -> bool {
    let contracts = &catalogue.registries()["behaviorContract"]["behaviorContracts"];
    slice["effectiveBehaviorBindings"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|binding| {
            contracts
                .as_array()
                .into_iter()
                .flatten()
                .any(|definition| {
                    definition["behaviorContractId"] == binding["behaviorContractId"]
                        && definition["capabilityId"] == capability
                })
        })
}

fn supports_capability(
    catalogue: &Catalogue,
    target: &Target,
    slice: &Value,
    capability: &str,
) -> bool {
    let registry = &catalogue.registries()["behaviorContract"];
    let operation = target.deployment["operations"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|operation| operation["operationId"] == slice["operationId"]);
    slice["effectiveBehaviorBindings"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|binding| {
            registry["behaviorContracts"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|definition| {
                    definition["behaviorContractId"] == binding["behaviorContractId"]
                        && definition["capabilityId"] == capability
                })
                && operation.is_some_and(|operation| {
                    operation["effectiveBehaviorBindings"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|member| member["behaviorContractId"] == binding["behaviorContractId"])
                })
        })
}

/// The fallback model ids one set of named-fallback bindings offers.
fn fallback_target_values(
    catalogue: &Catalogue,
    bindings: &Value,
) -> Result<BTreeSet<String>, EngineError> {
    let registry = &catalogue.registries()["behaviorContract"];
    let named = bindings
        .as_array()
        .into_iter()
        .flatten()
        .filter(|binding| {
            registry["behaviorContracts"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|definition| {
                    definition["behaviorContractId"] == binding["behaviorContractId"]
                        && definition["capabilityId"] == "routing.provider-managed-fallback.named"
                })
        })
        .collect::<Vec<_>>();
    if named.is_empty() {
        return Ok(BTreeSet::new());
    }
    if named.len() != 1 {
        return Err(config("ambiguous provider-managed fallback contract"));
    }
    let parameter = named[0]["parameterBindings"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|parameter| {
            parameter["parameterId"] == "routing.provider-managed-fallback.target-model"
        })
        .ok_or_else(|| config("missing fallback target parameter"))?;
    let domain = registry["parameterDomains"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|domain| {
            domain["parameterDomainId"] == parameter["parameterDomainId"]
                && domain["parameterId"] == parameter["parameterId"]
                && domain["domain"]["kind"] == "enum"
        })
        .ok_or_else(|| config("invalid fallback target domain"))?;
    let raw = domain["domain"]["values"]
        .as_array()
        .ok_or_else(|| config("missing fallback target values"))?;
    let unique = raw
        .iter()
        .filter_map(Value::as_str)
        .collect::<BTreeSet<_>>();
    if raw.is_empty() || unique.len() != raw.len() {
        return Err(config(
            "fallback target domain must be nonempty and distinct",
        ));
    }
    domain["domain"]["values"]
        .as_array()
        .ok_or_else(|| config("missing fallback target values"))?
        .iter()
        .map(|value| {
            value
                .as_str()
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| config("invalid fallback model identity"))
        })
        .collect()
}
fn member_fallback_operation<'a>(
    catalogue: &'a Catalogue,
    slice: &Value,
    id: &str,
) -> Result<&'a Value, EngineError> {
    let deployment = catalogue
        .deployment(id)
        .ok_or_else(|| config("missing fallback group member"))?;
    deployment["operations"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|operation| operation["operationId"] == slice["operationId"])
        .ok_or_else(|| config("missing fallback group operation"))
}
/// A Group offers the named targets its selection admits that some member
/// offers; a request naming one goes only through a member offering it.
fn native_fallback_targets(
    catalogue: &Catalogue,
    target: &Target,
    slice: &Value,
) -> Result<BTreeSet<String>, EngineError> {
    let allowed = fallback_target_values(catalogue, &slice["effectiveBehaviorBindings"])?;
    let mut offered = BTreeSet::new();
    for id in target.group["deploymentIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        let operation = member_fallback_operation(catalogue, slice, id)?;
        offered.extend(fallback_target_values(
            catalogue,
            &operation["effectiveBehaviorBindings"],
        )?);
    }
    Ok(allowed.intersection(&offered).cloned().collect())
}
/// The targets the member's own operation offers.
fn member_fallback_targets(
    catalogue: &Catalogue,
    target: &Target,
    slice: &Value,
) -> Result<BTreeSet<String>, EngineError> {
    let operation = target.deployment["operations"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|operation| operation["operationId"] == slice["operationId"])
        .ok_or_else(|| config("missing fallback group operation"))?;
    fallback_target_values(catalogue, &operation["effectiveBehaviorBindings"])
}
/// Where a request's provider-managed fallback refuses this member, when
/// the Group offers that fallback through another member only. Such a
/// member is passed over, and the request is refused only when no member
/// offers it.
fn fallback_passed_over(
    catalogue: &Catalogue,
    target: &Target,
    slice: &Value,
    snapshot: &MessagesRequestSnapshot,
) -> Result<Option<(String, &'static str)>, EngineError> {
    if target.custom.is_some()
        || target.group["clientDialectId"] != "anthropic.messages"
        || slice["providerDialectId"] != "anthropic.messages"
    {
        return Ok(None);
    }
    match snapshot.fallback_intent() {
        Some(MessagesFallbackIntent::Named(entries)) => {
            let allowed = native_fallback_targets(catalogue, target, slice)?;
            let own = member_fallback_targets(catalogue, target, slice)?;
            for (index, entry) in entries.iter().enumerate() {
                let candidates: Vec<_> = catalogue.compiled()["deployments"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|deployment| {
                        deployment["enabled"] == true
                            && deployment["upstreamModelId"] == entry["model"]
                    })
                    .collect();
                let named: BTreeSet<_> = candidates
                    .iter()
                    .filter_map(|deployment| deployment["modelId"].as_str())
                    .filter(|model| allowed.contains(*model))
                    .collect();
                // Another ProviderAPI may name the same model otherwise:
                // a member with no deployment of this name on its own
                // account cannot serve it, and is passed over too.
                let local = candidates
                    .iter()
                    .any(|deployment| same_account(&target.deployment, deployment));
                if !named.is_empty() && (!local || named.iter().all(|model| !own.contains(*model)))
                {
                    return Ok(Some((
                        format!("$.fallbacks[{index}].model"),
                        "fallback target is not in the reviewed model domain",
                    )));
                }
            }
            Ok(None)
        }
        Some(MessagesFallbackIntent::Default) => {
            let capability = "routing.provider-managed-fallback.default";
            let registry = &catalogue.registries()["behaviorContract"];
            let group_offers = slice["effectiveBehaviorBindings"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|binding| {
                    registry["behaviorContracts"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|definition| {
                            definition["behaviorContractId"] == binding["behaviorContractId"]
                                && definition["capabilityId"] == capability
                        })
                });
            Ok(
                (group_offers && !supports_capability(catalogue, target, slice, capability)).then(
                    || {
                        (
                            "$.fallbacks".to_owned(),
                            "provider-managed default policy is not reviewed",
                        )
                    },
                ),
            )
        }
        _ => Ok(None),
    }
}

#[cfg(test)]
mod member_fallback_tests {
    use super::*;

    /// An installed Messages member offering a named fallback, its Group, and
    /// one of its targets on its own account.
    fn installed() -> (&'static Catalogue, Value, Value, Value) {
        let catalogue = Catalogue::bundled().unwrap();
        let named = |operation: &Value| {
            !fallback_target_values(catalogue, &operation["effectiveBehaviorBindings"])
                .unwrap()
                .is_empty()
        };
        let group = catalogue.compiled()["deploymentGroups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|group| {
                group["enabled"] == true
                    && group["clientDialectId"] == "anthropic.messages"
                    && group["operations"][0]["providerDialectId"] == "anthropic.messages"
                    && group["deploymentIds"].as_array().unwrap().len() == 1
                    && named(&group["operations"][0])
            })
            .unwrap()
            .clone();
        let primary = catalogue
            .deployment(group["deploymentIds"][0].as_str().unwrap())
            .unwrap()
            .clone();
        let target = Target {
            deployment: primary.clone(),
            group: group.clone(),
            custom: None,
            fallback_path: Vec::new(),
            ranked_effort: Default::default(),
        };
        let offered =
            member_fallback_targets(catalogue, &target, &target.group["operations"][0]).unwrap();
        let fallback = catalogue.compiled()["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|deployment| {
                deployment["enabled"] == true
                    && offered.contains(deployment["modelId"].as_str().unwrap_or(""))
                    && same_account(&primary, deployment)
            })
            .unwrap()
            .clone();
        (catalogue, group, primary, fallback)
    }

    fn member(group: &Value, deployment: Value) -> Target {
        Target {
            deployment,
            group: group.clone(),
            custom: None,
            fallback_path: Vec::new(),
            ranked_effort: Default::default(),
        }
    }

    fn naming(fallback: &Value) -> MessagesRequestSnapshot {
        MessagesRequestSnapshot::decode(&json!({"model":"fixture","max_tokens":128,"messages":[{"role":"user","content":"hello"}],"fallbacks":[{"model":fallback["upstreamModelId"]}]})).unwrap()
    }

    #[test]
    fn a_fallback_chain_keeps_stop_sequences_only_on_models_that_end_just_their_answer() {
        let (_, group, primary, _) = installed();
        let reviewed = |answer_only: bool| {
            let mut deployment = primary.clone();
            for operation in deployment["operations"].as_array_mut().unwrap() {
                let operation = operation.as_object_mut().unwrap();
                operation.remove("stopSequencesAnswerOnly");
                if answer_only {
                    operation.insert("stopSequencesAnswerOnly".into(), json!(true));
                }
            }
            member(&group, deployment)
        };
        assert!(refuse_fallback_stop(Kind::Named, &reviewed(true)).is_ok());
        let refused = |kind: Kind, answer_only: bool| {
            refuse_fallback_stop(kind, &reviewed(answer_only))
                .unwrap_err()
                .to_string()
        };
        for message in [
            refused(Kind::Named, false),
            // The provider picks a default or credited target, so no reviewed fact covers it.
            refused(Kind::Default, true),
            refused(Kind::Credit, true),
        ] {
            assert!(
                message.contains("stop sequences with provider-managed fallback"),
                "{message}"
            );
        }
    }

    #[test]
    fn a_member_without_the_named_fallback_is_passed_over_before_any_account_match() {
        // As with a host on its own ProviderTenant and credential that has no
        // named fallback: it is passed over, never a veto, at the target's path.
        let (catalogue, group, primary, fallback) = installed();
        let mut other = primary.clone();
        other["deploymentId"] = json!("fixture-unoffering");
        other["providerTenantId"] = json!("fixture-unoffering-tenant");
        other["credentialResolverRef"]["reference"] = json!("FIXTURE_UNOFFERING_KEY");
        for operation in other["operations"].as_array_mut().unwrap() {
            let bindings = operation["effectiveBehaviorBindings"].clone();
            operation["effectiveBehaviorBindings"] = json!(
                bindings
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(
                        |binding| fallback_target_values(catalogue, &json!([binding]))
                            .unwrap()
                            .is_empty()
                    )
                    .collect::<Vec<_>>()
            );
        }
        let snapshot = naming(&fallback);
        assert_eq!(
            fallback_passed_over(
                catalogue,
                &member(&group, other),
                &group["operations"][0],
                &snapshot
            )
            .unwrap(),
            Some((
                "$.fallbacks[0].model".to_owned(),
                "fallback target is not in the reviewed model domain"
            ))
        );
        assert_eq!(
            fallback_passed_over(
                catalogue,
                &member(&group, primary),
                &group["operations"][0],
                &snapshot
            )
            .unwrap(),
            None
        );
    }

    #[test]
    fn a_member_naming_the_target_otherwise_on_its_own_api_is_passed_over() {
        // Another ProviderAPI offers the same model under another upstream
        // name: a request using this API's name has no match there.
        let (catalogue, group, primary, fallback) = installed();
        let mut other = primary.clone();
        other["deploymentId"] = json!("fixture-other-api");
        other["providerApiId"] = json!("fixture-other-api");
        let snapshot = naming(&fallback);
        assert!(
            fallback_passed_over(
                catalogue,
                &member(&group, other),
                &group["operations"][0],
                &snapshot
            )
            .unwrap()
            .is_some()
        );
        // Without it, the request still reaches the member it names locally.
        assert_eq!(
            fallback_passed_over(
                catalogue,
                &member(&group, primary),
                &group["operations"][0],
                &snapshot
            )
            .unwrap(),
            None
        );
    }
}
