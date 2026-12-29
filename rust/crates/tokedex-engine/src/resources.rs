//! Catalogue discovery and Batch target selection share the reviewed provider bindings.
use crate::catalogue::member_slice;
use crate::{CompiledEngine, EngineError, GatewayErrorKind, error::gateway};
use futures::StreamExt;
use reqwest::Url;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, time::Duration};
use tokedex_core::{
    provider::RequestContext,
    transport::{
        HttpBody, HttpMethod, HttpRequest, HttpResponse, RequestDeadline, classify_http_failure,
    },
};

fn operation_name(id: &str) -> Option<&'static str> {
    Some(match id {
        "openai.chat-completions.create" => "chat.completions",
        "openai.responses.create" => "responses",
        "anthropic.messages.create" => "messages",
        "google.generate-content.create" => "generateContent",
        _ => return None,
    })
}
/// Installed wire protocol selected by the reviewed Batch transport.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BatchDriver {
    OpenaiFiles,
    XiaomiFiles,
    XaiFiles,
    AnthropicMessages,
    GoogleInline,
    FireworksDatasets,
}

fn batch_operation<'a>(deployment: &'a Value, op: &Value) -> Option<(BatchDriver, &'a Value)> {
    let transport = &deployment["nativeBatchTransport"];
    let driver = serde_json::from_value(transport["driverId"].clone()).ok()?;
    let operation = transport["operations"]
        .as_array()?
        .iter()
        .find(|entry| entry["nativeOperationId"] == op["nativeOperationId"])?;
    Some((driver, operation))
}

// The status remains authoritative if the diagnostic body disconnects or stalls.
async fn batch_diagnostic(mut body: HttpBody) -> Vec<u8> {
    let read = async {
        let mut bytes = Vec::new();
        while let Some(chunk) = body.next().await {
            let Ok(chunk) = chunk else { return Vec::new() };
            if chunk.len() > 4096 - bytes.len() {
                return Vec::new();
            }
            bytes.extend_from_slice(&chunk);
        }
        bytes
    };
    tokio::time::timeout(Duration::from_millis(250), read)
        .await
        .unwrap_or_default()
}

