//! Candidate selection, fallback traversal, and file/continuation affinity.
use crate::admission::{SchemaDelivery, requested_input_capabilities, schema_delivery};
use crate::catalogue::{member_slice, single_wire_operation};
use crate::config::{CallOptions, CustomModel, CustomProtocol};
use crate::engine::CompiledEngine;
use crate::error::{EngineError, GatewayErrorKind, config, gateway};
use crate::provider_pin::PROVIDER_PIN_HEADER;
use crate::strategy;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use tokedex_catalogue::Catalogue;
use tokedex_core::errors::RouterError;

const PASSTHROUGH_MESSAGES_DEFAULT_OUTPUT: u32 = 4096;
const PASSTHROUGH_APIS: [&str; 3] = [
    "openai.chat-completions",
    "openai.responses",
    "anthropic.messages",
];

#[derive(Clone)]
pub(super) struct Target {
    pub(super) deployment: Value,
    pub(super) group: Value,
    pub(super) custom: Option<CustomModel>,
    pub(super) fallback_path: Vec<(String, String)>,
    pub(super) ranked_effort: strategy::RankedEffort,
}

pub(super) fn honouring_first(
    catalogue: &Catalogue,
    targets: Vec<Target>,
    request: &Value,
) -> Vec<Target> {
    let schema =
        request.pointer("/text/format/type").and_then(Value::as_str) == Some("json_schema");
    let budget = !request["reasoning"]["budgetTokens"].is_null();
    let echo = targets
        .iter()
        .any(|target| crate::response_projection::chat_member_keeps_echo(&target.group, request));
    let detail = tokedex_core::canonical_execution::asks_image_detail(request);
    if !schema && !budget && !echo && !detail {
        return targets;
    }
    let best_effort = |target: &Target| {
        request["fidelity"].as_str().or_else(|| {
            target
                .slice()
                .ok()
                .and_then(|slice| slice["fidelityAdmission"]["defaultMode"].as_str())
        }) == Some("best_effort")
    };
    let honoured = |target: &Target| {
        let schema_honoured = schema
            && crate::catalogue::deployment_operation(&target.deployment).is_ok_and(|operation| {
                crate::catalogue::exact_chat_control_features(
                    catalogue,
                    &operation["effectiveBehaviorBindings"],
                )
                .contains("operational.json-schema-format")
                    && schema_delivery(request, target, operation, true) != SchemaDelivery::Loss
            });
        let budget_fact = &target.deployment["native"]["messagesWire"]["thinkingBudget"];
        (
            schema_honoured,
            budget && budget_fact != "ignored" && budget_fact != "absent",
            echo && target
                .slice()
                .is_ok_and(|slice| slice["providerDialectId"] == "openai.chat-completions"),
            detail
                && target.slice().is_ok_and(|slice| {
                    !matches!(
                        slice["providerDialectId"].as_str(),
                        Some("anthropic.messages" | "google.generate-content")
                    )
                }),
        )
    };
    let mut runs: Vec<Vec<Target>> = Vec::new();
    for target in targets {
        match runs.last_mut() {
            Some(run)
                if run[0].group["groupId"] == target.group["groupId"]
                    && run[0].fallback_path == target.fallback_path =>
            {
                run.push(target);
            }
            _ => runs.push(vec![target]),
        }
    }
    runs.into_iter()
        .flat_map(|mut run| {
            if best_effort(&run[0]) {
                run.sort_by_cached_key(|target| std::cmp::Reverse(honoured(target)));
            }
            run
        })
        .collect()
}

impl Target {
    pub(super) fn emulates_stops(&self) -> bool {
        self.slice()
            .is_ok_and(|slice| crate::stop_emulation::emulates_member(&self.deployment, slice))
    }

    /// Runtime-built custom Groups name no members, so their one slice serves.
    pub(super) fn slice(&self) -> Result<&Value, EngineError> {
        if self.custom.is_some() {
            return single_wire_operation(&self.group);
        }
        member_slice(&self.group, &self.deployment)
    }

    pub(super) fn replay_ttl(&self, storage_ttl: u64) -> u64 {
        // Stored before the turn that replays it picks a member, so the shortest applies.
        self.group["operations"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|slice| slice["replayRetentionMs"].as_u64())
            .fold(storage_ttl, u64::min)
    }

    pub(super) fn group_attempt_limit(&self) -> usize {
        self.group["routing"]["maxTotalNativeAttempts"]
            .as_u64()
            .unwrap_or(1) as usize
    }

    pub(super) fn candidate_id(&self) -> &str {
        self.fallback_path
            .first()
            .map(|(root, _)| root.as_str())
            .unwrap_or_else(|| self.group["groupId"].as_str().unwrap_or(""))
    }

    /// An undeclared Messages model needs a wire default even without a model ceiling.
    pub(super) fn passthrough_messages_output_default(&self) -> Option<u64> {
        let custom = self
            .custom
            .as_ref()
            .filter(|_| self.deployment["limits"]["maxOutputTokens"].is_null())?;
        match custom.native_protocol() {
            CustomProtocol::Messages {
                max_output_tokens, ..
            } if *max_output_tokens > 0 => Some((*max_output_tokens).into()),
            _ => None,
        }
    }
}

pub(super) struct UnlistedRoute {
    initial: Vec<Target>,
    alternatives: Vec<Target>,
    excluded: Vec<String>,
}

impl UnlistedRoute {
    /// A continuation can choose its original API even if another API is now
    /// preferred for the call's client projection.
    fn bound(&self, deployment: &str, group: Option<&str>) -> Vec<Target> {
        self.initial
            .iter()
            .chain(&self.alternatives)
            .find(|target| {
                target.deployment["deploymentId"] == deployment
                    && group.is_none_or(|id| target.group["groupId"] == id)
            })
            .cloned()
            .into_iter()
            .collect()
    }

    pub(super) fn initial(&self, require: bool) -> Result<Vec<Target>, EngineError> {
        if require && self.initial.is_empty() {
            return Err(gateway(
                GatewayErrorKind::NotFound,
                &format!(
                    "no provider can serve this unlisted model: {}",
                    self.excluded.join("; ")
                ),
            ));
        }
        Ok(self.initial.clone())
    }
}

pub(super) fn prefer_context_fits(
    targets: &mut Vec<Target>,
    body: &Value,
    request: &tokedex_core::ir::CanonicalResponseRequest,
) {
    fn without_state(node: &Value) -> bool {
        node.get("providerState").is_none() && node.get("extensions").is_none()
    }
    fn text_parts(parts: &Value, types: &[&str]) -> bool {
        parts.as_array().is_some_and(|parts| {
            parts.iter().all(|part| {
                part["type"]
                    .as_str()
                    .is_some_and(|kind| types.contains(&kind))
                    && without_state(part)
            })
        })
    }
    fn text(content: &Value) -> bool {
        content.is_string() || text_parts(content, &["input_text", "output_text"])
    }
    // Messages, function calls and their text results, and reasoning without
    // encrypted or replay state; the estimator skips opaque state and not media.
    fn text_item(item: &Value) -> bool {
        without_state(item)
            && match item["type"].as_str() {
                Some("message") => text(&item["content"]),
                Some("function_call") => true,
                Some("function_call_output") => text(&item["output"]),
                Some("reasoning") => {
                    item["encryptedContent"].is_null()
                        && text_parts(&item["content"], &["reasoning_text"])
                        && text_parts(&item["summary"], &["summary_text"])
                }
                _ => false,
            }
    }
    fn plain_text(value: &Value) -> bool {
        value.is_null()
            || value.is_string()
            || value
                .as_array()
                .is_some_and(|items| items.iter().all(text_item))
    }
    if targets.len() < 2
        || [
            "previousResponseId",
            "conversation",
            "prompt",
            "contextManagement",
        ]
        .iter()
        .any(|key| !body[key].is_null())
        || body.get("providerOptions").is_some()
        || body.get("extensions").is_some()
        || !plain_text(&body["input"])
        || !plain_text(&body["instructions"])
        || body["tools"].as_array().is_some_and(|tools| {
            tools.iter().any(|tool| {
                tool["type"] != "function" || tokedex_codecs::canonical::extends_tool(tool)
            })
        })
    {
        return;
    }
    let window = |target: &Target| target.deployment["limits"]["contextWindowTokens"].as_u64();
    let mut required = None;
    // A Group advertises its largest window, so a member the request does not
    // fit is dropped, unless it fits none of the Group's members.
    let mut keep = vec![true; targets.len()];
    let mut offset = 0;
    for group in targets.chunk_by(|a, b| {
        a.group["groupId"] == b.group["groupId"] && a.fallback_path == b.fallback_path
    }) {
        let start = offset;
        offset += group.len();
        if group.iter().any(|member| window(member).is_none())
            || group
                .iter()
                .all(|member| window(member) == window(&group[0]))
        {
            continue;
        }
        let required = *required.get_or_insert_with(|| {
            tokedex_core::canonical_execution::estimate_canonical_input_tokens(request) as f64
                + body["maxOutputTokens"].as_f64().unwrap_or_default()
        });
        let fits = group
            .iter()
            .map(|member| window(member).is_some_and(|tokens| (tokens as f64) >= required))
            .collect::<Vec<_>>();
        if fits.contains(&true) {
            keep[start..offset].copy_from_slice(&fits);
        }
    }
    let mut flags = keep.into_iter();
    targets.retain(|_| flags.next().unwrap_or(true));
}

