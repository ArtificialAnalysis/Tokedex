//! Flat Chat projection over the same canonical provider execution used by caller-routed APIs.
use crate::canonical::{chat, chat_request, unsupported};
use futures::StreamExt;
use serde_json::Value;
use std::sync::{Arc, Mutex};
use tokedex_core::transport::RequestDeadline;
use tokedex_core::{
    canonical_execution::CanonicalClient,
    errors::RouterError,
    ir::{CanonicalResponseRequest, FidelityDecision, FidelityPolicy, Presence},
    provider::{ChatStream, RequestContext},
    types::{ChatRequest, ChatResponse, MetadataBag},
};

pub(crate) fn anthropic_chat_request(request: &Value) -> Result<Value, RouterError> {
    let mut scoped = request.clone();
    if request["reasoning"]["mode"] == "adaptive" {
        let catalogue = tokedex_catalogue::Catalogue::bundled()
            .map_err(|_| unsupported("$.model", "catalogue unavailable"))?;
        let wire = catalogue.anthropic_messages_wire(request["model"].as_str().unwrap_or_default());
        if !wire.is_some_and(|wire| wire["adaptiveThinking"] == "accepted") {
            // Rewriting adaptive thinking to a manual budget admits the full canonical request.
            return Ok(scoped);
        }
    }
    // The flat Chat translator omits sampling controls without an Anthropic wire field.
    let fields = scoped.as_object_mut().expect("canonical Chat request");
    fields.remove("seed");
    fields.remove("logprobs");
    Ok(scoped)
}

fn chat_client(client: &CanonicalClient) -> CanonicalClient {
    let mut client = client.clone();
    let decoder = client.decoder.clone();
    client.decoder = Arc::new(move |model| {
        let mut decoder = decoder(model);
        decoder.configure_chat_projection();
        decoder
    });
    if let Some(projection) = client.chat_projection.take() {
        client.encode = projection.encode;
        client.analyze = projection.analyze;
        client.with_defaults = Some(projection.prepare);
    }
    if client.provider == "anthropic" {
        let encode = client.encode.clone();
        client.encode = Arc::new(move |request| {
            let mut body = encode(request)?;
            let mut messages = Vec::new();
            for message in body["messages"].as_array().into_iter().flatten() {
                let mut seen_result = false;
                let boundary = message["content"].as_array().and_then(|parts| {
                    parts.iter().position(|part| {
                        if part["type"] == "tool_result" {
                            seen_result = true;
                            false
                        } else {
                            seen_result
                        }
                    })
                });
                if let Some(boundary) = boundary {
                    let parts = message["content"].as_array().expect("parts");
                    messages.push(
                        serde_json::json!({"role":message["role"],"content":parts[..boundary]}),
                    );
                    messages.push(
                        serde_json::json!({"role":message["role"],"content":parts[boundary..]}),
                    );
                } else {
                    messages.push(message.clone());
                }
            }
            for message in &mut messages {
                if let Some(parts) = message["content"].as_array()
                    && parts.len() == 1
                    && parts[0]["type"] == "text"
                    && parts[0].as_object().is_some_and(|fields| fields.len() == 2)
                {
                    message["content"] = parts[0]["text"].clone();
                }
            }
            body["messages"] = serde_json::json!(messages);
            Ok(body)
        });
    }
    client
}

#[cfg(feature = "anthropic")]
pub(crate) fn lift_messages_tool_choice(
    request: &mut Value,
    choice: &Value,
) -> Result<(), RouterError> {
    use crate::anthropic::decode_request::{parse_parallel_tool_calls, parse_tool_choice};
    if let Some(parsed) = parse_tool_choice(Some(choice))
        .map_err(|error| unsupported("$.toolChoice", &error.to_string()))?
    {
        request["toolChoice"] = crate::canonical::chat_tool_choice(
            &serde_json::to_value(parsed).expect("typed tool choice"),
        );
    }
    if let Some(parallel) = parse_parallel_tool_calls(Some(choice)) {
        request["parallelToolCalls"] = serde_json::json!(parallel);
    }
    Ok(())
}

