//! Internal core/engine consumer for canonical and provider contract parity.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, VecDeque},
    io::{self, BufRead},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};
use tokedex_core::errors::ConfigurationErrorSubkind;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::RequestContext;
use tokedex_engine::CallOptions as RequestOptions;
use tokedex_engine::EngineError as Error;
#[path = "../tests/common/mod.rs"]
mod common;
use common::FixtureEngine as Router;
use futures::StreamExt;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_engine::CustomModel as RouterCustomModel;
use tokedex_engine::CustomProtocol as RouterCustomProtocol;
use tokedex_engine::EngineOptions as RouterOptions;

tokedex_test_suite::sdk_consumer_support!(|_, opts| Router::new(opts));

fn error(error: Error) -> Value {
    match error {
        Error::Continuation(error) => json!({"kind":error.kind(),"message":error.to_string()}),
        Error::ProviderNotServed(error) => json!({
            "kind":"ProviderNotServed","message":error.message,
            "code":tokedex_engine::ProviderNotServed::CODE,"providers":error.providers,
        }),
        Error::Gateway(error) => {
            let mut value = json!({"kind":format!("{:?}",error.kind),"message":error.to_string()});
            if let Some(code) = error.code {
                value["code"] = json!(code);
            }
            value
        }
        Error::Router(error) if tokedex_engine::gateway_error(&error).is_some() => {
            let gateway = tokedex_engine::gateway_error(&error).expect("gateway error");
            let mut value =
                json!({"kind":format!("{:?}",gateway.kind),"message":gateway.to_string()});
            if let Some(code) = &gateway.code {
                value["code"] = json!(code);
            }
            value
        }
        Error::Router(error) => {
            let credential = tokedex_core::errors::is_credential_fault(error.as_ref());
            match *error {
                RouterError::FidelityError(error) => {
                    json!({"kind":"FidelityError","phase":error.phase,"issues":error.issues,"message":error.to_string()})
                }
                RouterError::DocumentInput(error) => {
                    json!({"kind":"DocumentInput","subkind":"InvalidDocument","reason":error.reason,"path":error.path,"attachment":error.attachment,"message":tokedex_core::errors::document_input_public_message(&error)})
                }
                RouterError::Configuration {
                    subkind, message, ..
                } => {
                    json!({"kind":"Configuration","subkind":format!("{subkind:?}"),"message":message})
                }
                RouterError::Provider {
                    subkind,
                    message,
                    status_code,
                    retry_after_ms,
                    credential_fault,
                    client_safe_detail,
                    ..
                } => {
                    let mut value = json!({"kind":"Provider","subkind":format!("{subkind:?}"),"message":message,"statusCode":status_code,"retryAfterMs":retry_after_ms,"isCredentialFault":credential});
                    if credential_fault {
                        value["credentialFault"] = json!(true);
                    }
                    if let Some(detail) = client_safe_detail {
                        value["clientSafeDetail"] = json!(detail);
                    }
                    value
                }
                RouterError::Network {
                    subkind, message, ..
                } => json!({"kind":"Network","subkind":format!("{subkind:?}"),"message":message}),
                error => json!({"kind":"Router","message":error.to_string()}),
            }
        }
    }
}