/// Keep the authored group, strategy and member selections as intersections.
pub(super) fn provider_layers<'a>(model_group: &'a Value, member_id: &Value) -> Vec<&'a Value> {
    fn visit<'a>(predicate: &'a Value, layers: &mut Vec<&'a Value>) {
        if let Some(children) = predicate["and"].as_array() {
            for child in children {
                visit(child, layers);
            }
        } else if let Some(selection) = predicate.get("provider") {
            layers.push(&selection["in"]);
        }
    }
    let mut layers = Vec::new();
    layers.extend(model_group.get("providers"));
    for step in model_group["modelGroupStrategy"]["strategy"]["pipeline"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if let Some(filter) = step.get("filter") {
            visit(filter, &mut layers);
        }
    }
    if let Some(member) = model_group["models"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|member| &member["modelId"] == member_id)
    {
        layers.extend(member.get("providers"));
    }
    layers
}

pub(super) fn provider_allowed(layers: &[&Value], deployment: &Value) -> bool {
    layers.iter().all(|layer| {
        layer
            .as_array()
            .is_some_and(|providers| providers.contains(&deployment["providerId"]))
    })
}

pub(super) fn provider_confined(model: &str) -> EngineError {
    let mut issue = tokedex_core::ir::unsupported(
        "$.model",
        &format!("provider limit: router {model} provider limit"),
        None,
    );
    issue.code = Some("router.provider.confined".into());
    RouterError::FidelityError(tokedex_core::errors::FidelityError::new(
        vec![issue],
        tokedex_core::errors::FidelityPhase::Request,
    ))
    .into()
}

impl CompiledEngine {
    pub(super) fn model_group(&self, model: &str) -> Option<&Value> {
        self.inner
            .catalogue
            .model_groups()
            .iter()
            .find(|g| g["publicModelId"] == model && g["enabled"] == true)
    }

    fn candidate_provider_layers(&self, model: &str, member_id: &Value) -> Vec<&Value> {
        self.model_group(model)
            .map(|group| provider_layers(group, member_id))
            .unwrap_or_default()
    }

    fn scoped_group(&self, group: &Value, layers: &[&Value]) -> Value {
        let mut group = group.clone();
        if !layers.is_empty()
            && let Some(ids) = group["deploymentIds"].as_array_mut()
        {
            ids.retain(|id| {
                id.as_str()
                    .and_then(|id| self.inner.catalogue.deployment(id))
                    .is_some_and(|d| provider_allowed(layers, d))
            });
        }
        group
    }

    pub(super) fn root_groups(
        &self,
        model: &str,
        chat: bool,
        client_dialect: Option<&str>,
    ) -> Result<Vec<Value>, EngineError> {
        let order = if chat {
            [
                "openai.chat-completions",
                "openai.responses",
                "anthropic.messages",
                "google.generate-content",
            ]
        } else {
            [
                "openai.responses",
                "openai.chat-completions",
                "anthropic.messages",
                "google.generate-content",
            ]
        };
        let mut selected = Vec::new();
        for dialect in order {
            if client_dialect.is_some_and(|expected| dialect != expected) {
                continue;
            }
            selected = self
                .inner
                .catalogue
                .groups_for_model(model)
                .filter(|g| {
                    g["clientDialectId"] == dialect
                        && g["enabled"] == true
                        && g["addressable"] != false
                })
                .cloned()
                .collect();
            if !selected.is_empty() {
                break;
            }
            if let Some(model_group) = self.model_group(model)
                && let Some(cell) = model_group["clientDialects"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|cell| cell["clientDialectId"] == dialect)
            {
                selected = cell["candidates"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|candidate| {
                        self.inner
                            .catalogue
                            .deployment_group(candidate["groupId"].as_str()?)
                            .filter(|g| g["enabled"] == true)
                            .map(|group| {
                                self.scoped_group(
                                    group,
                                    &provider_layers(model_group, &group["canonicalModelId"]),
                                )
                            })
                    })
                    .collect();
                if !selected.is_empty() {
                    selected.retain(|group| {
                        group["deploymentIds"]
                            .as_array()
                            .is_some_and(|ids| !ids.is_empty())
                    });
                    if selected.is_empty() {
                        return Err(provider_confined(model));
                    }
                    break;
                }
            }
        }
        Ok(selected)
    }

    pub(super) fn targets_for_dialect(
        &self,
        model: &str,
        chat: bool,
        request: Option<&Value>,
        pinned: Option<Option<&str>>,
        client_dialect: Option<&str>,
        native_default: Option<&str>,
    ) -> Result<Vec<Target>, EngineError> {
        self.select_targets(
            model,
            chat,
            request,
            pinned,
            client_dialect,
            native_default,
            false,
            Some(&|deployment| {
                pinned
                    .flatten()
                    .is_none_or(|id| deployment["deploymentId"] == id)
                    && self.credential_ready(deployment)
            }),
        )
    }