fn promote_options(
    request: &mut Value,
    provider: &str,
    _profile: &tokedex_core::canonical_execution::RequestProfile,
) -> Result<(), RouterError> {
    fn fields(request: &mut Value, values: &mut serde_json::Map<String, Value>, top_k: bool) {
        let keys = values.keys().cloned().collect::<Vec<_>>();
        for key in keys {
            let normalized = key
                .chars()
                .filter(|character| character.is_ascii_alphanumeric())
                .flat_map(char::to_lowercase)
                .collect::<String>();
            let target = match normalized.as_str() {
                "temperature" => "temperature",
                "topp" => "topP",
                "topk" if top_k => "topK",
                "seed" => "seed",
                "maxtokens" | "maxcompletiontokens" | "maxoutputtokens" => "maxOutputTokens",
                "stop" | "stopsequences" => "stop",
                "paralleltoolcalls" => "parallelToolCalls",
                "n" | "candidatecount" => "candidateCount",
                _ => continue,
            };
            request[target] = values.remove(&key).expect("known key");
        }
    }
    // Cohere reads only its own namespace, never OpenAI's.
    let namespace = if matches!(provider, "google" | "anthropic" | "cohere")
        || request
            .pointer("/providerOptions/other")
            .and_then(|other| other.get(provider))
            .is_some_and(|value| !value.is_null())
    {
        provider
    } else {
        "openai"
    };
    let namespaces = [namespace];
    for namespace in namespaces {
        let mut values = request
            .pointer_mut("/providerOptions/other")
            .and_then(Value::as_object_mut)
            .and_then(|other| other.remove(namespace))
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        if let Some(Value::Object(mut generation)) = values.remove("generationConfig") {
            fields(request, &mut generation, true);
            if !generation.is_empty() {
                values.insert("generationConfig".into(), Value::Object(generation));
            }
        }
        fields(
            request,
            &mut values,
            matches!(provider, "google" | "anthropic"),
        );
        #[cfg(feature = "anthropic")]
        if values.contains_key("tool_choice")
            && _profile(request)?["dialect"] == "anthropic.messages"
        {
            let choice = values.remove("tool_choice").expect("native tool choice");
            lift_messages_tool_choice(request, &choice)?;
        }
        if let Some(effort) = values
            .remove("reasoning_effort")
            .or_else(|| values.remove("reasoningEffort"))
        {
            request["reasoning"]["effort"] = effort;
        }
        request["providerOptions"]["other"][namespace] = Value::Object(values);
    }
    Ok(())
}

/// Drops what a flat Chat request addresses to another provider, its options and its reasoning
/// controls, and tells each. The TypeScript reference is `openai-chat/chat-scope.ts`.
fn scope_request(
    request: &mut Value,
    provider: &str,
    profile: &Value,
) -> Vec<tokedex_core::ir::FidelityIssue> {
    let dialect = profile["dialect"].as_str().unwrap_or_default();
    let (family, own_reasoning): (_, &[&str]) = if dialect.starts_with("openai.") {
        ("openai", &["effort", "summary", "context"])
    } else if dialect == "google.gemini" {
        ("google", &["effort", "budgetTokens", "includeThoughts"])
    } else if dialect == "anthropic.messages" {
        ("anthropic", &["mode", "effort", "budgetTokens", "display"])
    } else {
        return Vec::new();
    };
    let own =
        |namespace: &str| namespace == family || (family == "openai" && namespace == provider);
    let mut issues: Vec<tokedex_core::ir::FidelityIssue> = Vec::new();
    let mut dropped = |path: String, feature: String, reason: String| {
        if !issues.iter().any(|issue| issue.path == path) {
            issues.push(tokedex_core::ir::FidelityIssue {
                code: Some("request.addressed_elsewhere".into()),
                path,
                related_paths: None,
                feature,
                fidelity: tokedex_core::ir::Fidelity::Native,
                reason: Some(reason),
                provider_profile_id: None,
            });
        }
    };
    if let Some(options) = request
        .get_mut("providerOptions")
        .and_then(Value::as_object_mut)
    {
        let mut foreign = |namespace: &str| {
            dropped(
                format!("$.providerOptions.{namespace}"),
                format!("{namespace} options"),
                format!("addressed to {namespace}, not {provider}"),
            );
        };
        options.retain(|namespace, _| {
            let kept = own(namespace) || matches!(namespace.as_str(), "other" | "extensions");
            if !kept {
                foreign(namespace);
            }
            kept
        });
        if let Some(other) = options.get_mut("other").and_then(Value::as_object_mut) {
            other.retain(|namespace, bag| {
                if !own(namespace) {
                    foreign(namespace);
                }
                // An empty bag still keeps a Chat host off `openai`'s. Responses reads neither.
                own(namespace) && (dialect != "openai.responses" || *bag != serde_json::json!({}))
            });
        }
    }
    if let Some(reasoning) = request.get_mut("reasoning").and_then(Value::as_object_mut) {
        reasoning.retain(|field, value| {
            let kept =
                value.is_null() || field == "extensions" || own_reasoning.contains(&field.as_str());
            if !kept {
                dropped(
                    format!("$.reasoning.{field}"),
                    format!("reasoning {field}"),
                    format!("a reasoning control {provider} has no field for"),
                );
            }
            kept
        });
        if reasoning.is_empty() {
            request
                .as_object_mut()
                .expect("canonical Chat request")
                .remove("reasoning");
        }
    }
    issues
}

