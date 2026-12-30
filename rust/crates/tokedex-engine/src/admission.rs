//! Reviewed capability, fidelity, and reasoning admission.
use crate::carried_history::{TakenAsText, codec_takes_cache_marks};
use crate::catalogue::deployment_operation;
#[cfg(test)]
use crate::catalogue::single_wire_operation;
use crate::config::CustomProtocol;
use crate::continuation::{
    foreign_signed_reasoning_item, foreign_signed_tool_call, replay_state_kinds,
};
use crate::engine::CompiledEngine;
use crate::error::{EngineError, GatewayErrorKind, config, gateway};
use crate::native_request::reviewed_chat_implementation;
use crate::routing::Target;
use crate::{reasoning_admission, tool_admission};
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;
use tokedex_codecs::canonical::{
    MessagesThinkingOrigin, binds_contract, chat_reasoning_replay, encrypted_reasoning_requested,
    refuse_raw_chat_controls, unsupported,
};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{
    CanonicalResponseRequest, Fidelity, FidelityDecision, FidelityDegradation,
    FidelityDegradationAction, FidelityIssue,
};
use tokedex_core::json_schema::{SchemaFields, StrictSchemaHost, accepts_closed_schema};

/// The decisions one member serves under its Group's projection: its own
/// compiled admission narrowed to the projection's fidelity ceiling.
fn member_decisions(target: &Target, slice: &Value, operation: &Value) -> Vec<Value> {
    fn rows(value: &Value) -> &[Value] {
        value.as_array().map(Vec::as_slice).unwrap_or_default()
    }
    let ceiling = &target.group["projectionContract"]["fidelityCeiling"];
    // A provider-hosted model's Group narrows like a catalogue Group's; a model on a
    // server URL has no projection and takes no loss.
    if crate::routing::custom_server(target) || ceiling.is_null() {
        return rows(&slice["fidelityAdmission"]["degradationDecisions"]).to_vec();
    }
    let admission = &operation["fidelityAdmission"];
    if !rows(&admission["requestModes"])
        .iter()
        .any(|mode| mode == "best_effort")
        || !rows(&ceiling["allowedRequestModes"])
            .iter()
            .any(|mode| mode == "best_effort")
    {
        return Vec::new();
    }
    let allowed = rows(&ceiling["allowedDegradationIds"]);
    let carriers = rows(&ceiling["reportCarriers"]);
    rows(&admission["degradationDecisions"])
        .iter()
        .filter(|decision| {
            allowed.contains(&decision["degradationId"])
                && carriers.iter().any(|carrier| {
                    carrier["clientDialectId"] == decision["clientDialectId"]
                        && carrier["reportCarrierId"] == decision["reportCarrierId"]
                })
        })
        .cloned()
        .collect()
}

const FORCED_CHOICE_PIN: &str = "pin-reasoning-effort-none-with-forced-tool-choice";
/// A Group default effort a member must change for a required or named tool choice.
const FORCED_TOOL_CHOICE_EFFORT_REFUSAL: &str = "a required or named tool_choice on this model needs reasoning effort \"none\"; send \"none\", or send tool_choice \"auto\"";

/// The seed omission a native operation with no seed carries, whatever its degradation id.
fn seed_decision(rule: &Value) -> bool {
    rule["when"]["semanticFeatureId"] == "operational.seed"
        && rule["when"]["canonicalPath"] == "$.seed"
        && rule["action"] == "omit"
}

/// Whether the request names at least one stop sequence.
fn server_reasoning(request: &Value, protocol: &CustomProtocol) -> Result<(), EngineError> {
    let reasoning = &request["reasoning"];
    for (field, value) in reasoning
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, value)| !value.is_null())
    {
        let allowed = match (protocol, field.as_str()) {
            (CustomProtocol::ChatCompletions, "effort") => value.is_string(),
            (CustomProtocol::Responses | CustomProtocol::Messages { .. }, "effort") => {
                value.as_str().is_some_and(|value| value != "minimal")
            }
            (CustomProtocol::Responses, "summary" | "context") => value.is_string(),
            (CustomProtocol::Messages { .. }, "mode") => {
                matches!(value.as_str(), Some("adaptive" | "manual"))
            }
            (CustomProtocol::Messages { .. }, "budgetTokens") => {
                value
                    .as_u64()
                    .is_some_and(|budget| (1024..=64000).contains(&budget))
                    && reasoning["effort"].is_null()
            }
            (CustomProtocol::Messages { .. }, "display") => value.is_string(),
            _ => false,
        };
        if !allowed {
            return Err(unsupported(
                &format!("$.reasoning.{field}"),
                "the custom server protocol cannot represent this reasoning control",
            )
            .into());
        }
    }
    Ok(())
}

/// The native Messages decoder keeps output effort alongside disabled thinking
/// as a separate setting. Only an admitted native envelope can restore it.
pub(super) fn native_disabled_output_effort(request: &Value, native_messages: bool) -> bool {
    let options = &request["providerOptions"];
    let anthropic = &options["anthropic"];
    let output = &anthropic["outputConfig"];
    native_messages
        && request["reasoning"]["effort"] == "none"
        && [options, anthropic, output]
            .iter()
            .all(|value| value.as_object().is_some_and(|fields| fields.len() == 1))
        && serde_json::from_value::<tokedex_codecs::public_wire::MessagesEffort>(
            output["effort"].clone(),
        )
        .is_ok()
}

/// A required tool choice, or one naming a tool.
fn forced_tool_choice(request: &Value) -> bool {
    let choice = &request["toolChoice"];
    choice == "required"
        || (choice.is_object() && matches!(choice["type"].as_str(), Some("function" | "custom")))
}

const MESSAGES_SCHEMA_PATH: &str = "$.output_config.format.schema";
const GOOGLE_SCHEMA_PATH: &str = "$.generationConfig.responseJsonSchema";

fn schema_path(target: &Target) -> Option<&'static str> {
    match target.group["clientDialectId"].as_str()? {
        "anthropic.messages" => Some(MESSAGES_SCHEMA_PATH),
        "google.generate-content" => Some(GOOGLE_SCHEMA_PATH),
        _ => None,
    }
}

#[derive(PartialEq, Eq)]
pub(super) enum SchemaDelivery {
    Unchanged,
    Strict,
    Loss,
}

fn fits_strict_mode(schema: &Value, fields: SchemaFields, operation: &Value) -> bool {
    let host = StrictSchemaHost {
        responses: operation["providerDialectId"] == "openai.responses",
        refuses: operation["strictSchemaRefuses"]
            .as_array()
            .map_or(&[], Vec::as_slice),
    };
    accepts_closed_schema(schema, fields, host)
}

/// Messages and GenerateContent imply enforcement. Use the member's own wire proof.
pub(super) fn schema_delivery(
    request: &Value,
    target: &Target,
    operation: &Value,
    exact: bool,
) -> SchemaDelivery {
    let format = &request["text"]["format"];
    if format["type"] != "json_schema"
        || format.get("strict").is_some()
        || schema_path(target).is_none()
        || !matches!(
            operation["providerDialectId"].as_str(),
            Some("openai.chat-completions" | "openai.responses")
        )
    {
        return SchemaDelivery::Unchanged;
    }
    let schema = &format["schema"];
    if fits_strict_mode(schema, SchemaFields::Required, operation) {
        return SchemaDelivery::Strict;
    }
    if exact
        && let Some(optional) = operation["optionalSchemaProperties"].as_str()
        && fits_strict_mode(schema, SchemaFields::Optional, operation)
    {
        return match optional {
            "with-strict" => SchemaDelivery::Strict,
            "without-strict" => SchemaDelivery::Unchanged,
            _ => SchemaDelivery::Loss,
        };
    }
    SchemaDelivery::Loss
}

/// A classified control: the capability that honours it, the request feature
/// and path it governs, and the loss a target reports when it forwards the
/// control without honouring it.
struct ClassifiedControl {
    capability: &'static str,
    feature: &'static str,
    path: &'static str,
    report_code: &'static str,
}

const CLASSIFIED_CONTROLS: [ClassifiedControl; 5] = [
    ClassifiedControl {
        capability: "tools.named-function-choice",
        feature: "operational.named-tool-choice",
        path: "$.toolChoice",
        report_code: "provider.degradation.tools.named_choice_unhonoured",
    },
    ClassifiedControl {
        capability: "tools.required-choice",
        feature: "operational.required-tool-choice",
        path: "$.toolChoice",
        report_code: "provider.degradation.tools.required_choice_unhonoured",
    },
    ClassifiedControl {
        capability: "tools.parallel-calls-disabled",
        feature: "operational.parallel-tool-calls-false",
        path: "$.parallelToolCalls",
        report_code: "provider.degradation.tools.parallel_false_unhonoured",
    },
    ClassifiedControl {
        capability: "output.json-object",
        feature: "operational.json-object-format",
        path: "$.text.format.type",
        report_code: "provider.degradation.output.json_object_unhonoured",
    },
    ClassifiedControl {
        capability: "output.json-schema",
        feature: "operational.json-schema-format",
        path: "$.text.format.type",
        report_code: "provider.degradation.output.json_schema_unhonoured",
    },
];

/// Whether a request asks for `control`. A custom tool the member sends as a
/// function is chosen as that function.
fn requests_control(
    request: &Value,
    control: &ClassifiedControl,
    custom_as_function: bool,
) -> bool {
    let choice = &request["toolChoice"];
    let format = request.pointer("/text/format/type");
    match control.capability {
        "tools.named-function-choice" => {
            choice.is_object()
                && (choice["type"] == "function"
                    || custom_as_function && choice["type"] == "custom")
        }
        "tools.required-choice" => choice == "required",
        // As in TypeScript: disabling parallel calls asks nothing of a
        // request that offers no tools.
        "tools.parallel-calls-disabled" => {
            request["parallelToolCalls"] == false
                && request["tools"]
                    .as_array()
                    .is_some_and(|tools| !tools.is_empty())
        }
        "output.json-object" => format == Some(&json!("json_object")),
        "output.json-schema" => format == Some(&json!("json_schema")),
        _ => false,
    }
}

/// The request without the classified controls `refused` names, so admission
/// can judge the rest of it.
fn without_refused_controls(request: &Value, refused: &[FidelityIssue]) -> Value {
    let mut rest = request.clone();
    let Some(fields) = rest.as_object_mut() else {
        return rest;
    };
    for issue in refused {
        match issue.path.as_str() {
            "$.parallelToolCalls" => {
                fields.remove("parallelToolCalls");
            }
            "$.toolChoice" => {
                fields.remove("toolChoice");
            }
            "$.text.format.type" | MESSAGES_SCHEMA_PATH | GOOGLE_SCHEMA_PATH => {
                if let Some(text) = fields.get_mut("text").and_then(Value::as_object_mut) {
                    text.remove("format");
                }
            }
            _ => {}
        }
    }
    rest
}

/// Hints one API carries and another has no field for: losing one never keeps
/// a fallback away.
const HINT_LOSSES: [&str; 15] = [
    "cache_control_omitted",
    "context_management_noop",
    "conversation_detail_omitted",
    "image_detail_omitted",
    "message_name_omitted",
    "metadata_omitted",
    "prompt_cache_hint_omitted",
    "prompt_cache_options_omitted",
    "public_beta_omitted",
    "reasoning_control_omitted",
    "reasoning_display_noop",
    "unknown_field_omitted",
    "reasoning_display_omitted",
    "request_metadata_omitted",
    "tool_deferral_omitted",
];

/// How part of a conversation reaches a member that has no place for it: an
/// earlier search or tool call as text, a later instruction in the user's turn.
/// The words still arrive, so that never keeps a fallback away. At `$.tools`
/// the same codes are about a tool this turn asks for. Reasoning isn't here:
/// while a member that can read it is only busy, the turn waits for that member.
const CONVERSATION_LOSSES: [&str; 4] = [
    "custom_tool_as_string_function",
    "hosted_web_search_translated",
    "non_leading_instruction_hoisted",
    "tool_namespace_flattened",
];

fn in_conversation(path: &str) -> bool {
    ["$.input", "$.instructions"].iter().any(|field| {
        path.strip_prefix(field)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('['))
    })
}

/// What a decision loses, by path and name: a Group request's retry or fallback
/// goes only to a member that loses nothing else.
///
/// Each API has its own code for one loss, so only the code's last segment is
/// compared. A setting left out and one sent but ignored are the same loss: the
/// host runs at its own default.
pub(super) fn degradation_set(decision: &FidelityDecision) -> BTreeSet<(String, String)> {
    decision
        .degradations
        .iter()
        .filter_map(|loss| {
            let name = loss.code.rsplit('.').next().unwrap_or_default();
            if HINT_LOSSES.contains(&name)
                || CONVERSATION_LOSSES.contains(&name) && in_conversation(&loss.path)
            {
                return None;
            }
            let name = match loss.action {
                FidelityDegradationAction::ProviderDefault
                | FidelityDegradationAction::ForwardUnhonoured => "unhonoured",
                _ => name,
            };
            Some((loss.path.clone(), name.to_owned()))
        })
        .collect()
}

impl CompiledEngine {
    fn accepts_messages_origin(&self, target: &Target, origin: &Value) -> bool {
        let Some(destination) = target.messages_origin() else {
            // This route uses native bytes or its own carrier, never an origin label.
            return false;
        };
        if target.custom.is_some() {
            return &destination == origin;
        }
        // Unlike OpenAI encrypted items, reviewed Messages state can move between
        // compatible hosts. The claimed issuer still has to serve this model.
        origin["continuationDomain"] == destination["continuationDomain"]
            && origin["model"] == destination["model"]
            // Routing can leave the target's Group only the members ready for this
            // turn, so read who may have issued the state from the catalogue's Group.
            && target.group["groupId"]
                .as_str()
                .and_then(|id| self.inner.catalogue.deployment_group(id))
                .and_then(|group| group["deploymentIds"].as_array())
                .into_iter()
                .flatten()
                .filter_map(|id| self.inner.catalogue.deployment(id.as_str()?))
                .any(|member| member["providerId"] == origin["provider"])
    }