    pub(super) fn count_targets(
        &self,
        model: &str,
        request: &Value,
        dialect: Option<&str>,
        providers: Option<&[String]>,
    ) -> Result<Vec<Target>, EngineError> {
        let ready = |deployment: &Value| {
            self.credential_ready(deployment)
                && providers.is_none_or(|ids| {
                    ids.iter()
                        .any(|id| deployment["providerId"].as_str() == Some(id.as_str()))
                })
        };
        self.select_targets(
            model,
            false,
            Some(request),
            None,
            dialect,
            None,
            true,
            Some(&ready),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn select_targets(
        &self,
        model: &str,
        chat: bool,
        request: Option<&Value>,
        pinned: Option<Option<&str>>,
        client_dialect: Option<&str>,
        native_default: Option<&str>,
        count: bool,
        ready: Option<&dyn Fn(&Value) -> bool>,
    ) -> Result<Vec<Target>, EngineError> {
        if let Some(custom_group) = self.inner.custom.get(model) {
            let dialects = custom_group.dialects();
            let preferred = if chat {
                "openai.chat-completions"
            } else {
                "openai.responses"
            };
            let client = client_dialect.unwrap_or_else(|| {
                if custom_group.routing.is_some() && dialects.contains(&preferred) {
                    preferred
                } else {
                    dialects[0]
                }
            });
            if !dialects.contains(&client) {
                if let Some(request) = request {
                    tokedex_codecs::public_wire::web_search::refuse_hosted_search(request)?;
                }
                return Err(gateway(
                    GatewayErrorKind::BadRequest,
                    "model is not installed for this client dialect",
                ));
            }
            if custom_group.is_hosted() {
                let mut targets = Vec::new();
                'members: for member in custom_group
                    .members
                    .iter()
                    .filter(|member| custom_client_dialects(member).contains(&client))
                {
                    let provider = member.provider.as_deref().expect("hosted group member");
                    let kind = HostedModelKind::Declared;
                    if matches!(
                        member.native_protocol(),
                        CustomProtocol::Messages {
                            max_output_tokens: 0,
                            ..
                        }
                    ) && request.is_some_and(|body| body["maxOutputTokens"].is_null())
                        && !count
                    {
                        for protocol in [CustomProtocol::Responses, CustomProtocol::ChatCompletions]
                        {
                            let api = protocol.dialect();
                            if let Ok(template) =
                                provider_hosted_template(&self.inner.catalogue, provider, api, kind)
                            {
                                let alternate = member.clone().with_protocol(protocol);
                                let mut target = provider_hosted_target(
                                    &self.inner.catalogue,
                                    &alternate,
                                    client,
                                    kind,
                                    template,
                                )?;
                                target.deployment["apiSelection"] = json!(format!(
                                    "{api} because Messages requires an output limit"
                                ));
                                targets.push(target);
                                continue 'members;
                            }
                        }
                        // A Messages-only member cannot generate without a limit.
                        // Other members of the Group may still serve the request.
                        continue;
                    }
                    let template = provider_hosted_template(
                        &self.inner.catalogue,
                        provider,
                        member.native_protocol().dialect(),
                        kind,
                    )?;
                    targets.push(provider_hosted_target(
                        &self.inner.catalogue,
                        member,
                        client,
                        kind,
                        template,
                    )?);
                }
                if targets.is_empty() {
                    return Err(gateway(
                        GatewayErrorKind::BadRequest,
                        "Messages needs max_tokens on this call or a declared output limit",
                    ));
                }
                return Ok(targets);
            }
            let custom = &custom_group.members[0];
            let dialect = custom.native_protocol().dialect();
            let mut deployment = json!({"deploymentId":custom_target_id(custom),"providerId":"openai-compatible","upstreamModelId":custom.upstream_model.as_deref().unwrap_or(model),"providerApiOrigin":custom_origin(&custom.base_url),"limits":{"maxNativeAttempts":1},"operations":[{"providerDialectId":dialect,"authProfileId":"none","continuationPolicyId":"canonical-history","continuationDomainId":format!("{dialect}.conversation")}]});
            if let CustomProtocol::Messages {
                max_output_tokens, ..
            } = *custom.native_protocol()
            {
                deployment["native"] = json!({"messagesWire": {
                    "midConversationSystem":"absent", "thinkingBlock":"accepted",
                    "adaptiveThinking":"accepted", "outputEffort":"accepted", "disabledThinking":"accepted"
                }});
                deployment["limits"]["maxOutputTokens"] = json!(max_output_tokens);
            }
            // Chat callers choose the fidelity mode; other protocols are strict-only.
            let fidelity = if *custom.native_protocol() == CustomProtocol::ChatCompletions {
                json!({"defaultMode":"strict"})
            } else {
                json!({"defaultMode":"strict","requestModes":["strict"]})
            };
            let group = json!({"groupId":format!("custom:{model}"),"publicModelId":model,"clientDialectId":dialect,"operations":[{"fidelityAdmission":fidelity}],"totalNativeAttemptCeiling":1,"routing":{"maxTotalNativeAttempts":1,"withinGroupRetryableFailureClasses":[]}});
            return Ok(vec![Target {
                deployment,
                group,
                custom: Some(custom.clone()),
                fallback_path: Vec::new(),
                ranked_effort: Default::default(),
            }]);
        }
        let selected = self.root_groups(model, chat, client_dialect)?;
        let model_group = self.model_group(model);
        let selected = if let Some(model_group) = model_group {
            let mut ranked = strategy::rank(
                &self.inner.catalogue,
                model_group,
                selected,
                if count { None } else { request },
                (pinned, native_default),
                if count { None } else { ready },
                |group, request| {
                    self.prepare_group_ranking_request(
                        group,
                        request,
                        client_dialect == Some("anthropic.messages"),
                    )
                },
            )?;
            if count {
                // Counting uses the first qualifying authored member and does not use generation preferences.
                ranked.sort_by_cached_key(|entry| {
                    model_group["models"].as_array().and_then(|members| {
                        members
                            .iter()
                            .position(|m| m["modelId"] == entry.group["canonicalModelId"])
                    })
                });
            }
            ranked
        } else {
            selected
                .into_iter()
                .map(|group| strategy::RankedGroup {
                    group,
                    effort: Default::default(),
                })
                .collect()
        };
        let mut targets = Vec::new();
        for ranked in selected {
            let mut group = ranked.group;
            if model_group.is_none() {
                if let Some(alternate) =
                    self.alternate_transport(&group, pinned.flatten(), ready)?
                {
                    group = alternate.clone();
                }
                if let Some(request) = request {
                    self.route_input_capabilities(&mut group, request)?;
                }
            }
            for id in group["deploymentIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if let Some(deployment) = self
                    .inner
                    .catalogue
                    .deployment(id)
                    .filter(|d| d["enabled"] == true)
                {
                    targets.push(Target {
                        deployment: deployment.clone(),
                        group: group.clone(),
                        custom: None,
                        fallback_path: Vec::new(),
                        ranked_effort: ranked.effort.clone(),
                    });
                }
            }
        }
        if targets.is_empty() {
            return Err(gateway(
                GatewayErrorKind::NotFound,
                "model is not served by this Router with the available credentials",
            ));
        }
        Ok(targets)
    }

    pub(super) fn with_fallback_targets(&self, model: &str, targets: Vec<Target>) -> Vec<Target> {
        fn walk(
            engine: &CompiledEngine,
            group: &Value,
            path: &[(String, String)],
            seen: &mut BTreeSet<String>,
            layers: &[&Value],
            effort: &strategy::RankedEffort,
            output: &mut Vec<Target>,
        ) {
            let id = group["groupId"].as_str().unwrap_or("").to_owned();
            if !seen.insert(id.clone()) {
                return;
            }
            for rule in group["routing"]["fallbackRules"]
                .as_array()
                .into_iter()
                .flatten()
            {
                let Some(class) = rule["failureClassId"].as_str() else {
                    continue;
                };
                for next_id in rule["fallbackGroupIds"].as_array().into_iter().flatten() {
                    let Some(next) = next_id
                        .as_str()
                        .and_then(|id| engine.inner.catalogue.deployment_group(id))
                        .filter(|next| next["enabled"] == true)
                    else {
                        continue;
                    };
                    if seen.contains(next["groupId"].as_str().unwrap_or("")) {
                        continue;
                    }
                    let next = engine.scoped_group(next, layers);
                    if next["deploymentIds"].as_array().is_none_or(Vec::is_empty) {
                        continue;
                    }
                    let mut next_path = path.to_vec();
                    next_path.push((id.clone(), class.to_owned()));
                    for deployment_id in next["deploymentIds"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                    {
                        if let Some(deployment) = engine
                            .inner
                            .catalogue
                            .deployment(deployment_id)
                            .filter(|deployment| deployment["enabled"] == true)
                        {
                            output.push(Target {
                                deployment: deployment.clone(),
                                group: next.clone(),
                                custom: None,
                                fallback_path: next_path.clone(),
                                ranked_effort: effort.clone(),
                            });
                        }
                    }
                    walk(engine, &next, &next_path, seen, layers, effort, output);
                }
            }
            seen.remove(&id);
        }
        let mut output = Vec::new();
        let mut groups: Vec<Vec<Target>> = Vec::new();
        for target in targets {
            if let Some(group) = groups
                .iter_mut()
                .find(|group| group[0].group["groupId"] == target.group["groupId"])
            {
                group.push(target);
            } else {
                groups.push(vec![target]);
            }
        }
        for group in groups {
            // Without an authored fallback edge the walk cannot add targets.
            // Retain the entire group, including its own alternate deployments.
            if group[0].group["routing"]["fallbackRules"]
                .as_array()
                .is_none_or(Vec::is_empty)
            {
                output.extend(group);
                continue;
            }
            let root = group[0].group.clone();
            let effort = group[0].ranked_effort.clone();
            output.extend(group);
            let layers = self.candidate_provider_layers(model, &root["canonicalModelId"]);
            walk(
                self,
                &root,
                &[],
                &mut BTreeSet::new(),
                &layers,
                &effort,
                &mut output,
            );
        }
        output
    }

    /// Raw native history has no authenticated deployment ID. Consider
    /// every eligible issuer before credentials or ranking narrow the route.
    pub(super) fn check_search_origin(
        &self,
        model: &str,
        client: Option<&str>,
        providers: Option<&[String]>,
    ) -> Result<(), EngineError> {
        let mut roots = self.root_groups(model, false, client)?;
        if self.model_group(model).is_none() {
            for root in roots.clone() {
                let routing = &root["routing"];
                for id in routing["capabilityRoutes"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|route| &route["groupId"])
                    .chain(routing.get("whenUnavailableGroupId"))
                {
                    if let Some(helper) = self.enabled_capability_group(&root, id)? {
                        roots.push(helper.clone());
                    }
                }
            }
        }
        let mut issuers = BTreeSet::new();
        for group in self.reachable_groups(model, roots) {
            for id in group["deploymentIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                let Some(deployment) = self.catalogue().deployment(id) else {
                    continue;
                };
                if deployment["enabled"] != true
                    || providers.is_some_and(|pin| {
                        !pin.iter().any(|p| deployment["providerId"] == p.as_str())
                    })
                {
                    continue;
                }
                let slice = member_slice(&group, deployment)?;
                if deployment["operations"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|op| {
                        op["providerDialectId"] == "anthropic.messages"
                            && op["operationId"] == slice["operationId"]
                            && op["fidelityAdmission"]["degradationDecisions"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .any(|rule| {
                                    rule["clientDialectId"] == group["clientDialectId"]
                                        && rule["resultContract"]["reportCode"]
                                            == "provider.degradation.hosted_web_search_translated"
                                })
                    })
                {
                    issuers.insert(id.to_owned());
                    if issuers.len() > 1 {
                        return Err(crate::search_replay::refused().into());
                    }
                }
            }
        }
        Ok(())
    }

    fn reachable_groups(&self, model: &str, roots: Vec<Value>) -> Vec<Value> {
        let mut pending: Vec<_> = roots
            .into_iter()
            .map(|root| {
                let layers = self.candidate_provider_layers(model, &root["canonicalModelId"]);
                (root, layers)
            })
            .collect();
        let mut seen = BTreeSet::new();
        let mut reached = Vec::new();
        while let Some((group, layers)) = pending.pop() {
            if group["enabled"] != true
                || group["deploymentIds"].as_array().is_none_or(Vec::is_empty)
                || !seen.insert(group["groupId"].as_str().unwrap_or("").to_owned())
            {
                continue;
            }
            for rule in group["routing"]["fallbackRules"]
                .as_array()
                .into_iter()
                .flatten()
            {
                for id in rule["fallbackGroupIds"].as_array().into_iter().flatten() {
                    if let Some(next) = id
                        .as_str()
                        .and_then(|id| self.inner.catalogue.deployment_group(id))
                    {
                        pending.push((self.scoped_group(next, &layers), layers.clone()));
                    }
                }
            }
            reached.push(group);
        }
        reached
    }
    pub(super) fn bind_file_references(
        &self,
        model: &str,
        selection: (bool, Option<&str>),
        request: &Value,
        targets: &mut Vec<Target>,
        pinned: bool,
        providers: Option<&[String]>,
    ) -> Result<(), EngineError> {
        let (chat, client_dialect) = selection;
        use tokedex_codecs::file_reference::{carries_file_reference, requested_file_references};
        let references = requested_file_references(request);
        if references.is_empty() {
            return Ok(());
        }
        // A provider the request's pin leaves out holds none of its files; an unknown id in
        // the pin is refused as one, before any file is judged.
        if let Some(pin) = providers {
            self.refuse_unknown_providers(pin, crate::provider_pin::PROVIDER_PIN_HEADER)?;
        }
        let refusal = |code: &str, reason: &str| {
            let mut issue = tokedex_core::ir::unsupported(
                &references[0].path,
                "provider file reference",
                Some(reason),
            );
            issue.code = Some(code.into());
            if references.len() > 1 {
                issue.related_paths = Some(
                    references
                        .iter()
                        .skip(1)
                        .map(|reference| reference.path.clone())
                        .collect(),
                );
            }
            EngineError::from(RouterError::FidelityError(
                tokedex_core::errors::FidelityError::new(
                    vec![issue],
                    tokedex_core::errors::FidelityPhase::Request,
                ),
            ))
        };
        let mut roots = self.root_groups(model, chat, client_dialect)?;
        if self.model_group(model).is_none() {
            for group in &mut roots {
                self.route_input_capabilities(group, request)?;
            }
        }
        let mut accounts = BTreeSet::new();
        let mut carriers = BTreeSet::new();
        let mut candidates = Vec::new();
        for group in self.reachable_groups(model, roots) {
            for id in group["deploymentIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                let Some(deployment) = self.inner.catalogue.deployment(id).filter(|deployment| {
                    deployment["enabled"] == true
                        && providers.is_none_or(|pin| {
                            pin.iter().any(|p| deployment["providerId"] == p.as_str())
                        })
                }) else {
                    continue;
                };
                let slice = member_slice(&group, deployment)?;
                let Some(operation) = deployment["operations"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|operation| operation["operationId"] == slice["operationId"])
                else {
                    continue;
                };
                candidates.push(deployment);
                if !references.iter().all(|reference| {
                    carries_file_reference(
                        deployment["providerId"].as_str().unwrap_or(""),
                        operation["providerDialectId"].as_str().unwrap_or(""),
                        reference,
                    )
                }) {
                    continue;
                }
                let mut account = vec![
                    deployment["providerId"].clone(),
                    deployment["providerTenantId"].clone(),
                    deployment["credentialResolverRef"]["kind"].clone(),
                    deployment["credentialResolverRef"]["reference"].clone(),
                    deployment["providerApiOrigin"].clone(),
                ];
                if let Some(slots) = deployment.get("slots") {
                    account.push(json!(tokedex_catalogue::canonical_json(slots)));
                    account.push(json!(tokedex_catalogue::canonical_json(
                        deployment.get("slotResolverRefs").unwrap_or(&Value::Null)
                    )));
                }
                accounts.insert(tokedex_catalogue::canonical_json(&json!(account)));
                carriers.insert(id.to_owned());
            }
        }
        if accounts.is_empty() {
            return Err(refusal(
                "router.file_reference.incompatible_route",
                "No route of this model reaches a provider and account that can read this provider file reference.",
            ));
        }
        if accounts.len() > 1 {
            return Err(refusal(
                "router.file_reference.ambiguous_owner",
                "This model is served through more than one account that could hold this provider file reference.",
            ));
        }
        // Availability may explain a refusal, never choose the file's owner.
        if !pinned
            && !candidates.iter().any(|deployment| {
                carriers.contains(deployment["deploymentId"].as_str().unwrap_or(""))
                    && self.credential_ready(deployment)
            })
            && candidates
                .iter()
                .any(|deployment| self.credential_ready(deployment))
        {
            return Err(refusal(
                "router.file_reference.incompatible_route",
                "No available route reaches an account that can read this provider file reference.",
            ));
        }
        targets.retain(|target| {
            carriers.contains(target.deployment["deploymentId"].as_str().unwrap_or(""))
        });
        if targets.is_empty() {
            return Err(refusal(
                if pinned {
                    "router.file_reference.affinity_conflict"
                } else {
                    "router.file_reference.incompatible_route"
                },
                if pinned {
                    "The continuation is pinned to a target that cannot read this provider file reference."
                } else {
                    "No eligible route reaches an account that can read this provider file reference."
                },
            ));
        }
        Ok(())
    }

    /// Substitute a standalone public group's input route. ModelGroups may
    /// dispatch only their authored candidates and compiled fallbacks.
    fn route_input_capabilities(
        &self,
        group: &mut Value,
        request: &Value,
    ) -> Result<(), EngineError> {
        // Each wire's own missing inputs: one that lacks none can serve the request here.
        let missing: Vec<Vec<_>> = group["operations"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|slice| {
                requested_input_capabilities(
                    request,
                    slice["providerDialectId"].as_str().unwrap_or(""),
                )
                .into_iter()
                .filter(|capability| {
                    !crate::messages_policy::binds_capability(
                        &self.inner.catalogue,
                        slice,
                        capability,
                    )
                })
                .collect()
            })
            .collect();
        if missing.iter().any(Vec::is_empty) {
            return Ok(());
        }
        for capability in missing.into_iter().flatten() {
            if let Some(route) = group["routing"]["capabilityRoutes"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|route| route["capabilityId"] == capability)
                && let Some(helper) = self.enabled_capability_group(group, &route["groupId"])?
            {
                *group = helper.clone();
                break;
            }
        }
        Ok(())
    }

    pub(super) fn alternate_transport(
        &self,
        source: &Value,
        pinned: Option<&str>,
        ready: Option<&dyn Fn(&Value) -> bool>,
    ) -> Result<Option<&Value>, EngineError> {
        let Some(id) = source["routing"].get("whenUnavailableGroupId") else {
            return Ok(None);
        };
        let Some(other) = self.enabled_capability_group(source, id)? else {
            return Ok(None);
        };
        let has = |group: &Value| {
            group["deploymentIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .any(|id| {
                    if let Some(pin) = pinned {
                        return pin == id;
                    }
                    self.catalogue().deployment(id).is_some_and(|d| {
                        d["enabled"] == true
                            && ready.map_or_else(|| self.credential_ready(d), |check| check(d))
                    })
                })
        };
        Ok((!has(source) && has(other)).then_some(other))
    }

