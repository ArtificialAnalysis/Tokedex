//! Canonical request normalization and invocation preparation.
use crate::config::CallOptions;
use crate::continuation::{
    ContinuationStoreError, MAX_RESPONSE_CONTINUATION_RECORD_BYTES, ResponseReservation,
    holds_provider_state, sent_keyed_replay_state, stores_response,
};
use crate::engine::CompiledEngine;
use crate::error::{EngineError, GatewayError, GatewayErrorKind, config, gateway};
use crate::routing::{Target, prefer_context_fits, preservation_association};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use tokedex_codecs::canonical::{encrypted_reasoning_requested, unsupported};
use tokedex_core::continuation::{ContinuationLeaseLookup, ContinuationLookupKey};
use tokedex_core::ir::{CanonicalResponseRequest, echoes_tool_call, validate_request};

pub(super) struct Prepared {
    pub(super) request: Value,
    pub(super) public_input: Vec<Value>,
    pub(super) public_tool_record: Option<crate::continuation::StoredResponse>,
    pub(super) history: Vec<Value>,
    pub(super) targets: Vec<Target>,
    /// Parallel to `targets`: whether a target repeats the one before it as a
    /// follow-up turn's in-place retry, reached only when the retry rules allow.
    pub(super) in_place: Vec<bool>,
    /// Whether the request is a follow-up turn (`spec/failover.md`).
    pub(super) follow_up: bool,
    pub(super) public_model: String,
    reservation: Option<ResponseReservation>,
    pub(super) request_id: String,
    pub(super) max_attempts: usize,
    pub(super) fallback_classes: Option<Vec<Value>>,
    pub(super) lease_lookup: ContinuationLeaseLookup,
    pub(super) native_preservation: Option<tokedex_core::ir::NativeRequestPreservationCapability>,
    pub(super) chat: bool,
    pub(super) native_client: bool,
    /// Hears the provider whose answer the call returns.
    pub(super) on_served: Option<crate::provider_pin::ServedObserver>,
}
impl Prepared {
    pub(super) fn options(&self, options: &CallOptions) -> CallOptions {
        let mut options = options.clone();
        if let Some(reservation) = &self.reservation {
            options.context = reservation.context.clone();
        }
        options
    }
    pub(super) fn check_reservation(&self) -> Result<(), EngineError> {
        self.reservation
            .as_ref()
            .map_or(Ok(()), ResponseReservation::check)
    }
    pub(super) async fn close_reservation(&self) {
        if let Some(reservation) = &self.reservation {
            reservation.close().await;
        }
    }
}

pub(crate) fn requested_fidelity(
    request: Option<tokedex_core::ir::FidelityPolicy>,
    options: Option<tokedex_core::ir::FidelityPolicy>,
) -> tokedex_core::ir::FidelityPolicy {
    use tokedex_core::ir::FidelityPolicy;
    if request == Some(FidelityPolicy::Strict) || options == Some(FidelityPolicy::Strict) {
        FidelityPolicy::Strict
    } else {
        FidelityPolicy::BestEffort
    }
}

