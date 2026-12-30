//! Native request construction, authorization, and sensitive-value resolution.
use crate::config::{CallOptions, CustomProtocol};
use crate::engine::CompiledEngine;
use crate::error::{EngineError, GatewayErrorKind, config, gateway};
use crate::routing::{Target, preservation_association};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use tokedex_catalogue::Catalogue;
use tokedex_codecs::canonical::{
    MessagesThinkingOrigin, NativePolicy, encode_request, unsupported,
};
use tokedex_core::errors::{ConfigurationErrorSubkind, RouterError};
use tokedex_core::ir::{
    CanonicalResponseRequest, FidelityDecision, SensitiveReference, SensitiveValueResolver,
};
use tokedex_core::transport::HttpRequest;

/// A signing key read for one request, applied once the URL, body and headers are final.
pub(super) enum PendingSignature {
    Sigv4 {
        credentials: crate::aws_sigv4::AwsCredentials,
        service: String,
        region: String,
    },
    Snowflake(crate::snowflake_keypair::PendingJwt),
}

impl CompiledEngine {
    /// Static and exchanged credentials are set on `headers`; a signing profile
    /// returns its key, and the caller signs the final request with it.
    pub(super) async fn authorize(
        &self,
        deployment: &Value,
        operation: &Value,
        origin: &str,
        headers: &mut BTreeMap<String, String>,
        context: &tokedex_core::provider::RequestContext,
        sensitive: &mut Vec<String>,
    ) -> Result<Option<PendingSignature>, EngineError> {
        if !self.auth_kind_installed(operation) || !self.signing_pinned(deployment, operation) {
            return Err(config(
                "request authorization kind is not installed on this host",
            ));
        }
        let profile = self.auth_profile(operation).clone();
        if profile["type"] == "aws-sigv4" {
            let reference = deployment["credentialResolverRef"]["reference"]
                .as_str()
                .unwrap_or("");
            // Every refusal that needs no credential comes before the read.
            if !crate::aws_sigv4::precheck(&profile, origin, reference) {
                return Err(config(
                    "AWS SigV4 profile or credential reference is invalid",
                ));
            }
        }
        if let Some(binding) = crate::workload_identity::binding_of(deployment) {
            let reference = deployment["credentialResolverRef"]["reference"]
                .as_str()
                .unwrap_or("");
            let scope = [
                self.inner.catalogue.compiled()["tenantId"]
                    .as_str()
                    .unwrap_or(""),
                deployment["providerTenantId"].as_str().unwrap_or(""),
                reference,
                reference,
            ];
            if binding.federation == crate::workload_identity::Federation::AwsWebIdentity {
                let region = crate::aws_sts::region(binding, origin)
                    .ok_or_else(|| config("invalid Bedrock endpoint"))?;
                let principal = (self.inner.credentials)(binding.reference);
                if let Some(principal) =
                    principal.filter(|text| crate::workload_identity::principal_set(Some(text)))
                {
                    let minter =
                        self.inner.identity.as_ref().ok_or_else(|| {
                            config("workload identity is not installed on this host")
                        })?;
                    sensitive.push(principal.clone());
                    let credentials = minter
                        .aws(binding, scope, &principal, &region, context, sensitive)
                        .await?;
                    return Ok(Some(PendingSignature::Sigv4 {
                        credentials,
                        service: profile["service"].as_str().unwrap_or("").to_owned(),
                        region,
                    }));
                }
            } else {
                let authorization = crate::workload_identity::Authorization {
                    binding,
                    scope,
                    principal: (self.inner.credentials)(binding.reference),
                    profile_header: profile["header"]
                        .as_str()
                        .ok_or_else(|| config("uninstalled request auth profile"))?,
                };
                if crate::workload_identity::authorize(
                    self.inner.identity.as_ref(),
                    authorization,
                    headers,
                    context,
                    sensitive,
                )
                .await?
                {
                    return Ok(None);
                }
            }
        }
        if profile["type"] == "aws-sigv4" {
            let reference = deployment["credentialResolverRef"]["reference"]
                .as_str()
                .unwrap_or("");
            let (required, _) = crate::aws_sigv4::companion_references(&profile);
            let access_key_id = required
                .first()
                .and_then(|name| (self.inner.credentials)(name));
            // Both halves of the key pair set: it signs. Either not set: the
            // profile's Bedrock API key is sent instead, if it names one. The
            // secret is read only once the key id is set. (This host's credential
            // source reports a value or its absence; it has no read failure.)
            let secret = access_key_id
                .as_deref()
                .filter(|id| !id.trim().is_empty())
                .and_then(|_| (self.inner.credentials)(reference))
                .filter(|key| !key.trim().is_empty());
            if let Some(bearer) = crate::aws_sigv4::bearer_reference(&profile)
                && secret.is_none()
            {
                let token = crate::aws_sigv4::bearer_token((self.inner.credentials)(bearer))
                    .ok_or_else(|| config("Request authorization is unavailable"))?;
                headers.retain(|name, _| !name.starts_with("x-amz-"));
                headers.insert("authorization".into(), format!("Bearer {token}"));
                return Ok(None);
            }
            let secret = secret.ok_or_else(|| {
                gateway(
                    GatewayErrorKind::NotFound,
                    "provider credential is unavailable",
                )
            })?;
            let session_token = profile["sessionTokenReference"]
                .as_str()
                .and_then(|name| (self.inner.credentials)(name));
            let credentials = crate::aws_sigv4::credentials(secret, access_key_id, session_token)
                .ok_or_else(|| config("Request authorization is unavailable"))?;
            return Ok(Some(PendingSignature::Sigv4 {
                credentials,
                service: profile["service"].as_str().unwrap_or("").to_owned(),
                region: crate::aws_sigv4::region_of(origin).unwrap_or_default(),
            }));
        }
        if profile["type"] == crate::snowflake_keypair::KIND {
            let refused = |refusal: crate::snowflake_keypair::Refusal| config(refusal.message());
            if !crate::snowflake_keypair::valid_profile(&profile) {
                return Err(refused(crate::snowflake_keypair::Refusal::Profile));
            }
            // The one URL this row sends to is checked before any read, and the user before the key.
            let url = format!(
                "{}{}/chat/completions",
                origin.trim_end_matches('/'),
                crate::snowflake_hosts::PATH_PREFIX
            );
            crate::snowflake_keypair::chat_account("POST", &url).map_err(refused)?;
            let user = crate::snowflake_keypair::checked_user(
                profile["userReference"]
                    .as_str()
                    .and_then(|name| (self.inner.credentials)(name))
                    .as_deref(),
            )
            .map_err(refused)?;
            let reference = deployment["credentialResolverRef"]["reference"]
                .as_str()
                .unwrap_or("");
            let material = (self.inner.credentials)(reference)
                .filter(|key| !key.trim().is_empty())
                .ok_or_else(|| refused(crate::snowflake_keypair::Refusal::KeyUnavailable))?;
            let scope = [
                self.inner.catalogue.compiled()["tenantId"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned(),
                deployment["providerTenantId"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned(),
                reference.to_owned(),
                deployment["deploymentId"].as_str().unwrap_or("").to_owned(),
            ];
            return Ok(Some(PendingSignature::Snowflake(
                crate::snowflake_keypair::PendingJwt {
                    profile,
                    scope,
                    user,
                    material: zeroize::Zeroizing::new(material),
                },
            )));
        }
        let key = deployment["credentialResolverRef"]["reference"]
            .as_str()
            .and_then(|reference| (self.inner.credentials)(reference))
            .filter(|key| !key.trim().is_empty())
            .ok_or_else(|| {
                gateway(
                    GatewayErrorKind::NotFound,
                    "provider credential is unavailable",
                )
            })?;
        let profile = self.auth_profile(operation);
        let header = profile["header"]
            .as_str()
            .ok_or_else(|| config("uninstalled request auth profile"))?;
        // A JSON document (a workload-identity principal, a service-account key) is never a key.
        if matches!(profile["type"].as_str(), Some("bearer" | "api-key"))
            && crate::aws_sigv4::json_document(&key)
        {
            return Err(config(
                "provider credential resolver did not return a valid string",
            ));
        }
        let value = if profile["type"] == "oauth2-jwt-bearer" {
            let scope = [
                self.inner.catalogue.compiled()["tenantId"]
                    .as_str()
                    .unwrap_or(""),
                deployment["providerTenantId"].as_str().unwrap_or(""),
                deployment["credentialResolverRef"]["reference"]
                    .as_str()
                    .unwrap_or(""),
                "default",
            ];
            let token = self
                .inner
                .tokens
                .token(
                    profile,
                    scope,
                    key,
                    self.inner.transport.clone(),
                    self.inner.now.clone(),
                    context,
                )
                .await?;
            format!("Bearer {token}")
        } else if profile["type"] == "bearer" {
            format!("Bearer {key}")
        } else {
            key
        };
        // Registered where it is set, so its redaction never rests on the header's name.
        sensitive.extend(value.strip_prefix("Bearer ").map(str::to_owned));
        sensitive.push(value.clone());
        headers.insert(header.to_lowercase(), value);
        Ok(None)
    }
    pub(super) async fn native_request(
        &self,
        target: &Target,
        request: &Value,
        stream: bool,
        options: &CallOptions,
        preservation: Option<&tokedex_core::ir::NativeRequestPreservationCapability>,
    ) -> Result<
        (
            HttpRequest,
            NativePolicy,
            Vec<String>,
            FidelityDecision,
            Option<crate::messages_policy::MessagesPolicy>,
        ),
        EngineError,
    > {
        // A server URL takes the operator Messages body with typed thinking
        // controls. Provider-hosted models use their Group's reviewed fidelity.
        if crate::routing::custom_server(target)
            && let Some(snapshot) = &options.messages_request
        {
            snapshot.assert_text_tools()?;
        }
        let messages_policy = self.messages_policy(target, request, options).await?;
        let deployment = &target.deployment;
        // Re-resolve at the attempt boundary: configuration may have changed
        // since readiness. Refuse before document fetching or credential reads.
        let endpoint = self.endpoint(deployment).ok_or_else(|| {
            gateway(
                GatewayErrorKind::NotFound,
                "provider endpoint is unavailable",
            )
        })?;
        let operation = crate::catalogue::deployment_operation(deployment)?;
        let dialect = operation["providerDialectId"]
            .as_str()
            .ok_or_else(|| config("deployment lacks native dialect"))?;
        let converse = dialect == tokedex_codecs::bedrock_converse::BEDROCK_CONVERSE;
        // Before any document fetch or credential read: Converse is served
        // only within its reviewed row, with its reviewed wire record.
        let converse_wire = if converse {
            Some(
                crate::bedrock_converse::route(
                    deployment,
                    &crate::bedrock_converse::profiles(self.inner.catalogue.facts(), deployment),
                )
                .map_err(config)?,
            )
        } else {
            None
        };
        // Before any document fetch or credential read: Cohere is served only
        // within its reviewed binding.
        let cohere = crate::cohere_direct::is_cohere(deployment);
        if cohere
            && !deployment["operations"]
                .as_array()
                .into_iter()
                .flatten()
                .all(|operation| self.signing_pinned(deployment, operation))
        {
            return Err(config(
                "compiled deployment is outside its reviewed Cohere binding",
            ));
        }
        let passthrough_output_default = target.passthrough_messages_output_default();
        // One provider can serve distinct APIs. Bedrock Runtime does not use
        // Mantle's Chat conventions or path prefix.
        let host = self.inner.catalogue.facts()["openAiCompatibleHosts"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|host| {
                host["providerId"] == deployment["providerId"]
                    && host["origin"] == deployment["providerApiOrigin"]
            });
        let policy = NativePolicy {
            provider: deployment["providerId"].as_str().unwrap_or("custom").into(),
            dialect: dialect.into(),
            model: deployment
                .get("wireModelId")
                .unwrap_or(&deployment["upstreamModelId"])
                .as_str()
                .ok_or_else(|| config("deployment lacks upstream model"))?
                .into(),
            catalogue_model: deployment["upstreamModelId"].as_str().map(str::to_owned),
            max_output_tokens: deployment["limits"]["maxOutputTokens"]
                .as_u64()
                .or(passthrough_output_default),
            messages_wire: deployment.pointer("/native/messagesWire").cloned(),
            caller_cache_placement: target.group["clientDialectId"] == "anthropic.messages",
            messages_thinking_origin: if deployment["trustedImplementationId"] == "minimax.messages"
            {
                MessagesThinkingOrigin::MiniMax
            } else {
                MessagesThinkingOrigin::Anthropic
            },
            request_contract_id: operation["requestContractId"].as_str().map(str::to_owned),
            reviewed_chat: reviewed_chat_implementation(deployment),
            exact_reasoning_aliases: exact_reasoning_aliases(deployment, target.custom.as_ref()),
            responses_cache: tokedex_codecs::canonical::compiled_responses_cache(
                &self.inner.catalogue,
                operation,
            )?,
            chat_media: tokedex_codecs::canonical::compiled_chat_media(
                &self.inner.catalogue,
                deployment["providerId"].as_str().unwrap_or(""),
                operation,
            ),
            // A deployment on a reviewed host row with its own Chat wire (Mistral's) speaks it.
            chat_wire: if dialect == "openai.chat-completions" {
                tokedex_codecs::canonical::compiled_chat_wire(
                    host.filter(|row| tokedex_codecs::canonical::own_chat_wire(row))
                        .cloned(),
                    operation,
                )
            } else {
                None
            },
        };
        let (mut effective, mut fidelity) = self.prepare_member_for_call(
            request,
            target,
            preservation.is_some()
                || options.messages_request.as_ref().is_some_and(|snapshot| {
                    snapshot.fallback_intent().is_some() || snapshot.has_message_effort()
                }),
            options.messages_request.as_deref(),
        )?;
        if let Some(limit) = passthrough_output_default
            && let Some(issue) = fidelity.issues.as_mut().and_then(|issues| {
                issues.iter_mut().find(|issue| {
                    issue.code.as_deref() == Some("provider.max_output_tokens.provider_default")
                })
            })
        {
            issue.reason = Some(format!(
                "Messages requires an output token limit, so the SDK sends its {limit}-token passthrough default"
            ));
        }
        if options.messages_request.is_some()
            && dialect == "anthropic.messages"
            && effective["stream"] == true
            && effective["providerOptions"]["anthropic"]["mcpServers"]
                .as_array()
                .is_some_and(|servers| !servers.is_empty())
        {
            return Err(unsupported(
                "$.providerOptions.anthropic.mcpServers",
                "the stream a Messages client is sent does not carry MCP tool-use and result blocks",
            )
            .into());
        }
        // For cross-dialect Messages ingress the caller supplied cache_control.
        // Report that public control rather than the internal retention marker.
        if options.messages_request.is_some() && dialect != "anthropic.messages" {
            for loss in &mut fidelity.degradations {
                if loss.path == "$.promptCacheBreakpoint"
                    && loss.source == "prompt_cache.breakpoint"
                {
                    loss.feature = "Anthropic prompt-cache breakpoint".into();
                    loss.source = "anthropic.messages.cache_control".into();
                    loss.reason = "The target dialect has no per-block cache breakpoint, so the caller-chosen boundaries are not forwarded.".into();
                    loss.provider_profile_id = None;
                    tokedex_codecs::canonical::remove_request_cache_breakpoints(&mut effective);
                }
            }
        }
        tokedex_codecs::canonical::report_reasoning_changes(
            &mut fidelity.degradations,
            request,
            &effective,
            &policy,
        )?;
        let fidelity = self.caller_admitted(target, fidelity, options).await?;
        let mut preserved_request = CanonicalResponseRequest::from_value(effective.clone())?;
        if let Some(capability) = preservation {
            tokedex_core::ir::carry_native_request_preservation(&mut preserved_request, capability);
        }
        let association = preservation_association(target);
        let permit = if preservation.is_some() {
            if association.client_dialect_id != policy.dialect {
                return Err(unsupported(
                    "$.nativePreservation",
                    "native preservation cannot cross provider dialects",
                )
                .into());
            }
            tokedex_core::ir::assert_native_request_preservation(
                &preserved_request,
                &association,
                None,
            )?;
            preserved_request.model = policy.model.clone();
            Some(tokedex_core::ir::issue_native_request_preservation_permit(
                &preserved_request,
                &association,
            )?)
        } else {
            None
        };
        let fetch_documents = dialect == "openai.chat-completions" && target.custom.is_none();
        if fetch_documents
            && permit.is_some()
            && tokedex_core::documents::with_fetched_document_placeholders(&effective) != effective
        {
            return Err(unsupported(
                "$.nativePreservation",
                "document fetching would transform the preserved request",
            )
            .into());
        }
        if fetch_documents {
            tokedex_codecs::canonical::encode_admitted_request(
                &tokedex_core::documents::with_fetched_document_placeholders(&effective),
                &policy,
                &fidelity,
                request,
            )?;
            effective = tokedex_core::documents::prepare_document_parts(
                &effective,
                self.inner.document_transport.clone(),
                options.context.clone(),
                tokedex_core::documents::DocumentFetchOptions::default(),
            )
            .await?;
        }
        let inline_images = operation["effectiveBehaviorBindings"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|binding| {
                self.inner.catalogue.registries()["behaviorContract"]["behaviorContracts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|definition| {
                        definition["behaviorContractId"] == binding["behaviorContractId"]
                            && definition["capabilityId"] == "input.image.inline-only"
                    })
            });
        if inline_images {
            let passthrough: tokedex_core::documents::ImageUrlPassthrough = Arc::new(|url| {
                tokedex_codecs::file_reference::provider_file_url_owner(url).is_some()
            });
            if permit.is_some()
                && tokedex_core::documents::image_url_parts_require_fetch(
                    &effective,
                    Some(&passthrough),
                )
            {
                return Err(unsupported(
                    "$.nativePreservation",
                    "image fetching would transform the preserved request",
                )
                .into());
            }
            effective = tokedex_core::documents::prepare_image_url_parts(
                &effective,
                self.inner.document_transport.clone(),
                options.context.clone(),
                tokedex_core::documents::DocumentFetchOptions::default(),
                Some(passthrough),
            )
            .await?;
        }
        let mut sensitive_values = endpoint.sensitive_values;
        if let Some(snapshot) = &options.messages_request {
            sensitive_values.extend(snapshot.sensitive_policy_values());
        }
        let preserved_effective = options.messages_request.as_ref().map(|_| effective.clone());
        resolve_sensitive(
            &mut effective,
            options.secrets.as_deref(),
            &options.sensitive_references,
            &mut sensitive_values,
        )?;
        let native_messages = dialect == "anthropic.messages"
            && options.client_dialect.as_deref() == Some("anthropic.messages");
        let snapshot_carries_output_effort = target.custom.is_some()
            && crate::admission::native_disabled_output_effort(
                &effective,
                native_messages && options.messages_request.is_some(),
            );
        if snapshot_carries_output_effort {
            // The validated native snapshot restores this typed output knob.
            // It does not go through the canonical provider-options merge.
            effective
                .as_object_mut()
                .expect("canonical request")
                .remove("providerOptions");
        }
        if let Some(permit) = &permit {
            tokedex_core::ir::assert_native_request_preservation_permit(
                &preserved_request,
                permit,
                &association,
            )?;
        }
        let binds_reasoning = operation["effectiveBehaviorBindings"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|binding| {
                binding["behaviorContractId"] == tokedex_codecs::cohere::REASONING_CONTRACT
            });
        let mut body = match converse_wire {
            // The model id and the stream choice ride the path.
            Some(wire) => tokedex_codecs::bedrock_converse::encode(&effective, wire)?,
            None if cohere && !binds_reasoning => encode_request(
                &tokedex_codecs::cohere::with_reasoning_as_tool_plan(&effective),
                &policy,
            )?,
            None => tokedex_codecs::canonical::encode_admitted_request(
                &effective, &policy, &fidelity, request,
            )?,
        };
        // A custom model on a reviewed host's server sends its cap in that host's field.
        if target
            .custom
            .as_ref()
            .is_some_and(|custom| *custom.native_protocol() == CustomProtocol::ChatCompletions)
            && let Some(field) = crate::routing::custom_max_tokens_field(
                self.inner.catalogue.facts(),
                deployment["providerApiOrigin"].as_str().unwrap_or_default(),
            )
            && let Some(maximum) = body
                .as_object_mut()
                .expect("native body")
                .remove("max_completion_tokens")
        {
            body[field] = maximum;
        }
        let custom_responses = target
            .custom
            .as_ref()
            .is_some_and(|custom| *custom.native_protocol() == CustomProtocol::Responses);
        // Every Responses host scopes the final body's key, as OpenAI does.
        if policy.provider == "openai" || custom_responses || dialect == "openai.responses" {
            let context = tokedex_core::provider::RequestContext {
                prompt_cache_scope: Some(self.inner.owner.clone()),
                ..Default::default()
            };
            tokedex_codecs::canonical::scope_openai_prompt_cache(
                if custom_responses {
                    "operator"
                } else {
                    &policy.provider
                },
                &mut body,
                &context,
            )?;
        }
        if target
            .custom
            .as_ref()
            .is_some_and(|custom| *custom.native_protocol() == CustomProtocol::Responses)
        {
            // Router-owned continuation uses explicit history; provider state is never enabled.
            body["store"] = json!(false);
        } else if dialect == "openai.responses"
            && target.group["clientDialectId"]
                .as_str()
                .is_some_and(|client| client != "openai.responses")
        {
            // A Chat or Messages client cannot name a stored response at all.
            body["store"] = json!(false);
        } else if dialect == "openai.responses"
            && policy.provider != "xai"
            && (request.get("store").is_none()
                && request["extensions"]["openai.responses"]["store"].is_null()
                || operation["continuationPolicyId"] == "canonical-history"
                    && request["store"] == true)
        {
            // The public default asks the router to keep canonical history.
            // A stateless provider receives the same body as for an omitted store.
            body.as_object_mut().expect("native body").remove("store");
        }
        if let Some(permit) = &permit {
            tokedex_core::ir::revoke_native_request_preservation_permit(permit);
        }
        let preserved_messages = if native_messages
            && !fidelity.degradations.iter().any(|d| {
                matches!(
                    d.code.as_str(),
                    "provider.degradation.hosted_web_search_translated"
                        | "provider.degradation.hosted_web_search_unverified"
                )
            }) {
            options
                .messages_request
                .as_ref()
                .map(|snapshot| {
                    let unsigned;
                    let snapshot = if fidelity.degradations.iter().any(|loss| {
                        loss.target.as_deref() == Some("provider_history_without_signature")
                    }) {
                        unsigned = snapshot.without_call_signatures()?;
                        &unsigned
                    } else {
                        snapshot.as_ref()
                    };
                    let rebound;
                    let snapshot = if fidelity.degradations.iter().any(|loss| {
                        loss.target.as_deref() == Some("provider_history_without_reasoning")
                            && loss.action == tokedex_core::ir::FidelityDegradationAction::Omit
                    }) {
                        rebound = snapshot.retain_reasoning(
                            policy.messages_thinking_origin,
                            preserved_effective.as_ref(),
                        )?;
                        &rebound
                    } else {
                        snapshot
                    };
                    snapshot.restore(
                        preserved_effective.as_ref().expect("Messages snapshot"),
                        &body,
                        stream,
                        policy.messages_thinking_origin,
                        policy.messages_wire.as_ref(),
                        target.emulates_stops(),
                    )
                })
                .transpose()?
                .flatten()
        } else {
            None
        };
        if snapshot_carries_output_effort && preserved_messages.is_none() {
            return Err(unsupported(
                "$.output_config.effort",
                "native Messages output effort requires a matching request snapshot",
            )
            .into());
        }
        if let Some(preserved) = preserved_messages {
            body = preserved;
        } else if dialect == "cohere.chat" {
            // Cohere's encoder, like TypeScript's, names stream only when streaming.
            if stream {
                body["stream"] = json!(true);
            }
        } else if dialect != "google.generate-content" && !converse {
            body["stream"] = json!(stream);
        }
        // A host whose request schema has no stream_options (Mistral's) is sent none.
        if stream
            && dialect == "openai.chat-completions"
            && host.is_none_or(|host| host["omitStreamOptions"] != true)
        {
            body.as_object_mut()
                .expect("native body")
                .entry("stream_options")
                .or_insert_with(|| json!({"include_usage":true}));
        }
        let origin = endpoint.origin.trim_end_matches('/');
        let prefix = host
            .and_then(|host| host["pathPrefix"].as_str())
            .unwrap_or("/v1");
        let path = match dialect {
            "openai.chat-completions" => format!("{prefix}/chat/completions"),
            "openai.responses" => format!("{prefix}/responses"),
            "anthropic.messages" => "/v1/messages".to_owned(),
            tokedex_codecs::cohere::COHERE => crate::cohere_direct::CHAT_PATH.to_owned(),
            "google.generate-content" => format!(
                "/v1beta/models/{}:{}{}",
                tokedex_core::transport::encode_model_segment(&policy.model),
                if stream {
                    "streamGenerateContent"
                } else {
                    "generateContent"
                },
                if stream { "?alt=sse" } else { "" }
            ),
            // Its reviewed nativeTransport, pinned by route(), names the path.
            tokedex_codecs::bedrock_converse::BEDROCK_CONVERSE => String::new(),
            _ => return Err(config("uninstalled native transport")),
        };
        let mut headers = BTreeMap::from([("content-type".into(), "application/json".into())]);
        headers.extend(endpoint.headers);
        if cohere {
            // As Cohere's client sends it.
            headers.insert(
                "accept".into(),
                if stream {
                    "text/event-stream"
                } else {
                    "application/json"
                }
                .into(),
            );
        }
        if let Some(carrier) = tokedex_codecs::canonical::chat_cache_key_carrier(
            &policy.provider,
            dialect,
            policy.reviewed_chat,
        )? {
            use tokedex_codecs::canonical::ChatCacheKeyCarrier;
            let key = match carrier {
                ChatCacheKeyCarrier::Body => body
                    .get("prompt_cache_key")
                    .or_else(|| effective.pointer("/promptCache/key")),
                ChatCacheKeyCarrier::Header(_) => effective.pointer("/promptCache/key"),
            };
            if let Some(key) = key.filter(|v| !v.is_null()) {
                let key = key
                    .as_str()
                    .ok_or_else(|| config("a prompt-cache key must be a string"))?;
                let digest = tokedex_codecs::canonical::prompt_cache_affinity(
                    &policy.provider,
                    &policy.model,
                    &self.inner.owner,
                    key,
                );
                match carrier {
                    ChatCacheKeyCarrier::Body => body["prompt_cache_key"] = json!(digest),
                    ChatCacheKeyCarrier::Header(header) => {
                        body.as_object_mut()
                            .expect("native body")
                            .remove("prompt_cache_key");
                        headers.insert(header.into(), digest);
                    }
                }
            }
        }
        if let Some(custom) = &target.custom
            && let Some(key) = &custom.api_key
        {
            let key = key.resolve().await;
            if key.trim().is_empty() {
                return Err(config("custom credential is empty"));
            }
            if crate::aws_sigv4::json_document(&key) {
                return Err(config("custom credential is not a valid key"));
            }
            if matches!(custom.native_protocol(), CustomProtocol::Messages { .. }) {
                headers.insert("x-api-key".into(), key);
            } else {
                headers.insert("authorization".into(), format!("Bearer {key}"));
            }
        }
        let betas = if dialect == "anthropic.messages" {
            let mut betas = tokedex_codecs::file_reference::anthropic_betas(&effective);
            if let Some(snapshot) = &options.messages_request {
                snapshot.policy_betas(&mut betas)?;
            }
            // Before any credential exchange: a beta the host answers with a 400 is never sent.
            refuse_refused_betas(deployment, &betas)?;
            betas
        } else {
            Vec::new()
        };
        let mut pending = None;
        if !crate::routing::custom_server(target) {
            pending = self
                .authorize(
                    deployment,
                    operation,
                    origin,
                    &mut headers,
                    &options.context,
                    &mut sensitive_values,
                )
                .await?;
        }
        if dialect == "anthropic.messages" {
            match messages_envelope(deployment) {
                // An enveloped host takes the version, and maybe the betas, in the body.
                Some(envelope) => {
                    let in_body = envelope["betas"] == "body";
                    body =
                        enveloped_messages_body(body, envelope, if in_body { &betas } else { &[] });
                    if !in_body {
                        set_betas(&mut headers, &betas);
                    }
                    if stream && envelope["streamFraming"] == "aws-event-stream" {
                        // As Bedrock's published raw stream request does.
                        headers
                            .insert("accept".into(), "application/vnd.amazon.eventstream".into());
                    }
                }
                None => {
                    headers.insert("anthropic-version".into(), "2023-06-01".into());
                    set_betas(&mut headers, &betas);
                }
            }
        }
        if converse {
            // As ConverseStream's published raw request does.
            headers.insert(
                "accept".into(),
                if stream {
                    "application/vnd.amazon.eventstream"
                } else {
                    "application/json"
                }
                .into(),
            );
        }
        // A beta name is not a secret, and an operator needs it when the provider refuses it.
        let secret_headers = headers
            .iter()
            .filter(|(name, _)| *name != "anthropic-beta")
            .map(|(_, value)| value);
        sensitive_values.extend(secret_headers.clone().cloned());
        sensitive_values.extend(
            secret_headers.filter_map(|value| value.strip_prefix("Bearer ").map(str::to_owned)),
        );
        let url = if deployment.get("nativeTransport").is_some() {
            crate::tenant_slots::native_url(deployment, origin, stream)
                .ok_or_else(|| config("invalid native transport URL"))?
        } else {
            format!("{origin}{path}")
        };
        match pending {
            Some(PendingSignature::Sigv4 {
                credentials,
                service,
                region,
            }) => {
                // Signed over the URL and the exact bytes the transport sends.
                let bytes = serde_json::to_vec(&body)
                    .map_err(|_| config("cannot serialize provider request"))?;
                let (signed, signature) = crate::aws_sigv4::sign_aws_request(
                    &credentials,
                    &region,
                    &service,
                    "POST",
                    &url,
                    &headers,
                    &bytes,
                    (self.inner.now)(),
                )
                .ok_or_else(|| config("Request authorization is unavailable"))?;
                headers = signed;
                sensitive_values.push(credentials.secret_access_key.clone());
                sensitive_values.extend(credentials.session_token.clone());
                sensitive_values.extend(headers.get("authorization").cloned());
                // An upstream echo of the bare signature is redacted too.
                sensitive_values.push(signature);
            }
            Some(PendingSignature::Snowflake(pending)) => {
                // Signed for the final URL: anything but the one Chat URL is refused here.
                let token = self
                    .inner
                    .jwts
                    .sign(&pending, "POST", &url, &mut headers, (self.inner.now)())
                    .map_err(|refusal| config(refusal.message()))?;
                sensitive_values.extend(headers.get("authorization").cloned());
                // An upstream echo of the bare JWT is redacted too.
                sensitive_values.push(token);
            }
            None => {}
        }
        Ok((
            HttpRequest {
                method: tokedex_core::transport::HttpMethod::Post,
                provider: policy.provider.clone(),
                model: policy.model.clone(),
                url,
                headers,
                body,
            },
            policy,
            sensitive_values,
            fidelity,
            messages_policy,
        ))
    }

    async fn caller_admitted(
        &self,
        target: &Target,
        selected: FidelityDecision,
        options: &CallOptions,
    ) -> Result<FidelityDecision, EngineError> {
        let admitted = if let Some(admit) = &options.admit_fidelity {
            let returned = tokio::select! {
                biased;
                () = options.context.cancel.cancelled() => {
                    return Err(tokedex_core::transport::abort_error(
                        target.deployment["providerId"].as_str().unwrap_or("tokedex"),
                        target.deployment["upstreamModelId"].as_str().unwrap_or(""),
                    ).fidelity_admission_veto().into());
                }
                returned = async { admit(selected.clone()).await } => {
                    returned.map_err(RouterError::fidelity_admission_veto)?
                }
            };
            if let Some(returned) = returned {
                let equal_losses = returned.provider_profile_id == selected.provider_profile_id
                    && returned.fidelity == selected.fidelity
                    && returned.degradations == selected.degradations
                    && returned.issues.as_deref().unwrap_or(&[])
                        == selected.issues.as_deref().unwrap_or(&[]);
                if !equal_losses
                    || returned.policy != selected.policy
                        && returned.policy != tokedex_core::ir::FidelityPolicy::Strict
                {
                    return Err(RouterError::Configuration { subkind: ConfigurationErrorSubkind::InvalidConfig, message: "admitFidelity may accept the fidelity decision or raise its policy to strict, but returned a different decision".into(), source: None }.fidelity_admission_veto().into());
                }
                let modes = target.slice()?["fidelityAdmission"]["requestModes"].as_array();
                if modes.is_some_and(|modes| !modes.contains(&json!(returned.policy)))
                    || returned.policy == tokedex_core::ir::FidelityPolicy::Strict
                        && !returned.degradations.is_empty()
                {
                    return Err(unsupported(
                        "$.fidelity",
                        "strict fidelity cannot admit the selected degradations",
                    )
                    .fidelity_admission_veto()
                    .into());
                }
                returned
            } else {
                selected
            }
        } else {
            selected
        };
        if let Some(observe) = &options.on_fidelity_decision {
            observe(admitted.clone());
        }
        Ok(admitted)
    }
}
/// TypeScript's compiled OpenAI-compatible lane, where Chat reasoning aliases must agree: a
/// reviewed host's compatible binding or a custom Chat model. Native OpenAI and native-endpoint
/// Chat take `reasoning` over `reasoning_content` without refusing.
fn exact_reasoning_aliases(
    deployment: &Value,
    custom: Option<&crate::config::CustomModel>,
) -> bool {
    custom.is_some_and(|custom| *custom.native_protocol() == CustomProtocol::ChatCompletions)
        || reviewed_chat_implementation(deployment)
}

pub(super) fn reviewed_chat_implementation(deployment: &Value) -> bool {
    let Some(implementation) = deployment["trustedImplementationId"].as_str() else {
        return false;
    };
    // Vertex's Chat row is an account row, not a host row, served by the same reviewed lane.
    if implementation == crate::vertex_hosts::CHAT_IMPLEMENTATION {
        return true;
    }
    Catalogue::bundled().is_ok_and(|catalogue| {
        catalogue.facts()["openAiCompatibleHosts"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|host| {
                host["providerId"].as_str().is_some_and(|provider| {
                    implementation == format!("{provider}.openai-compatible")
                })
            })
    })
}

fn resolve_sensitive(
    value: &mut Value,
    resolver: Option<&dyn SensitiveValueResolver>,
    references: &[SensitiveReference],
    captured: &mut Vec<String>,
) -> Result<(), EngineError> {
    if value["type"] == "sensitive_reference" {
        let reference = references
            .iter()
            .find(|reference| serde_json::to_value(reference).ok().as_ref() == Some(value))
            .ok_or_else(|| config("sensitive reference requires an issued typed capability"))?;
        let secret = resolver
            .ok_or_else(|| config("canonical invocation requires a sensitive-value resolver"))?
            .resolve(reference)?;
        captured.push(secret.clone());
        *value = json!(secret);
        return Ok(());
    }
    match value {
        Value::Array(values) => {
            for value in values {
                resolve_sensitive(value, resolver, references, captured)?;
            }
        }
        Value::Object(values) => {
            for value in values.values_mut() {
                resolve_sensitive(value, resolver, references, captured)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// A Messages deployment's reviewed envelope: the model in the path, the version in the body.
// The request's own betas, then any its authorization added (a minted token's).
fn set_betas(headers: &mut BTreeMap<String, String>, betas: &[String]) {
    let mut all = betas.to_vec();
    if let Some(authorized) = headers.remove("anthropic-beta") {
        for beta in authorized
            .split(',')
            .map(str::trim)
            .filter(|beta| !beta.is_empty())
        {
            all.retain(|existing| existing != beta);
            all.push(beta.to_owned());
        }
    }
    if !all.is_empty() {
        headers.insert("anthropic-beta".into(), all.join(","));
    }
}

pub(crate) fn messages_envelope(deployment: &Value) -> Option<&Value> {
    deployment
        .pointer("/nativeTransport/messagesEnvelope")
        .filter(|envelope| envelope.is_object())
}

/// One unsupported issue for each distinct beta in `betas` that the deployment's
/// Messages envelope lists in `refusedBetas`, the values its host answers with a
/// 400; none when the envelope lists none.
pub(crate) fn refused_beta_issues(
    deployment: &Value,
    betas: &[String],
) -> Vec<tokedex_core::ir::FidelityIssue> {
    let refused: Vec<&str> = messages_envelope(deployment)
        .and_then(|envelope| envelope["refusedBetas"].as_array())
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let provider = deployment["providerId"].as_str().unwrap_or_default();
    let mut named: Vec<&str> = Vec::new();
    for beta in betas {
        if refused.contains(&beta.as_str()) && !named.contains(&beta.as_str()) {
            named.push(beta);
        }
    }
    named
        .into_iter()
        .map(|beta| {
            tokedex_core::ir::unsupported(
                "$.headers.anthropic-beta",
                &format!("anthropic-beta {beta} on {provider}"),
                None,
            )
        })
        .collect()
}

/// A request-phase refusal if `betas`, about to be sent, hold one the host refuses.
pub(crate) fn refuse_refused_betas(
    deployment: &Value,
    betas: &[String],
) -> Result<(), RouterError> {
    let issues = refused_beta_issues(deployment, betas);
    if issues.is_empty() {
        return Ok(());
    }
    Err(tokedex_core::errors::FidelityError::new(
        issues,
        tokedex_core::errors::FidelityPhase::Request,
    )
    .into())
}

/// The Messages body as an enveloped host takes it: no `model`, the reviewed
/// `anthropic_version`, no `stream` when the path chooses streaming, and the
/// betas as `anthropic_beta` when the host reads them from the body.
pub(crate) fn enveloped_messages_body(body: Value, envelope: &Value, betas: &[String]) -> Value {
    let Value::Object(fields) = body else {
        return body;
    };
    let mut enveloped = serde_json::Map::new();
    enveloped.insert(
        "anthropic_version".into(),
        envelope["anthropicVersion"].clone(),
    );
    for (key, value) in fields {
        let dropped = matches!(
            key.as_str(),
            "model" | "anthropic_version" | "anthropic_beta"
        ) || (key == "stream" && envelope["stream"] == "path");
        if !dropped {
            enveloped.insert(key, value);
        }
    }
    if !betas.is_empty() {
        let mut unique: Vec<&String> = Vec::new();
        for beta in betas {
            if !unique.contains(&beta) {
                unique.push(beta);
            }
        }
        enveloped.insert("anthropic_beta".into(), json!(unique));
    }
    Value::Object(enveloped)
}