    pub(super) fn enabled_capability_group<'a>(
        &'a self,
        source: &Value,
        group_id: &Value,
    ) -> Result<Option<&'a Value>, EngineError> {
        let Some(helper) = group_id
            .as_str()
            .and_then(|id| self.inner.catalogue.deployment_group(id))
            .filter(|candidate| candidate["enabled"] == true)
        else {
            return Ok(None);
        };
        if helper["addressable"] != false
            || helper["publicModelId"] != source["publicModelId"]
            || helper["canonicalModelId"] != source["canonicalModelId"]
            || helper["clientDialectId"] != source["clientDialectId"]
            || helper["projectionContract"] != source["projectionContract"]
        {
            return Err(config(
                "capability route leaves its admitted public address",
            ));
        }
        Ok(Some(helper))
    }

    pub(super) fn targets_for_continuation(
        &self,
        model: &str,
        chat: bool,
        deployment_id: &str,
        serving_group: Option<&str>,
        request: &Value,
        route: (Option<&str>, Option<&UnlistedRoute>),
    ) -> Result<Vec<Target>, EngineError> {
        let (client_dialect, unlisted) = route;
        if let Some(unlisted) = unlisted {
            return Ok(unlisted.bound(deployment_id, serving_group));
        }
        if let Some(deployment) = self.inner.catalogue.deployment(deployment_id)
            && !provider_allowed(
                &self.candidate_provider_layers(model, &deployment["modelId"]),
                deployment,
            )
        {
            return Err(provider_confined(model));
        }
        let sources = self.with_fallback_targets(
            model,
            self.targets_for_dialect(
                model,
                chat,
                Some(request),
                Some(Some(deployment_id)),
                client_dialect,
                None,
            )?,
        );
        if let Some(mut target) = sources
            .iter()
            .find(|target| {
                target.deployment["deploymentId"] == deployment_id
                    && serving_group.is_none_or(|id| target.group["groupId"] == id)
            })
            .cloned()
        {
            target.fallback_path.clear();
            return Ok(vec![target]);
        }
        if self.model_group(model).is_some() {
            return Ok(Vec::new());
        }
        for source in sources {
            for route in source.group["routing"]["capabilityRoutes"]
                .as_array()
                .into_iter()
                .flatten()
            {
                let Some(helper) =
                    self.enabled_capability_group(&source.group, &route["groupId"])?
                else {
                    continue;
                };
                let candidate = self
                    .inner
                    .catalogue
                    .deployment_group(source.candidate_id())
                    .unwrap_or(&source.group);
                let layers = self.candidate_provider_layers(model, &candidate["canonicalModelId"]);
                let helper = self.scoped_group(helper, &layers);
                if serving_group.is_none_or(|id| helper["groupId"] == id)
                    && helper["deploymentIds"]
                        .as_array()
                        .is_some_and(|ids| ids.iter().any(|id| id == deployment_id))
                    && let Some(deployment) = self
                        .inner
                        .catalogue
                        .deployment(deployment_id)
                        .filter(|deployment| deployment["enabled"] == true)
                {
                    return Ok(vec![Target {
                        deployment: deployment.clone(),
                        group: helper.clone(),
                        custom: None,
                        fallback_path: Vec::new(),
                        ranked_effort: source.ranked_effort,
                    }]);
                }
            }
        }
        Ok(Vec::new())
    }
}
pub(super) fn preservation_association(
    target: &Target,
) -> tokedex_core::ir::NativeRequestAssociation {
    tokedex_core::ir::NativeRequestAssociation {
        client_dialect_id: target.group["clientDialectId"]
            .as_str()
            .unwrap_or("")
            .into(),
        request_contract_id: target
            .group
            .pointer("/projectionContract/requestContractId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .into(),
    }
}

/// The client APIs a provider-hosted custom model answers on, with the reviewed
/// projection the gateway binds each to: its own natively, the others translated
/// to it through the same projection a catalogue Group uses.
const HOSTED_CLIENT_PROJECTIONS: [(&str, &str, &str); 4] = [
    ("openai.chat-completions", "gateway.openai-chat.v5", "5.0.0"),
    ("openai.responses", "gateway.openai-responses.v2", "2.0.0"),
    (
        "anthropic.messages",
        "gateway.anthropic-messages.v4",
        "4.0.0",
    ),
    (
        "google.generate-content",
        "gateway.google-generate-content.v3",
        "3.0.0",
    ),
];

const HOSTED_NATIVE_DIALECTS: [&str; 5] = [
    "openai.chat-completions",
    "openai.responses",
    "anthropic.messages",
    "google.generate-content",
    "bedrock.converse",
];

fn hosted_client_dialects(protocol: &CustomProtocol) -> Vec<&'static str> {
    if *protocol == CustomProtocol::BedrockConverse {
        return vec!["openai.responses"];
    }
    let own = protocol.dialect();
    let mut dialects = vec![own];
    dialects.extend(
        HOSTED_NATIVE_DIALECTS[..3]
            .iter()
            .copied()
            .filter(|dialect| *dialect != own),
    );
    dialects
}