impl CompiledEngine {
    pub(super) async fn prepare(
        &self,
        request: &CanonicalResponseRequest,
        options: &CallOptions,
        chat: bool,
        invocation: bool,
    ) -> Result<Prepared, EngineError> {
        validate_request(request)?;
        if invocation
            && (options.client_dialect.as_deref() != Some("google.generate-content")
                || request.store.as_ref() == Some(&true)
                || request.previous_response_id.as_ref().is_some()
                || request.conversation.as_ref().is_some())
        {
            return Err(config("Gemini invocations require explicit history"));
        }
        if !invocation
            && !matches!(
                request.candidate_count,
                tokedex_core::ir::Presence::Absent
                    | tokedex_core::ir::Presence::Null
                    | tokedex_core::ir::Presence::Value(1)
            )
        {
            return Err(unsupported(
                "$.candidateCount",
                "Router resources require candidateCount to be 1",
            )
            .into());
        }
        if request.background == tokedex_core::ir::Presence::Value(true)
            || request
                .extensions
                .as_ref()
                .and_then(|extensions| extensions.get("openai.responses"))
                .is_some_and(|extension| extension.get("background") == Some(&Value::Bool(true)))
        {
            return Err(GatewayError {
                kind: GatewayErrorKind::BadRequest,
                message: "background execution is not implemented by this release".into(),
                code: Some("BadRequest".into()),
            }
            .into());
        }
        let native_preservation = tokedex_core::ir::native_request_preservation_capability(request);
        let original = request;
        let mut request = serde_json::to_value(request)
            .map_err(|_| config("cannot serialize canonical request"))?;
        request = tokedex_codecs::inline_data::with_inline_data_urls(&request);
        request["fidelity"] = json!(requested_fidelity(original.fidelity, options.fidelity));
        let model = request["model"]
            .as_str()
            .filter(|m| !m.trim().is_empty())
            .ok_or_else(|| config("call requires a model"))?
            .to_owned();
        // The caller's order is checked before anything else names a provider.
        let order = self.call_provider_order(&model, options.provider_order.as_deref())?;
        if crate::search_replay::raw_signed(&request) {
            self.check_search_origin(
                &model,
                options.client_dialect.as_deref(),
                options.providers.as_deref(),
            )?;
        }
        // Read from the public request, before stored history is loaded.
        let follow_up_request = crate::follow_up::is_follow_up_turn(&request);
        let public_input = request["input"].as_array().cloned().unwrap_or_else(|| {
            vec![json!({"type":"message","role":"user","content":request["input"]})]
        });
        // A public tool handle needs its lease only where custody could hold
        // one. Any other target, such as a Claude Group a client switched to
        // after Gemini made the call, never had its state, so the handle is an
        // opaque call id there. A route that plans nothing refuses later.
        let custody_holder = || {
            self.targets_for_dialect(
                &model,
                chat,
                Some(&request),
                None,
                options.client_dialect.as_deref(),
                options.messages_request.as_ref().map(|_| "high"),
            )
            .map_or(true, |targets| {
                targets.iter().any(|target| {
                    crate::tool_custody::supports(&target.group)
                        || target.group["routing"]
                            .get("whenUnavailableGroupId")
                            .is_some_and(|id| {
                                self.enabled_capability_group(&target.group, id)
                                    .ok()
                                    .flatten()
                                    .is_some_and(crate::tool_custody::supports)
                            })
                })
            })
        };
        let public_tool_record = if crate::tool_custody::has_handles(&request) && custody_holder() {
            self.restore_public_tools(&mut request, options.client_dialect.as_deref())
                .await?
        } else {
            None
        };
        let has_continuation = request["previousResponseId"].is_string()
            || request["input"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|item| {
                    matches!(
                        item["type"].as_str(),
                        Some("function_call_output" | "custom_tool_call_output")
                    )
                });
        let unlisted = self.unlisted_route(&model, chat, options, has_continuation)?;
        let client_dialect = options.client_dialect.as_deref();
        let continuation_route = (client_dialect, unlisted.as_ref());
        let generation_targets = |request: &Value, continuing: bool| {
            if let Some(route) = &unlisted {
                return route.initial(!continuing);
            }
            let ready = |deployment: &Value| {
                self.credential_ready(deployment)
                    && options.providers.as_deref().is_none_or(|pin| {
                        pin.iter().any(|provider| {
                            deployment["providerId"].as_str() == Some(provider.as_str())
                        })
                    })
            };
            self.select_targets(
                &model,
                chat,
                Some(request),
                continuing.then_some(None),
                client_dialect,
                options.messages_request.as_ref().map(|_| "high"),
                false,
                (native_preservation.is_none() || self.model_group(&model).is_none())
                    .then_some(&ready),
            )
        };
        let mut targets = generation_targets(&request, has_continuation)?;
        if native_preservation.is_some() {
            targets.retain(|target| {
                tokedex_core::ir::assert_native_request_preservation(
                    original,
                    &preservation_association(target),
                    Some(&model),
                )
                .is_ok()
            });
            if targets.is_empty() && !(unlisted.is_some() && has_continuation) {
                return Err(unsupported(
                    "$.nativePreservation",
                    "native request preservation is incompatible with this compiled Group",
                )
                .into());
            }
        }
        let mut history = if let Some(text) = request["input"].as_str() {
            vec![json!({"type":"message","role":"user","content":text})]
        } else {
            request["input"]
                .as_array()
                .cloned()
                .ok_or_else(|| unsupported("$.input", "input must be text or ordered items"))?
        };
        let previous = request["previousResponseId"].as_str().map(str::to_owned);
        let reservation = uuid::Uuid::new_v4().to_string();
        let mut native_delta = None;
        if let Some(id) = &previous {
            let stored = self
                .inner
                .store
                .get(id, (self.inner.now)())
                .await
                .filter(|stored| {
                    stored.continuation_policy != crate::tool_custody::POLICY
                        && stored.owner_key == self.inner.owner
                        && stored.model == model
                        && stored.expires_at > (self.inner.now)()
                })
                .ok_or_else(|| {
                    gateway(
                        GatewayErrorKind::PreviousResponseNotFound,
                        "previous response is missing, expired or outside this owner/model",
                    )
                })?;
            targets = self.targets_for_continuation(
                &model,
                chat,
                &stored.deployment_id,
                stored.response["groupId"].as_str(),
                &request,
                continuation_route,
            )?;
            let target = targets.first().ok_or_else(|| {
                gateway(
                    GatewayErrorKind::PreviousResponseNotFound,
                    "previous response provider is unavailable",
                )
            })?;
            // Compiled continuations pin the Declaration, not its live values.
            // The custom-server account check is independent of that contract;
            // a provider-hosted model's account is its provider's, as for the catalogue.
            let changed_custom_account = if let Some(custom) = target
                .custom
                .as_ref()
                .filter(|custom| custom.provider.is_none())
            {
                stored.account_digest != Self::custom_account_digest(custom).await
            } else {
                false
            };
            if stored.authority_digest
                != self.inner.catalogue.compiled()["contentDigest"]
                    .as_str()
                    .unwrap_or("")
                || changed_custom_account
            {
                return Err(gateway(
                    GatewayErrorKind::PreviousResponseNotFound,
                    "stored response authority or credential account changed",
                ));
            }
            if stored.continuation_policy == "preserve-provider-state" {
                let native_id = stored.response["providerResponseId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| {
                        gateway(
                            GatewayErrorKind::BadRequest,
                            "stored response has no provider continuation handle",
                        )
                    })?;
                request["previousResponseId"] = json!(native_id);
                native_delta = Some(request["input"].clone());
            } else if stored.continuation_policy == "canonical-history" {
                let mut full = stored.history;
                full.extend(
                    stored.response["output"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .cloned(),
                );
                full.extend(history);
                history = full;
                request
                    .as_object_mut()
                    .expect("request")
                    .remove("previousResponseId");
            } else {
                return Err(gateway(
                    GatewayErrorKind::BadRequest,
                    "stored response continuation policy is unsupported",
                ));
            }
        }
        let mut keys = BTreeSet::new();
        for item in history.iter().rev() {
            if item.get("assistantMessageId").is_some() {
                break;
            }
            if matches!(
                item["type"].as_str(),
                Some("function_call_output" | "custom_tool_call_output")
            ) && let Some(call) = item["callId"].as_str()
            {
                keys.insert(ContinuationLookupKey::ToolCall {
                    call_id: call.into(),
                });
            }
        }
        let lease_lookup = ContinuationLeaseLookup {
            owner_key: self.inner.owner.clone(),
            public_model_group: model.clone(),
            keys: keys.into_iter().collect(),
        };
        let leases = self.inner.lease_store.resolve(lease_lookup.clone()).await?;
        for (index, lease) in leases.iter().enumerate() {
            let dispatch = lease
                .native_witness
                .as_ref()
                .map(|witness| &witness.dispatch_target)
                .unwrap_or(&lease.target);
            let pinned = self.targets_for_continuation(
                &model,
                chat,
                &dispatch.origin_deployment_id,
                None,
                &request,
                continuation_route,
            )?;
            if index == 0 && previous.is_none() {
                targets = pinned;
            } else {
                targets.retain(|target| {
                    pinned.iter().any(|pin| {
                        pin.deployment["deploymentId"] == target.deployment["deploymentId"]
                    })
                });
            }
            targets.retain(|target| {
                let identity = if dispatch.provider == "anthropic"
                    && dispatch.provider_profile_id == "anthropic:messages"
                {
                    self.native_messages_target(target)
                } else {
                    self.continuation_target(target)
                };
                &identity == dispatch
            });
            let target = targets.first().ok_or_else(|| {
                gateway(
                    GatewayErrorKind::BadRequest,
                    "continuation leases require incompatible deployments",
                )
            })?;
            let changed_custom_account = if let (Some(witness), Some(custom)) = (
                &lease.native_witness,
                target
                    .custom
                    .as_ref()
                    .filter(|custom| custom.provider.is_none()),
            ) {
                witness.account_digest != Self::custom_account_digest(custom).await
            } else {
                false
            };
            if let Some(witness) = &lease.native_witness
                && (witness.authority_digest
                    != self.inner.catalogue.compiled()["contentDigest"]
                        .as_str()
                        .unwrap_or("")
                    || changed_custom_account)
            {
                return Err(gateway(
                    GatewayErrorKind::BadRequest,
                    "continuation authority or credential account changed",
                ));
            }
            for replay in lease.replay_items.iter().flatten() {
                for item in &mut history {
                    if item["type"] == "function_call" && item["callId"] == replay.call_id {
                        if !echoes_tool_call(
                            item,
                            &replay.name,
                            &replay.arguments,
                            &request["tools"],
                        ) {
                            return Err(gateway(
                                GatewayErrorKind::BadRequest,
                                "replayed tool call does not match its leased identity and arguments",
                            ));
                        }
                        item["arguments"] = json!(replay.arguments);
                        item["providerState"] = serde_json::to_value(&replay.provider_state)
                            .map_err(|_| config("invalid leased replay state"))?;
                    }
                }
            }
        }
        if leases.is_empty() && !lease_lookup.keys.is_empty() {
            self.admit_unleased_state(&request, &history, &targets, options.providers.as_deref())?;
        }
        if let Some(delta) = native_delta {
            request["input"] = json!(delta);
        } else if previous.is_some() || !request["input"].is_string() {
            request["input"] = json!(history);
        }
        if has_continuation && previous.is_none() && leases.is_empty() {
            targets = generation_targets(&request, false)?;
        }
        if let Some(record) = &public_tool_record {
            targets.retain(|target| {
                crate::tool_custody::supports(&target.group)
                    && target.deployment["deploymentId"] == record.deployment_id
                    && target.group["groupId"] == record.response["groupId"]
            });
            if targets.is_empty() {
                return Err(unsupported(
                    "$.input",
                    "public tool custody serving authority changed",
                )
                .into());
            }
        }
        let pinned = previous.is_some() || !leases.is_empty();
        let bind_files = |targets: &mut Vec<Target>| {
            self.bind_file_references(
                &model,
                (chat, options.client_dialect.as_deref()),
                &request,
                targets,
                pinned,
                options.providers.as_deref(),
            )
        };
        // An unpinned ModelGroup owes each candidate its input refusal first.
        // Binding still checks ownership across the entire structural graph.
        let model_group = self.model_group(&model);
        let after_admission = !pinned && model_group.is_some();
        if !after_admission {
            bind_files(&mut targets)?;
        }
        if previous.is_none() && lease_lookup.keys.is_empty() {
            targets = self.with_fallback_targets(&model, targets);
            if !after_admission {
                bind_files(&mut targets)?;
            }
        }
        // The caller's order ranks each Group's targets; the pin then narrows
        // every target it could reach, roots and fallbacks alike.
        let targets = crate::provider_pin::order_targets(targets, order.as_deref(), self.now_ms());
        let targets = crate::routing::honouring_first(&self.inner.catalogue, targets, &request);
        let targets = self.pin_targets(
            &model,
            targets,
            options.providers.as_deref(),
            previous.is_some() || !leases.is_empty(),
            // The walk's own local admission, below.
            |target| {
                if target.fallback_path.is_empty()
                    && let Some(snapshot) = &options.messages_request
                    && let Some((path, reason)) = self.fallback_passed_over(target, snapshot)?
                {
                    return Err(unsupported(&path, reason).into());
                }
                self.prepare_member_for_call(
                    &request,
                    target,
                    native_preservation.is_some(),
                    options.messages_request.as_deref(),
                )
                .map(|_| ())
            },
        )?;
        // Local admission and unavailable credentials do not consume native attempts.
        // The first refusal, by authored order then by target order, from a
        // member this call cannot dispatch to and from one it can.
        let mut refusal: Option<Refusal> = None;
        let mut ready_refusal: Option<Refusal> = None;
        let input_too_large = serde_json::to_vec(&history)
            .map_err(|_| config("cannot encode continuation history"))?
            .len()
            > MAX_RESPONSE_CONTINUATION_RECORD_BYTES;
        let hosted_routing = self
            .inner
            .custom
            .get(&model)
            .and_then(|group| group.routing.as_ref());
        let authored = model_group.and_then(|group| group["models"].as_array());
        let mut storage_refusal = false;
        let mut passed_over = None;
        let mut reported = BTreeMap::new();
        // First every candidate is prepared locally, without reading a
        // credential; the roots that prepared admit their fallback walks.
        let mut prepared = Vec::new();
        let mut prepared_roots = BTreeSet::new();
        for target in targets {
            let root = target.fallback_path.is_empty();
            if !root && !prepared_roots.contains(target.candidate_id()) {
                continue;
            }
            // A member that does not offer the provider-managed fallback the
            // request uses is passed over; another member may offer it.
            if let Some(snapshot) = &options.messages_request
                && let Some(refusal) = self.fallback_passed_over(&target, snapshot)?
            {
                if root {
                    passed_over.get_or_insert(refusal);
                }
                continue;
            }
            match self.prepare_member_for_call(
                &request,
                &target,
                native_preservation.is_some(),
                options.messages_request.as_deref(),
            ) {
                Ok((_, decision)) => {
                    if input_too_large
                        && stores_response(&request, chat, &target)
                        && crate::catalogue::deployment_operation(&target.deployment).is_ok_and(
                            |operation| operation["continuationPolicyId"] == "canonical-history",
                        )
                    {
                        storage_refusal |= root;
                        continue;
                    }
                    reported.insert(
                        target_identity(&target),
                        crate::admission::degradation_set(&decision),
                    );
                    if root {
                        prepared_roots.insert(target.candidate_id().to_owned());
                    }
                    prepared.push(target);
                }
                Err(error) if error.candidate_refusal() => {
                    if !root {
                        continue;
                    }
                    let order = authored
                        .and_then(|members| {
                            members.iter().position(|member| {
                                member["modelId"] == target.group["canonicalModelId"]
                            })
                        })
                        .unwrap_or(usize::MAX);
                    let ready = crate::routing::custom_server(&target)
                        || self.credential_ready(&target.deployment);
                    let first = if ready {
                        &mut ready_refusal
                    } else {
                        &mut refusal
                    };
                    if first.as_ref().is_none_or(|(at, _)| order < *at) {
                        *first = Some((order, error));
                    }
                }
                Err(error) => return Err(error),
            }
        }
        if after_admission && !prepared.is_empty() {
            bind_files(&mut prepared)?;
        }
        // As in TypeScript, only a resolved lease pins; unleased tool results are fitted.
        let fits_context = previous.is_none() && leases.is_empty() && native_preservation.is_none();
        let (targets, unready) = select_ready(
            prepared,
            &reported,
            fits_context.then_some((&request, original)),
            // Separate hosted members have separate reviewed fidelity envelopes.
            model_group.is_none() && hosted_routing.is_none(),
            |target| {
                crate::routing::custom_server(target) || self.credential_ready(&target.deployment)
            },
        );
        if targets.is_empty() {
            if storage_refusal {
                return Err(ContinuationStoreError::InputTooLarge.into());
            }
            if refusal.is_none()
                && ready_refusal.is_none()
                && let Some((path, reason)) = passed_over
            {
                return Err(unsupported(&path, reason).into());
            }
            return Err(
                first_refusal(unready, refusal, ready_refusal).unwrap_or_else(|| {
                    gateway(
                        GatewayErrorKind::NotFound,
                        "no compatible deployment with available credentials",
                    )
                }),
            );
        }
        let max_attempts = model_group
            .and_then(|group| group["maxRequestNativeAttempts"].as_u64())
            .or_else(|| {
                hosted_routing.map(|routing| routing.maximum_attempts.min(targets.len()) as u64)
            })
            .or_else(|| {
                targets.first().and_then(|target| {
                    target.group["routing"]["maxRequestNativeAttempts"]
                        .as_u64()
                        .or_else(|| target.group["routing"]["maxTotalNativeAttempts"].as_u64())
                })
            })
            .unwrap_or(1) as usize;
        let fallback_classes = model_group
            .and_then(|group| group["fallbackEligibleFailureClasses"].as_array().cloned())
            .or_else(|| hosted_routing.map(|routing| routing.fallback_classes.clone()));
        let follow_up = follow_up_request || public_tool_record.is_some() || !leases.is_empty();
        // A deployment serving a Messages request with a provider-managed
        // fallback (`fallbacks` or a credit token) runs that chain itself, and
        // is not retried in place.
        let provider_fallback = options
            .messages_request
            .as_ref()
            .is_some_and(|snapshot| snapshot.fallback_intent().is_some());
        let mut attempts = Vec::new();
        let mut in_place = Vec::new();
        for target in targets {
            // A follow-up turn visits each deployment once and may retry it in
            // place under its strategy's policy; those retries spend no visit.
            // Unlisted routes budget one native call per provider visit.
            if follow_up
                && unlisted.is_none()
                && !provider_fallback
                && let Some(policy) = crate::follow_up::FollowUpRetry::of_group(&target.group)
            {
                let tries = policy.attempts_per_deployment.max(1) as usize;
                in_place.extend((0..tries).map(|try_index| try_index > 0));
                attempts.extend(std::iter::repeat_n(target, tries));
                continue;
            }
            let count = (target.deployment["limits"]["maxNativeAttempts"]
                .as_u64()
                .unwrap_or(1) as usize)
                .min(target.group_attempt_limit())
                .min(max_attempts);
            in_place.extend(std::iter::repeat_n(false, count));
            attempts.extend(std::iter::repeat_n(target, count));
        }
        let targets = attempts;
        let reservation = if let Some(id) = &previous {
            let at = (self.inner.now)();
            let lease_ms = self.inner.ttl.clamp(1, 5 * 60 * 1000);
            let expires_at = at.saturating_add(lease_ms);
            if !self
                .inner
                .store
                .reserve(id, &reservation, expires_at, at)
                .await
            {
                return Err(gateway(
                    GatewayErrorKind::Conflict,
                    "previous response is already being continued",
                ));
            }
            Some(ResponseReservation::start(
                self.inner.store.clone(),
                (id.clone(), reservation),
                model.clone(),
                self.inner.now.clone(),
                expires_at,
                lease_ms,
                &options.context,
            ))
        } else {
            None
        };
        Ok(Prepared {
            request,
            public_input,
            public_tool_record,
            history,
            targets,
            in_place,
            follow_up,
            public_model: model,
            reservation,
            request_id: tokedex_core::ir::create_canonical_id("request"),
            max_attempts,
            fallback_classes,
            lease_lookup,
            native_preservation,
            chat,
            native_client: options.client_dialect.is_some(),
            on_served: options.on_served.clone(),
        })
    }