    /// Ranking uses the same complete local preparation as dispatch. Only
    /// removals common to every admitted member belong to the Group request.
    pub(super) fn prepare_group_ranking_request(
        &self,
        group: &Value,
        request: &Value,
        native_messages: bool,
    ) -> Result<Value, EngineError> {
        let mut admitted = Vec::new();
        let mut refusal = None;
        for id in group["deploymentIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            let deployment = self
                .inner
                .catalogue
                .deployment(id)
                .ok_or_else(|| config("strategy candidate has no deployment"))?;
            let target = Target {
                deployment: deployment.clone(),
                group: group.clone(),
                custom: None,
                fallback_path: Vec::new(),
                ranked_effort: Default::default(),
            };
            match self.prepare_member_request(request, &target, false, native_messages) {
                Ok((request, _)) => admitted.push(request),
                Err(error) => {
                    if refusal.is_none() {
                        refusal = Some(error);
                    }
                }
            }
        }
        if admitted.is_empty() {
            return Err(refusal.unwrap_or_else(|| config("strategy candidate has no deployment")));
        }
        let mut common = request.clone();
        common["fidelity"] = admitted[0]["fidelity"].clone();
        if let Some(reasoning) = common["reasoning"].as_object_mut() {
            reasoning.retain(|key, _| {
                admitted
                    .iter()
                    .any(|candidate| candidate["reasoning"].get(key).is_some())
            });
        }
        Ok(common)
    }

    pub(super) fn prepare_member_for_call(
        &self,
        request: &Value,
        target: &Target,
        preserved: bool,
        messages: Option<&tokedex_codecs::public_wire::MessagesRequestSnapshot>,
    ) -> Result<(Value, FidelityDecision), EngineError> {
        let (effective, mut decision) =
            self.prepare_member_request(request, target, preserved, messages.is_some())?;
        if target.custom.is_some()
            && deployment_operation(&target.deployment)?["providerDialectId"]
                == "anthropic.messages"
            && messages.is_some_and(|snapshot| snapshot.uses_basic_search())
        {
            decision.degradations.retain(|loss| {
                loss.path != "$.tools"
                    || loss.code != "provider.degradation.hosted_web_search_translated"
            });
        }
        Ok((effective, decision))
    }