/// The client dialects a custom model is served on, its own first. A model on a
/// server URL answers only on its own; a hosted model uses its reviewed projections.
pub(super) fn custom_client_dialects(custom: &CustomModel) -> Vec<&'static str> {
    if custom.provider.is_some() {
        hosted_client_dialects(custom.native_protocol())
    } else {
        vec![custom.native_protocol().dialect()]
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum HostedModelKind {
    Declared,
    Passthrough,
}

/// Every reviewed API entry of `provider` on `dialect` that could host a custom model,
/// using the reviewed authorization profile and account settings. Implicit passthrough
/// uses the protocol's static key without slots or a custom transport or model path.
fn provider_hosted_candidates<'a>(
    catalogue: &'a tokedex_catalogue::Catalogue,
    provider: &str,
    dialect: &str,
    kind: HostedModelKind,
) -> Vec<(&'a Value, &'a Value)> {
    let mut found = Vec::new();
    for deployment in catalogue.compiled()["deployments"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let reference = &deployment["credentialResolverRef"];
        let name = reference["reference"].as_str().unwrap_or_default();
        if deployment["providerId"] != provider
            || deployment["enabled"] == false
            || !crate::tenant_slots::valid_environment_reference(reference)
            || name.starts_with("AA_ROUTER_")
            || (kind == HostedModelKind::Passthrough
                && [
                    "slots",
                    "slotResolverRefs",
                    "nativeTransport",
                    "modelPathSegments",
                ]
                .iter()
                .any(|key| !deployment[*key].is_null()))
        {
            continue;
        }
        for operation in deployment["operations"].as_array().into_iter().flatten() {
            if operation["providerDialectId"] != dialect
                || !on_compatible_host_origin(catalogue, deployment, dialect)
            {
                continue;
            }
            let profile = crate::engine::catalogue_auth_profile(catalogue, operation);
            let authorized = match profile["type"].as_str() {
                Some("aws-sigv4") if kind == HostedModelKind::Declared => {
                    crate::aws_sigv4::valid_profile(profile)
                }
                Some("oauth2-jwt-bearer") if kind == HostedModelKind::Declared => {
                    crate::oauth::valid_profile(profile)
                }
                Some("api-key") => match dialect {
                    "anthropic.messages" => profile["header"] == "x-api-key",
                    "google.generate-content" if kind == HostedModelKind::Declared => {
                        profile["header"] == "x-goog-api-key"
                    }
                    _ => false,
                },
                Some("bearer") => {
                    (matches!(dialect, "openai.chat-completions" | "openai.responses")
                        || (kind == HostedModelKind::Declared && dialect == "anthropic.messages"))
                        && profile["header"] == "authorization"
                }
                _ => false,
            };
            if authorized {
                found.push((deployment, operation));
            }
        }
    }
    found
}

/// A provider with an OpenAI-compatible host row hosts any model on its OpenAI wires
/// there, at that row's origin. Its other reviewed OpenAI APIs (Bedrock Runtime beside
/// Mantle) serve the models reviewed on them, not custom ones.
fn on_compatible_host_origin(
    catalogue: &tokedex_catalogue::Catalogue,
    deployment: &Value,
    dialect: &str,
) -> bool {
    if !matches!(dialect, "openai.chat-completions" | "openai.responses") {
        return true;
    }
    catalogue.facts()["openAiCompatibleHosts"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|row| row["providerId"] == deployment["providerId"])
        .is_none_or(|row| row["origin"] == deployment["providerApiOrigin"])
}

/// The reviewed API of `provider` a custom model is served through on `dialect`: the
/// first candidate, when every candidate shares one API and credential.
fn provider_hosted_template<'a>(
    catalogue: &'a tokedex_catalogue::Catalogue,
    provider: &str,
    dialect: &str,
    kind: HostedModelKind,
) -> Result<(&'a Value, &'a Value), EngineError> {
    let found = provider_hosted_candidates(catalogue, provider, dialect, kind);
    let identity = |(deployment, operation): &(&Value, &Value)| {
        json!([
            deployment["providerApiId"],
            deployment["providerApiOrigin"],
            deployment["trustedImplementationId"],
            deployment["adapterManifestRef"],
            deployment["providerTenantId"],
            deployment["credentialResolverRef"],
            deployment["slots"],
            deployment["slotResolverRefs"],
            deployment["nativeTransport"],
            operation["operationId"],
            operation["nativeOperationId"],
            operation["authProfileId"],
            operation["authProfile"],
        ])
        .to_string()
    };
    let identities: BTreeSet<_> = found.iter().map(identity).collect();
    match (found.first(), identities.len()) {
        (Some(first), 1) => Ok(*first),
        (None, _) => Err(config(&format!(
            "provider {provider} cannot serve a custom model on {dialect}"
        ))),
        _ => Err(config(&format!(
            "provider {provider} has ambiguous API or credential bindings for {dialect}"
        ))),
    }
}

/// The losses a provider-hosted model may take, as when a client calls it on another
/// API: the template's decisions, in order, that every reviewed model on its provider's
/// API is approved for. The catalogue approves losses model by model, so one approved
/// only for some of the provider's models is never taken for a model nobody reviewed.
fn provider_hosted_degradations(
    catalogue: &tokedex_catalogue::Catalogue,
    provider: &str,
    dialect: &str,
    template: &Value,
    kind: HostedModelKind,
) -> Result<Vec<Value>, EngineError> {
    let key = |decision: &Value| {
        ["degradationId", "clientDialectId", "reportCarrierId"]
            .map(|field| decision[field].as_str().unwrap_or_default().to_owned())
    };
    let decisions = |operation: &Value| {
        operation["fidelityAdmission"]["degradationDecisions"]
            .as_array()
            .cloned()
            .unwrap_or_default()
    };
    let decisions_of: Vec<Vec<Value>> =
        provider_hosted_candidates(catalogue, provider, dialect, kind)
            .into_iter()
            .map(|(_, operation)| decisions(operation))
            .collect();
    let mut offered: Vec<Value> = Vec::new();
    for decision in decisions(template).into_iter().chain(
        decisions_of
            .iter()
            .flatten()
            .filter(|decision| explicit_custom_tool(decision))
            .cloned(),
    ) {
        // Custom models receive adaptive thinking and manual budgets unchanged.
        if matches!(
            decision["degradationId"].as_str(),
            Some(
                "approximate-adaptive-thinking-manual-budget"
                    | "forward-unhonoured-thinking-budget"
            )
        ) {
            continue;
        }
        if !offered.iter().any(|seen| key(seen) == key(&decision)) {
            offered.push(decision);
        }
    }
    let approved_by = |decisions: &[Value], decision: &Value| {
        decisions.iter().any(|candidate| {
            key(candidate) == key(decision)
                || (explicit_custom_tool(decision)
                    && candidate["defaultEligible"] != false
                    && same_loss(candidate, decision))
        })
    };
    let approved: Vec<Value> = offered
        .into_iter()
        .filter(|decision| {
            decisions_of
                .iter()
                .all(|decisions| approved_by(decisions, decision))
        })
        .collect();
    let shared: Vec<Value> = approved
        .iter()
        .filter(|decision| {
            !explicit_custom_tool(decision)
                || !approved
                    .iter()
                    .any(|other| other["defaultEligible"] != false && same_loss(other, decision))
        })
        .cloned()
        .map(|mut decision| {
            // A reviewed model can hold a custom tool back to explicit best effort; a model
            // the operator chose takes it unless the caller asks for strict.
            if explicit_custom_tool(&decision)
                && let Some(fields) = decision.as_object_mut()
            {
                fields.remove("defaultEligible");
            }
            decision
        })
        .collect();
    let mut carriers = std::collections::BTreeMap::new();
    for decision in &shared {
        let [_, client, carrier] = key(decision);
        if carriers
            .insert(client.clone(), carrier.clone())
            .is_some_and(|seen| seen != carrier)
        {
            return Err(config(&format!(
                "the reviewed losses for {client} name two report carriers"
            )));
        }
    }
    Ok(shared)
}