/// One authorized provider Batch queue bound to a reviewed account and operation.
pub struct BatchTarget {
    engine: CompiledEngine,
    origin: Url,
    headers: BTreeMap<String, String>,
    deployment: Value,
    operation: Value,
    /// Native Batch protocol and endpoint paths for this admitted operation.
    pub driver: BatchDriver,
    pub base_path: String,
    pub file_request_path: Option<String>,
    /// Provider identity for transport and diagnostics.
    pub provider: String,
    /// Model identity owned by the sealed deployment.
    pub upstream_model: String,
    /// Stable deployment identifier for reopening a job.
    pub deployment_id: String,
    /// Fingerprint of the deployment's account, operation, and transport.
    pub binding: String,
    /// Fireworks dataset account for this target.
    pub fireworks_account: Option<String>,
}
impl BatchTarget {
    /// Send an authenticated request to the original Batch origin.
    pub async fn send(
        &self,
        method: HttpMethod,
        path: &str,
        body: Value,
        content_type: Option<&str>,
        ctx: &RequestContext,
    ) -> Result<HttpResponse, EngineError> {
        let url = self
            .origin
            .join(path)
            .map_err(|_| gateway(GatewayErrorKind::BadRequest, "invalid Batch path"))?;
        if url.origin() != self.origin.origin() {
            return Err(gateway(
                GatewayErrorKind::BadRequest,
                "invalid Batch origin",
            ));
        }
        let deadline = RequestDeadline::new(ctx);
        let mut headers = self.headers.clone();
        let mut secrets = Vec::new();
        let origin = self.origin.origin().ascii_serialization();
        let pending = deadline
            .wait(
                ctx,
                &self.provider,
                &self.upstream_model,
                self.engine.authorize(
                    &self.deployment,
                    &self.operation,
                    &origin,
                    &mut headers,
                    ctx,
                    &mut secrets,
                ),
            )
            .await?;
        // Only the Chat route signs: a resource call is never sent unsigned.
        if pending.is_some() {
            return Err(crate::error::config(
                "signing deployments serve only the Chat route",
            ));
        }
        let dialect = self.operation["providerDialectId"].as_str().unwrap_or("");
        if dialect == "anthropic.messages" {
            headers.insert("anthropic-version".into(), "2023-06-01".into());
        }
        if !body.is_null() {
            headers.insert(
                "content-type".into(),
                content_type.unwrap_or("application/json").into(),
            );
        }
        let secret_headers = headers
            .iter()
            .filter(|(name, _)| *name != "anthropic-beta")
            .map(|(_, value)| value);
        secrets.extend(secret_headers.clone().cloned());
        secrets.extend(secret_headers.filter_map(|v| v.strip_prefix("Bearer ").map(str::to_owned)));
        let request = HttpRequest {
            provider: self.provider.clone(),
            model: self.upstream_model.clone(),
            method,
            body,
            url: url.into(),
            headers,
        };
        let checked = deadline
            .wait(ctx, &self.provider, &self.upstream_model, async {
                let response = self
                    .engine
                    .inner
                    .transport
                    .send(request.clone(), ctx.clone())
                    .await?;
                if (200..300).contains(&response.status) {
                    return Ok(response.guard_body(
                        deadline,
                        ctx.clone(),
                        &request,
                        secrets.clone(),
                    ));
                }
                let diagnostic = batch_diagnostic(response.body).await;
                Err(classify_http_failure(
                    &request,
                    response.status,
                    &response.headers,
                    &serde_json::from_slice(&diagnostic).unwrap_or(Value::Null),
                    &String::from_utf8_lossy(&diagnostic),
                    tokedex_codecs::shared::errors::native_http_error_classifier(dialect, false)?,
                    &secrets,
                ))
            })
            .await
            .map_err(|e| tokedex_core::errors::redact_router_error(e, &secrets))?;
        Ok(checked)
    }
}
impl CompiledEngine {
    /// Stable tenant namespace of this admitted authority.
    pub fn tenant_id(&self) -> &str {
        self.catalogue().compiled()["tenantId"]
            .as_str()
            .unwrap_or("")
    }
    /// Current retention clock, in milliseconds.
    pub fn now_ms(&self) -> u64 {
        (self.inner.now)()
    }
    /// Resolve the installed public Gemini route before interpreting its versioned grammar.
    pub fn gemini_contract(&self, model: &str) -> Result<String, EngineError> {
        if model.split('/').count() > 2
            || model.split('/').any(|segment| {
                segment.is_empty()
                    || matches!(segment, "." | "..")
                    || !segment
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
            })
        {
            return Err(gateway(
                GatewayErrorKind::NotFound,
                "Gemini model is not served",
            ));
        }
        let groups = if self.inner.custom.contains_key(model) {
            self.targets_for_dialect(
                model,
                false,
                None,
                None,
                Some("google.generate-content"),
                None,
            )?
            .into_iter()
            .map(|target| target.group)
            .collect()
        } else {
            self.root_groups(model, false, Some("google.generate-content"))?
        };
        let slices: Vec<_> = groups
            .iter()
            .flat_map(|group| group["operations"].as_array().into_iter().flatten())
            .collect();
        match slices.as_slice() {
            [slice, others @ ..]
                if slice["nativeOperationId"] == "google.generate-content.create"
                    && others.iter().all(|other| {
                        other["nativeOperationId"] == slice["nativeOperationId"]
                            && other["requestContractId"] == slice["requestContractId"]
                    }) =>
            {
                slice["requestContractId"]
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| {
                        gateway(GatewayErrorKind::NotFound, "Gemini contract unavailable")
                    })
            }
            _ => Err(gateway(
                GatewayErrorKind::NotFound,
                "Gemini model is not served",
            )),
        }
    }
    fn batch_reason(&self, d: &Value, op: &Value) -> Option<&'static str> {
        if d["enabled"] != true {
            return Some("disabled");
        }
        match d["nativeBatch"]["status"].as_str() {
            Some("supported") => {}
            Some("unsupported") => return Some("unsupported"),
            _ => return Some("unverified"),
        }
        if d.get("wireModelId")
            .is_some_and(|w| w != &d["upstreamModelId"])
        {
            return Some("wire-binding-unavailable");
        }
        let Some((driver, _)) = batch_operation(d, op) else {
            return Some("batch-configuration-unavailable");
        };
        if driver == BatchDriver::FireworksDatasets
            && !self.inner.fireworks_account_id.as_deref().is_some_and(|s| {
                !s.is_empty()
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
            })
        {
            return Some("batch-configuration-unavailable");
        }
        if !self.auth_kind_installed(op) || !self.credential_ready(d) {
            return Some("credentials-unavailable");
        }
        if self.batch_origin(d).is_none() {
            return Some("batch-configuration-unavailable");
        }
        None
    }
    fn batch_origin(&self, d: &Value) -> Option<(Url, BTreeMap<String, String>)> {
        let endpoint = self.endpoint(d)?;
        let url = Url::parse(&endpoint.origin).ok()?;
        let policy = &d["nativeBatchTransport"]["originPolicy"];
        let origin = if let Some(template) = policy["regionalHostTemplate"].as_str() {
            if d["providerApiOrigin"].as_str()? != endpoint.origin {
                return None;
            }
            let regional = self.inner.xiaomi_batch_origin.as_deref()?;
            let (prefix, suffix) = template.split_once("{region}")?;
            let name = regional
                .strip_prefix("https://")?
                .strip_prefix(prefix)?
                .strip_suffix(suffix)?;
            if name.is_empty()
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            {
                return None;
            }
            Url::parse(regional).ok()?
        } else {
            match policy.as_str() {
                Some("fireworks-management")
                    if url.path() == Url::parse(d["providerApiOrigin"].as_str()?).ok()?.path() =>
                {
                    Url::parse(&url.origin().ascii_serialization()).ok()?
                }
                Some("root" | "fireworks-management") if url.path() == "/" => url,
                _ => return None,
            }
        };
        Some((origin, endpoint.headers))
    }
    fn batch_members<'a>(
        &'a self,
        groups: &'a [Value],
    ) -> impl Iterator<Item = (&'a Value, &'a Value, &'static str)> + 'a {
        groups.iter().flat_map(move |g| {
            g["deploymentIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(move |id| {
                    let d = self.catalogue().deployment(id.as_str()?)?;
                    let slice = member_slice(g, d).ok()?;
                    let op = d["operations"]
                        .as_array()?
                        .iter()
                        .find(|o| o["operationId"] == slice["operationId"])?;
                    Some((d, op, operation_name(op["nativeOperationId"].as_str()?)?))
                })
        })
    }
    fn discovery_groups(&self, model: &str, dialect: &str) -> Result<Vec<Value>, EngineError> {
        let groups = self.root_groups(model, false, Some(dialect))?;
        if let Some(group) = self.model_group(model) {
            let ranked = crate::strategy::rank(
                self.catalogue(),
                group,
                groups,
                None,
                (None, None),
                None,
                |g, r| self.prepare_group_ranking_request(g, r, false),
            )?;
            return Ok(ranked.into_iter().map(|entry| entry.group).collect());
        }
        Ok(groups)
    }
    /// Resolve a native Batch queue, optionally pinned to a previously submitted deployment.
    ///
    /// A submission takes the first deployment that can run it in the caller's
    /// `order`, else the Router's order for the model, else the catalogue's; a job
    /// read back follows its own deployment, so it takes no order.
    pub fn batch_target(
        &self,
        model: &str,
        dialect: &str,
        format: &str,
        pinned: Option<&str>,
        providers: Option<&[String]>,
        order: Option<&[String]>,
    ) -> Result<BatchTarget, EngineError> {
        let order = if pinned.is_none() {
            self.call_provider_order(model, order)?
        } else {
            None
        };
        if let Some(pin) = providers {
            self.refuse_unknown_providers(pin, crate::provider_pin::PROVIDER_PIN_HEADER)?;
        }
        let groups = self.discovery_groups(model, dialect)?;
        if groups.is_empty() {
            return Err(gateway(
                GatewayErrorKind::NotFound,
                "Batch model is unavailable",
            ));
        }
        // A pin no member of the model can serve is refused as any other pinned call is,
        // before what Batch supports is judged: no member on a named provider, or none with a key.
        if let Some(pin) = providers {
            let members: Vec<&Value> = groups
                .iter()
                .flat_map(|g| g["deploymentIds"].as_array().into_iter().flatten())
                .filter_map(|id| self.catalogue().deployment(id.as_str()?))
                .collect();
            let named = |d: &&Value| pin.iter().any(|p| d["providerId"] == p.as_str());
            if !members.iter().any(|d| named(d) && self.credential_ready(d)) {
                return Err(crate::provider_pin::not_served(
                    pin,
                    members
                        .iter()
                        .filter(|d| self.credential_ready(d))
                        .filter_map(|d| d["providerId"].as_str().map(str::to_owned)),
                    if members.iter().any(named) {
                        crate::provider_pin::NotServedReason::NotReady
                    } else {
                        crate::provider_pin::NotServedReason::NotServing
                    },
                ));
            }
        }
        // A request's own pin: the providers that could take the job, and whether it left any out.
        let mut capable = Vec::new();
        let mut pinned_out = false;
        let mut members: Vec<_> = Vec::new();
        for group in &groups {
            let mut run: Vec<_> = self.batch_members(std::slice::from_ref(group)).collect();
            if crate::provider_pin::ordered(group) {
                crate::provider_pin::retiring_last(&mut run, self.now_ms(), |(d, _, _)| d);
            }
            members.extend(match order.as_deref() {
                Some(order) => crate::provider_pin::order_by_providers(run, order, |(d, _, _)| {
                    d["providerId"].as_str().unwrap_or("")
                }),
                None => run,
            });
        }
        for (d, op, f) in members {
            let id = d["deploymentId"].as_str().unwrap_or("");
            if f != format || pinned.is_some_and(|p| p != id) || self.batch_reason(d, op).is_some()
            {
                continue;
            }
            let provider_id = d["providerId"].as_str().unwrap_or("");
            // A pin refusal recommends only a deployment that could take the
            // job here: `batch_reason` passed it over without a ready key.
            capable.push(provider_id.to_owned());
            if providers.is_some_and(|pin| !pin.iter().any(|p| p == provider_id)) {
                pinned_out = true;
                continue;
            }
            let Some((origin, headers)) = self.batch_origin(d) else {
                continue;
            };
            let (driver, operation) = batch_operation(d, op).expect("admitted Batch transport");
            let provider = d["providerId"].as_str().unwrap_or("");
            let account = self
                .inner
                .fireworks_account_id
                .as_ref()
                .filter(|_| driver == BatchDriver::FireworksDatasets)
                .cloned();
            let identity = json!([
                id,
                d["providerId"],
                d["providerApiId"],
                d["providerTenantId"],
                d["credentialResolverRef"],
                d["upstreamModelId"],
                op["nativeOperationId"],
                op["authProfileId"],
                origin.origin().ascii_serialization(),
                headers.iter().collect::<Vec<_>>(),
                account
            ]);
            let binding = format!("{:x}", Sha256::digest(identity.to_string().as_bytes()));
            return Ok(BatchTarget {
                engine: self.clone(),
                upstream_model: d["upstreamModelId"].as_str().unwrap_or("").into(),
                provider: provider.into(),
                driver,
                base_path: d["nativeBatchTransport"]["basePath"]
                    .as_str()
                    .expect("reviewed Batch path")
                    .into(),
                file_request_path: operation["fileRequestPath"].as_str().map(str::to_owned),
                origin,
                headers,
                deployment: d.clone(),
                operation: op.clone(),
                deployment_id: id.into(),
                binding,
                fireworks_account: account,
            });
        }
        if pinned_out && let Some(pin) = providers {
            return Err(crate::provider_pin::not_served(
                pin,
                capable,
                crate::provider_pin::NotServedReason::Unservable,
            ));
        }
        Err(gateway(
            if pinned.is_some() {
                GatewayErrorKind::NotFound
            } else {
                GatewayErrorKind::UnsupportedRequest
            },
            "no available deployment supports Native Batch for this request format",
        ))
    }
    fn discovery_row(
        &self,
        model: &Value,
        dialect: &Value,
        groups: &[Value],
        window: Option<u64>,
    ) -> Value {
        let mut capabilities: Vec<(u8, Value)> = vec![];
        for (d, op, format) in self.batch_members(groups) {
            let status = d["nativeBatch"]["status"].as_str().unwrap_or("unverified");
            let reason = self.batch_reason(d, op);
            let rank = if reason.is_none() {
                3
            } else if status == "supported" {
                2
            } else {
                u8::from(status == "unverified")
            };
            let mut value =
                json!({"operation":format,"status":status,"available":reason.is_none()});
            if let Some(reason) = reason {
                value["unavailableReason"] = json!(reason);
            }
            if let Some(slot) = capabilities
                .iter_mut()
                .find(|(_, v)| v["operation"] == format)
            {
                if rank > slot.0 {
                    *slot = (rank, value);
                }
            } else {
                capabilities.push((rank, value));
            }
        }
        let mut row = json!({"id":model,"client_dialect_id":dialect,"object":"model","created":0,"owned_by":"tokedex","native_batch":capabilities.into_iter().map(|(_,v)|v).collect::<Vec<_>>()});
        if let Some(window) = window {
            row["context_window"] = json!(window);
            row["max_input_tokens"] = json!(window);
        }
        row["provider_ids"] = json!(
            self.ready_provider_ids(model.as_str().unwrap_or(""), dialect.as_str().unwrap_or(""))
        );
        row
    }
    /// The providers a model's address on one API can reach now, through its fallbacks.
    pub fn ready_provider_ids(&self, model: &str, dialect: &str) -> Vec<String> {
        let Ok(mut roots) = self.root_groups(model, false, Some(dialect)) else {
            return Vec::new();
        };
        if self.model_group(model).is_none() {
            let others: Vec<_> = roots
                .iter()
                .filter_map(|group| {
                    let id = group["routing"].get("whenUnavailableGroupId")?;
                    self.enabled_capability_group(group, id)
                        .ok()
                        .flatten()
                        .cloned()
                })
                .collect();
            roots.extend(others);
        }
        let targets = roots
            .iter()
            .flat_map(|group| {
                group["deploymentIds"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .filter_map(|id| self.catalogue().deployment(id))
                    .filter(|deployment| deployment["enabled"] == true)
                    .map(|deployment| crate::routing::Target {
                        deployment: deployment.clone(),
                        group: group.clone(),
                        custom: None,
                        fallback_path: Vec::new(),
                        ranked_effort: Default::default(),
                    })
            })
            .collect();
        let mut ids: Vec<String> = self
            .with_fallback_targets(model, targets)
            .iter()
            .filter(|target| self.credential_ready(&target.deployment))
            .filter_map(|target| target.deployment["providerId"].as_str().map(str::to_owned))
            .collect();
        ids.sort();
        ids.dedup();
        ids
    }
    /// How a model's addressable Group on one API picks a provider; none for a router.
    ///
    /// An embedded SDK has no operator, so the catalogue always set it. In order
    /// (`routing.ordered.v1`) also names its providers in member order.
    pub fn model_routing(&self, model: &str, dialect: &str) -> Option<Value> {
        let compiled = self.catalogue().compiled();
        let group = compiled["deploymentGroups"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|g| {
                g["enabled"] == true
                    && g["addressable"] != false
                    && g["publicModelId"] == model
                    && g["clientDialectId"] == dialect
            })?;
        let strategy = group["routingStrategy"]["routingStrategyId"].as_str()?;
        let mut routing = json!({"strategy": strategy, "set_by": "catalogue"});
        if !crate::provider_pin::ordered(group) {
            return Some(routing);
        }
        let mut order: Vec<&str> = Vec::new();
        let mut members: Vec<_> = group["deploymentIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|id| self.catalogue().deployment(id.as_str()?))
            .filter(|d| d["enabled"] == true && self.credential_ready(d))
            .collect();
        crate::provider_pin::retiring_last(&mut members, self.now_ms(), |d| d);
        for member in members {
            let provider = member["providerId"].as_str();
            if let Some(provider) = provider.filter(|provider| !order.contains(provider)) {
                order.push(provider);
            }
        }
        routing["order"] = json!(order);
        Some(routing)
    }
    /// The reasoning efforts every effort binding's domain admits, in the first one's order.
    fn effort_values(&self, bindings: &Value) -> Vec<String> {
        let domains = &self.catalogue().compiled()["parameterDomainDefinitions"];
        let mut sets: Vec<Vec<String>> = Vec::new();
        for parameter in bindings
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|binding| {
                binding["parameterBindings"]
                    .as_array()
                    .into_iter()
                    .flatten()
            })
            .filter(|parameter| parameter["parameterId"] == "reasoning.effort")
        {
            let domain = domains
                .as_array()
                .into_iter()
                .flatten()
                .find(|entry| entry["parameterDomainId"] == parameter["parameterDomainId"])
                .map(|entry| &entry["domain"]);
            sets.push(
                domain
                    .filter(|domain| domain["kind"] == "enum")
                    .and_then(|domain| domain["values"].as_array())
                    .into_iter()
                    .flatten()
                    .filter_map(|value| value.as_str().map(str::to_owned))
                    .collect(),
            );
        }
        let Some(first) = sets.first() else {
            return Vec::new();
        };
        let mut values: Vec<String> = Vec::new();
        for value in first {
            if !values.contains(value) && sets.iter().all(|set| set.contains(value)) {
                values.push(value.clone());
            }
        }
        values
    }
    /// The providers a caller can reach for a model across its APIs, as a gateway lists them.
    pub fn model_detail(&self, model: &str) -> Value {
        let mut by_provider: BTreeMap<String, Vec<(&Value, &Value)>> = BTreeMap::new();
        for group in self.catalogue().compiled()["deploymentGroups"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|g| g["enabled"] == true && g["publicModelId"] == model)
        {
            for deployment in group["deploymentIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter_map(|id| self.catalogue().deployment(id))
                .filter(|d| d["enabled"] == true && self.credential_ready(d))
            {
                by_provider
                    .entry(deployment["providerId"].as_str().unwrap_or("").to_owned())
                    .or_default()
                    .push((deployment, group));
            }
        }
        const ORDER: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
        let mut providers = Vec::new();
        for (provider, served) in by_provider {
            let mut dialects: Vec<String> = served
                .iter()
                .filter_map(|(_, group)| group["clientDialectId"].as_str().map(str::to_owned))
                .collect();
            dialects.sort();
            dialects.dedup();
            let known = |key: &str| -> Option<u64> {
                served
                    .iter()
                    .map(|(deployment, _)| deployment["limits"][key].as_u64())
                    .collect::<Option<Vec<_>>>()
                    .and_then(|values| values.into_iter().max())
            };
            let mut efforts: Vec<String> = Vec::new();
            let mut batch = false;
            for (deployment, group) in &served {
                let Ok(slice) = member_slice(group, deployment) else {
                    continue;
                };
                let operation_id = &slice["operationId"];
                let Some(operation) = deployment["operations"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|operation| &operation["operationId"] == operation_id)
                else {
                    continue;
                };
                let own = self.effort_values(&operation["effectiveBehaviorBindings"]);
                let admitted = self.effort_values(&slice["effectiveBehaviorBindings"]);
                if !own.is_empty()
                    && !admitted.is_empty()
                    && crate::reasoning_admission::accepts_disabled_thinking(deployment)
                    && !efforts.iter().any(|value| value == "none")
                {
                    efforts.push("none".to_owned());
                }
                for effort in admitted {
                    if own.contains(&effort) && !efforts.contains(&effort) {
                        efforts.push(effort);
                    }
                }
                batch |= self
                    .batch_members(std::slice::from_ref(*group))
                    .any(|(d, _, _)| {
                        d["deploymentId"] == deployment["deploymentId"]
                            && d["nativeBatch"]["status"] == "supported"
                    });
            }
            efforts.sort_by_key(|effort| {
                (
                    ORDER
                        .iter()
                        .position(|known| known == effort)
                        .unwrap_or(ORDER.len()),
                    effort.clone(),
                )
            });
            let mut entry = json!({
                "id": provider,
                "client_dialect_ids": dialects,
                "upstream_model_id": served[0].0["upstreamModelId"],
                "reasoning_efforts": efforts,
                "native_batch": batch,
            });
            if let Some(window) = known("contextWindowTokens") {
                entry["context_window"] = json!(window);
            }
            if let Some(output) = known("maxOutputTokens") {
                entry["max_output_tokens"] = json!(output);
            }
            providers.push(entry);
        }
        json!({ "providers": providers })
    }
    /// Full model inventory in gateway /v1/models data order.
    pub fn model_rows(&self) -> Vec<Value> {
        let v = self.catalogue().compiled();
        let mut rows = vec![];
        for g in v["deploymentGroups"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|g| {
                g["enabled"] == true
                    && g["addressable"] != false
                    && g["discovery"]["listed"] == true
            })
        {
            let g = self
                .alternate_transport(g, None, None)
                .ok()
                .flatten()
                .unwrap_or(g);
            if !self.group_ready(g) {
                continue;
            }
            let window = g["deploymentIds"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|id| {
                    self.catalogue().deployment(id.as_str()?)?["limits"]["contextWindowTokens"]
                        .as_u64()
                })
                .collect::<Option<Vec<_>>>()
                .and_then(|w| w.into_iter().max());
            rows.push(self.discovery_row(
                &g["publicModelId"],
                &g["clientDialectId"],
                std::slice::from_ref(g),
                window,
            ));
        }
        for g in self
            .catalogue()
            .model_groups()
            .iter()
            .filter(|g| g["enabled"] == true && g["discovery"]["listed"] == true)
        {
            for d in g["clientDialects"].as_array().into_iter().flatten() {
                if let Ok(groups) = self.discovery_groups(
                    g["publicModelId"].as_str().unwrap_or(""),
                    d["clientDialectId"].as_str().unwrap_or(""),
                ) && groups.iter().any(|g| self.group_ready(g))
                {
                    rows.push(self.discovery_row(
                        &g["publicModelId"],
                        &d["clientDialectId"],
                        &groups,
                        d["contextWindowTokens"].as_u64(),
                    ));
                }
            }
        }
        for id in &self.inner.custom_order {
            let group = &self.inner.custom[id];
            if group.members[0].listed {
                for dialect in group.dialects() {
                    rows.push(json!({"id":id,"object":"model","client_dialect_id":dialect,"trust":"unreviewed"}));
                }
            }
        }
        rows
    }
}