    pub(super) fn prepare_member_request(
        &self,
        request: &Value,
        target: &Target,
        preserved: bool,
        native_messages: bool,
    ) -> Result<(Value, FidelityDecision), EngineError> {
        if target.custom.is_some()
            && request["reasoning"]["extensions"]
                .as_object()
                .is_some_and(|extensions| !extensions.is_empty())
        {
            return Err(unsupported(
                "$.reasoning.extensions",
                "this custom model accepts only typed reasoning controls",
            )
            .into());
        }
        let mut effective = request.clone();
        if effective.get("fidelity").is_none() {
            effective["fidelity"] = json!("best_effort");
        }
        // The router keeps the turn itself, so the provider is not asked to store it too.
        if effective["store"] == true
            && target.group["continuationPolicyId"] == "canonical-history"
            && let Some(request) = effective.as_object_mut()
        {
            request.remove("store");
        }
        let slice = target.slice()?;
        if effective["fidelity"] == "best_effort"
            && slice["fidelityAdmission"]["requestModes"]
                .as_array()
                .is_some_and(|modes| {
                    !modes.contains(&json!("best_effort")) && modes.contains(&json!("strict"))
                })
        {
            effective["fidelity"] = json!("strict");
        }
        let operation = target.deployment["operations"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|operation| operation["operationId"] == slice["operationId"])
            .ok_or_else(|| config("compiled member has no selected operation"))?;
        let group_default = target.group["defaultReasoningEffort"]
            .as_str()
            .filter(|effort| {
                (target.group["alwaysSendDefaultReasoningEffort"] == true
                    || operation["hostDefaultReasoningEffort"]
                        .as_str()
                        .is_some_and(|host| host != *effort))
                    && target.ranked_effort.send.is_none()
                    && crate::strategy::omits_reasoning_control(request)
            });
        if let Some(effort) = group_default {
            if preserved {
                return Err(unsupported(
                    "$.nativePreservation",
                    "member default effort cannot preserve the native request",
                )
                .into());
            }
            effective["reasoning"]["effort"] = json!(effort);
        }
        if operation["providerDialectId"] == "openai.chat-completions" {
            refuse_raw_chat_controls(
                &effective,
                target.deployment["providerId"].as_str().unwrap_or("openai"),
            )?;
        }
        let requires_none = operation["fidelityAdmission"]["degradationDecisions"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|rule| rule["degradationId"] == "pin-reasoning-effort-none-with-tools");
        let forced_requires_none = operation["fidelityAdmission"]["degradationDecisions"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|rule| rule["degradationId"] == FORCED_CHOICE_PIN);
        // Same-dialect Responses normally carries custom tools natively. Only
        // an explicitly reviewed member may instead use the function carrier.
        let lowers_custom = operation["providerDialectId"] != "openai.responses"
            || binds_contract(
                operation,
                "behavior.openai.responses.translated.custom-roundtrip.v1",
            )
            || binds_contract(operation, "behavior.xai.responses.custom-roundtrip.v1");
        // A Chat control the Group binds EXACT promises no loss: the classified
        // control admission below passes over a member that honours it only lossily.
        let exact = if target.custom.is_some() {
            Vec::new()
        } else {
            crate::catalogue::exact_chat_controls(
                &self.inner.catalogue,
                &slice["effectiveBehaviorBindings"],
            )
        };
        // A member's own decisions, not the Group's union, say what it serves,
        // and none for a control the Group promises exactly.
        let mut own = member_decisions(target, slice, operation);
        own.retain(|decision| {
            !exact
                .iter()
                .any(|(_, feature)| decision["when"]["semanticFeatureId"] == *feature)
        });
        let decisions = own.as_slice();
        let signed_search = crate::search_replay::restore(
            self,
            target,
            &mut effective,
            &operation["providerDialectId"],
        )?;
        let search_loss = tool_admission::translate_search(
            &mut effective,
            target,
            slice,
            operation,
            decisions,
            signed_search,
        )?;
        let mut as_text = TakenAsText::default();
        if !signed_search {
            self.searches_as_text(&mut effective, target, slice, &mut as_text);
        }
        let best_effort = effective["fidelity"] == "best_effort";
        // Project the declaration before checking its grammar. A namespace
        // carrying valid functions can still need an explicit choice. A
        // member with no function support cannot accept it in either mode.
        let namespaces = crate::tool_namespace::flatten(
            &mut effective,
            &target.group,
            slice,
            &self.inner.catalogue.facts()["toolFamilies"],
        )?;
        let uncached = self.take_unread_cache_controls(&mut effective, target, slice)?;
        // The member would send a custom tool as a function, which isn't approved for this caller.
        let unapproved_custom = lowers_custom
            && !decisions
                .iter()
                .any(|rule| rule["when"]["semanticFeatureId"] == "operational.custom-tool");
        self.calls_as_text(
            &mut effective,
            target,
            slice,
            unapproved_custom,
            &mut as_text,
        );
        // The requested output ceiling applies before input delivery and
        // file affinity, even when no member can accept either requirement.
        if let Some(maximum) = target.deployment["limits"]["maxOutputTokens"].as_f64()
            && effective["maxOutputTokens"]
                .as_f64()
                .is_some_and(|requested| requested > maximum)
        {
            return Err(unsupported(
                "$.maxOutputTokens",
                "Requested output exceeds the deployment maximum",
            )
            .into());
        }
        let choice = &effective["toolChoice"];
        let missing_choice = operation["requiresExplicitToolChoice"] == true
            && effective["tools"]
                .as_array()
                .is_some_and(|tools| !tools.is_empty())
            && (choice.is_null()
                || choice == "auto"
                || (choice["type"] == "allowed_tools" && choice["mode"] == "auto"));
        // A declaration the dialect cannot carry fails before member-local
        // delivery. Check the grammar on that refusal path too, leaving valid
        // families' binding checks in their usual place after delivery.
        let delivery = self.admit_delivery(&effective, target, slice, operation);
        let strict_namespace = !best_effort && !namespaces.degradations.is_empty();
        if missing_choice || strict_namespace || delivery.is_err() {
            let native = target.group["clientDialectId"] == "openai.responses"
                && operation["providerDialectId"] == "openai.responses";
            tool_admission::admit(
                &effective,
                &self.inner.catalogue.facts()["toolFamilies"],
                native,
                search_loss.is_some(),
                |capability| {
                    !strict_namespace
                        || missing_choice
                        || target.custom.is_some()
                        || self.supports(target, slice, operation, capability)
                },
            )
            .map_err(|error| namespaces.caller_position(error.into()))?;
        }
        if missing_choice {
            return Err(unsupported(
                "$.toolChoice",
                "Tool declarations require an explicit tool choice",
            )
            .into());
        }
        let mut served_slice = slice.clone();
        served_slice["fidelityAdmission"]["degradationDecisions"] = json!(own);
        if preserved
            && (search_loss.is_some()
                || !namespaces.degradations.is_empty()
                || uncached.is_some()
                || !as_text.is_empty())
        {
            return Err(unsupported(
                "$.nativePreservation",
                "member transformation cannot preserve the admitted native request",
            )
            .into());
        }
        self.gate_carried_reasoning(&mut effective, target, slice, operation);
        let mut replay_loss = None;
        // The projection omits foreign signed reasoning for the Group; a member
        // that does not admit that omission itself refuses it as the loss.
        let group_decisions = slice["fidelityAdmission"]["degradationDecisions"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let mut replay_admitted = true;
        let messages = native_messages
            && target.group["clientDialectId"] == "anthropic.messages"
            && operation["providerDialectId"] == "anthropic.messages";
        let foreign = |item: &Value| {
            if !messages || item["type"] != "reasoning" {
                return false;
            }
            let origin = &item["extensions"]["tokedex.reasoning-origin"];
            let domain = &slice["continuationDomainId"];
            if !origin.is_null() {
                return !self.accepts_messages_origin(target, origin);
            }
            match item["providerState"][0]["type"].as_str() {
                None => target.custom.is_none() && domain == "anthropic.messages.conversation",
                Some("minimax.thinking") => {
                    target.custom.is_some() || domain != "minimax.messages.conversation"
                }
                Some("anthropic.thinking" | "anthropic.redacted_thinking") => {
                    target.custom.is_some() || domain != "anthropic.messages.conversation"
                }
                _ => false,
            }
        };
        let unsigned = effective["input"].as_array().is_some_and(|input| {
            input
                .iter()
                .any(|item| item["providerState"][0].is_null() && foreign(item))
        });
        let from_another_model = effective["input"]
            .as_array()
            .is_some_and(|input| input.iter().any(foreign));
        if from_another_model
            && (!best_effort
                || !group_decisions.iter().any(|rule| {
                    rule["action"] == "omit"
                        && rule["when"]["semanticFeatureId"]
                            == "operational.foreign-reasoning-replay"
                }))
        {
            return Err(unsupported(
                "$.input",
                if unsigned {
                    "unsigned thinking"
                } else {
                    "thinking from another model"
                },
            )
            .into());
        }
        // Strict keeps the state, so admission must check its required capability.
        if let Some(decision) = group_decisions.iter().find(|rule| {
            rule["action"] == "omit"
                && rule["when"]["canonicalPath"] == "$.input"
                && rule["when"]["semanticFeatureId"] == "operational.foreign-reasoning-replay"
                && best_effort
        }) {
            replay_admitted = decisions.contains(decision);
            if !slice["continuationDomainId"].is_string() {
                return Err(config("compiled Group lacks its continuation domain"));
            }
            let include_requested = encrypted_reasoning_requested(&effective);
            let unread = self.unread_reasoning(&effective, target, slice);
            if let Some(input) = effective["input"].as_array_mut() {
                let before = input.len();
                let mut index = 0;
                let mut issued = false;
                input.retain(|item| {
                    let drops = foreign(item)
                        || foreign_signed_reasoning_item(slice, item, include_requested)
                        || unread.contains(&index);
                    index += 1;
                    issued |= drops && !replay_state_kinds(item).is_empty();
                    !drops
                });
                if input.len() != before {
                    if signed_search {
                        return Err(crate::search_replay::refused().into());
                    }
                    let code = decision["resultContract"]["reportCode"]
                        .as_str()
                        .ok_or_else(|| config("compiled degradation lacks its report code"))?;
                    let (feature, source, reason) = if unsigned {
                        (
                            "unsigned thinking",
                            "reasoning",
                            "This target requires a signature on thinking blocks.",
                        )
                    } else if from_another_model {
                        (
                            "foreign signed reasoning item",
                            "reasoning.signed-state",
                            "The item carries reasoning state another provider or model produced, which this target cannot read or replay.",
                        )
                    } else if issued {
                        (
                            "foreign signed reasoning item",
                            "reasoning.signed-state",
                            "The item carries another provider's signed reasoning state, which this target cannot read or replay.",
                        )
                    } else {
                        (
                            "unsigned reasoning",
                            "reasoning",
                            "This target takes back only reasoning it signed.",
                        )
                    };
                    if preserved {
                        return Err(unsupported(
                            "$.nativePreservation",
                            "member transformation cannot preserve the admitted native request",
                        )
                        .into());
                    }
                    replay_loss = Some(FidelityDegradation {
                        reasoning: None,
                        code: code.into(),
                        path: "$.input".into(),
                        related_paths: None,
                        feature: feature.into(),
                        action: FidelityDegradationAction::Omit,
                        source: source.into(),
                        target: Some("provider_history_without_reasoning".into()),
                        reason: reason.into(),
                        provider_profile_id: None,
                    });
                }
            }
        }
        let signature_loss = drop_foreign_tool_call_signatures(
            &mut effective,
            &target.group,
            slice,
            group_decisions,
            best_effort,
            self.reads_call_signatures(target, slice),
        )?;
        let (deferral_loss, beta_loss) = if operation["providerDialectId"] == "anthropic.messages" {
            (None, None)
        } else {
            (
                take_tool_deferral(&mut effective, decisions, best_effort)?,
                take_betas(&mut effective, &target.group, decisions, best_effort)?,
            )
        };
        let custom_rule = self.inner.catalogue.facts()["toolFamilies"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|family| family["id"] == "custom")
            .and_then(|family| family.pointer("/crossDialect/semanticFeatureId"))
            .and_then(|feature| {
                decisions.iter().find(|rule| {
                    rule["action"] == "approximate"
                        && rule["clientDialectId"] == target.group["clientDialectId"]
                        && rule["when"]["canonicalPath"] == "$.tools"
                        && rule["when"]["semanticFeatureId"] == *feature
                })
            });
        let custom_requested = lowers_custom && requests_tool_roundtrip(&effective, "custom");
        let custom_loss = if custom_requested {
            let nested = effective["tools"].as_array().and_then(|tools| {
                tools.iter().position(|tool| {
                    tool["type"] == "namespace"
                        && tool["config"]["tools"].as_array().is_some_and(|children| {
                            children.iter().any(|child| child["type"] == "custom")
                        })
                })
            });
            if let Some(index) = nested {
                return Err(unsupported(
                    &format!("$.tools[{index}]"),
                    "a custom tool nested in a namespace has no string function carrier",
                )
                .into());
            }
            tool_admission::refuse_custom_losses(&effective)?;
            let path = if effective["tools"]
                .as_array()
                .is_some_and(|tools| tools.iter().any(|tool| tool["type"] == "custom"))
            {
                "$.tools".to_owned()
            } else {
                ["input", "instructions"]
                    .into_iter()
                    .find_map(|field| {
                        effective[field]
                            .as_array()?
                            .iter()
                            .position(|item| {
                                matches!(
                                    item["type"].as_str(),
                                    Some("custom_tool_call" | "custom_tool_call_output")
                                )
                            })
                            .map(|index| format!("$.{field}[{index}]"))
                    })
                    .unwrap_or_else(|| "$.toolChoice".to_owned())
            };
            let Some(rule) = custom_rule else {
                delivery?;
                return Err(unsupported(&path, "unadmitted custom tool").into());
            };
            if preserved {
                return Err(unsupported(
                    "$.nativePreservation",
                    "member transformation cannot preserve the admitted native request",
                )
                .into());
            }
            let reason = "The target has no custom tool, so supported unconstrained or text custom tools use a function tool with one string input; this adaptation does not support custom grammars.";
            let code = rule["resultContract"]["reportCode"]
                .as_str()
                .ok_or_else(|| config("compiled degradation lacks its report code"))?;
            if effective["fidelity"] != "best_effort" {
                let mut issue = tokedex_core::ir::unsupported(&path, "custom tool", Some(reason));
                issue.code = Some(code.into());
                return Err(request_history_refusal(issue));
            }
            let related_paths = (path != "$.tools").then(|| vec!["$.tools".into()]);
            Some(FidelityDegradation {
                reasoning: None,
                code: code.into(),
                path,
                related_paths,
                feature: "custom tool".into(),
                action: FidelityDegradationAction::Approximate,
                source: "custom tool".into(),
                target: Some("string_input_function_tool".into()),
                reason: reason.into(),
                provider_profile_id: None,
            })
        } else {
            None
        };
        let control_losses = self
            .classified_controls(
                &mut effective,
                target,
                operation,
                decisions,
                custom_loss.is_some(),
            )
            .map_err(|refusal| {
                self.with_rest_refused(refusal, request, target, preserved, native_messages)
            })?;
        let mut loss = None;
        // A none-only effort domain is not a claim about tools: only the selected
        // member's reviewed rule may change this target-local request.
        if requires_none
            && effective["reasoning"]["effort"] != "none"
            && (requests_tool_roundtrip(&effective, "function")
                || !tokedex_core::ir::continuation_lookup_references(
                    &CanonicalResponseRequest::from_value(effective.clone())?,
                )
                .is_empty()
                || custom_loss.is_some())
        {
            let decision = decisions
                .iter()
                .find(|rule| {
                    rule["degradationId"] == "pin-reasoning-effort-none-with-tools"
                        && rule["action"] == "approximate"
                        && rule["when"]["canonicalPath"] == "$.reasoning.effort"
                })
                .ok_or_else(|| {
                    unsupported(
                        "$.reasoning.effort",
                        "this Group admits tools only with explicit reasoning effort none",
                    )
                })?;
            let code = decision["resultContract"]["reportCode"]
                .as_str()
                .ok_or_else(|| config("compiled degradation lacks its report code"))?;
            let path = decision["when"]["canonicalPath"]
                .as_str()
                .ok_or_else(|| config("compiled degradation lacks its canonical path"))?;
            if effective["fidelity"] != "best_effort" {
                return Err(RouterError::FidelityError(
                    tokedex_core::errors::FidelityError::new(
                        vec![FidelityIssue {
                            code: Some(code.into()),
                            path: path.into(),
                            related_paths: None,
                            feature: "reasoning effort with tools".into(),
                            fidelity: Fidelity::Unsupported,
                            reason: Some("This model takes tools here only with reasoning effort none; best effort states it, and its Responses dialect serves reasoning with tools.".into()),
                            provider_profile_id: None,
                        }],
                        tokedex_core::errors::FidelityPhase::Request,
                    ),
                )
                .into());
            }
            if preserved {
                return Err(unsupported(
                    "$.nativePreservation",
                    "member transformation cannot preserve the admitted native request",
                )
                .into());
            }
            loss = Some(FidelityDegradation {
                reasoning: None,
                code: code.into(),
                path: path.into(),
                related_paths: None,
                feature: "reasoning effort with tools".into(),
                action: FidelityDegradationAction::Approximate,
                source: effective
                    .pointer("/reasoning/effort")
                    .map(|effort| {
                        effort.as_str().map(str::to_owned).unwrap_or_else(|| tokedex_catalogue::canonical_json(effort))
                    })
                    .unwrap_or_else(|| "provider_default".into()),
                target: Some("none".into()),
                reason: "This model takes tools here only with reasoning effort none; its Responses dialect serves reasoning with tools.".into(),
                provider_profile_id: None,
            });
            if !effective["reasoning"].is_object() {
                effective["reasoning"] = json!({});
            }
            effective["reasoning"]["effort"] = json!("none");
        }
        // A member carrying this pin refuses a required or named tool choice
        // while it reasons and honours one exactly with effort none; strict
        // leaves it to the Group's other members.
        if forced_requires_none
            && forced_tool_choice(&effective)
            && effective["reasoning"]["effort"] != "none"
        {
            let decision = decisions.iter().find(|rule| {
                rule["degradationId"] == FORCED_CHOICE_PIN && rule["action"] == "approximate"
            });
            let reason = "This model takes a required or named tool choice here only with reasoning effort none.";
            let code = decision
                .and_then(|rule| rule["resultContract"]["reportCode"].as_str())
                .unwrap_or("provider.parameter.unsupported");
            if decision.is_none() || effective["fidelity"] != "best_effort" {
                return Err(
                    RouterError::FidelityError(tokedex_core::errors::FidelityError::new(
                        vec![FidelityIssue {
                            code: Some(code.into()),
                            path: "$.reasoning.effort".into(),
                            related_paths: None,
                            feature: "reasoning effort with forced tool choice".into(),
                            fidelity: Fidelity::Unsupported,
                            reason: Some(format!("{reason} Best effort states it.")),
                            provider_profile_id: None,
                        }],
                        tokedex_core::errors::FidelityPhase::Request,
                    ))
                    .into(),
                );
            }
            if preserved {
                return Err(unsupported(
                    "$.nativePreservation",
                    "member transformation cannot preserve the admitted native request",
                )
                .into());
            }
            loss = Some(FidelityDegradation {
                reasoning: None,
                code: code.into(),
                path: "$.reasoning.effort".into(),
                related_paths: None,
                feature: "reasoning effort with forced tool choice".into(),
                action: FidelityDegradationAction::Approximate,
                source: effective
                    .pointer("/reasoning/effort")
                    .filter(|effort| !effort.is_null())
                    .map(|effort| {
                        effort
                            .as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| tokedex_catalogue::canonical_json(effort))
                    })
                    .unwrap_or_else(|| "provider_default".into()),
                target: Some("none".into()),
                reason: reason.into(),
                provider_profile_id: None,
            });
            if !effective["reasoning"].is_object() {
                effective["reasoning"] = json!({});
            }
            effective["reasoning"]["effort"] = json!("none");
        }
        // An emulated stop is never sent; the engine cuts the answer itself. A
        // route that refuses stop sequences is one of these, whatever the
        // member's fidelity policy.
        if crate::stop_emulation::emulates(operation)
            && let Some(request) = effective.as_object_mut()
        {
            request.remove("stop");
        }
        // Best effort omits a seed where the member approves that for this caller.
        let mut seed_loss = None;
        if !effective["seed"].is_null()
            && operation["fidelityAdmission"]["degradationDecisions"]
                .as_array()
                .into_iter()
                .flatten()
                .any(seed_decision)
        {
            let reason =
                "This model takes no seed here, so it is left out and sampling is not repeatable.";
            let Some(decision) = decisions
                .iter()
                .find(|rule| seed_decision(rule))
                .filter(|_| effective["fidelity"] == "best_effort")
            else {
                return Err(
                    RouterError::FidelityError(tokedex_core::errors::FidelityError::new(
                        vec![FidelityIssue {
                            code: Some("provider.parameter.unsupported".into()),
                            path: "$.seed".into(),
                            related_paths: None,
                            feature: "seed".into(),
                            fidelity: Fidelity::Unsupported,
                            reason: Some(format!(
                                "{reason} Best effort sends the request without it."
                            )),
                            provider_profile_id: None,
                        }],
                        tokedex_core::errors::FidelityPhase::Request,
                    ))
                    .into(),
                );
            };
            if preserved {
                return Err(unsupported(
                    "$.nativePreservation",
                    "member transformation cannot preserve the admitted native request",
                )
                .into());
            }
            let code = decision["resultContract"]["reportCode"]
                .as_str()
                .ok_or_else(|| config("compiled degradation lacks its report code"))?;
            if let Some(request) = effective.as_object_mut() {
                request.remove("seed");
            }
            seed_loss = Some(FidelityDegradation {
                reasoning: None,
                code: code.into(),
                path: "$.seed".into(),
                related_paths: None,
                feature: "seed".into(),
                action: FidelityDegradationAction::Omit,
                source: "seed".into(),
                target: Some("provider_default".into()),
                reason: reason.into(),
                provider_profile_id: None,
            });
        }
        // A strict declaration that would have to be reshaped is refused
        // at the Group. Member delivery precedes its local effort domain.
        if !best_effort
            && let Some(refusal) = namespaces.refusal(best_effort, decisions, &target.group)
        {
            return Err(refusal);
        }
        delivery?;
        // Server URLs use their native protocol. Provider-hosted groups also
        // check the installed operation's domains and the client projection.
        let reasoning_losses = if !crate::routing::custom_server(target) {
            reasoning_admission::prepare(
                &self.inner.catalogue,
                &mut effective,
                &target.group,
                &served_slice,
                (&target.deployment, operation),
                preserved,
                requires_none || forced_requires_none,
                target.custom.is_some(),
            )?
        } else {
            vec![]
        };
        if let Some(effort) = group_default
            && (effective["reasoning"]["effort"] != effort
                || loss.is_some()
                || reasoning_losses
                    .iter()
                    .any(|loss| loss.path == "$.reasoning.effort"))
        {
            let forced = loss
                .as_ref()
                .is_some_and(|loss| loss.feature == "reasoning effort with forced tool choice");
            return Err(unsupported(
                "$.reasoning.effort",
                if forced {
                    FORCED_TOOL_CHOICE_EFFORT_REFUSAL
                } else {
                    "The selected member cannot preserve the exact Group default reasoning effort"
                },
            )
            .into());
        }
        if let Some(effort) = target.ranked_effort.send {
            if loss.is_some() {
                return Err(unsupported("$.reasoning.effort", "the reasoning effort selected by the ModelGroup conflicts with its tool admission").into());
            }
            if preserved {
                return Err(unsupported(
                    "$.nativePreservation",
                    "the ranked reasoning effort cannot preserve the native request",
                )
                .into());
            }
            if !effective["reasoning"].is_object() {
                effective["reasoning"] = json!({});
            }
            effective["reasoning"]["effort"] = json!(effort);
        }
        if let Some(effort) = target.ranked_effort.send {
            let selected_losses = reasoning_admission::prepare(
                &self.inner.catalogue,
                &mut effective,
                &target.group,
                &served_slice,
                (&target.deployment, operation),
                preserved,
                requires_none || forced_requires_none,
                target.custom.is_some(),
            )?;
            if effective.pointer("/reasoning/effort") != Some(&json!(effort))
                || selected_losses
                    .iter()
                    .any(|loss| loss.path == "$.reasoning.effort")
            {
                return Err(unsupported(
                    "$.reasoning.effort",
                    "the reasoning effort selected by the ModelGroup must be served exactly",
                )
                .into());
            }
        }
        prepare_chat_history(&mut effective, &target.group, slice)?;
        if let Some(limit) = operation["maxToolDefinitions"].as_u64()
            && effective["tools"]
                .as_array()
                .is_some_and(|tools| tools.len() as u64 > limit)
        {
            return Err(unsupported(
                "$.tools",
                "Declared tool count exceeds the deployment maximum",
            )
            .into());
        }
        self.admit(
            &effective,
            target,
            slice,
            native_messages,
            search_loss.is_some(),
            decisions,
        )
        .map_err(|error| namespaces.caller_position(error))?;
        // Gemini's native codec owns the custom carrier and its signed-turn
        // replay. Other approved members reuse their normal function codecs.
        let dialect = operation["providerDialectId"].as_str().unwrap_or("");
        if custom_loss.is_some() && dialect != "google.generate-content" {
            // Chat, Messages and xAI describe a custom tool's format to the
            // model under best effort. A member that sends custom tools to
            // another Responses API, Cohere or Bedrock Converse can't carry a
            // grammar, so it refuses one here and routing passes over it.
            let messages_or_xai = dialect == "anthropic.messages"
                || operation["continuationDomainId"] == "xai.responses.conversation";
            let describes_format = effective["fidelity"] == "best_effort"
                && (messages_or_xai || dialect == "openai.chat-completions");
            // The analysis for Messages and xAI refuses a shared name itself, beside whatever
            // else it refuses.
            if !messages_or_xai {
                tool_admission::refuse_shared_names(&effective, dialect)?;
            }
            tool_admission::string_functions(&mut effective, dialect, describes_format)?;
            self.admit(
                &effective,
                target,
                slice,
                native_messages,
                search_loss.is_some(),
                decisions,
            )
            .map_err(|error| namespaces.caller_position(error))?;
        }
        if (effective["fidelity"] != "best_effort" || !replay_admitted)
            && let Some(loss) = &replay_loss
        {
            return Err(
                RouterError::FidelityError(tokedex_core::errors::FidelityError::new(
                    vec![FidelityIssue {
                        code: Some(loss.code.clone()),
                        path: loss.path.clone(),
                        related_paths: None,
                        feature: loss.feature.clone(),
                        fidelity: Fidelity::Unsupported,
                        reason: Some(loss.reason.clone()),
                        provider_profile_id: None,
                    }],
                    tokedex_core::errors::FidelityPhase::Request,
                ))
                .into(),
            );
        }
        let mut fidelity = self.fidelity(&effective, target, native_messages)?;
        if let Some(refusal) = namespaces.refusal(best_effort, decisions, &target.group) {
            return Err(refusal);
        }
        for loss in &fidelity.degradations {
            if !decisions.iter().any(|rule| {
                let path = &rule["when"]["canonicalPath"];
                rule["resultContract"]["reportCode"] == loss.code
                    && rule["action"] == json!(loss.action)
                    && (path == &loss.path
                        || loss
                            .related_paths
                            .iter()
                            .flatten()
                            .any(|related| path == related))
            }) {
                return Err(unsupported(&loss.path, &loss.feature).into());
            }
        }
        // The group reports caller-facing changes before the codec adds
        // its own. A provider can describe the same change in other words.
        let provider_losses = std::mem::take(&mut fidelity.degradations);
        if let Some(search) = search_loss {
            if !signed_search
                && request["input"]
                    .as_array()
                    .is_some_and(|items| items.iter().any(|i| i["type"] == "web_search_call"))
            {
                fidelity.degradations.push(FidelityDegradation {
                    path: "$.input".into(),
                    related_paths: Some(vec!["$.tools".into()]),
                    feature: "web search history".into(),
                    source: "web_search_call".into(),
                    target: Some("assistant_text".into()),
                    reason: "Only visible search actions and sources are carried forward, without provider state."
                        .into(),
                    ..search.clone()
                });
            }
            if effective["tools"]
                .as_array()
                .is_some_and(|tools| tools.iter().any(|tool| tool["type"] == "web_search"))
            {
                if target.custom.is_some() {
                    // The reviewed grant covers the wire format, not execution by a custom model.
                    let dialect = &operation["providerDialectId"];
                    let unchanged = target.group["clientDialectId"] == *dialect
                        && dialect == "openai.responses"
                        && request["tools"].as_array().is_some_and(|tools| {
                            tools
                                .iter()
                                .any(|tool| tool == &json!({"type":"web_search"}))
                        });
                    let warning = FidelityDegradation {
                        code: "provider.degradation.hosted_web_search_unverified".into(),
                        source: "web_search".into(),
                        target: Some("custom_model".into()),
                        reason: "Tokedex has no evidence that this custom model runs web search."
                            .into(),
                        ..search.clone()
                    };
                    if !unchanged {
                        let mut change = search;
                        if change.code == "provider.degradation.hosted_web_search_translated" {
                            change.reason = if dialect == "anthropic.messages"
                                && target.group["clientDialectId"] == *dialect
                            {
                                "The basic Messages search tool does not support dynamic filtering."
                            } else {
                                "The provider may use its own web search. Dynamic filtering, rankings, citations and available source details may differ."
                            }
                            .into();
                        }
                        fidelity.degradations.push(change);
                    }
                    fidelity.degradations.push(warning);
                } else {
                    fidelity.degradations.push(search);
                }
            }
            fidelity.fidelity = Fidelity::LossyTransform;
        }
        if let Some(custom) = custom_loss {
            fidelity.degradations.push(custom);
            fidelity.fidelity = Fidelity::LossyTransform;
        }
        if !reasoning_losses.is_empty() {
            fidelity.degradations.extend(reasoning_losses);
            fidelity.fidelity = Fidelity::LossyTransform;
        }
        if !control_losses.is_empty() {
            fidelity.degradations.extend(control_losses);
            fidelity.fidelity = Fidelity::LossyTransform;
        }
        if let Some(loss) = loss {
            fidelity.degradations.push(loss);
            fidelity.fidelity = Fidelity::LossyTransform;
        }
        if let Some(loss) = seed_loss {
            fidelity.degradations.push(loss);
            fidelity.fidelity = Fidelity::LossyTransform;
        }
        if let Some(loss) = deferral_loss {
            fidelity.degradations.push(loss);
            fidelity.fidelity = Fidelity::LossyTransform;
        }
        if let Some(loss) = signature_loss {
            fidelity.degradations.insert(0, loss);
            fidelity.fidelity = Fidelity::LossyTransform;
        }
        if let Some(loss) = replay_loss {
            fidelity.degradations.insert(0, loss);
            fidelity.fidelity = Fidelity::LossyTransform;
        }
        for loss in [as_text.loss(slice)?, uncached, beta_loss]
            .into_iter()
            .flatten()
        {
            fidelity.degradations.insert(0, loss);
            fidelity.fidelity = Fidelity::LossyTransform;
        }
        if !namespaces.degradations.is_empty() {
            fidelity.degradations.splice(0..0, namespaces.degradations);
            fidelity.fidelity = Fidelity::LossyTransform;
        }
        fidelity.degradations.extend(provider_losses);
        if fidelity.degradations.len() > 1 {
            let mut seen = BTreeSet::new();
            fidelity
                .degradations
                .retain(|loss| seen.insert((loss.code.clone(), loss.path.clone())));
        }
        if target.ranked_effort.send.is_some() || target.ranked_effort.note {
            let (code, reason) = if let Some(effort) = target.ranked_effort.send {
                (
                    "router.reasoning_effort.selected",
                    format!(
                        "effort selected by router: the ModelGroup sent {effort}, the effort this model ranked at, in place of the request's effort or its absence"
                    ),
                )
            } else {
                ("router.reasoning_effort.not_set", "effort not set by router: the ModelGroup ranked this model at a score measured without the effort it runs at being set by the router".into())
            };
            fidelity
                .issues
                .get_or_insert_with(Vec::new)
                .push(FidelityIssue {
                    code: Some(code.into()),
                    path: "$.reasoning.effort".into(),
                    related_paths: None,
                    feature: "reasoning effort".into(),
                    fidelity: Fidelity::Native,
                    reason: Some(reason),
                    provider_profile_id: None,
                });
        }
        // Outside the Group's ceiling: admission judged the request without it.
        if let Some(summary) = target.group["defaultReasoningSummary"].as_str()
            && !preserved
            && effective["reasoning"].get("summary").is_none()
            && crate::catalogue::admits_default_summary(
                self.inner.catalogue.compiled(),
                operation,
                summary,
            )
        {
            if !effective["reasoning"].is_object() {
                effective["reasoning"] = json!({});
            }
            effective["reasoning"]["summary"] = json!(summary);
        }
        Ok((effective, fidelity))
    }