/// A reviewed model approving a custom tool's string function by default also approves it on
/// explicit request.
fn explicit_custom_tool(decision: &Value) -> bool {
    decision["defaultEligible"] == false
        && decision["when"]["semanticFeatureId"] == "operational.custom-tool"
}

fn same_loss(left: &Value, right: &Value) -> bool {
    ["clientDialectId", "reportCarrierId", "action"]
        .iter()
        .all(|field| left[field] == right[field])
        && ["semanticFeatureId", "canonicalPath"]
            .iter()
            .all(|field| left["when"][field] == right["when"][field])
}

/// A provider-hosted deployment's admission and approvals: best effort within the losses
/// its provider's API shares, each client API approving only its own; strict without any.
fn hosted_admission(shared: &[Value]) -> (Value, Option<Value>) {
    if shared.is_empty() {
        return (
            json!({"defaultMode":"strict","requestModes":["strict"],"degradationDecisions":[]}),
            None,
        );
    }
    let field =
        |decision: &Value, name: &str| decision[name].as_str().unwrap_or_default().to_owned();
    let mut decisions = shared.to_vec();
    decisions.sort_by_key(|decision| {
        (
            field(decision, "degradationId"),
            field(decision, "clientDialectId"),
        )
    });
    let mut approvals = shared.to_vec();
    approvals.sort_by_key(|decision| {
        (
            field(decision, "degradationId"),
            field(decision, "clientDialectId"),
            field(decision, "reportCarrierId"),
        )
    });
    (
        json!({"defaultMode":"best_effort","requestModes":["strict","best_effort"],"degradationDecisions":decisions}),
        Some(json!(approvals)),
    )
}

/// Opaque Gemini tool replay can be shared even when model-specific reasoning
/// and its controls are absent. Its domain must match across the reviewed API.
fn hosted_replay_bindings(
    catalogue: &tokedex_catalogue::Catalogue,
    provider: &str,
    dialect: &str,
    operation: &Value,
) -> Vec<Value> {
    if dialect != "google.generate-content" {
        return Vec::new();
    }
    let siblings =
        provider_hosted_candidates(catalogue, provider, dialect, HostedModelKind::Declared);
    operation["effectiveBehaviorBindings"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|binding| {
            matches!(
                binding["behaviorContractId"].as_str(),
                Some(
                    "behavior.google.generate-content.function-roundtrip.v1"
                        | "behavior.google.generate-content.opaque-signed-tool-continuation.v1"
                )
            ) && siblings.iter().all(|(_, sibling)| {
                sibling["effectiveBehaviorBindings"]
                    .as_array()
                    .is_some_and(|selected| selected.contains(binding))
            })
        })
        .cloned()
        .collect()
}

/// The reviewed projection a provider-hosted model's Group on `client` uses.
fn hosted_projection<'a>(
    catalogue: &'a tokedex_catalogue::Catalogue,
    client: &str,
) -> Result<&'a Value, EngineError> {
    let (_, id, version) = HOSTED_CLIENT_PROJECTIONS
        .iter()
        .find(|(dialect, _, _)| *dialect == client)
        .ok_or_else(|| config("custom model has no projection for this client dialect"))?;
    catalogue.registries()["projectionContract"]["contracts"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|contract| {
            contract["projectionContractId"] == *id
                && contract["projectionContractVersion"] == *version
        })
        .ok_or_else(|| config(&format!("the reviewed projection registry has no {id}")))
}

fn provider_hosted_shadow<'a>(
    catalogue: &'a Catalogue,
    provider: &str,
    upstream: &str,
) -> Option<&'a str> {
    catalogue.compiled()["deployments"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|deployment| {
            deployment["providerId"] == provider
                && (deployment["upstreamModelId"] == upstream
                    || deployment["wireModelId"] == upstream)
        })
        .and_then(|deployment| deployment["modelId"].as_str())
}

fn passthrough_api<'a, T>(apis: &[(&'a str, T)], client: &str) -> Option<&'a str> {
    apis.iter()
        .find(|(dialect, _)| *dialect == client)
        .or_else(|| (apis.len() == 1).then(|| &apis[0]))
        .map(|(dialect, _)| *dialect)
}

#[test]
fn groups_without_fallback_edges_keep_all_members_in_group_order() {
    let engine = CompiledEngine::new(Default::default()).unwrap();
    let member = |group: &str, deployment: &str, routing: Value| Target {
        deployment: json!({"deploymentId":deployment}),
        group: json!({"groupId":group,"routing":routing}),
        custom: None,
        fallback_path: Vec::new(),
        ranked_effort: Default::default(),
    };
    let targets = engine.with_fallback_targets(
        "fixture",
        vec![
            member("first", "A", json!({"fallbackRules":[]})),
            member("second", "B", json!({})),
            member("first", "C", json!({"fallbackRules":[]})),
        ],
    );
    let order: Vec<_> = targets
        .iter()
        .map(|t| t.deployment["deploymentId"].as_str().unwrap())
        .collect();
    assert_eq!(order, ["A", "C", "B"]);
}

#[test]
fn a_lease_lasts_no_longer_than_any_member_api_keeps_the_turn() {
    let ttl = |operations: Value| {
        Target {
            deployment: json!({}),
            group: json!({"operations":operations}),
            custom: None,
            fallback_path: Vec::new(),
            ranked_effort: Default::default(),
        }
        .replay_ttl(60)
    };
    assert_eq!(ttl(json!([{}])), 60);
    assert_eq!(ttl(json!([{"replayRetentionMs":90}])), 60);
    assert_eq!(ttl(json!([{}, {"replayRetentionMs":30}])), 30);
    assert_eq!(
        ttl(json!([{"replayRetentionMs":30}, {"replayRetentionMs":20}])),
        20
    );
}

#[test]
fn passthrough_prefers_the_native_api_and_requires_a_unique_translation() {
    let apis = [("openai.chat-completions", ()), ("anthropic.messages", ())];
    for (dialect, _) in apis {
        assert_eq!(passthrough_api(&apis, dialect), Some(dialect));
    }
    assert_eq!(passthrough_api(&apis, "openai.responses"), None);
    assert_eq!(
        passthrough_api(&apis[..1], "openai.responses"),
        Some(apis[0].0)
    );
}

fn unlisted_protocol(dialect: &str) -> CustomProtocol {
    match dialect {
        "openai.chat-completions" => CustomProtocol::ChatCompletions,
        "openai.responses" => CustomProtocol::Responses,
        "anthropic.messages" => CustomProtocol::Messages {
            api_version: "2023-06-01".into(),
            max_output_tokens: PASSTHROUGH_MESSAGES_DEFAULT_OUTPUT,
        },
        _ => unreachable!("selected a supported passthrough API"),
    }
}