    /// Refuses client-held provider state when more than one credential account
    /// would be sent it: whether a provider takes it under another key is
    /// unproven. A target that cannot read the state never gets it, and one
    /// that takes it under any key has nothing to prove.
    fn admit_unleased_state(
        &self,
        request: &Value,
        history: &[Value],
        targets: &[Target],
        pin: Option<&[String]>,
    ) -> Result<(), EngineError> {
        let held: Vec<_> = history
            .iter()
            .chain(request["instructions"].as_array().into_iter().flatten())
            .filter(|item| holds_provider_state(item))
            .collect();
        if held.is_empty() {
            return Ok(());
        }
        // The accounts this request can reach: a provider pin narrows them, as it narrows the
        // targets later, so a turn pinned to one host may carry another host's replay state.
        let account = |target: &'_ Target| {
            pin.is_none_or(|pin| {
                pin.iter()
                    .any(|id| target.deployment["providerId"].as_str() == Some(id.as_str()))
            })
            .then(|| target.deployment["credentialResolverRef"]["reference"].as_str())
            .flatten()
            .map(str::to_owned)
        };
        let mut readers = Vec::new();
        for group in targets.chunk_by(|a, b| a.group["groupId"] == b.group["groupId"]) {
            let accounts: BTreeSet<_> = group.iter().filter_map(account).collect();
            // A Group whose members span continuation domains retries a refused
            // signature on another member, so client-held state reaches the host
            // that signed it, whichever credential that host reads: one reader.
            let spans = crate::vertex_hosts::members_span_continuation_domains(
                &self.inner.catalogue,
                &group[0].group,
            );
            for target in group {
                let Some(account) = account(target) else {
                    continue;
                };
                let reader = if spans {
                    accounts.clone()
                } else {
                    BTreeSet::from([account])
                };
                readers.push((target.slice()?, reader));
            }
        }
        let include_requested = encrypted_reasoning_requested(request);
        let keyless_domains = &self.inner.catalogue.facts()["anthropic"]["keylessThinkingDomains"];
        let several = held.iter().any(|item| {
            let sent: BTreeSet<_> = readers
                .iter()
                .filter(|(slice, _)| {
                    sent_keyed_replay_state(slice, item, include_requested, keyless_domains)
                })
                .map(|(_, reader)| reader)
                .collect();
            sent.len() > 1
        });
        if several {
            return Err(gateway(
                GatewayErrorKind::BadRequest,
                "unleased provider replay state spans more than one credential account",
            ));
        }
        Ok(())
    }
}