    /// The classified controls a request asks of a route that holds them to
    /// its bindings, before any provider call: each is honoured exactly, or
    /// forwarded unhonoured at best effort under the member's own reviewed
    /// loss, which the Group approves too. Any other is refused, so a
    /// candidate without reviewed authority for a control never receives it.
    fn classified_controls(
        &self,
        request: &mut Value,
        target: &Target,
        operation: &Value,
        decisions: &[Value],
        custom_as_function: bool,
    ) -> Result<Vec<FidelityDegradation>, EngineError> {
        let group = target.slice()?;
        let rows = |value: &'_ Value| value.as_array().cloned().unwrap_or_default();
        let ceiling = rows(&group["effectiveBehaviorBindings"]);
        let member: Vec<Value> = rows(&operation["effectiveBehaviorBindings"])
            .into_iter()
            .filter(|binding| {
                ceiling
                    .iter()
                    .any(|entry| entry["behaviorContractId"] == binding["behaviorContractId"])
            })
            .collect();
        let rule = |decision: &Value| {
            let mut rule = decision.clone();
            if let Some(fields) = rule.as_object_mut() {
                fields.remove("defaultEligible");
            }
            rule
        };
        let approved = |field: &Value, decision: &Value| {
            rows(field)
                .iter()
                .any(|approval| rule(approval) == rule(decision))
        };
        let best_effort = request["fidelity"] == "best_effort";
        let mut issues = Vec::new();
        let mut losses = Vec::new();
        for control in &CLASSIFIED_CONTROLS {
            if !crate::catalogue::holds_classified_control(
                operation,
                control.capability,
                target.custom.is_none(),
            ) || !requests_control(request, control, custom_as_function)
            {
                continue;
            }
            let mut shortfalls = crate::catalogue::control_shortfalls(
                &self.inner.catalogue,
                control.capability,
                &ceiling,
                &member,
            )?;
            let path = if control.capability == "output.json-schema" {
                schema_path(target)
            } else {
                None
            };
            let mut schema_loss = false;
            if path.is_some() {
                match schema_delivery(request, target, operation, shortfalls.is_empty()) {
                    SchemaDelivery::Strict => request["text"]["format"]["strict"] = json!(true),
                    SchemaDelivery::Loss if shortfalls.is_empty() => {
                        schema_loss = true;
                        shortfalls.push(crate::catalogue::ControlShortfall::LossRequired);
                    }
                    _ => {}
                }
            }
            let (feature, canonical_path) = if schema_loss {
                (
                    "operational.json-schema-enforcement",
                    "$.text.format.schema",
                )
            } else {
                (control.feature, control.path)
            };
            let decision = decisions.iter().any(|candidate| {
                candidate["operationId"] == group["operationId"]
                    && (!schema_loss
                        || (candidate["degradationId"] == "forward-unverified-json-schema"
                            && candidate["clientDialectId"] == target.group["clientDialectId"]))
                    && candidate["when"]["semanticFeatureId"] == feature
                    && candidate["when"]["canonicalPath"] == canonical_path
                    && candidate["semanticClass"] == "operational"
                    && candidate["action"] == "forward_unhonoured"
                    && candidate["resultContract"]["kind"] == "reported-degradation"
                    && candidate["resultContract"]["reportCode"] == control.report_code
                    && approved(&group["reviewedDegradationApprovals"], candidate)
                    && approved(&operation["reviewedDegradationApprovals"], candidate)
            });
            for shortfall in shortfalls {
                let loss_required = shortfall == crate::catalogue::ControlShortfall::LossRequired;
                if loss_required && best_effort && decision {
                    losses.push(FidelityDegradation {
                        reasoning: None,
                        code: control.report_code.into(),
                        path: canonical_path.into(),
                        related_paths: None,
                        feature: control.capability.into(),
                        action: FidelityDegradationAction::ForwardUnhonoured,
                        source: "requested".into(),
                        target: Some("unchanged".into()),
                        reason: "The target receives the unchanged control without its honoring guarantee.".into(),
                        provider_profile_id: None,
                    });
                    continue;
                }
                let reason = if schema_loss {
                    "This provider cannot guarantee this schema. Set additionalProperties to false and list every property in required on each object, or choose another provider."
                } else if path.is_some() {
                    "Choose a provider that enforces JSON schemas or remove the schema."
                } else if loss_required {
                    "The target requires an approved loss of this control guarantee."
                } else {
                    "This control has no reviewed exact authority."
                };
                issues.push(FidelityIssue {
                    code: Some(control.report_code.into()),
                    path: path.unwrap_or(control.path).into(),
                    related_paths: None,
                    feature: if path.is_some() {
                        reason
                    } else {
                        control.capability
                    }
                    .into(),
                    fidelity: Fidelity::Unsupported,
                    reason: Some(reason.into()),
                    provider_profile_id: None,
                });
            }
        }
        if !issues.is_empty() {
            return Err(
                RouterError::FidelityError(tokedex_core::errors::FidelityError::new(
                    issues,
                    tokedex_core::errors::FidelityPhase::Request,
                ))
                .into(),
            );
        }
        let format = &request["text"]["format"];
        if format["type"] == "json_schema"
            && format.get("strict").is_none()
            && operation["providerDialectId"] == "openai.responses"
            && target.group["clientDialectId"] != "openai.responses"
            && !fits_strict_mode(&format["schema"], SchemaFields::Required, operation)
        {
            // A Responses host reads an omitted flag as true and refuses a schema that does
            // not fit. No other client API means that by leaving the flag out.
            request["text"]["format"]["strict"] = json!(false);
        }
        Ok(losses)
    }

    /// Reasoning state a Chat client carried back replays only to the provider, continuation
    /// domain and model that produced it, which every member of the Group must share, and only
    /// where the Group admits that replay. For any other target it becomes the plain echo its
    /// visible text already is.
    pub(super) fn gate_carried_reasoning(
        &self,
        request: &mut Value,
        target: &Target,
        slice: &Value,
        operation: &Value,
    ) {
        if target.group["clientDialectId"] != "openai.chat-completions" {
            return;
        }
        let deployments = self.inner.catalogue.compiled()["deployments"].as_array();
        let members = target.group["deploymentIds"].as_array();
        let serves = |origin: &Value| {
            target.custom.is_none()
                && origin["continuationDomain"] == slice["continuationDomainId"]
                && members.into_iter().flatten().all(|id| {
                    deployments
                        .into_iter()
                        .flatten()
                        .find(|deployment| deployment["deploymentId"] == *id)
                        .is_some_and(|deployment| {
                            deployment["providerId"] == origin["provider"]
                                && deployment["upstreamModelId"] == origin["model"]
                        })
                })
        };
        let own = slice["continuationDomainId"]
            .as_str()
            .and_then(crate::continuation::native_replay_state_types)
            .unwrap_or_default();
        let mut foreign = false;
        for item in request["input"].as_array_mut().into_iter().flatten() {
            let Some(origin) = item
                .get_mut("extensions")
                .and_then(Value::as_object_mut)
                .and_then(|extensions| extensions.remove("tokedex.reasoning-origin"))
            else {
                continue;
            };
            let kind = item["providerState"][0]["type"].as_str().unwrap_or("");
            let capability = match kind {
                "openai.reasoning" => "continuation.provider-state",
                "anthropic.redacted_thinking" | "bedrock.redacted_reasoning" => {
                    "reasoning.redacted-state"
                }
                _ => "reasoning.signed-state",
            };
            let replays = serves(&origin)
                && own.contains(&kind)
                && self.supports(target, slice, operation, capability);
            let fields = item.as_object_mut().expect("reasoning item");
            if replays {
                fields.remove("extensions");
                continue;
            }
            foreign = true;
            for state in ["id", "encryptedContent", "providerState"] {
                fields.remove(state);
            }
            let summary = fields.insert("summary".into(), json!([]));
            if item["content"].as_array().is_none_or(Vec::is_empty) {
                item["content"] = summary
                    .as_ref()
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .map(|part| json!({"type":"reasoning_text","text":part["text"]}))
                    .collect();
            }
            item["extensions"] = json!({"tokedex.chat-public":{"reasoningContentEcho":true}});
        }
        if foreign {
            let ingress = &mut request["extensions"]["tokedex.chat-public"];
            if ingress.is_null() {
                *ingress = json!({"replayable":true});
            }
            ingress["unsignedReasoningEcho"] = json!(true);
        }
    }