impl CompiledEngine {
    pub(super) fn unlisted_route(
        &self,
        model: &str,
        chat: bool,
        options: &CallOptions,
        has_continuation: bool,
    ) -> Result<Option<UnlistedRoute>, EngineError> {
        let Some(providers) = options.providers.as_deref() else {
            return Ok(None);
        };
        let client = options.client_dialect.as_deref().unwrap_or(if chat {
            "openai.chat-completions"
        } else {
            "openai.responses"
        });
        if !PASSTHROUGH_APIS.contains(&client)
            || model.starts_with("aa/")
            || self.inner.claimed_models.contains(model)
        {
            return Ok(None);
        }
        if model.is_empty()
            || model.encode_utf16().count() > 512
            || model.trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}') != model
            || model.chars().any(char::is_control)
        {
            return Err(gateway(
                GatewayErrorKind::BadRequest,
                "invalid unlisted model id",
            ));
        }
        self.refuse_unknown_providers(providers, PROVIDER_PIN_HEADER)?;
        let catalogue = &self.inner.catalogue;
        let installed = Catalogue::bundled().map_err(|error| config(&error.to_string()))?;
        let projection = hosted_projection(catalogue, client)?;
        let ordered = installed.registries()["routingStrategy"]["strategies"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|strategy| {
                strategy["routingStrategyId"] == "routing.ordered.v1"
                    && strategy["routingStrategyVersion"] == "2.0.0"
            })
            .ok_or_else(|| config("the reviewed registry has no ordered routing strategy"))?;
        let mut route = UnlistedRoute {
            initial: Vec::new(),
            alternatives: Vec::new(),
            excluded: Vec::new(),
        };
        let group_id = format!("sdk-unlisted:{model}");
        let routing = json!({
            "maxTotalNativeAttempts": 2,
            "withinGroupRetryableFailureClasses": ordered["withinGroupRetryableFailureClasses"],
        });
        for provider in providers {
            if let Some(public) = provider_hosted_shadow(catalogue, provider, model)
                .or_else(|| provider_hosted_shadow(installed, provider, model))
            {
                route.excluded.push(format!(
                    "{provider} already serves {model} as catalogue model {public}"
                ));
                continue;
            }
            let mut apis = Vec::new();
            for dialect in PASSTHROUGH_APIS {
                if let Ok(template) = provider_hosted_template(
                    catalogue,
                    provider,
                    dialect,
                    HostedModelKind::Passthrough,
                ) && (projection["semanticOperationId"] == template.1["operationId"]
                    || projection["targetOperationIds"]
                        .as_array()
                        .is_some_and(|operations| operations.contains(&template.1["operationId"])))
                {
                    apis.push((dialect, template));
                }
            }
            let preferred = passthrough_api(&apis, client);
            if preferred.is_none() {
                route.excluded.push(if apis.is_empty() {
                    format!("{provider} has no eligible reviewed API")
                } else {
                    format!("{provider} has no unique reviewed API for {client}")
                });
            }
            for (dialect, template) in apis {
                let initial = Some(dialect) == preferred;
                if !initial && !has_continuation {
                    continue;
                }
                let custom = CustomModel::on_provider(model, provider, model)
                    .with_protocol(unlisted_protocol(dialect));
                let mut target = provider_hosted_target(
                    catalogue,
                    &custom,
                    client,
                    HostedModelKind::Passthrough,
                    template,
                )?;
                target.group["groupId"] = json!(group_id);
                target.group["totalNativeAttemptCeiling"] = json!(2);
                target.group["routing"] = routing.clone();
                target.group["routingStrategy"] = ordered.clone();
                if initial {
                    route.initial.push(target);
                } else {
                    route.alternatives.push(target);
                }
            }
        }
        Ok(Some(route))
    }
}

fn hosted_adapter_ceiling<'a>(
    catalogue: &'a tokedex_catalogue::Catalogue,
    deployment: &Value,
    operation: &Value,
) -> Result<&'a Value, EngineError> {
    let reference = &deployment["adapterManifestRef"];
    catalogue.registries()["adapter"]["manifests"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|manifest| {
            manifest["adapterId"] == reference["adapterId"]
                && manifest["adapterVersion"] == reference["adapterVersion"]
                && manifest["trustedImplementationId"] == deployment["trustedImplementationId"]
        })
        .and_then(|manifest| manifest["operations"].as_array())
        .and_then(|operations| {
            operations
                .iter()
                .find(|candidate| candidate["operationId"] == operation["operationId"])
        })
        .and_then(|candidate| candidate.get("behaviorCeiling"))
        .ok_or_else(|| config("provider-hosted API has no installed adapter operation"))
}

/// The custom tool contracts a behavior ceiling binds.
fn hosted_custom_tool_bindings(ceiling: &Value, registry: &Value) -> Vec<Value> {
    ceiling
        .as_array()
        .into_iter()
        .flatten()
        .filter(|binding| {
            registry["behaviorContracts"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|contract| {
                    contract["behaviorContractId"] == binding["behaviorContractId"]
                        && contract["capabilityId"] == "tools.custom-roundtrip"
                })
        })
        .cloned()
        .collect()
}

/// Reuse the installed reasoning domains from the host and client's projection.
fn hosted_reasoning_bindings(ceiling: &Value, registry: &Value, controls: &[&str]) -> Vec<Value> {
    ceiling
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|binding| {
            let definition = registry["behaviorContracts"]
                .as_array()?
                .iter()
                .find(|definition| {
                    definition["behaviorContractId"] == binding["behaviorContractId"]
                })?;
            if !matches!(definition["capabilityId"].as_str(), Some("reasoning.control" | "reasoning.include-thoughts"))
                || !definition["requiredBehaviorContractIds"].as_array()?.is_empty()
            {
                return None;
            }
            let parameters: Vec<_> = binding["parameterBindings"]
                .as_array()?
                .iter()
                .filter(|parameter| parameter["parameterId"].as_str()
                    .is_some_and(|id| controls.contains(&id)))
                .collect();
            if parameters.is_empty()
                || definition["parameterRequirements"]
                    .as_array()?
                    .iter()
                    .filter(|requirement| requirement["required"] == true)
                    .any(|requirement| {
                        !parameters.iter().any(|parameter| {
                            parameter["parameterId"] == requirement["parameterId"]
                        })
                    })
            {
                return None;
            }
            Some(json!({"behaviorContractId":binding["behaviorContractId"],"parameterBindings":parameters}))
        })
        .collect()
}

/// Refuse at construction a provider-hosted custom model its provider cannot serve, and
/// resolve its protocol. Bearer Messages requires an explicit declaration.
pub(super) fn check_provider_hosted(
    catalogue: &tokedex_catalogue::Catalogue,
    provider: &str,
    model: &CustomModel,
) -> Result<CustomProtocol, EngineError> {
    if model.api_key.is_some() {
        return Err(config(
            "a provider-hosted custom model reads its provider's key; set no api_key",
        ));
    }
    let upstream = model.upstream_model.as_deref().unwrap_or_default();
    if upstream.trim().is_empty() {
        return Err(config(
            "a provider-hosted custom model names the provider's upstream model",
        ));
    }
    let protocol = match &model.protocol {
        Some(protocol) => protocol.clone(),
        None => {
            let preferred = [
                "anthropic.messages",
                "openai.responses",
                "openai.chat-completions",
                "google.generate-content",
                "bedrock.converse",
            ]
            .into_iter()
            .find(|dialect| {
                provider_hosted_template(catalogue, provider, dialect, HostedModelKind::Declared)
                    .is_ok()
            });
            match preferred {
                Some("google.generate-content") => CustomProtocol::GoogleGenerateContent,
                Some("bedrock.converse") => CustomProtocol::BedrockConverse,
                // Admission rejects zero on a declaration. Internally it means
                // per-call only and is never installed as a limit or wire default.
                Some("anthropic.messages") => CustomProtocol::Messages {
                    api_version: "2023-06-01".into(),
                    max_output_tokens: 0,
                },
                Some(dialect) => unlisted_protocol(dialect),
                None => {
                    return Err(config(&format!(
                        "provider {provider} has no supported reviewed API that can serve a custom model"
                    )));
                }
            }
        }
    };
    let (deployment, operation) = provider_hosted_template(
        catalogue,
        provider,
        protocol.dialect(),
        HostedModelKind::Declared,
    )?;
    let path_addressed = protocol == CustomProtocol::GoogleGenerateContent
        || ["requestPath", "streamPath"].into_iter().any(|field| {
            deployment["nativeTransport"][field]
                .as_str()
                .is_some_and(|path| path.contains("{model}"))
        });
    if path_addressed && !crate::tenant_slots::valid_model_segment(upstream) {
        return Err(config(
            "the upstream model id is not a valid model path segment",
        ));
    }
    provider_hosted_degradations(
        catalogue,
        provider,
        protocol.dialect(),
        operation,
        HostedModelKind::Declared,
    )?;
    for client in hosted_client_dialects(&protocol) {
        hosted_projection(catalogue, client)?;
    }
    if let Some(public) = provider_hosted_shadow(catalogue, provider, upstream) {
        return Err(config(&format!(
            "provider {provider} already serves {upstream} as catalogue model {public}"
        )));
    }
    Ok(protocol)
}