type TargetIdentity = (String, String, Vec<(String, String)>);
type ReportedSet = BTreeSet<(String, String)>;

/// The prepared candidates that dispatch, in order, and whether a root lacked
/// its credential.
///
/// Context fitting chooses first, among the ready roots. With `stable`, the
/// first root it keeps fixes what a Group request may lose: a retry or fallback
/// goes only to a member that loses nothing else, and any other is dropped
/// before `ready` reads its credential or any hook sees it.
fn select_ready(
    prepared: Vec<Target>,
    reported: &BTreeMap<TargetIdentity, ReportedSet>,
    fit: Option<(&Value, &CanonicalResponseRequest)>,
    stable: bool,
    mut read: impl FnMut(&Target) -> bool,
) -> (Vec<Target>, bool) {
    // Each candidate's credential is read at most once.
    let mut known = BTreeMap::new();
    let mut ready = |target: &Target| {
        *known
            .entry(target_identity(target))
            .or_insert_with(|| read(target))
    };
    // Context fitting chooses among the ready roots, as TypeScript's does; when
    // none of them fits, all are kept and the provider decides.
    let mut fitted: Vec<_> = prepared
        .iter()
        .filter(|target| target.fallback_path.is_empty() && ready(target))
        .cloned()
        .collect();
    if let Some((body, request)) = fit {
        prefer_context_fits(&mut fitted, body, request);
    }
    let fixed = if stable {
        fitted
            .first()
            .and_then(|first| reported.get(&target_identity(first)))
            .cloned()
    } else {
        None
    };
    let mut admitted = Vec::new();
    let mut ready_roots = BTreeSet::new();
    let mut unready = false;
    for target in prepared {
        let root = target.fallback_path.is_empty();
        if !root && !ready_roots.contains(target.candidate_id()) {
            continue;
        }
        if fixed.as_ref().is_some_and(|first| {
            !reported
                .get(&target_identity(&target))
                .is_some_and(|losses| losses.is_subset(first))
        }) {
            continue;
        }
        if !ready(&target) {
            unready |= root;
            continue;
        }
        if root {
            ready_roots.insert(target.candidate_id().to_owned());
        }
        admitted.push(target);
    }
    if let Some((body, request)) = fit {
        prefer_context_fits(&mut admitted, body, request);
    }
    (admitted, unready)
}