fn prepare(
    client: &CanonicalClient,
    request: &ChatRequest,
    context: &RequestContext,
) -> Result<(CanonicalResponseRequest, FidelityDecision), RouterError> {
    let mut value = chat_request(request)?;
    if client.provider == "anthropic"
        && let Some(tokedex_core::types::ResponseFormat::JsonSchema {
            json_schema,
            name,
            description,
            strict,
        }) = &request.response_format
    {
        if request
            .tools
            .as_ref()
            .is_some_and(|tools| !tools.is_empty())
        {
            return Err(unsupported(
                "$.tools",
                "Anthropic Chat structured output cannot be combined with user tools",
            ));
        }
        let name = name.as_deref().unwrap_or("extract_structured_output");
        value.as_object_mut().expect("request").remove("text");
        value["tools"] = serde_json::json!([{"type":"function","name":name,"description":description.as_deref().unwrap_or("Use this tool to emit a response that matches the provided JSON schema."),"parameters":json_schema}]);
        if let Presence::Value(strict) = strict {
            value["tools"][0]["strict"] = serde_json::json!(strict);
        }
        value["toolChoice"] = serde_json::json!({"type":"function","name":name});
        value["parallelToolCalls"] = serde_json::json!(false);
    }
    promote_options(&mut value, &client.provider, &client.profile)?;
    if let Some(defaults) = &client.with_defaults {
        value = defaults(&value)?;
    }
    let profile = (client.profile)(&value)?;
    let addressed_elsewhere = scope_request(&mut value, &client.provider, &profile);
    let mut canonical = CanonicalResponseRequest::from_value(value)?;
    if !matches!(
        canonical.candidate_count,
        Presence::Absent | Presence::Value(1)
    ) {
        return Err(unsupported(
            "$.candidateCount",
            "Chat requires exactly one candidate",
        ));
    }
    canonical.fidelity = Some(context.fidelity.unwrap_or(FidelityPolicy::BestEffort));
    let value = serde_json::to_value(&canonical).expect("canonical request");
    let profile = (client.profile)(&value)?;
    let mut report = match &client.analyze {
        Some(analyze) => analyze(&value)?,
        None => tokedex_core::canonical_execution::analyze_canonical_request(&profile, &canonical)?,
    };
    report.issues.extend(addressed_elsewhere);
    let decision = tokedex_core::ir::fidelity_decision(&profile, report, canonical.fidelity)?;
    let checked = if client.document_fetch.is_some() {
        tokedex_core::documents::with_fetched_document_placeholders(&value)
    } else {
        value
    };
    (client.encode)(&checked)?;
    Ok((canonical, decision))
}