/// A provider-hosted custom model's target for a `client` dialect: its provider's
/// reviewed API identity and key name, the declared upstream model, and a
/// Group on the client's reviewed projection. The deployment admits the
/// losses its provider's API shares at best effort, and the Group narrows them to the
/// projection's ceiling, as a catalogue Group translating to its provider does. It is a
/// custom target, so the custom refusals apply; its key and pins are its provider's.
fn provider_hosted_target(
    catalogue: &tokedex_catalogue::Catalogue,
    custom: &CustomModel,
    client: &str,
    kind: HostedModelKind,
    (template, template_operation): (&Value, &Value),
) -> Result<Target, EngineError> {
    let provider = custom.provider.as_deref().expect("provider-hosted model");
    let dialect = custom.native_protocol().dialect();
    let passthrough = kind == HostedModelKind::Passthrough;
    let registry = &catalogue.registries()["behaviorContract"];
    let hosted_messages = dialect == "anthropic.messages";
    let controls: &[&str] = match custom.native_protocol() {
        CustomProtocol::ChatCompletions => &["reasoning.effort"],
        CustomProtocol::Responses => {
            &["reasoning.effort", "reasoning.summary", "reasoning.context"]
        }
        CustomProtocol::Messages { .. } => &[
            "reasoning.effort",
            "reasoning.mode",
            "reasoning.thinking-budget-tokens",
        ],
        // Named Gemini levels need a reviewed range for the model itself.
        CustomProtocol::GoogleGenerateContent
            if template_operation["requestContractId"] == "google.generate-content.request.v2" =>
        {
            &[
                "reasoning.thinking-budget-tokens",
                "reasoning.include-thoughts",
            ]
        }
        CustomProtocol::GoogleGenerateContent | CustomProtocol::BedrockConverse => &[],
    };
    let adapter_ceiling = hosted_adapter_ceiling(catalogue, template, template_operation)?;
    let mut deployment_bindings = if !passthrough && !controls.is_empty() {
        hosted_reasoning_bindings(adapter_ceiling, registry, controls)
    } else {
        Vec::new()
    };
    let effort_levels = crate::reasoning_admission::effort_domain(catalogue, &deployment_bindings);
    let manual_thinking = hosted_messages
        && deployment_bindings.iter().any(|binding| {
            binding["parameterBindings"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|parameter| parameter["parameterId"] == "reasoning.thinking-budget-tokens")
        });
    let shared =
        provider_hosted_degradations(catalogue, provider, dialect, template_operation, kind)?;
    let (admission, approvals) = hosted_admission(&shared);
    let replay_bindings = hosted_replay_bindings(catalogue, provider, dialect, template_operation);
    deployment_bindings.extend(replay_bindings.iter().cloned());
    // An API that takes custom tools itself gets one as a function only where
    // its provider's reviewed models all share that translation.
    let translates_custom = shared
        .iter()
        .any(|decision| decision["when"]["semanticFeatureId"] == "operational.custom-tool");
    deployment_bindings.extend(
        hosted_custom_tool_bindings(adapter_ceiling, registry)
            .into_iter()
            .filter(|binding| {
                translates_custom
                    || binding["behaviorContractId"]
                        != "behavior.openai.responses.translated.custom-roundtrip.v1"
            }),
    );
    let upstream = custom.upstream_model.as_deref().unwrap_or(&custom.model);
    // A declared member owns canonical history across API choices. An
    // unlisted route still needs its exact wire to resume a provider turn.
    let identity = if passthrough {
        json!([
            provider,
            template["providerApiId"],
            template["providerTenantId"],
            dialect,
            upstream
        ])
    } else {
        json!([provider, template["providerTenantId"], upstream])
    };
    let binding = tokedex_catalogue::content_digest("sdk-custom-provider-target.v1", &identity);
    let identifier = format!("custom:{}:{binding}", custom.model);
    let mut operation = template_operation.clone();
    let fields = operation.as_object_mut().expect("compiled operation");
    for name in [
        "reviewedDegradationApprovals",
        "hostDefaultReasoningEffort",
        "defaultReasoningEffort",
        "thinkingBudgetLevels",
        "stopSequencesRefused",
        "stopSequencesAnswerOnly",
        "maxToolDefinitions",
        "requiresExplicitToolChoice",
        "optionalSchemaProperties",
        "strictSchemaRefuses",
    ] {
        fields.remove(name);
    }
    if let Some(approvals) = approvals {
        fields.insert("reviewedDegradationApprovals".into(), approvals);
    }
    fields.insert("continuationPolicyId".into(), json!("canonical-history"));
    fields.insert(
        "effectiveBehaviorBindings".into(),
        json!(deployment_bindings),
    );
    fields.insert("fidelityAdmission".into(), admission);
    let projection = hosted_projection(catalogue, client)?;
    let mut group_bindings =
        hosted_reasoning_bindings(&projection["behaviorCeiling"], registry, controls);
    group_bindings.extend(hosted_custom_tool_bindings(
        &projection["behaviorCeiling"],
        registry,
    ));
    group_bindings.retain(|binding| {
        deployment_bindings
            .iter()
            .any(|member| member["behaviorContractId"] == binding["behaviorContractId"])
    });
    group_bindings.extend(replay_bindings);
    let carries_custom_tools =
        !hosted_custom_tool_bindings(&json!(group_bindings), registry).is_empty();
    let (group_admission, group_approvals) =
        crate::catalogue::group_fidelity(&[&operation], projection, &BTreeSet::new())
            .ok_or_else(|| config("provider-hosted Group fidelity is not derivable"))?;
    let mut group_operation = operation.clone();
    let fields = group_operation.as_object_mut().expect("compiled operation");
    fields.remove("reviewedDegradationApprovals");
    let continuation_policy = fields.remove("continuationPolicyId");
    if !group_approvals.is_null() {
        fields.insert("reviewedDegradationApprovals".into(), group_approvals);
    }
    fields.insert("effectiveBehaviorBindings".into(), json!(group_bindings));
    fields.insert("fidelityAdmission".into(), group_admission);
    let mut deployment = json!({
        "deploymentId": identifier,
        "endpointId": identifier,
        "enabled": true,
        "modelId": custom.model,
        "upstreamModelId": upstream,
        "limits": {"maxNativeAttempts": 1},
        "operations": [operation],
    });
    for key in [
        "providerId",
        "providerApiId",
        "providerApiOrigin",
        "providerTenantId",
        "trustedImplementationId",
        "adapterManifestRef",
        "credentialResolverRef",
    ] {
        deployment[key] = template[key].clone();
    }
    for key in ["slots", "slotResolverRefs", "nativeTransport"] {
        if let Some(value) = template.get(key) {
            deployment[key] = value.clone();
        }
    }
    if let CustomProtocol::Messages {
        max_output_tokens, ..
    } = *custom.native_protocol()
    {
        deployment["native"] = json!({"adapterId": template["adapterManifestRef"]["adapterId"], "messagesWire": {
            "midConversationSystem":"accepted",
            "thinkingBlock": if manual_thinking { "accepted" } else { "absent" },
            "adaptiveThinking":"accepted", "outputEffort":"accepted",
            "disabledThinking": if effort_levels.contains(&"none") { "accepted" } else { "absent" }
        }});
        if !passthrough && max_output_tokens > 0 {
            deployment["limits"]["maxOutputTokens"] = json!(max_output_tokens);
        }
    }
    if *custom.native_protocol() == CustomProtocol::BedrockConverse {
        deployment["native"] = json!({
            "adapterId": template["adapterManifestRef"]["adapterId"],
            "converseWire": {"namedToolChoice":"absent", "toolResultStatus":"absent"},
        });
    }
    let mut capabilities = vec![
        json!("conversation.history"),
        json!("streaming.lifecycle"),
        json!("tools.function-roundtrip"),
    ];
    if carries_custom_tools {
        capabilities.push(json!("tools.custom-roundtrip"));
    }
    capabilities.extend(custom.inputs.iter().map(|input| json!(input.capability())));
    // One Group id on every client API, so a stored turn continues whichever served it.
    let group = json!({
        "groupId": identifier,
        "canonicalModelId": identifier,
        "publicModelId": custom.model,
        "clientDialectId": client,
        "capabilities": capabilities,
        "projectionContract": projection,
        "continuationPolicyId": continuation_policy,
        "operations": [group_operation],
        "totalNativeAttemptCeiling": 1,
        "routing": {"maxTotalNativeAttempts": 1, "withinGroupRetryableFailureClasses": []}
    });
    Ok(Target {
        deployment,
        group,
        custom: Some(custom.clone()),
        fallback_path: Vec::new(),
        ranked_effort: Default::default(),
    })
}

/// Whether a target is a custom model on a server URL: it carries its own key and
/// no reviewed provider. A provider-hosted one reads its provider's key.
pub(super) fn custom_server(target: &Target) -> bool {
    target
        .custom
        .as_ref()
        .is_some_and(|custom| custom.provider.is_none())
}

/// The client adds the `/v1` prefix, so a server named by its `/v1` URL is the same server.
pub(super) fn custom_origin(base_url: &str) -> String {
    let mut url = reqwest::Url::parse(base_url).expect("validated custom base URL");
    let path = url.path().trim_end_matches('/');
    let path = path.strip_suffix("/v1").unwrap_or(path).to_owned();
    url.set_path(&path);
    url.as_str().trim_end_matches('/').to_owned()
}

/// The output-cap field a reviewed host row documents for the server a custom Chat origin
/// names. That client adds `/v1`, so the row whose origin and path prefix equal the origin
/// plus `/v1` is the same server; a templated row's origin never matches.
pub(super) fn custom_max_tokens_field<'a>(facts: &'a Value, origin: &str) -> Option<&'a str> {
    let served = format!("{origin}/v1");
    facts["openAiCompatibleHosts"]
        .as_array()?
        .iter()
        .find(|host| {
            format!(
                "{}{}",
                host["origin"].as_str().unwrap_or_default(),
                host["pathPrefix"].as_str().unwrap_or("/v1")
            ) == served
        })?["maxTokensField"]
        .as_str()
}

fn custom_target_id(custom: &CustomModel) -> String {
    let digest = tokedex_catalogue::content_digest(
        "sdk-custom-target.v1",
        &json!({
            "baseUrl":custom_origin(&custom.base_url),
            "upstreamModel":custom.upstream_model.as_deref().unwrap_or(&custom.model),
            "protocol":custom.native_protocol().dialect(),
            "messages": match custom.native_protocol() {
                CustomProtocol::Messages { api_version, max_output_tokens } => json!({"apiVersion":api_version,"maxOutputTokens":max_output_tokens}),
                _ => Value::Null,
            },
        }),
    );
    format!("custom:{}:{digest}", custom.model)
}