/// One prepared target: the Group serving it, its member, and its fallback walk.
fn target_identity(target: &Target) -> TargetIdentity {
    (
        target.group["groupId"].as_str().unwrap_or("").to_owned(),
        target.deployment["deploymentId"]
            .as_str()
            .unwrap_or("")
            .to_owned(),
        target.fallback_path.clone(),
    )
}

type Refusal = (usize, EngineError);

/// Where an admitting member lacks credentials, use the ready refusal.
/// Otherwise keep the first authored candidate, preferring a ready sibling
/// within that Group when all its members refuse for different reasons.
fn first_refusal(
    unready: bool,
    other: Option<Refusal>,
    ready: Option<Refusal>,
) -> Option<EngineError> {
    if unready {
        return ready.map(|(_, error)| error);
    }
    match (other, ready) {
        (Some(other), Some(ready)) => {
            let projection = matches!(&other.1, EngineError::Router(error)
                if !tokedex_core::errors::is_candidate_local_refusal(error));
            if other.0 < ready.0 && !projection {
                Some(other.1)
            } else {
                Some(ready.1)
            }
        }
        (other, ready) => other.or(ready).map(|(_, error)| error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unavailable_codec_cannot_mask_the_ready_members_refusal() {
        use tokedex_core::errors::{FidelityError, FidelityPhase, RouterError};
        let codec = RouterError::FidelityError(FidelityError::new(
            vec![tokedex_core::ir::unsupported(
                "$.text.format",
                "unavailable encoding",
                None,
            )],
            FidelityPhase::Request,
        ));
        let stream = || Some((1, unsupported("$.stream", "streaming").into()));
        let earlier = Some((0, codec.into()));
        assert!(
            first_refusal(false, earlier, stream())
                .unwrap()
                .to_string()
                .contains("$.stream")
        );
        // Within one Group the ready sibling's reason is actionable.
        let sibling = Some((1, unsupported("$.reasoning.effort", "effort").into()));
        assert!(
            first_refusal(false, sibling, stream())
                .unwrap()
                .to_string()
                .contains("$.stream")
        );
        // Across Groups, retain the first authored candidate's refusal.
        let control = Some((0, unsupported("$.reasoning.effort", "effort").into()));
        assert!(
            first_refusal(false, control, stream())
                .unwrap()
                .to_string()
                .contains("$.reasoning.effort")
        );
    }

    #[test]
    fn omitted_fidelity_is_best_effort_and_strict_cannot_be_overridden() {
        use tokedex_core::ir::FidelityPolicy::{BestEffort, Strict};
        assert_eq!(requested_fidelity(None, None), BestEffort);
        assert_eq!(requested_fidelity(None, Some(BestEffort)), BestEffort);
        assert_eq!(requested_fidelity(Some(BestEffort), Some(Strict)), Strict);
        assert_eq!(requested_fidelity(Some(Strict), Some(BestEffort)), Strict);
    }

    fn target(member: &str, window: u64, path: &[(&str, &str)]) -> Target {
        Target {
            deployment: json!({"deploymentId": member, "limits": {"contextWindowTokens": window}}),
            group: json!({"groupId": "fixture-group"}),
            custom: None,
            fallback_path: path
                .iter()
                .map(|(a, b)| ((*a).into(), (*b).into()))
                .collect(),
            ranked_effort: Default::default(),
        }
    }

    fn loss() -> ReportedSet {
        BTreeSet::from([("$.seed".to_owned(), "seed_omitted".to_owned())])
    }

    #[test]
    fn a_retry_never_loses_what_a_best_effort_request_s_first_attempt_did_not() {
        for lossy_first in [true, false] {
            let lossy = target("fixture-lossy", 4000, &[]);
            let lossless = target("fixture-lossless", 4000, &[]);
            let same = target(
                "fixture-same",
                4000,
                &[("fixture-group", "provider-unavailable")],
            );
            // A fallback member that would report otherwise.
            let differing = target(
                "fixture-differing",
                4000,
                &[("fixture-group", "provider-unavailable")],
            );
            let prepared = if lossy_first {
                vec![
                    lossy.clone(),
                    lossless.clone(),
                    same.clone(),
                    differing.clone(),
                ]
            } else {
                vec![
                    lossless.clone(),
                    lossy.clone(),
                    same.clone(),
                    differing.clone(),
                ]
            };
            let reported = BTreeMap::from([
                (target_identity(&lossy), loss()),
                (target_identity(&lossless), BTreeSet::new()),
                (
                    target_identity(&same),
                    if lossy_first { loss() } else { BTreeSet::new() },
                ),
                (
                    target_identity(&differing),
                    if lossy_first { BTreeSet::new() } else { loss() },
                ),
            ]);
            let mut read = Vec::new();
            let (kept, _) = select_ready(prepared, &reported, None, true, |target| {
                read.push(target_identity(target).1);
                true
            });
            let kept: Vec<_> = kept
                .iter()
                .map(|target| target_identity(target).1)
                .collect();
            if lossy_first {
                // Every other member loses the same or less.
                assert_eq!(
                    kept,
                    [
                        "fixture-lossy",
                        "fixture-lossless",
                        "fixture-same",
                        "fixture-differing"
                    ]
                );
                continue;
            }
            assert_eq!(kept, ["fixture-lossless", "fixture-same"]);
            // Root readiness is read once, for context fitting; the credential of a
            // fallback member that would lose more is never read.
            assert_eq!(
                read.iter().filter(|id| *id == "fixture-lossy").count(),
                1,
                "{read:?}"
            );
            assert!(!read.iter().any(|id| id == "fixture-differing"), "{read:?}");
        }
    }

    #[test]
    fn a_ready_member_serves_when_the_only_one_the_request_fits_has_no_credential() {
        // As TypeScript fits among ready members: none of them fits, so all
        // are kept and the provider decides.
        let body = json!({"model":"fixture","input":"abcd".repeat(1100),"maxOutputTokens":128});
        let request = CanonicalResponseRequest::from_value(body.clone()).unwrap();
        let small = target("fixture-small", 1000, &[]);
        let large = target("fixture-large", 2000, &[]);
        let reported = BTreeMap::from([
            (target_identity(&small), BTreeSet::new()),
            (target_identity(&large), loss()),
        ]);
        let mut read = Vec::new();
        let (kept, _) = select_ready(
            vec![small, large],
            &reported,
            Some((&body, &request)),
            true,
            |target| {
                read.push(target_identity(target).1);
                target_identity(target).1 != "fixture-large"
            },
        );
        let kept: Vec<_> = kept
            .iter()
            .map(|target| target_identity(target).1)
            .collect();
        assert_eq!(kept, ["fixture-small"]);
        // Each credential is looked up once; the missing one is never used.
        assert_eq!(read.iter().filter(|id| *id == "fixture-large").count(), 1);
        assert_eq!(read.iter().filter(|id| *id == "fixture-small").count(), 1);
    }

    #[test]
    fn the_only_member_the_request_fits_serves_though_an_earlier_one_reports_otherwise() {
        // The earlier member reports no loss but its window is too small; the
        // member the request fits reports one, and serves.
        let body = json!({"model":"fixture","input":"abcd".repeat(1100),"maxOutputTokens":128});
        let request = CanonicalResponseRequest::from_value(body.clone()).unwrap();
        let small = target("fixture-small", 1000, &[]);
        let large = target("fixture-large", 2000, &[]);
        let reported = BTreeMap::from([
            (target_identity(&small), BTreeSet::new()),
            (target_identity(&large), loss()),
        ]);
        let (kept, unready) = select_ready(
            vec![small, large],
            &reported,
            Some((&body, &request)),
            true,
            |_| true,
        );
        let kept: Vec<_> = kept
            .iter()
            .map(|target| target_identity(target).1)
            .collect();
        assert_eq!(kept, ["fixture-large"]);
        assert!(!unready);
    }
}