fn refusal(error: RouterError) -> RouterError {
    match error {
        RouterError::FidelityError(_) => RouterError::Configuration {
            subkind: tokedex_core::errors::ConfigurationErrorSubkind::UnsupportedRequest,
            message: error.to_string(),
            source: Some(Box::new(error)),
        },
        error => error,
    }
}
fn projection_error(client: &CanonicalClient, model: &str, error: RouterError) -> RouterError {
    if tokedex_core::schema_failure::is_error(&error) {
        return error;
    }
    no_projection(client, model)
}
fn no_projection(client: &CanonicalClient, model: &str) -> RouterError {
    RouterError::Provider {
        admitted_fidelity: None,
        credential_fault: false,
        signed_state_rejected: false,
        client_safe_detail: None,
        upstream: None,

        subkind: tokedex_core::errors::ProviderErrorSubkind::ServerError,
        provider: client.provider.clone(),
        model: model.into(),
        status_code: None,
        message: format!(
            "{}: upstream response has no Chat projection",
            client.provider
        ),
        provider_code: None,
        provider_type: None,
        retry_after_ms: None,
        request_id: None,
        raw: None,
        invalid_response: true,
    }
}
async fn prepare_async(
    client: &CanonicalClient,
    request: &ChatRequest,
    context: &RequestContext,
) -> Result<(CanonicalResponseRequest, FidelityDecision), RouterError> {
    let provider = client.provider.clone();
    let model = request.model.clone();
    let cancel = context.cancel.clone();
    if cancel.is_cancelled() {
        return Err(tokedex_core::transport::abort_error(&provider, &model));
    }
    let client = client.clone();
    let request = request.clone();
    let analysis_context = context.clone();
    let (canonical, selected) = tokio::select! {
        ()=cancel.cancelled()=>Err(tokedex_core::transport::abort_error(&provider,&model)),
        result=tokio::task::spawn_blocking(move||prepare(&client,&request,&analysis_context))=>result.map_err(|_|unsupported("$","canonical admission task failed"))?.map_err(refusal),
    }?;
    let decision = if let Some(admit) = &context.admit_fidelity {
        admit(selected.clone())
            .await
            .map_err(RouterError::fidelity_admission_veto)?
            .unwrap_or(selected)
    } else {
        selected
    };
    if let Some(observe) = &context.on_fidelity_decision {
        observe(decision.clone());
    }
    Ok((canonical, decision))
}

fn metadata(_raw: &Value, provider: &str, namespace: Option<&str>) -> Option<MetadataBag> {
    let _namespace = namespace?;
    match provider {
        #[cfg(feature = "anthropic")]
        "anthropic" => crate::anthropic::metadata::extract_provider_metadata(
            _raw.get("delta").unwrap_or(_raw),
            _namespace,
        ),
        #[cfg(feature = "openai-chat")]
        _ if provider != "anthropic" => {
            crate::openai_chat::metadata::extract_provider_metadata(_raw, _namespace)
        }
        _ => None,
    }
}

fn blocked_prompt(client: &CanonicalClient, model: &str) -> RouterError {
    RouterError::Provider {
        admitted_fidelity: None,
        credential_fault: false,
        signed_state_rejected: false,
        client_safe_detail: None,
        upstream: None,

        subkind: tokedex_core::errors::ProviderErrorSubkind::SafetyBlocked,
        provider: client.provider.clone(),
        model: model.into(),
        status_code: Some(400),
        message: "google: provider blocked the prompt".into(),
        provider_code: None,
        provider_type: None,
        retry_after_ms: None,
        request_id: None,
        raw: None,
        invalid_response: false,
    }
}