    fn supports(
        &self,
        target: &Target,
        slice: &Value,
        operation: &Value,
        capability: &str,
    ) -> bool {
        let bindings = operation["effectiveBehaviorBindings"].as_array();
        target.group["capabilities"]
            .as_array()
            .is_some_and(|capabilities| capabilities.iter().any(|value| value == capability))
            && bindings.into_iter().flatten().any(|binding| {
                self.inner.catalogue.registries()["behaviorContract"]["behaviorContracts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|definition| {
                        definition["behaviorContractId"] == binding["behaviorContractId"]
                            && definition["capabilityId"] == capability
                            && slice["effectiveBehaviorBindings"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .any(|ceiling| {
                                    ceiling["behaviorContractId"] == binding["behaviorContractId"]
                                })
                    })
            })
    }

    fn admit_delivery(
        &self,
        request: &Value,
        target: &Target,
        slice: &Value,
        operation: &Value,
    ) -> Result<(), EngineError> {
        if target.custom.is_some() {
            return Ok(());
        }
        let supports = |capability: &str| self.supports(target, slice, operation, capability);
        let inputs = tokedex_codecs::input_admission::requested_modality_parts(
            request,
            operation["providerDialectId"].as_str().unwrap_or(""),
        );
        for (modality, part) in inputs {
            let capability = input_capability(modality);
            if !supports(capability) {
                // An unknown file may also require image authority. Name the
                // carrier without echoing a user-supplied file ID or URL.
                let source = &part["source"];
                let reference = part["type"] == "input_file"
                    || (part["type"] == "output_media" && part["modality"] == "file");
                if reference
                    && (source["type"] == "file_id"
                        || part["file_id"].is_string()
                        || source["url"]
                            .as_str()
                            .and_then(tokedex_codecs::file_reference::provider_file_url_owner)
                            .is_some())
                {
                    return Err(unsupported(
                        "$.input",
                        &format!("{capability} for a file reference"),
                    )
                    .into());
                }
                return Err(unsupported("$.input", capability).into());
            }
        }
        // A streamed request asks for the streaming lifecycle, which only a Group
        // whose sealed projection binds it may serve; any other Group refuses it
        // before dispatch, as the TypeScript and Python SDKs do. In a Group that
        // streams, a member whose own operation binds no streaming contract is
        // refused alone, so the walk passes over it to a member that streams.
        if request["stream"] == true && !supports("streaming.lifecycle") {
            if target.group["capabilities"]
                .as_array()
                .is_some_and(|capabilities| {
                    capabilities
                        .iter()
                        .any(|value| value == "streaming.lifecycle")
                })
            {
                return Err(RouterError::FidelityError(
                    tokedex_core::errors::mark_candidate_local_refusal(
                        tokedex_core::errors::FidelityError::new(
                            vec![FidelityIssue {
                                code: Some("streaming-lifecycle-unsupported".into()),
                                ..tokedex_core::ir::unsupported(
                                    "$.stream",
                                    "streaming.lifecycle",
                                    None,
                                )
                            }],
                            tokedex_core::errors::FidelityPhase::Request,
                        ),
                    ),
                )
                .into());
            }
            return Err(gateway(
                GatewayErrorKind::UnsupportedRequest,
                &format!(
                    "compiled public group: Group {} does not admit requested behavior streaming.lifecycle",
                    target.group["groupId"].as_str().unwrap_or("")
                ),
            ));
        }
        Ok(())
    }

    /// A refusal of classified controls the member cannot honour, joined by
    /// the refusal the rest of the request meets without them, so a caller
    /// hears every setting to change in one answer and following it never
    /// meets another. Only another fidelity refusal adds to it; any other
    /// outcome leaves it as it was.
    fn with_rest_refused(
        &self,
        refusal: EngineError,
        request: &Value,
        target: &Target,
        preserved: bool,
        native_messages: bool,
    ) -> EngineError {
        let EngineError::Router(error) = &refusal else {
            return refusal;
        };
        let RouterError::FidelityError(refused) = error.as_ref() else {
            return refusal;
        };
        let rest = without_refused_controls(request, &refused.issues);
        let Err(EngineError::Router(next)) =
            self.prepare_member_request(&rest, target, preserved, native_messages)
        else {
            return refusal;
        };
        let RouterError::FidelityError(next) = *next else {
            return refusal;
        };
        // A refusal only of what leaving the controls out changed (such as a
        // member that needs an explicit tool choice once it is gone) is not
        // one the request as sent meets.
        let refused_paths: BTreeSet<&str> = refused
            .issues
            .iter()
            .map(|issue| issue.path.as_str())
            .collect();
        let rest: Vec<_> = next
            .issues
            .into_iter()
            .filter(|issue| !refused_paths.contains(issue.path.as_str()))
            .collect();
        if rest.is_empty() {
            return refusal;
        }
        let mut combined = refused.clone();
        combined.issues.extend(rest);
        RouterError::FidelityError(combined).into()
    }

    fn admit(
        &self,
        request: &Value,
        target: &Target,
        slice: &Value,
        native_messages: bool,
        translated_search: bool,
        decisions: &[Value],
    ) -> Result<(), EngineError> {
        let operation = deployment_operation(&target.deployment)?;
        let native_responses = target.group["clientDialectId"] == "openai.responses"
            && operation["providerDialectId"] == "openai.responses";
        if let Some(custom) = &target.custom {
            let server = custom.provider.is_none();
            if server {
                server_reasoning(request, custom.native_protocol())?;
                if *custom.native_protocol() != CustomProtocol::ChatCompletions
                    && request["input"]
                        .as_array()
                        .is_some_and(|input| input.iter().any(|item| item["type"] == "reasoning"))
                {
                    return Err(unsupported(
                        "$.input",
                        "the custom server protocol has no reasoning replay authority",
                    )
                    .into());
                }
            }
            if *custom.native_protocol() == crate::config::CustomProtocol::Responses {
                let extension = &request["extensions"]["openai.responses"];
                if request.get("previousResponseId").is_some()
                    || request.get("conversation").is_some()
                    || extension.get("previous_response_id").is_some()
                    || extension.get("conversation").is_some()
                    || extension["store"] == true
                    || extension["background"] == true
                {
                    return Err(config(
                        "custom Responses requires explicit history without provider stored state",
                    ));
                }
            }
            if server
                && matches!(
                    custom.native_protocol(),
                    crate::config::CustomProtocol::Messages { .. }
                )
                && (request["providerOptions"]
                    .as_object()
                    .is_some_and(|options| !options.is_empty())
                    && !native_disabled_output_effort(request, native_messages)
                    || request["extensions"]["anthropic.messages"]
                        .as_object()
                        .is_some_and(|extensions| !extensions.is_empty()))
            {
                return Err(config(
                    "custom Messages accepts no unqualified provider transport controls",
                ));
            }
            if *custom.native_protocol() == crate::config::CustomProtocol::ChatCompletions
                && request
                    .pointer("/text/format/type")
                    .is_some_and(|kind| kind != "text")
            {
                return Err(unsupported(
                    "$.text.format",
                    "custom model has no reviewed structured-output authority",
                )
                .into());
            }
            // A provider-hosted model takes the inputs it declares; a server model none.
            if requested_input_capabilities(request, "openai.chat-completions")
                .iter()
                .any(|capability| {
                    !custom
                        .inputs
                        .iter()
                        .any(|input| input.capability() == *capability)
                })
            {
                return Err(unsupported(
                    "$.input",
                    "custom model has no reviewed input modality authority",
                )
                .into());
            }
            return tool_admission::admit(
                request,
                &self.inner.catalogue.facts()["toolFamilies"],
                native_responses,
                translated_search,
                |capability| {
                    capability == "tools.function-roundtrip"
                        || capability == "tools.custom-roundtrip"
                            && target.group["capabilities"]
                                .as_array()
                                .is_some_and(|carried| carried.iter().any(|it| it == capability))
                },
            )
            .map_err(Into::into);
        }
        let supports = |capability: &str| self.supports(target, slice, operation, capability);
        let input_items: Vec<_> = ["input", "instructions"]
            .into_iter()
            .flat_map(|field| request[field].as_array().into_iter().flatten())
            .collect();
        for item in &input_items {
            if item["type"] != "reasoning" {
                continue;
            }
            if let Some(encrypted) = item["encryptedContent"]
                .as_str()
                .filter(|value| !value.is_empty())
                && let Some(states) = item.get("providerState")
            {
                let states = states.as_array().filter(|states| states.len() == 1).ok_or_else(|| {
                    gateway(GatewayErrorKind::UnsupportedRequest, "compiled public group: Group request has ambiguous provider continuation metadata")
                })?;
                if states[0]["type"] != "openai.reasoning"
                    || states[0]["encryptedContent"] != encrypted
                {
                    return Err(gateway(
                        GatewayErrorKind::UnsupportedRequest,
                        "compiled public group: Group request has incoherent provider continuation metadata",
                    ));
                }
            }
        }
        for (capability, kind, field) in [
            ("reasoning.signed-state", "anthropic.thinking", "signature"),
            ("reasoning.signed-state", "minimax.thinking", "signature"),
            ("reasoning.signed-state", "bedrock.reasoning", "signature"),
            (
                "reasoning.redacted-state",
                "anthropic.redacted_thinking",
                "data",
            ),
            (
                "reasoning.redacted-state",
                "bedrock.redacted_reasoning",
                "data",
            ),
            (
                "continuation.signed-tool-state",
                "google.thought_signature",
                "signature",
            ),
            (
                "continuation.provider-state",
                "xai.reasoning",
                "encryptedContent",
            ),
        ] {
            if capability == "continuation.provider-state"
                && operation["providerDialectId"] == "openai.chat-completions"
            {
                continue;
            }
            let requested = if capability == "continuation.signed-tool-state" {
                let items = &input_items;
                items.iter().any(|item| {
                    item["type"] == "function_call"
                        && item["providerState"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|state| state["type"] == kind && state[field].is_string())
                }) || items.iter().any(|item| {
                    item["type"] == "reasoning"
                        && item["providerState"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|state| {
                                // Anthropic, MiniMax and Bedrock sign the reasoning
                                // block before a tool round trip.
                                matches!(
                                    state["type"].as_str(),
                                    Some(
                                        "anthropic.thinking"
                                            | "minimax.thinking"
                                            | "bedrock.reasoning"
                                    )
                                ) && state["signature"].is_string()
                            })
                }) && items.iter().any(|item| {
                    matches!(
                        item["type"].as_str(),
                        Some("function_call" | "function_call_output")
                    )
                })
            } else {
                input_items.iter().any(|item| {
                    item["type"] == "reasoning"
                        && (capability == "continuation.provider-state"
                            && item["encryptedContent"]
                                .as_str()
                                .is_some_and(|value| !value.is_empty())
                            || item["providerState"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .any(|state| state["type"] == kind && state[field].is_string()))
                })
            };
            if requested && !supports(capability) {
                return Err(gateway(
                    GatewayErrorKind::UnsupportedRequest,
                    &format!(
                        "compiled public group: Group {} does not admit requested behavior {capability}",
                        target.group["groupId"].as_str().unwrap_or("")
                    ),
                ));
            }
        }
        if operation["providerDialectId"] == "openai.chat-completions" {
            for (field, index, item) in ["input", "instructions"].into_iter().flat_map(|field| {
                request[field]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .enumerate()
                    .map(move |(index, item)| (field, index, item))
            }) {
                if item["type"] == "reasoning"
                    && item["encryptedContent"]
                        .as_str()
                        .is_some_and(|value| !value.is_empty())
                    && chat_reasoning_replay(item, encrypted_reasoning_requested(request)).is_none()
                {
                    return Err(RouterError::FidelityError(
                        tokedex_core::errors::FidelityError::new(
                            vec![FidelityIssue {
                                code: None,
                                path: format!("$.{field}[{index}].encryptedContent"),
                                related_paths: None,
                                feature: "encrypted reasoning history".into(),
                                fidelity: Fidelity::Unsupported,
                                reason: Some(
                                    "This route cannot replay encrypted reasoning history.".into(),
                                ),
                                provider_profile_id: None,
                            }],
                            tokedex_core::errors::FidelityPhase::Request,
                        ),
                    )
                    .into());
                }
            }
        }
        tool_admission::admit(
            request,
            &self.inner.catalogue.facts()["toolFamilies"],
            native_responses,
            translated_search,
            supports,
        )?;
        // A message list, a stored predecessor or a conversation asks for history,
        // which only a Group whose sealed projection binds it may serve.
        if (request["input"].is_array()
            || !request["previousResponseId"].is_null()
            || !request["conversation"].is_null())
            && !supports("conversation.history")
        {
            return Err(gateway(
                GatewayErrorKind::UnsupportedRequest,
                &format!(
                    "compiled public group: Group {} does not admit requested behavior conversation.history",
                    target.group["groupId"].as_str().unwrap_or("")
                ),
            ));
        }
        if target.group["clientDialectId"] == "openai.responses"
            && tokedex_codecs::input_admission::explicit_cache_requested(request)
            && !supports("conversation.explicit-cache-breakpoints")
            && !codec_takes_cache_marks(slice, decisions, request)
        {
            return Err(unsupported(
                "$.promptCacheBreakpoint",
                "conversation.explicit-cache-breakpoints",
            )
            .into());
        }
        let format = request.pointer("/text/format/type").and_then(Value::as_str);
        if crate::catalogue::holds_classified_controls(operation)
            && matches!(format, Some("json_schema" | "json_object"))
            && !supports(if format == Some("json_schema") {
                "output.json-schema"
            } else {
                "output.json-object"
            })
        {
            return Err(unsupported(
                "$.text.format",
                "selected deployment has no structured output authority",
            )
            .into());
        }
        Ok(())
    }

    pub(super) fn fidelity(
        &self,
        request: &Value,
        target: &Target,
        native_messages: bool,
    ) -> Result<tokedex_core::ir::FidelityDecision, EngineError> {
        let mut request = request.clone();
        request["model"] = target
            .deployment
            .get("wireModelId")
            .unwrap_or(&target.deployment["upstreamModelId"])
            .clone();
        if request.get("fidelity").is_none() {
            request["fidelity"] = json!("best_effort");
        }
        let operation = deployment_operation(&target.deployment)?;
        if operation["providerDialectId"] == tokedex_codecs::bedrock_converse::BEDROCK_CONVERSE {
            let wire = crate::bedrock_converse::wire(&target.deployment).map_err(config)?;
            let policy = CanonicalResponseRequest::from_value(request.clone())?
                .fidelity
                .unwrap_or_default();
            let (report, _) = tokedex_codecs::bedrock_converse::analyze(&request, policy, wire);
            return Ok(tokedex_core::ir::fidelity_decision(
                &tokedex_codecs::bedrock_converse::profile(),
                report,
                Some(policy),
            )?);
        }
        let mut profile_request = request.clone();
        profile_request["model"] = target.deployment["upstreamModelId"].clone();
        let profile = tokedex_codecs::canonical::provider_profile(
            target.deployment["providerId"]
                .as_str()
                .unwrap_or("openai-compatible"),
            operation["providerDialectId"]
                .as_str()
                .unwrap_or("openai.chat-completions"),
            &profile_request,
        )?;
        // A beta this deployment's Messages envelope says its host answers with a
        // 400 is unsupported here, so a Group routes the request to a member that
        // takes it.
        let refused = crate::native_request::refused_beta_issues(
            &target.deployment,
            &tokedex_codecs::file_reference::anthropic_betas(&request),
        );
        let request = CanonicalResponseRequest::from_value(request)?;
        let cache =
            tokedex_codecs::canonical::compiled_responses_cache(&self.inner.catalogue, operation)?;
        let mut report = tokedex_codecs::canonical::analyze_native_request_with_policy(
            target.deployment["providerId"]
                .as_str()
                .unwrap_or("openai-compatible"),
            operation["providerDialectId"]
                .as_str()
                .unwrap_or("openai.chat-completions"),
            &request,
            cache.as_ref(),
            target.deployment.pointer("/native/messagesWire"),
            Some(tokedex_codecs::canonical::AnalysisContract {
                request_id: operation["requestContractId"].as_str().unwrap_or(""),
                origin: if target.deployment["trustedImplementationId"] == "minimax.messages" {
                    MessagesThinkingOrigin::MiniMax
                } else {
                    MessagesThinkingOrigin::Anthropic
                },
                reviewed_chat: reviewed_chat_implementation(&target.deployment),
                preserves_messages: native_messages,
                leading_system_message: tokedex_codecs::canonical::binds_contract(
                    operation,
                    tokedex_codecs::canonical::LEADING_SYSTEM_MESSAGE,
                ),
                original_image_detail: tokedex_codecs::canonical::binds_contract(
                    operation,
                    tokedex_codecs::canonical::ORIGINAL_IMAGE_DETAIL,
                ),
            }),
            target.deployment["upstreamModelId"].as_str(),
        )?;
        if !refused.is_empty() {
            let refused = tokedex_core::ir::fidelity_report(refused, report.policy, Vec::new());
            report = tokedex_core::ir::merge_fidelity_reports(&[report, refused]);
        }
        Ok(tokedex_core::ir::fidelity_decision(
            &profile,
            report,
            request.fidelity,
        )?)
    }
}
fn request_history_refusal(issue: FidelityIssue) -> EngineError {
    let refusal = tokedex_core::errors::FidelityError::new(
        vec![issue],
        tokedex_core::errors::FidelityPhase::Request,
    );
    RouterError::FidelityError(tokedex_core::errors::mark_candidate_local_refusal(refusal)).into()
}

fn prepare_chat_history(
    request: &mut Value,
    group: &Value,
    slice: &Value,
) -> Result<(), EngineError> {
    if group["clientDialectId"] != "openai.chat-completions" {
        return Ok(());
    }
    let kept_elsewhere = crate::response_projection::chat_member_keeps_echo(group, request);
    let Some(ingress) = request
        .get_mut("extensions")
        .and_then(Value::as_object_mut)
        .and_then(|extensions| extensions.remove("tokedex.chat-public"))
    else {
        return Ok(());
    };
    let omit = crate::response_projection::reviews_echo_omission(group);
    let replayable = ingress["replayable"] == true;
    let replay = crate::response_projection::replays_reasoning_echo(group, slice, replayable);
    if ingress["unrepresentableAssistantFields"] == true
        || ingress["unsignedReasoningEcho"] == true && !(if replay { replayable } else { omit })
    {
        let issue = tokedex_core::ir::unsupported(
            "$.messages",
            "assistant reasoning or signed replay state on a Chat cross-dialect Group",
            Some(
                "the public Chat wire has no verified carrier for target-specific reasoning replay",
            ),
        );
        return Err(request_history_refusal(issue));
    }
    if kept_elsewhere && !replay && request["fidelity"] != "best_effort" {
        let mut issue = tokedex_core::ir::unsupported(
            "$.messages",
            crate::response_projection::ECHO_FEATURE,
            Some(crate::response_projection::ECHO_REASON),
        );
        issue.code = Some(crate::response_projection::ECHO.into());
        return Err(request_history_refusal(issue));
    }
    // A Chat host's encoder reads the mark, to leave out an echo the host has no field for.
    if replay && slice["providerDialectId"] == "openai.chat-completions" {
        return Ok(());
    }
    if let Some(input) = request["input"].as_array_mut() {
        input.retain_mut(|item| {
            let marked = item.pointer("/extensions/tokedex.chat-public/reasoningContentEcho")
                == Some(&Value::Bool(true));
            if marked && let Some(extensions) = item["extensions"].as_object_mut() {
                extensions.remove("tokedex.chat-public");
                if extensions.is_empty() {
                    item.as_object_mut().expect("item").remove("extensions");
                }
            }
            !marked || replay
        });
    }
    Ok(())
}

fn requests_tool_roundtrip(request: &Value, family: &str) -> bool {
    let tools = request["tools"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let mut declarations: Vec<_> = tools.iter().collect();
    for item in request["input"].as_array().into_iter().flatten() {
        if matches!(
            item["type"].as_str(),
            Some("additional_tools" | "tool_search_output")
        ) {
            declarations.extend(item["tools"].as_array().into_iter().flatten());
        }
    }
    let declared = declarations.iter().any(|tool| {
        tool["type"] == family
            || tool["type"] == "namespace"
                && tool
                    .pointer("/config/tools")
                    .and_then(Value::as_array)
                    .is_some_and(|tools| tools.iter().any(|tool| tool["type"] == family))
    });
    let choice = &request["toolChoice"];
    let chosen = choice["type"] == family
        || choice["type"] == "allowed_tools"
            && choice["tools"]
                .as_array()
                .is_some_and(|tools| tools.iter().any(|tool| tool["type"] == family))
        || family == "function" && choice == "required" && tools.is_empty();
    let history = ["input", "instructions"].into_iter().any(|field| {
        (family == "custom" || field == "input")
            && request[field].as_array().into_iter().flatten().any(|item| {
                matches!(
                    (family, item["type"].as_str()),
                    ("function", Some("function_call" | "function_call_output"))
                        | (
                            "custom",
                            Some("custom_tool_call" | "custom_tool_call_output")
                        )
                )
            })
    });
    declared
        || chosen
        || history
        || family == "function"
            && (request["parallelToolCalls"] == true || !request["maxToolCalls"].is_null())
}

pub(super) fn requested_input_capabilities(
    request: &Value,
    dialect: &str,
) -> BTreeSet<&'static str> {
    tokedex_codecs::input_admission::requested_modalities(request, dialect)
        .into_iter()
        .map(input_capability)
        .collect()
}

fn input_capability(modality: tokedex_core::types::InputModality) -> &'static str {
    use tokedex_core::types::InputModality;
    match modality {
        InputModality::Image => "input.image",
        InputModality::File => "input.file",
        InputModality::Audio => "input.audio",
        InputModality::Video => "input.video",
    }
}