async fn execute_core(
    spec: &Value,
    call: &Value,
    defaults: &Value,
    options: RequestOptions,
    evidence: &Decisions,
) -> Result<Value, Error> {
    use tokedex_core::provider::Provider;
    use tokedex_core::router::Route;
    use tokedex_core::router::RouterConfig;
    use tokedex_core::router::TokedexRouter;
    let api_key = defaults["credentials"][spec["credential"].as_str().unwrap_or("")]
        .as_str()
        .unwrap_or("");
    let origin = spec["origin"].as_str().unwrap_or("");
    let modalities = spec
        .get("inputModalities")
        .map(|value| serde_json::from_value(value.clone()))
        .transpose()
        .map_err(|error| RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: format!("invalid core provider modalities: {error}"),
            source: None,
        })?;
    let provider_id = spec["providerId"].as_str().unwrap_or("");
    let provider: Arc<dyn Provider> = match spec["factory"].as_str().unwrap_or(provider_id) {
        "openai" => {
            let mut provider = tokedex_openai::OpenAiOptions::new(api_key);
            provider.base_url = Some(origin.into());
            provider.headers = spec["headers"].as_object().map(|headers| {
                headers
                    .iter()
                    .filter_map(|(name, value)| {
                        value.as_str().map(|value| (name.clone(), value.to_owned()))
                    })
                    .collect()
            });
            provider.api = if spec["dialect"] == "openai.chat-completions" {
                tokedex_openai::OpenAiApi::ChatCompletions
            } else {
                tokedex_openai::OpenAiApi::Responses
            };
            provider.input_modalities = modalities;
            provider.transport = evidence.transport.clone();
            Arc::new(tokedex_openai::openai(provider)?)
        }
        "anthropic" => {
            let mut provider = tokedex_anthropic::AnthropicOptions::new(api_key);
            provider.base_url = Some(origin.into());
            provider.input_modalities = modalities;
            provider.transport = evidence.transport.clone();
            Arc::new(tokedex_anthropic::anthropic(provider)?)
        }
        "google" => {
            let mut provider = tokedex_google::GoogleOptions::new(api_key);
            provider.input_modalities = modalities;
            provider.transport = evidence.transport.clone();
            Arc::new(tokedex_google::google(provider)?)
        }
        "xai" => {
            let mut provider = tokedex_openai_compatible::XaiOptions {
                api_key: Some(api_key.into()),
                ..Default::default()
            };
            provider.api = if spec["dialect"] == "openai.responses" {
                tokedex_openai_compatible::XaiApi::Responses
            } else {
                tokedex_openai_compatible::XaiApi::ChatCompletions
            };
            provider.input_modalities = modalities;
            provider.transport = evidence.transport.clone();
            Arc::new(tokedex_openai_compatible::xai(provider)?)
        }
        _ => {
            let name = provider_id;
            let mut provider = tokedex_openai_compatible::OpenAiCompatibleOptions::new(origin);
            provider.name = Some(name.into());
            provider.reviewed_host = (spec["factory"] != "openai-compatible").then(|| name.into());
            provider.api_key = Some(api_key.into());
            provider.input_modalities = modalities;
            provider.capabilities = spec
                .get("capabilities")
                .map(|value| serde_json::from_value(value.clone()))
                .transpose()
                .map_err(|error| RouterError::Configuration {
                    subkind: ConfigurationErrorSubkind::InvalidConfig,
                    message: format!("invalid core provider capabilities: {error}"),
                    source: None,
                })?;
            provider.transport = evidence.transport.clone();
            Arc::new(tokedex_openai_compatible::openai_compatible(provider)?)
        }
    };
    let router: TokedexRouter = tokedex_core::router::create_router(RouterConfig {
        routes: vec![Route {
            deployment_id: None,
            provider,
            model: spec["model"].as_str().unwrap_or("").into(),
            tags: None,
        }],
        retries: spec["retries"]["maxAttempts"].as_u64().map(|attempts| {
            tokedex_core::retry::RetryPolicy {
                max_attempts: attempts.try_into().expect("bounded fixture retry attempts"),
                ..Default::default()
            }
        }),
        ..Default::default()
    })?;
    let prompt_cache_scope = call
        .get("promptCacheScope")
        .or_else(|| defaults.get("promptCacheScope"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    if matches!(
        call["operation"].as_str(),
        Some("chat.create" | "chat.stream")
    ) {
        let mut input = call["input"].clone();
        let lookup = input["tools"] == "$lookup";
        if lookup {
            input.as_object_mut().expect("Chat request").remove("tools");
        }
        let mut request = serde_json::from_value::<tokedex_core::types::ChatRequest>(input)
            .map_err(|error| RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                message: error.to_string(),
                source: None,
            })?;
        if lookup {
            request.tools = Some(vec![lookup_tool(evidence.tools.clone(), 0, false)]);
        }
        if call["operation"] == "chat.create" {
            return Ok(json!(
                tokedex_core::chat::chat(
                    &router,
                    request,
                    tokedex_core::chat::ChatCallOptions {
                        prompt_cache_scope,
                        cancel: Some(options.context.cancel.clone()),
                        timeout: options.context.timeout,
                        fidelity: options.fidelity,
                        admit_fidelity: options.admit_fidelity,
                        on_fidelity_decision: options.on_fidelity_decision,
                        ..Default::default()
                    },
                )
                .await?
            ));
        }
        let mut stream = tokedex_core::stream::stream(
            &router,
            request,
            tokedex_core::stream::StreamCallOptions {
                prompt_cache_scope,
                cancel: Some(options.context.cancel.clone()),
                timeout: options.context.timeout,
                fidelity: options.fidelity,
                admit_fidelity: options.admit_fidelity,
                on_fidelity_decision: options.on_fidelity_decision,
                ..Default::default()
            },
        );
        let mut events = Vec::new();
        while let Some(event) = stream.next().await {
            events.push(json!(event?));
        }
        return Ok(json!(events));
    }
    let request = CanonicalResponseRequest::from_value(call["input"].clone())?;
    let options = tokedex_core::canonical_execution::ResponseCallOptions {
        context: RequestContext {
            prompt_cache_scope,
            cancel: options.context.cancel.clone(),
            timeout: options.context.timeout,
            fidelity: options.fidelity,
            admit_fidelity: options.admit_fidelity.clone(),
            on_fidelity_decision: options.on_fidelity_decision.clone(),
        },
        fidelity: options.fidelity,
        admit_fidelity: options.admit_fidelity,
        on_fidelity_decision: options.on_fidelity_decision,
        ..Default::default()
    };
    match call["operation"].as_str() {
        Some("responses.create") => Ok(json!(
            tokedex_core::canonical_execution::respond(&router, request, options).await?
        )),
        Some("responses.stream") => {
            let mut stream =
                tokedex_core::canonical_execution::stream_response(&router, request, options);
            let mut events = Vec::new();
            while let Some(event) = stream.next().await {
                events.push(json!(event?));
            }
            Ok(json!(events))
        }
        _ => Err(RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: "core provider mode requires a Chat or Responses operation".into(),
            source: None,
        }
        .into()),
    }
}
async fn execute(
    router: &Router,
    call: &Value,
    defaults: &Value,
    evidence: &Decisions,
) -> Result<Value, Error> {
    let mut options = RequestOptions::default();
    if call["cancel"] == true {
        let cancel = tokio_util::sync::CancellationToken::new();
        cancel.cancel();
        options.context.cancel = cancel;
    }
    options.context.timeout = call["timeoutMs"]
        .as_u64()
        .map(std::time::Duration::from_millis);
    options.fidelity = call
        .get("fidelity")
        .map(|value| serde_json::from_value(value.clone()))
        .transpose()
        .map_err(|_| RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: "invalid call fidelity policy".into(),
            source: None,
        })?;
    let admission = call
        .get("admission")
        .or_else(|| defaults.get("admission"))
        .cloned()
        .unwrap_or(Value::Null);
    if let Some(mode) = admission["mode"].as_str() {
        let mode = mode.to_owned();
        let offered = evidence.admitted.clone();
        let requests = evidence.requests.clone();
        options.admit_fidelity = Some(Arc::new(move |mut decision| {
            let number = {
                let mut entries = offered.lock().expect("admissions");
                entries.push(json!({"decision":decision,"dispatches":requests.lock().expect("requests").len()}));
                entries.len()
            };
            let mode = mode.clone();
            let admission = admission.clone();
            let offered = offered.clone();
            let requests = requests.clone();
            Box::pin(async move {
                if mode == "async-accept" {
                    tokio::time::sleep(std::time::Duration::from_millis(
                        admission["delayMs"].as_u64().unwrap_or(5),
                    ))
                    .await;
                    offered.lock().expect("admissions")[number - 1]["dispatchesBeforeResolve"] =
                        json!(requests.lock().expect("requests").len());
                }
                if mode == "veto"
                    && admission["vetoAt"]
                        .as_u64()
                        .is_none_or(|at| at == number as u64)
                {
                    let error = if admission["retryableVeto"] == true {
                        RouterError::Provider {
                            admitted_fidelity: None,
                            credential_fault: false,
                            signed_state_rejected: false,
                            client_safe_detail: None,
                            upstream: None,

                            subkind: tokedex_core::errors::ProviderErrorSubkind::ServiceUnavailable,
                            provider: "fixture-provider".into(),
                            model: "fixture-model".into(),
                            message: "fixture admission veto".into(),
                            status_code: None,
                            provider_code: None,
                            provider_type: None,
                            retry_after_ms: None,
                            request_id: None,
                            raw: None,
                            invalid_response: false,
                        }
                    } else {
                        RouterError::Configuration {
                            subkind: ConfigurationErrorSubkind::InvalidConfig,
                            message: "fixture admission veto".into(),
                            source: None,
                        }
                    };
                    return Err(error);
                }
                match mode.as_str() {
                    "raise-strict" => decision.policy = tokedex_core::ir::FidelityPolicy::Strict,
                    "weaken" => decision.policy = tokedex_core::ir::FidelityPolicy::BestEffort,
                    "erase-losses" => {
                        decision.degradations.clear();
                        decision.issues = None;
                        decision.fidelity = tokedex_core::ir::Fidelity::Native;
                    }
                    "mutate" => {
                        decision.provider_profile_id = "fixture-mutated-profile".into();
                        decision.degradations.clear();
                        let _ = json!(decision);
                        return Ok(None);
                    }
                    "restated" => {
                        decision =
                            serde_json::from_value(json!(decision)).expect("fidelity decision");
                    }
                    _ => return Ok(None),
                }
                Ok(Some(decision))
            })
        }));
    }
    if call["observeFidelity"] == true || defaults["observeFidelity"] == true {
        let observed = evidence.observed.clone();
        options.on_fidelity_decision = Some(Arc::new(move |decision| {
            observed.lock().expect("decisions").push(json!(decision))
        }));
    }
    if let Some(spec) = defaults.get("coreProvider") {
        return execute_core(spec, call, defaults, options, evidence).await;
    }
    Ok(match call["operation"].as_str().unwrap_or("models") {
        "models" => json!(router.models()),
        "chat.create" => json!(
            router
                .with_options(options)
                .chat_create(serde_json::from_value(call["input"].clone()).map_err(|e| {
                    RouterError::Configuration {
                        subkind: ConfigurationErrorSubkind::InvalidConfig,
                        message: e.to_string(),
                        source: None,
                    }
                })?)
                .await?
        ),
        "chat.stream" => {
            let request = serde_json::from_value(call["input"].clone()).map_err(|e| {
                RouterError::Configuration {
                    subkind: ConfigurationErrorSubkind::InvalidConfig,
                    message: e.to_string(),
                    source: None,
                }
            })?;
            let mut stream = router.with_options(options).chat_stream(request);
            let mut events = Vec::new();
            while let Some(event) = stream.next().await {
                events.push(json!(event?));
            }
            json!(events)
        }
        "responses.create" => json!(
            router
                .with_options(options)
                .respond(CanonicalResponseRequest::from_value(call["input"].clone())?)
                .await?
        ),
        "responses.stream" => {
            let mut stream = router
                .with_options(options)
                .stream(CanonicalResponseRequest::from_value(call["input"].clone())?);
            let mut events = Vec::new();
            while let Some(event) = stream.next().await {
                events.push(json!(event?));
            }
            json!(events)
        }
        _ => {
            return Err(RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                message: "unknown SDK consumer operation".into(),
                source: None,
            }
            .into());
        }
    })
}