pub async fn chat(
    client: &CanonicalClient,
    request: ChatRequest,
    context: RequestContext,
    keep_raw: bool,
    metadata_namespace: Option<&str>,
) -> Result<ChatResponse, RouterError> {
    let deadline = RequestDeadline::new(&context);
    let model = request.model.clone();
    deadline
        .wait(
            &context,
            &client.provider,
            &model,
            chat_with_deadline(
                client,
                request,
                context.clone(),
                keep_raw,
                metadata_namespace,
                deadline,
            ),
        )
        .await
}
async fn chat_with_deadline(
    client: &CanonicalClient,
    request: ChatRequest,
    context: RequestContext,
    keep_raw: bool,
    metadata_namespace: Option<&str>,
    deadline: RequestDeadline,
) -> Result<ChatResponse, RouterError> {
    let client = chat_client(client);
    let client = &client;
    let structured_name = if client.provider == "anthropic" {
        match &request.response_format {
            Some(tokedex_core::types::ResponseFormat::JsonSchema { name, .. }) => Some(
                name.as_deref()
                    .unwrap_or("extract_structured_output")
                    .to_owned(),
            ),
            _ => None,
        }
    } else {
        None
    };
    let (request, fidelity) = prepare_async(client, &request, &context).await?;
    let raw = Arc::new(Mutex::new(None));
    let captured = raw.clone();
    let mut client = client.clone();
    if keep_raw || metadata_namespace.is_some() {
        client.capture_raw = Some(Arc::new(move |value| {
            *captured.lock().expect("raw response") = Some(value.clone())
        }));
    }
    let model = request.model.clone();
    let result = client
        .respond(request, deadline.context(&context))
        .await
        .map_err(refusal)?;
    if result.responses.is_empty()
        && result
            .extensions
            .as_ref()
            .and_then(|extensions| extensions.get("google.gemini"))
            .and_then(|extension| extension.get("promptFeedback"))
            .is_some()
    {
        return Err(blocked_prompt(&client, &model));
    }
    if result.responses.len() != 1 {
        return Err(no_projection(&client, &model));
    }
    if tokedex_core::schema_failure::ended(&result.responses[0]) {
        return Err(tokedex_core::schema_failure::error());
    }
    let mut response = chat::response(&result.responses[0], None)
        .map_err(|error| projection_error(&client, &model, error))?;
    if let Some(name) = structured_name {
        let matched = response
            .tool_calls
            .iter()
            .find(|call| call.name == name)
            .or_else(|| response.tool_calls.first())
            .ok_or_else(|| RouterError::Provider {
                admitted_fidelity: None,
                credential_fault: false,
                signed_state_rejected: false,
                client_safe_detail: None,
                upstream: None,

                subkind: tokedex_core::errors::ProviderErrorSubkind::ServerError,
                provider: client.provider.clone(),
                model: model.clone(),
                status_code: None,
                message: "anthropic structured output: model did not invoke the synthetic tool"
                    .into(),
                provider_code: None,
                provider_type: None,
                retry_after_ms: None,
                request_id: None,
                raw: None,
                invalid_response: true,
            })?;
        response.text = serde_json::to_string(&matched.arguments).expect("tool arguments");
        response.tool_calls.clear();
        response.finish_reason = tokedex_core::finish_reason::FinishReason::Stop;
    }
    response.fidelity = Some(fidelity);
    if let Some(raw) = raw.lock().expect("raw response").take() {
        response.provider_metadata = metadata(&raw, &client.provider, metadata_namespace);
        if keep_raw {
            response.raw = Some(raw);
        }
    }
    Ok(response)
}

pub fn stream(
    client: CanonicalClient,
    request: ChatRequest,
    context: RequestContext,
    metadata_namespace: Option<String>,
) -> ChatStream {
    RequestDeadline::stream(
        context.clone(),
        client.provider.clone(),
        request.model.clone(),
        move |deadline| {
            stream_with_deadline(client, request, context, metadata_namespace, deadline)
        },
    )
}
fn stream_with_deadline(
    client: CanonicalClient,
    request: ChatRequest,
    context: RequestContext,
    metadata_namespace: Option<String>,
    deadline: RequestDeadline,
) -> ChatStream {
    Box::pin(async_stream::try_stream! {
        let client=chat_client(&client);
        let mut request=request;
        request.stream=Some(true);
        let (request, fidelity) = prepare_async(&client, &request, &context).await?;
        let captured = Arc::new(Mutex::new(None));
        let raw = captured.clone();
        let provider = client.provider.clone();
        let mut client = client;
        if let Some(namespace) = metadata_namespace {
            client.capture_raw_event = Some(Arc::new(move |value| {
                if let Some(next) = metadata(value, &provider, Some(&namespace)) {
                    let mut current = raw.lock().expect("provider metadata");
                    let current: &mut MetadataBag = current.get_or_insert_default();
                    for (namespace, fields) in next { current.entry(namespace).or_default().extend(fields); }
                }
            }));
        }
        let model=request.model.clone();
        let mut events = client.stream(request, deadline.context(&context));
        let mut projection = chat::ChatProjection::default();
        let mut first = true;
        let mut thinking_signature_delivered = false;
        while let Some(event) = events.next().await {
            let event = event?;
            if event.response().is_some_and(tokedex_core::schema_failure::ended) {
                Err(tokedex_core::schema_failure::error())?;
            }
            if let Some(mut delta) = projection.delta(&event).map_err(|error|projection_error(&client,&model,error))? {
                if matches!(event.kind(), "response.completed" | "response.incomplete") {
                    if thinking_signature_delivered { delta.reasoning_signature = None; }
                } else if matches!(&event.event, tokedex_core::ir::StreamEvent::ProviderReplayStateAdded(added)
                        if matches!(added.state, tokedex_core::ir::ProviderReplayState::AnthropicThinking { .. }))
                    && delta.reasoning_signature.is_some()
                {
                    thinking_signature_delivered = true;
                }
                if first { delta.fidelity = Some(fidelity.clone()); first = false; }
                delta.provider_metadata = captured.lock().expect("provider metadata").take();
                yield delta;
            }
        }
    })
}