/// Gemini signs the function call itself, so another target keeps the call
/// without the signature. A Group that may drop it but was not permitted to
/// under strict refuses
/// naming the capability, rather than leaving its codec to refuse the path.
fn drop_foreign_tool_call_signatures(
    request: &mut Value,
    group: &Value,
    slice: &Value,
    decisions: &[Value],
    best_effort: bool,
    reads_signatures: bool,
) -> Result<Option<FidelityDegradation>, EngineError> {
    let Some(decision) = decisions.iter().find(|rule| {
        rule["action"] == "omit"
            && rule["when"]["canonicalPath"] == "$.input"
            && rule["when"]["semanticFeatureId"] == "operational.foreign-reasoning-replay"
    }) else {
        return Ok(None);
    };
    let signed = |item: &Value| {
        foreign_signed_tool_call(slice, item)
            || !reads_signatures
                && item["type"] == "function_call"
                && item["providerState"][0]["type"] == "google.thought_signature"
    };
    let fields = ["input", "instructions"];
    if !fields.iter().any(|field| {
        request[*field]
            .as_array()
            .is_some_and(|items| items.iter().any(signed))
    }) {
        return Ok(None);
    }
    if !best_effort {
        return Err(gateway(
            GatewayErrorKind::UnsupportedRequest,
            &format!(
                "compiled public group: Group {} does not admit requested behavior continuation.signed-tool-state",
                group["groupId"].as_str().unwrap_or("")
            ),
        ));
    }
    for field in fields {
        if let Some(items) = request.get_mut(field).and_then(Value::as_array_mut) {
            for item in items.iter_mut() {
                if signed(item)
                    && let Some(call) = item.as_object_mut()
                {
                    call.remove("providerState");
                }
            }
        }
    }
    let code = decision["resultContract"]["reportCode"]
        .as_str()
        .ok_or_else(|| config("compiled degradation lacks its report code"))?;
    Ok(Some(FidelityDegradation {
        reasoning: None,
        code: code.into(),
        path: "$.input".into(),
        related_paths: None,
        feature: "foreign signed tool call".into(),
        action: FidelityDegradationAction::Omit,
        source: "continuation.signed-tool-state".into(),
        target: Some("provider_history_without_signature".into()),
        reason: "The tool call carries another provider's thought signature, which this target cannot read; the call and its output are kept.".into(),
        provider_profile_id: None,
    }))
}

/// A Messages caller's betas, which only an Anthropic target can carry: dropped at best effort
/// where the member approves it, and refused otherwise.
fn take_betas(
    request: &mut Value,
    group: &Value,
    decisions: &[Value],
    best_effort: bool,
) -> Result<Option<FidelityDegradation>, EngineError> {
    const PATH: &str = "$.publicDialect.anthropicBeta";
    if group["clientDialectId"] != "anthropic.messages" {
        return Ok(None);
    }
    let Some(betas) = request
        .pointer_mut("/providerOptions/anthropic")
        .and_then(Value::as_object_mut)
        .and_then(|options| options.remove("betas"))
    else {
        return Ok(None);
    };
    let options = request["providerOptions"]
        .as_object_mut()
        .expect("the betas' own options");
    if options["anthropic"].as_object().is_some_and(Map::is_empty) {
        options.remove("anthropic");
    }
    if options.is_empty() {
        request
            .as_object_mut()
            .expect("canonical request")
            .remove("providerOptions");
    }
    let betas: Vec<_> = betas
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if betas.is_empty() {
        return Ok(None);
    }
    let rule = decisions
        .iter()
        .find(|rule| rule["action"] == "omit" && rule["when"]["canonicalPath"] == PATH);
    let (Some(rule), true) = (rule, best_effort) else {
        return Err(unsupported(
            "$.headers.anthropic-beta",
            "Anthropic beta semantics on a cross-dialect Group",
        )
        .into());
    };
    let code = rule["resultContract"]["reportCode"]
        .as_str()
        .ok_or_else(|| config("compiled degradation lacks its report code"))?;
    // Progress updates need their beta, and reach the canonical request as hidden reasoning.
    let updates = betas.contains(&"thinking-display-updates-2026-08-18")
        && request["reasoning"]["display"] == "omitted";
    Ok(Some(FidelityDegradation {
        reasoning: None,
        code: code.into(),
        path: PATH.into(),
        related_paths: updates.then(|| vec!["$.thinking.display".into()]),
        feature: "Anthropic beta header".into(),
        action: FidelityDegradationAction::Omit,
        source: "anthropic.messages.anthropic-beta".into(),
        target: Some("provider_default".into()),
        reason: format!(
            "A non-Anthropic target has no carrier for any anthropic-beta value, so every requested value is dropped: {}.",
            betas.join(", ")
        ),
        provider_profile_id: None,
    }))
}

