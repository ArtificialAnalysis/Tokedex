//! Nongenerating token counts share request admission, but no generation state or retries.
use crate::{CallOptions, CompiledEngine, EngineError, GatewayErrorKind};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokedex_core::{
    errors::{NetworkErrorSubkind, ProviderErrorSubkind, RouterError},
    ir::{CanonicalResponseRequest, Fidelity, FidelityDecision, validate_request},
    transport::{RequestDeadline, checked_response},
};

/// A native input token count or an explicitly marked local estimate.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InputTokenCount {
    /// Number of input tokens.
    pub input_tokens: u64,
    /// Whether a provider tokenizer was unavailable and the local estimate was used.
    pub estimated: bool,
    /// Selected route's decision, when disclosed. Absence does not confirm lossless admission.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fidelity: Option<FidelityDecision>,
}

fn unavailable(error: &RouterError) -> bool {
    match error {
        RouterError::Network { subkind, .. } => *subkind != NetworkErrorSubkind::Abort,
        RouterError::Provider {
            subkind,
            invalid_response,
            ..
        } => {
            *invalid_response
                || matches!(
                    subkind,
                    ProviderErrorSubkind::RateLimit
                        | ProviderErrorSubkind::ServerError
                        | ProviderErrorSubkind::ServiceUnavailable
                )
        }
        _ => false,
    }
}

impl CompiledEngine {
    /// Count the whole admitted input, without generation, retries, or continuation storage.
    pub async fn count_tokens(
        &self,
        request: CanonicalResponseRequest,
        options: CallOptions,
    ) -> Result<InputTokenCount, EngineError> {
        validate_request(&request)?;
        let deadline = RequestDeadline::new(&options.context);
        deadline
            .wait(
                &options.context,
                "router",
                &request.model,
                self.count_with_deadline(request.clone(), options.clone(), deadline),
            )
            .await
    }

    async fn count_with_deadline(
        &self,
        request: CanonicalResponseRequest,
        options: CallOptions,
        deadline: RequestDeadline,
    ) -> Result<InputTokenCount, EngineError> {
        let mut value = serde_json::to_value(&request).expect("typed request");
        if let Some(policy) = options.fidelity {
            value["fidelity"] = json!(policy);
        }
        if request.fidelity == Some(tokedex_core::ir::FidelityPolicy::Strict) {
            value["fidelity"] = json!("strict");
        }
        if value.get("fidelity").is_none()
            && self
                .inner
                .catalogue
                .model_groups()
                .iter()
                .any(|group| group["publicModelId"] == request.model)
        {
            value["fidelity"] = json!("strict");
        }
        let order = self.call_provider_order(&request.model, options.provider_order.as_deref())?;
        let targets =
            if let Some(route) = self.unlisted_route(&request.model, false, &options, false)? {
                route.initial(true)?
            } else {
                self.count_targets(
                    &request.model,
                    &value,
                    options.client_dialect.as_deref(),
                    options.providers.as_deref(),
                )?
            };
        // Counting runs on the first ready target of the caller's order.
        let targets = crate::provider_pin::order_targets(targets, order.as_deref());
        // The admission the count's own native request applies, below.
        let preserved = options.messages_request.as_ref().is_some_and(|snapshot| {
            snapshot.fallback_intent().is_some() || snapshot.has_message_effort()
        });
        let mut targets = self.pin_targets(
            &request.model,
            targets,
            options.providers.as_deref(),
            false,
            |target| {
                self.prepare_member_request(
                    &value,
                    target,
                    preserved,
                    options.messages_request.is_some(),
                )
                .map(|_| ())
            },
        )?;
        self.bind_file_references(
            &request.model,
            (false, options.client_dialect.as_deref()),
            &value,
            &mut targets,
            false,
            options.providers.as_deref(),
        )?;
        let mut refusal = None;
        for target in targets {
            if !crate::routing::custom_server(&target) && !self.credential_ready(&target.deployment)
            {
                continue;
            }
            let (mut native, policy, secrets, decision, _) = match self
                .native_request(&target, &value, false, &options, None)
                .await
            {
                Ok(result) => result,
                Err(error) if matches!(&error, EngineError::Router(error) if matches!(error.as_ref(), RouterError::FidelityError(_)) && !error.is_fidelity_admission_veto()) =>
                {
                    refusal.get_or_insert(error);
                    continue;
                }
                Err(error) => return Err(error),
            };
            // An explicitly requested report remains visible after admission raises the policy.
            let disclose = value["fidelity"] == "best_effort"
                || decision.fidelity != Fidelity::Native
                || !decision.degradations.is_empty()
                || decision
                    .issues
                    .as_ref()
                    .is_some_and(|issues| !issues.is_empty());
            let fallback = InputTokenCount {
                fidelity: disclose.then_some(decision),
                input_tokens: tokedex_core::canonical_execution::estimate_admitted_input_tokens(
                    &value,
                    options.messages_request.is_some() && policy.dialect != "anthropic.messages",
                ),
                estimated: true,
            };
            if target.custom.is_some() || !target.deployment["nativeTransport"].is_null() {
                return Ok(fallback);
            }
            let key = match policy.dialect.as_str() {
                "anthropic.messages" => {
                    native.url = format!("{}/count_tokens", native.url.trim_end_matches('/'));
                    native
                        .body
                        .as_object_mut()
                        .expect("native body")
                        .retain(|key, _| {
                            matches!(
                                key.as_str(),
                                "model"
                                    | "messages"
                                    | "system"
                                    | "tools"
                                    | "tool_choice"
                                    | "thinking"
                                    | "mcp_servers"
                                    | "context_management"
                                    | "output_config"
                                    | "output_format"
                            )
                        });
                    "input_tokens"
                }
                "google.generate-content" => {
                    native.url = native.url.replace(":generateContent", ":countTokens");
                    native.body["model"] = json!(format!("models/{}", native.model));
                    native.body = json!({"generateContentRequest":native.body});
                    "totalTokens"
                }
                _ => return Ok(fallback),
            };
            let counted: Result<Value, RouterError> = async {
                let response = self
                    .inner
                    .transport
                    .send(native.clone(), deadline.context(&options.context))
                    .await?;
                let response = checked_response(
                    response,
                    &native,
                    crate::serving::http_error_classifier(&target, &policy.dialect)?,
                    &secrets,
                )
                .await?;
                let bytes = response.collect(&native.provider, &native.model).await?;
                serde_json::from_slice(&bytes).map_err(|_| {
                    crate::error::invalid_response(
                        &native.provider,
                        &native.model,
                        "malformed token count",
                    )
                })
            }
            .await;
            return match counted {
                Ok(body) => {
                    let tokens = body[key]
                        .as_f64()
                        .filter(|n| {
                            n.is_finite()
                                && n.fract() == 0.0
                                && (0.0..=9_007_199_254_740_991.0).contains(n)
                        })
                        .map(|n| n as u64);
                    Ok(match tokens {
                        Some(input_tokens) => InputTokenCount {
                            input_tokens,
                            estimated: false,
                            ..fallback
                        },
                        None => fallback,
                    })
                }
                Err(error) if unavailable(&error) => Ok(fallback),
                Err(error) => Err(error.into()),
            };
        }
        Err(refusal.unwrap_or_else(|| {
            crate::error::gateway(
                GatewayErrorKind::NotFound,
                "no compatible token count deployment with available credentials",
            )
        }))
    }
}