/// Canonical tools cannot defer loading: an Anthropic target receives the
/// preserved flag, and any other target loads every tool, the loss reported
/// at best effort.
fn take_tool_deferral(
    request: &mut Value,
    decisions: &[Value],
    best_effort: bool,
) -> Result<Option<FidelityDegradation>, EngineError> {
    let mut deferred = Vec::new();
    // Index with get_mut: a missing tools key must stay missing.
    for (index, tool) in request
        .get_mut("tools")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .enumerate()
    {
        let Some(extensions) = tool.get_mut("extensions").and_then(Value::as_object_mut) else {
            continue;
        };
        let Some(native) = extensions
            .get_mut("anthropic.messages")
            .and_then(Value::as_object_mut)
        else {
            continue;
        };
        if native.remove("defer_loading") == Some(json!(true)) {
            deferred.push(format!("$.tools[{index}].defer_loading"));
        }
        if native.is_empty() {
            extensions.remove("anthropic.messages");
        }
        if extensions.is_empty()
            && let Some(tool) = tool.as_object_mut()
        {
            tool.remove("extensions");
        }
    }
    if deferred.is_empty() {
        return Ok(None);
    }
    let rule = decisions.iter().find(|rule| {
        rule["action"] == "omit"
            && rule["when"]["canonicalPath"] == "$.publicDialect.anthropicToolDeferral"
    });
    let (Some(rule), true) = (rule, best_effort) else {
        let issues = deferred
            .iter()
            .map(|path| {
                tokedex_core::ir::unsupported(
                    path,
                    "Anthropic deferred tool loading on a cross-dialect Group",
                    None,
                )
            })
            .collect();
        return Err(
            RouterError::FidelityError(tokedex_core::errors::FidelityError::new(
                issues,
                tokedex_core::errors::FidelityPhase::Request,
            ))
            .into(),
        );
    };
    let code = rule["resultContract"]["reportCode"]
        .as_str()
        .ok_or_else(|| config("compiled degradation lacks its report code"))?;
    Ok(Some(FidelityDegradation {
        reasoning: None,
        code: code.into(),
        path: "$.publicDialect.anthropicToolDeferral".into(),
        related_paths: Some(deferred),
        feature: "Anthropic deferred tool loading".into(),
        action: FidelityDegradationAction::Omit,
        source: "anthropic.messages.tools.defer_loading".into(),
        target: Some("provider_default".into()),
        reason: "The target dialect cannot defer a tool, so every declared tool is loaded with the request.".into(),
        provider_profile_id: None,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_messages_label_needs_a_possible_issuer() {
        let engine = CompiledEngine::new(Default::default()).unwrap();
        let catalogue = &engine.inner.catalogue;
        for domain in [
            "anthropic.messages.conversation",
            "minimax.messages.conversation",
            "meta.messages.conversation",
        ] {
            let group = catalogue.compiled()["deploymentGroups"]
                .as_array()
                .unwrap()
                .iter()
                .find(|g| {
                    g["enabled"] == true
                        && g["clientDialectId"] == "anthropic.messages"
                        && g["operations"][0]["continuationDomainId"] == domain
                })
                .unwrap();
            let deployment = catalogue
                .deployment(group["deploymentIds"][0].as_str().unwrap())
                .unwrap();
            let target = Target {
                deployment: deployment.clone(),
                group: group.clone(),
                custom: None,
                fallback_path: vec![],
                ranked_effort: Default::default(),
            };
            let mut claimed = json!({"provider":deployment["providerId"],"continuationDomain":domain,"model":group["canonicalModelId"]});
            assert_eq!(
                engine.accepts_messages_origin(&target, &claimed),
                domain == "meta.messages.conversation"
            );
            claimed["provider"] = json!("unrelated-provider");
            assert!(!engine.accepts_messages_origin(&target, &claimed));
        }
    }

    #[test]
    fn a_messages_label_keeps_its_issuer_when_routing_narrows_the_group() {
        let engine = CompiledEngine::new(Default::default()).unwrap();
        let catalogue = &engine.inner.catalogue;
        let mut checked = 0;
        for group in catalogue.compiled()["deploymentGroups"].as_array().unwrap() {
            let operation = &group["operations"][0];
            let domain = &operation["continuationDomainId"];
            if group["enabled"] != true
                || group["clientDialectId"] != "anthropic.messages"
                || operation["providerDialectId"] != "anthropic.messages"
                || domain == "anthropic.messages.conversation"
                || domain == "minimax.messages.conversation"
            {
                continue;
            }
            let members: Vec<_> = group["deploymentIds"]
                .as_array()
                .unwrap()
                .iter()
                .map(|id| catalogue.deployment(id.as_str().unwrap()).unwrap())
                .collect();
            let serving = members[0];
            let Some(issuer) = members
                .iter()
                .find(|member| member["providerId"] != serving["providerId"])
            else {
                continue;
            };
            checked += 1;
            // As `only_ready_off` leaves it.
            let mut narrowed = group.clone();
            narrowed["deploymentIds"] = json!([serving["deploymentId"]]);
            let target = Target {
                deployment: serving.clone(),
                group: narrowed,
                custom: None,
                fallback_path: vec![],
                ranked_effort: Default::default(),
            };
            let mut origin = json!({"provider":issuer["providerId"],"continuationDomain":domain,"model":group["canonicalModelId"]});
            assert!(engine.accepts_messages_origin(&target, &origin));
            origin["provider"] = json!("unrelated-provider");
            assert!(!engine.accepts_messages_origin(&target, &origin));
        }
        assert!(checked > 0, "a Messages model several providers serve");
    }

    #[test]
    fn a_chat_caller_lowers_a_custom_tool_to_a_messages_member_only_under_its_approval() {
        let engine = CompiledEngine::new(Default::default()).unwrap();
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../conformance/sdk-runtime/generic-authority.v1.json"
        ))
        .unwrap();
        let mut target = Target {
            deployment: fixture["deployments"][0].clone(),
            group: fixture["deploymentGroups"][0].clone(),
            custom: None,
            fallback_path: vec![],
            ranked_effort: Default::default(),
        };
        let rule = json!({
            "degradationId":"custom-tool-as-string-function","action":"approximate",
            "clientDialectId":"openai.chat-completions","reportCarrierId":"fidelity-report-header",
            "when":{"canonicalPath":"$.tools","semanticFeatureId":"operational.custom-tool"},
            "resultContract":{"kind":"reported-degradation","reportCode":"fixture.custom"}
        });
        let admission = json!({"defaultMode":"best_effort","requestModes":["strict","best_effort"],"degradationDecisions":[rule]});
        for operation in [
            &mut target.group["operations"][0],
            &mut target.deployment["operations"][0],
        ] {
            operation["providerDialectId"] = json!("anthropic.messages");
            operation["fidelityAdmission"] = admission.clone();
        }
        let request = json!({"model":"invented","input":"Edit.","fidelity":"best_effort",
            "tools":[{"type":"custom","name":"patch"}]});
        let (effective, _) = engine
            .prepare_member_request(&request, &target, false, false)
            .unwrap();
        assert_eq!(effective["tools"][0]["type"], "function");
        target.deployment["operations"][0]["fidelityAdmission"]["degradationDecisions"] = json!([]);
        for fidelity in ["strict", "best_effort"] {
            let mut unapproved = request.clone();
            unapproved["fidelity"] = json!(fidelity);
            assert!(
                engine
                    .prepare_member_request(&unapproved, &target, false, false)
                    .is_err()
            );
        }
    }

    #[test]
    fn responses_breakpoints_need_an_explicit_binding_before_dispatch() {
        let engine = CompiledEngine::new(Default::default()).unwrap();
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../conformance/sdk-runtime/generic-authority.v1.json"
        ))
        .unwrap();
        let mut target = Target {
            deployment: fixture["deployments"][0].clone(),
            group: fixture["deploymentGroups"][0].clone(),
            custom: None,
            fallback_path: vec![],
            ranked_effort: Default::default(),
        };
        target.group["clientDialectId"] = json!("openai.responses");
        let plain = json!({"model":"invented","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"keep"}]}]});
        engine
            .admit(&plain, &target, target.slice().unwrap(), false, false, &[])
            .expect("ordinary request");
        for fidelity in ["strict", "best_effort"] {
            let mut request = plain.clone();
            request["fidelity"] = json!(fidelity);
            for placement in ["mode", "ttl", "part"] {
                let mut marked = request.clone();
                match placement {
                    "mode" => marked["promptCache"] = json!({"mode":"explicit"}),
                    "ttl" => marked["promptCache"] = json!({"ttl":"30m"}),
                    _ => {
                        marked["input"][0]["content"][0]["promptCacheBreakpoint"] =
                            json!({"type":"prompt_cache_breakpoint"})
                    }
                }
                let error = engine
                    .admit(&marked, &target, target.slice().unwrap(), false, false, &[])
                    .expect_err("unbound explicit cache request");
                assert!(
                    error
                        .to_string()
                        .contains("conversation.explicit-cache-breakpoints"),
                    "{error}"
                );
            }
        }
    }

    #[test]
    fn invalid_declarations_precede_choice_and_choice_precedes_member_approximations() {
        let engine = CompiledEngine::new(Default::default()).unwrap();
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../conformance/sdk-runtime/generic-authority.v1.json"
        ))
        .unwrap();
        let mut target = Target {
            deployment: fixture["deployments"][0].clone(),
            group: fixture["deploymentGroups"][0].clone(),
            custom: None,
            fallback_path: vec![],
            ranked_effort: Default::default(),
        };
        target.group["clientDialectId"] = json!("openai.responses");
        target.deployment["operations"][0]["requiresExplicitToolChoice"] = json!(true);
        for (tool, path) in [
            ("code_interpreter", "$.tools[0]"),
            ("custom", "$.toolChoice"),
            ("function", "$.toolChoice"),
        ] {
            let request = json!({"model":"invented","input":"Use the tool.","fidelity":"strict","tools":[{"type":tool,"name":"act"}],"parallelToolCalls":false});
            let error = engine
                .prepare_member_request(&request, &target, false, false)
                .unwrap_err();
            assert!(error.to_string().contains(path), "{tool}: {error}");
        }
    }

    fn buffered_only_member() -> Target {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../conformance/sdk-runtime/generic-authority.v1.json"
        ))
        .unwrap();
        let mut target = Target {
            deployment: fixture["deployments"][0].clone(),
            group: fixture["deploymentGroups"][0].clone(),
            custom: None,
            fallback_path: vec![],
            ranked_effort: Default::default(),
        };
        target.deployment["operations"][0]["effectiveBehaviorBindings"]
            .as_array_mut()
            .unwrap()
            .retain(|binding| {
                binding["behaviorContractId"] != "behavior.openai.chat-completions.streaming.v1"
            });
        target
    }

    #[test]
    fn member_decisions_require_both_mode_grants_and_the_matching_report_carrier() {
        let mut target = buffered_only_member();
        target.group["projectionContract"]["fidelityCeiling"] = json!({
            "allowedRequestModes": ["strict", "best_effort"],
            "allowedDegradationIds": ["approved"],
            "reportCarriers": [{"clientDialectId":"client", "reportCarrierId":"receipt"}],
        });
        let allowed = json!({"degradationId":"approved", "clientDialectId":"client", "reportCarrierId":"receipt"});
        let mut operation = json!({"fidelityAdmission":{
            "requestModes":["best_effort"],
            "degradationDecisions":[
                {"degradationId":"other", "clientDialectId":"client", "reportCarrierId":"receipt"},
                {"degradationId":"approved", "clientDialectId":"other", "reportCarrierId":"receipt"},
                {"degradationId":"approved", "clientDialectId":"client", "reportCarrierId":"other"},
                allowed
            ]
        }});
        assert_eq!(
            member_decisions(&target, &Value::Null, &operation),
            vec![allowed]
        );
        operation["fidelityAdmission"]["requestModes"] = json!(["strict"]);
        assert!(member_decisions(&target, &Value::Null, &operation).is_empty());
        operation["fidelityAdmission"]["requestModes"] = json!(["best_effort"]);
        target.group["projectionContract"]["fidelityCeiling"]["allowedRequestModes"] =
            json!(["strict"]);
        assert!(member_decisions(&target, &Value::Null, &operation).is_empty());
    }

    #[test]
    fn member_without_streaming_refuses_delivery_before_local_effort() {
        let engine = CompiledEngine::new(Default::default()).unwrap();
        let target = buffered_only_member();
        let request = json!({"model": "invented","input":"hello","stream":true,"reasoning":{"effort":"medium"}});
        let error = engine
            .prepare_member_request(&request, &target, false, false)
            .unwrap_err();
        assert!(error.to_string().contains("$.stream"), "{error}");
    }

    #[test]
    fn a_tool_family_without_a_carrier_is_refused_before_member_delivery() {
        let engine = CompiledEngine::new(Default::default()).unwrap();
        let mut target = buffered_only_member();
        target.group["clientDialectId"] = json!("openai.responses");
        for mode in ["strict", "best_effort"] {
            for (family, path) in [
                ("code_interpreter", "$.tools[1]"),
                ("image_generation", "$.tools[1]"),
                ("tool_search", "$.tools[1]"),
                ("function", "$.stream"),
                ("custom", "$.stream"),
            ] {
                let request = json!({"model":"invented", "input":"Read.", "stream":true, "fidelity":mode,
                    "tools":[{"type":"function", "name":"read"}, {"type":family, "name":"act"}]});
                let error = engine
                    .prepare_member_request(&request, &target, false, false)
                    .unwrap_err();
                assert!(error.to_string().contains(path), "{mode} {family}: {error}");
            }
        }
    }

    fn translated_tool_target(rule: Value) -> Target {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../conformance/sdk-runtime/generic-authority.v1.json"
        ))
        .unwrap();
        let mut target = Target {
            deployment: fixture["deployments"][0].clone(),
            group: fixture["deploymentGroups"][0].clone(),
            custom: None,
            fallback_path: vec![],
            ranked_effort: Default::default(),
        };
        target.group["clientDialectId"] = json!("openai.responses");
        target.group["projectionContract"]["fidelityCeiling"]["reportCarriers"][0]["clientDialectId"] =
            json!("openai.responses");
        let admission = json!({"defaultMode":"strict","requestModes":["strict","best_effort"],"degradationDecisions":[rule]});
        target.group["operations"][0]["fidelityAdmission"] = admission.clone();
        target.deployment["operations"][0]["fidelityAdmission"] = admission;
        target
    }

    #[test]
    fn namespace_refusals_distinguish_choice_support_and_strict_projection() {
        let engine = CompiledEngine::new(Default::default()).unwrap();
        let rule = json!({
            "degradationId":"flatten-function-tools","action":"approximate",
            "clientDialectId":"openai.responses","reportCarrierId":"fidelity-report-header",
            "when":{"canonicalPath":"$.tools","semanticFeatureId":"operational.tool-namespace"},
            "resultContract":{"kind":"reported-degradation","reportCode":"fixture.flatten"}
        });
        let mut target = translated_tool_target(rule);
        let request = json!({"model":"invented","input":"Read.","fidelity":"strict",
            "tools":[{"type":"namespace","config":{"name":"files","tools":[{"type":"function","name":"read"}]}}]});
        let refusal = |t: &Target, r: &Value| {
            engine
                .prepare_member_request(r, t, false, false)
                .unwrap_err()
                .to_string()
        };
        let strict = refusal(&target, &request);
        assert!(strict.contains("tool namespace"), "{strict}");
        let mut no_functions = target.clone();
        no_functions.deployment["operations"][0]["effectiveBehaviorBindings"]
            .as_array_mut()
            .unwrap()
            .retain(|b| {
                b["behaviorContractId"] != "behavior.openai.chat-completions.function-roundtrip.v1"
            });
        let unsupported = refusal(&no_functions, &request);
        assert!(
            unsupported.contains("tools.function-roundtrip"),
            "{unsupported}"
        );

        target.deployment["operations"][0]["requiresExplicitToolChoice"] = json!(true);
        for mode in ["strict", "best_effort"] {
            let mut automatic = request.clone();
            automatic["fidelity"] = json!(mode);
            let error = refusal(&target, &automatic);
            assert!(error.contains("$.toolChoice"), "{mode}: {error}");
        }
    }

    #[test]
    fn custom_string_functions_require_the_member_binding_and_exact_approval() {
        let engine = CompiledEngine::new(Default::default()).unwrap();
        let rule = json!({
            "degradationId":"custom-tool-as-string-function","action":"approximate",
            "clientDialectId":"openai.responses","reportCarrierId":"fidelity-report-header",
            "when":{"canonicalPath":"$.tools","semanticFeatureId":"operational.custom-tool"},
            "resultContract":{"kind":"reported-degradation","reportCode":"fixture.custom"}
        });
        let mut target = translated_tool_target(rule);
        let request = json!({"model":"invented","input":"Edit.","fidelity":"best_effort",
            "tools":[{"type":"custom","name":"patch"}]});
        let prepare = |request: &Value, target: &Target| {
            engine.prepare_member_request(request, target, false, false)
        };
        let (effective, fidelity) = prepare(&request, &target).unwrap();
        assert_eq!(effective["tools"][0]["type"], "function");
        assert_eq!(request["tools"][0]["type"], "custom");
        assert_eq!(fidelity.degradations.len(), 1);
        assert_eq!(fidelity.degradations[0].code, "fixture.custom");
        let mut strict = request.clone();
        strict["fidelity"] = json!("strict");
        assert!(prepare(&strict, &target).is_err());
        let mut unbound = target.clone();
        unbound.deployment["operations"][0]["effectiveBehaviorBindings"]
            .as_array_mut()
            .unwrap()
            .retain(|binding| {
                binding["behaviorContractId"]
                    != "behavior.openai.chat-completions.custom-roundtrip.v1"
            });
        assert!(prepare(&request, &unbound).is_err());
        target.deployment["operations"][0]["fidelityAdmission"]["degradationDecisions"] = json!([]);
        assert!(
            prepare(&request, &target).is_err(),
            "Group permission alone cannot approve a member"
        );
    }

    #[test]
    fn a_chat_member_that_honours_a_forced_choice_only_with_a_loss_is_refused_it() {
        let engine = CompiledEngine::new(Default::default()).unwrap();
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../conformance/sdk-runtime/generic-authority.v1.json"
        ))
        .unwrap();
        let mut target = Target {
            deployment: fixture["deployments"][0].clone(),
            group: fixture["deploymentGroups"][0].clone(),
            custom: None,
            fallback_path: vec![],
            ranked_effort: Default::default(),
        };
        let tools = json!([{"type":"function","name":"lookup","parameters":{"type":"object"}}]);
        let forced = [
            json!("required"),
            json!({"type":"function","name":"lookup"}),
        ];
        let prepare = |target: &Target, choice: &Value, fidelity: &str| {
            let request = json!({"model":"invented","input":"Look it up.","fidelity":fidelity,
                "tools":tools,"toolChoice":choice});
            engine.prepare_member_request(&request, target, false, false)
        };
        for choice in &forced {
            prepare(&target, choice, "strict").expect("a member honouring the choice serves it");
        }
        // The Group binds only what its one member does, so nothing stricter
        // than the member's own loss holds it to the choice.
        for operation in [
            &mut target.group["operations"][0],
            &mut target.deployment["operations"][0],
        ] {
            for binding in operation["effectiveBehaviorBindings"]
                .as_array_mut()
                .unwrap()
            {
                if matches!(
                    binding["behaviorContractId"].as_str(),
                    Some("chat.tools.required-choice" | "chat.tools.named-function-choice")
                ) {
                    binding["parameterBindings"][0]["parameterDomainId"] =
                        json!("domain.control.honoring.loss-required.v1");
                }
            }
        }
        for choice in &forced {
            for fidelity in ["strict", "best_effort"] {
                let error = prepare(&target, choice, fidelity)
                    .expect_err("no reviewed loss stands in for a forced tool choice");
                assert!(format!("{error:?}").contains("$.toolChoice"), "{error:?}");
            }
        }
    }

    #[test]
    fn leaving_a_refused_tool_choice_out_adds_no_refusal_the_request_does_not_meet() {
        // A member that needs an explicit tool choice would refuse the request
        // without one, but the request as sent carries one: its refusal names
        // the choice once, as unhonoured.
        let engine = CompiledEngine::new(Default::default()).unwrap();
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../conformance/sdk-runtime/generic-authority.v1.json"
        ))
        .unwrap();
        let mut target = Target {
            deployment: fixture["deployments"][0].clone(),
            group: fixture["deploymentGroups"][0].clone(),
            custom: None,
            fallback_path: vec![],
            ranked_effort: Default::default(),
        };
        target.deployment["operations"][0]["requiresExplicitToolChoice"] = json!(true);
        target.deployment["operations"][0]["effectiveBehaviorBindings"]
            .as_array_mut()
            .unwrap()
            .retain(|binding| binding["behaviorContractId"] != "chat.tools.required-choice");
        let request = json!({"model":"invented","input":"Look it up.","fidelity":"strict",
            "tools":[{"type":"function","name":"lookup","parameters":{"type":"object"}}],
            "toolChoice":"required"});
        let error = engine
            .prepare_member_request(&request, &target, false, false)
            .expect_err("the member cannot honour a required choice");
        let EngineError::Router(error) = error else {
            panic!("expected a fidelity refusal, got {error:?}");
        };
        let RouterError::FidelityError(error) = error.as_ref() else {
            panic!("expected a fidelity refusal, got {error:?}");
        };
        let paths: Vec<_> = error
            .issues
            .iter()
            .map(|issue| issue.path.as_str())
            .collect();
        assert_eq!(paths, ["$.toolChoice"]);
        assert!(
            !format!("{error:?}").contains("explicit tool choice"),
            "{error:?}"
        );
    }

    #[test]
    fn unsigned_chat_echo_requires_projection_permission_or_a_replay_domain() {
        let mut group = json!({
            "clientDialectId":"openai.chat-completions",
            "operations":[{"providerDialectId":"anthropic.messages","continuationDomainId":"anthropic.messages.conversation"}],
            "projectionContract":{"responseOutputOmissions":[{"kind":"anthropic-thinking-signature","providerDialectId":"anthropic.messages"}]}
        });
        let history = json!({
            "extensions":{"tokedex.chat-public":{"unsignedReasoningEcho":true,"replayable":true}},
            "input":[{"type":"reasoning","extensions":{"tokedex.chat-public":{"reasoningContentEcho":true}}},
                     {"type":"message","role":"assistant","content":"Yes."}]
        });
        // An output permission by itself cannot authorize dropping the caller's input.
        assert!(
            prepare_chat_history(
                &mut history.clone(),
                &group,
                single_wire_operation(&group).unwrap()
            )
            .is_err()
        );
        group["projectionContract"]["requestInputOmissions"] =
            json!(["chat.unsigned-reasoning-echo"]);
        let mut omitted = history.clone();
        prepare_chat_history(&mut omitted, &group, single_wire_operation(&group).unwrap()).unwrap();
        assert_eq!(omitted["input"], json!([history["input"][1]]));
        group["operations"][0]["continuationDomainId"] = json!("xai.responses.conversation");
        group["operations"][0]["providerDialectId"] = json!("openai.responses");
        let mut replayed = history.clone();
        prepare_chat_history(
            &mut replayed,
            &group,
            single_wire_operation(&group).unwrap(),
        )
        .unwrap();
        assert_eq!(replayed["input"][0], json!({"type":"reasoning"}));
        let mut unverified = history;
        unverified["extensions"]["tokedex.chat-public"]["replayable"] = json!(false);
        group["projectionContract"]
            .as_object_mut()
            .unwrap()
            .remove("requestInputOmissions");
        assert!(
            prepare_chat_history(
                &mut unverified,
                &group,
                single_wire_operation(&group).unwrap()
            )
            .is_err()
        );
    }

    #[test]
    fn the_attempting_member_s_slice_decides_whether_an_unsigned_echo_is_omitted() {
        let group = json!({
            "clientDialectId":"openai.chat-completions",
            "operations":[
                {"providerDialectId":"openai.chat-completions"},
                {"providerDialectId":"openai.responses","continuationDomainId":"xai.responses.conversation"},
                {"providerDialectId":"anthropic.messages","continuationDomainId":"anthropic.messages.conversation"}
            ],
            "projectionContract":{"requestInputOmissions":["chat.unsigned-reasoning-echo"]}
        });
        let omits = |member: usize, replayable: bool| {
            let ingress = json!({"unsignedReasoningEcho":true,"replayable":replayable});
            crate::response_projection::omits_reasoning_echo(
                &group,
                &group["operations"][member],
                &json!({"extensions":{"tokedex.chat-public":ingress}}),
            )
        };
        // A Chat host's encoder and the xAI domain take an echo that can be replayed.
        assert_eq!(
            [0, 1, 2].map(|member| omits(member, true)),
            [false, false, true]
        );
        assert_eq!([0, 1, 2].map(|member| omits(member, false)), [true; 3]);
    }

    #[test]
    fn carried_reasoning_replays_only_to_the_provider_domain_and_model_that_made_it() {
        let engine = CompiledEngine::new(Default::default()).unwrap();
        let compiled = engine.inner.catalogue.compiled();
        let deployments = compiled["deployments"].as_array().unwrap();
        let domain = "anthropic.messages.conversation";
        let target = compiled["deploymentGroups"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|group| {
                group["clientDialectId"] == "openai.chat-completions"
                    && group["deploymentIds"]
                        .as_array()
                        .is_some_and(|ids| ids.len() == 1)
            })
            .filter_map(|group| {
                let id = &group["deploymentIds"][0];
                let deployment = deployments
                    .iter()
                    .find(|deployment| deployment["deploymentId"] == *id)?;
                // No Chat Group admits this replay yet, so this copy takes what its member does.
                let mut group = group.clone();
                group["capabilities"]
                    .as_array_mut()?
                    .push(json!("reasoning.signed-state"));
                group["operations"][0]["effectiveBehaviorBindings"] =
                    deployment["operations"][0]["effectiveBehaviorBindings"].clone();
                Some(Target {
                    deployment: deployment.clone(),
                    group,
                    custom: None,
                    fallback_path: vec![],
                    ranked_effort: Default::default(),
                })
            })
            .find(|target| {
                let slice = &target.group["operations"][0];
                let operation = &target.deployment["operations"][0];
                slice["continuationDomainId"] == domain
                    && engine.supports(target, slice, operation, "reasoning.signed-state")
            })
            .expect("a member that replays signed thinking");
        let gated = |origin: Value| {
            let mut request = json!({"input":[
                {"type":"reasoning","assistantMessageId":"am_1","summary":[],
                    "content":[{"type":"reasoning_text","text":"Plan."}],
                    "providerState":[{"type":"anthropic.thinking","signature":"signed"}],
                    "extensions":{"tokedex.reasoning-origin":origin}},
                {"type":"message","role":"assistant","content":"Done.","assistantMessageId":"am_1"}
            ]});
            let slice = target.slice().unwrap();
            let operation = &target.deployment["operations"][0];
            engine.gate_carried_reasoning(&mut request, &target, slice, operation);
            request
        };
        let own = json!({"provider":target.deployment["providerId"],"continuationDomain":domain,
            "model":target.deployment["upstreamModelId"]});
        let replayed = gated(own.clone());
        assert_eq!(replayed["extensions"], Value::Null);
        assert_eq!(replayed["input"][0]["extensions"], Value::Null);
        assert_eq!(
            replayed["input"][0]["providerState"][0]["signature"],
            "signed"
        );
        for field in ["provider", "continuationDomain", "model"] {
            let mut other = own.clone();
            other[field] = json!("elsewhere");
            let echoed = gated(other);
            assert_eq!(
                echoed["extensions"]["tokedex.chat-public"],
                json!({"replayable":true,"unsignedReasoningEcho":true}),
                "{field}"
            );
            assert_eq!(
                echoed["input"][0],
                json!({"type":"reasoning","assistantMessageId":"am_1","summary":[],
                    "content":[{"type":"reasoning_text","text":"Plan."}],
                    "extensions":{"tokedex.chat-public":{"reasoningContentEcho":true}}}),
                "{field}"
            );
        }
    }

    #[test]
    fn an_unreplayable_echo_on_the_xai_domain_is_omitted_only_where_the_projection_reviews_it() {
        let mut group = json!({
            "clientDialectId":"openai.chat-completions",
            "operations":[{"providerDialectId":"openai.responses","continuationDomainId":"xai.responses.conversation"}],
            "projectionContract":{"requestInputOmissions":["chat.unsigned-reasoning-echo"]}
        });
        let slice = single_wire_operation(&group).unwrap().clone();
        let answer = json!({"type":"message","role":"assistant","content":"Yes."});
        let history = json!({
            "fidelity":"strict",
            "extensions":{"tokedex.chat-public":{"unsignedReasoningEcho":true}},
            "input":[{"type":"reasoning","extensions":{"tokedex.chat-public":{"reasoningContentEcho":true}}},answer]
        });
        let mut omitted = history.clone();
        prepare_chat_history(&mut omitted, &group, single_wire_operation(&group).unwrap())
            .expect("strict serves the reviewed omission");
        assert_eq!(omitted["input"], json!([answer]));
        assert!(crate::response_projection::omits_reasoning_echo(
            &group, &slice, &history
        ));

        let mut replayable = history.clone();
        replayable["extensions"]["tokedex.chat-public"]["replayable"] = json!(true);
        assert!(!crate::response_projection::omits_reasoning_echo(
            &group,
            &slice,
            &replayable
        ));
        prepare_chat_history(
            &mut replayable,
            &group,
            single_wire_operation(&group).unwrap(),
        )
        .unwrap();
        assert_eq!(replayable["input"], json!([{"type":"reasoning"}, answer]));

        group["projectionContract"] = json!({});
        assert!(!crate::response_projection::omits_reasoning_echo(
            &group, &slice, &history
        ));
        assert!(
            prepare_chat_history(
                &mut history.clone(),
                &group,
                single_wire_operation(&group).unwrap()
            )
            .is_err()
        );
    }
}
