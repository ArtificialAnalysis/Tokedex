//! Public SDK consumer used by credential-free parity and explicit live smoke runs.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, VecDeque},
    io::{self, BufRead},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};
use tokedex::Error;
use tokedex::RequestOptions;
use tokedex::Router;
use tokedex::RouterCustomModel;
use tokedex::RouterCustomProtocol;
use tokedex::RouterOptions;
use tokedex_core::errors::ConfigurationErrorSubkind;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;

// Each process serializes commands. Retain only the next turn's stores,
// with a matching owner, without retaining any transport or credential.
fn continuation(config: &Value) -> tokedex::RouterContinuationOptions {
    static PRIOR: Mutex<Option<tokedex::RouterContinuationOptions>> = Mutex::new(None);
    let mut slot = PRIOR.lock().expect("continuation stores");
    let prior = slot.take();
    let owner = config["ownerKey"].as_str().map(str::to_owned);
    let mut options = tokedex::RouterContinuationOptions {
        owner_key: owner,
        ..Default::default()
    };
    if let Some(resume) = config["resume"].as_bool() {
        assert!(
            options.owner_key.is_some(),
            "a conversation requires a continuation owner"
        );
        if resume {
            let prior = prior.expect("no preceding conversation");
            assert_eq!(
                options.owner_key, prior.owner_key,
                "no matching conversation"
            );
            return prior;
        }
        options.store = Some(tokedex::router::create_in_memory_response_continuation_store());
        options.lease_store = Some(Arc::new(
            tokedex_core::continuation::InMemoryContinuationLeaseStore::default(),
        ));
        *slot = Some(tokedex::RouterContinuationOptions {
            store: options.store.clone(),
            lease_store: options.lease_store.clone(),
            owner_key: options.owner_key.clone(),
            ..Default::default()
        });
    }
    options
}

tokedex_test_suite::sdk_consumer_support!(|input: &Value, mut opts: RouterOptions| match input
    .get("gateway")
{
    Some(gateway) => Router::new(tokedex::GatewayOptions::new(
        gateway["baseUrl"].as_str().unwrap_or_default(),
        gateway["apiKey"].as_str().unwrap_or_default()
    )),
    None => {
        if let Some(now) = input["routingTimeMs"].as_u64() {
            opts.now = Some(Arc::new(move || now));
        }
        opts.continuation = continuation(&input["continuation"]);
        opts.batch_receipt_secret = input["batch"]["receiptSecret"].as_str().map(str::to_owned);
        opts.batch_owner = input["batch"]["ownerKey"].as_str().map(str::to_owned);
        opts.fireworks_account_id = input["batch"]["fireworksAccountId"]
            .as_str()
            .map(str::to_owned);
        opts.xiaomi_batch_origin = input["batch"]["xiaomiBatchOrigin"]
            .as_str()
            .map(str::to_owned);
        opts.providers = input["routerProviders"].as_array().map(|providers| {
            providers
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        });
        Router::new(opts)
    }
});

fn error(error: Error) -> Value {
    match error {
        Error::Continuation(error) => json!({"kind":error.kind(),"message":error.to_string()}),
        Error::ProviderNotServed(error) => json!({
            "kind":"ProviderNotServed","message":error.message,
            "code":tokedex::ProviderNotServed::CODE,"providers":error.providers,
        }),
        Error::Routing(error) => {
            let mut value = json!({"kind":format!("{:?}",error.kind),"message":error.to_string()});
            if let Some(code) = error.code {
                value["code"] = json!(code);
            }
            value
        }
        Error::Router(error) if tokedex::router::gateway_error(&error).is_some() => {
            let gateway = tokedex::router::gateway_error(&error).expect("gateway error");
            let mut value =
                json!({"kind":format!("{:?}",gateway.kind),"message":gateway.to_string()});
            if let Some(code) = &gateway.code {
                value["code"] = json!(code);
            }
            value
        }
        Error::StructuredOutput(error) => {
            json!({"kind":"StructuredOutput","message":error.to_string()})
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
                    subkind,
                    message,
                    source,
                } => {
                    if let Some(tokedex::BatchClientError::Response { status, code, .. }) =
                        source.as_ref().and_then(|e| e.downcast_ref())
                    {
                        return json!({"kind":"BatchClientError","status":status,"code":code,"message":message});
                    }
                    json!({"kind":"Configuration","subkind":format!("{subkind:?}"),"message":message})
                }
                RouterError::Provider {
                    subkind,
                    message,
                    status_code,
                    retry_after_ms,
                    credential_fault,
                    client_safe_detail,
                    raw,
                    upstream,
                    ..
                } => {
                    let mut value = json!({"kind":"Provider","subkind":format!("{subkind:?}"),"message":message,"statusCode":status_code,"retryAfterMs":retry_after_ms,"isCredentialFault":credential});
                    // Google's RetryInfo, from the upstream body the SDK already read within its bound.
                    if let Some(ms) = upstream
                        .as_deref()
                        .and_then(|upstream| tokedex_test_suite::retry_info_ms(&upstream.body))
                    {
                        value["retryHintMs"] = json!(ms);
                    }
                    if let Some(code) = raw.as_deref().and_then(|body| body.pointer("/error/code"))
                    {
                        value["code"] = code.clone();
                    }
                    // The provider's own message, which the SDK keeps out of its error message.
                    if let Some(text) = upstream
                        .as_deref()
                        .and_then(|upstream| upstream.message.as_deref())
                    {
                        value["upstreamMessage"] = json!(text);
                    }
                    if credential_fault {
                        value["credentialFault"] = json!(true);
                    }
                    if let Some(report) = raw
                        .as_deref()
                        .and_then(|body| body.get("x-tokedex-fidelity-v1"))
                    {
                        value["projectionReport"] = report.clone();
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

async fn execute(
    router: &Router,
    call: &Value,
    defaults: &Value,
    evidence: &Decisions,
) -> Result<Value, Error> {
    let mut options = RequestOptions::default();
    if call["cancel"] == true {
        let cancel = tokedex::CancellationToken::new();
        cancel.cancel();
        options.cancel = Some(cancel);
    }
    if let Some(headers) = call
        .get("nativeHeaders")
        .or_else(|| call.get("headers"))
        .or_else(|| call.pointer("/options/headers"))
        .and_then(Value::as_object)
    {
        options.headers = headers
            .iter()
            .filter_map(|(key, value)| value.as_str().map(|value| (key.clone(), value.to_owned())))
            .collect();
    }
    options.timeout = call["timeoutMs"]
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
                    "raise-strict" => decision.policy = tokedex::FidelityPolicy::Strict,
                    "weaken" => decision.policy = tokedex::FidelityPolicy::BestEffort,
                    "erase-losses" => {
                        decision.degradations.clear();
                        decision.issues = None;
                        decision.fidelity = tokedex::Fidelity::Native;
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
    if let Some(providers) = call
        .get("providers")
        .or_else(|| defaults.get("providers"))
        .and_then(Value::as_array)
    {
        options = options.providers(
            providers
                .iter()
                .filter_map(|id| id.as_str().map(str::to_owned)),
        );
    }
    if let Some(order) = call
        .get("providerOrder")
        .or_else(|| defaults.get("providerOrder"))
        .and_then(Value::as_array)
    {
        options =
            options.provider_order(order.iter().filter_map(|id| id.as_str().map(str::to_owned)));
    }
    let served = evidence.served.clone();
    options = options.on_served(move |value| {
        served
            .lock()
            .expect("served")
            .push(json!({"provider": value.provider, "upstreamModel": value.upstream_model, "deployment": value.deployment}))
    });
    if call["observeFidelity"] == true || defaults["observeFidelity"] == true {
        let observed = evidence.observed.clone();
        options.on_fidelity_decision = Some(Arc::new(move |decision| {
            observed.lock().expect("decisions").push(json!(decision))
        }));
    }
    if defaults["observeAnswer"] == true {
        let answer = evidence.answer_losses.clone();
        options.on_response_projection_report = Some(Arc::new(move |report| {
            let mut losses = answer.lock().expect("answer losses");
            for loss in report.degradations {
                if loss.code.starts_with("provider.degradation.answer.") {
                    losses.push(
                        json!({"code": loss.code, "action": loss.action, "target": loss.target}),
                    );
                }
            }
        }));
    }
    Ok(match call["operation"].as_str().unwrap_or("models") {
        "models" => {
            let mut seen = std::collections::BTreeSet::new();
            json!(
                router
                    .models()
                    .list()
                    .await?
                    .into_iter()
                    .filter_map(|r| seen.insert(r.id.clone()).then_some(r.id))
                    .collect::<Vec<_>>()
            )
        }
        op @ ("batches.create" | "batches.retrieve" | "batches.results" | "batches.cancel") => {
            let batches = router.batches();
            let body = &call["input"];
            let id = body["id"].as_str().unwrap_or("");
            let batch_error = |e: tokedex::BatchClientError| RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::InvalidConfig,
                message: e.to_string(),
                source: Some(Box::new(e)),
            };
            match op {
                "batches.create" => {
                    let submission = serde_json::from_value(body.clone()).map_err(|e| {
                        RouterError::Configuration {
                            subkind: ConfigurationErrorSubkind::InvalidConfig,
                            message: e.to_string(),
                            source: None,
                        }
                    })?;
                    json!(
                        batches
                            .create(&submission, Default::default())
                            .await
                            .map_err(batch_error)?
                    )
                }
                "batches.retrieve" => json!(
                    batches
                        .retrieve(id, Default::default())
                        .await
                        .map_err(batch_error)?
                ),
                "batches.cancel" => json!(
                    batches
                        .cancel(id, Default::default())
                        .await
                        .map_err(batch_error)?
                ),
                _ => match batches
                    .results(
                        id,
                        tokedex::BatchResultOptions {
                            file: match body["file"].as_str() {
                                Some("errors") => Some(tokedex::BatchFile::Errors),
                                Some("output") => Some(tokedex::BatchFile::Output),
                                _ => None,
                            },
                            ..Default::default()
                        },
                    )
                    .await
                    .map_err(batch_error)?
                {
                    tokedex::BatchResult::File { response } => {
                        json!({
                            "kind": "file",
                            "status": response.status,
                            "contentType": response.headers.get("content-type"),
                            "cacheControl": response.headers.get("cache-control"),
                            "headerNames": response.headers.keys().collect::<Vec<_>>(),
                            "body": String::from_utf8_lossy(&response.collect("tokedex", "batch").await?)
                        })
                    }
                    tokedex::BatchResult::Inline { data } => json!({"kind":"inline","data":data}),
                    tokedex::BatchResult::Downloads { urls } => {
                        json!({"kind":"downloads","urls":urls})
                    }
                },
            }
        }
        "models.discover" => json!(router.models().discover().await?),
        "limits.retrieve" => json!(router.limits().retrieve().await?),
        "models.list" => json!(router.models().list().await?),
        "native.generate_content.create" | "native.generate_content.stream" => {
            let mut body = call["input"].clone();
            let model = body
                .as_object_mut()
                .and_then(|b| b.remove("model"))
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_default();
            let input: tokedex::wire::GeminiRequest =
                serde_json::from_value(body).map_err(|e| RouterError::Configuration {
                    subkind: ConfigurationErrorSubkind::InvalidConfig,
                    message: e.to_string(),
                    source: None,
                })?;
            let client = router.with_options(options);
            if call["operation"] == "native.generate_content.create" {
                json!(client.generate_content().create(&model, input).await?)
            } else {
                let mut stream = client.generate_content().stream(&model, input);
                let mut events = vec![];
                while let Some(event) = stream.next().await {
                    events.push(event?);
                }
                json!(events)
            }
        }
        "native.responses.create" => {
            let request: tokedex::wire::ResponsesRequest =
                serde_json::from_value(call["input"].clone()).map_err(|error| {
                    RouterError::Configuration {
                        subkind: ConfigurationErrorSubkind::InvalidConfig,
                        message: error.to_string(),
                        source: None,
                    }
                })?;
            json!(
                router
                    .with_options(options)
                    .responses()
                    .create(request)
                    .await?
            )
        }
        "native.responses.stream" => {
            let request: tokedex::wire::ResponsesRequest =
                serde_json::from_value(call["input"].clone()).map_err(|error| {
                    RouterError::Configuration {
                        subkind: ConfigurationErrorSubkind::InvalidConfig,
                        message: error.to_string(),
                        source: None,
                    }
                })?;
            let mut stream = router.with_options(options).responses().stream(request);
            let mut events = Vec::new();
            while let Some(event) = stream.next().await {
                events.push(json!(event?));
            }
            json!(events)
        }
        "native.messages.count_tokens" => {
            let request: tokedex::wire::MessagesRequest =
                serde_json::from_value(call["input"].clone()).map_err(|error| {
                    RouterError::Configuration {
                        subkind: ConfigurationErrorSubkind::InvalidConfig,
                        message: error.to_string(),
                        source: None,
                    }
                })?;
            json!(
                router
                    .with_options(options)
                    .messages()
                    .count_tokens(request)
                    .await?
            )
        }
        "native.messages.create" => {
            let request: tokedex::wire::MessagesRequest =
                serde_json::from_value(call["input"].clone()).map_err(|error| {
                    RouterError::Configuration {
                        subkind: ConfigurationErrorSubkind::InvalidConfig,
                        message: error.to_string(),
                        source: None,
                    }
                })?;
            json!(
                router
                    .with_options(options)
                    .messages()
                    .create(request)
                    .await?
            )
        }
        "native.messages.stream" => {
            let request: tokedex::wire::MessagesRequest =
                serde_json::from_value(call["input"].clone()).map_err(|error| {
                    RouterError::Configuration {
                        subkind: ConfigurationErrorSubkind::InvalidConfig,
                        message: error.to_string(),
                        source: None,
                    }
                })?;
            let mut stream = router.with_options(options).messages().stream(request);
            let mut events = Vec::new();
            while let Some(event) = stream.next().await {
                events.push(json!(event?));
            }
            json!(events)
        }
        "native.chat.completions.create" => {
            let request: tokedex::wire::ChatCompletionsRequest =
                serde_json::from_value(call["input"].clone()).map_err(|error| {
                    RouterError::Configuration {
                        subkind: ConfigurationErrorSubkind::InvalidConfig,
                        message: error.to_string(),
                        source: None,
                    }
                })?;
            json!(
                router
                    .with_options(options)
                    .chat()
                    .completions()
                    .create(request)
                    .await?
            )
        }
        "native.chat.completions.stream" => {
            let request: tokedex::wire::ChatCompletionsRequest =
                serde_json::from_value(call["input"].clone()).map_err(|error| {
                    RouterError::Configuration {
                        subkind: ConfigurationErrorSubkind::InvalidConfig,
                        message: error.to_string(),
                        source: None,
                    }
                })?;
            let mut stream = router
                .with_options(options)
                .chat()
                .completions()
                .stream(request);
            let mut events = Vec::new();
            while let Some(event) = stream.next().await {
                events.push(json!(event?));
            }
            json!(events)
        }
        "native.responses.parse" => {
            let request: tokedex::wire::ResponsesRequest =
                serde_json::from_value(call["input"].clone()).map_err(|error| {
                    RouterError::Configuration {
                        subkind: ConfigurationErrorSubkind::InvalidConfig,
                        message: error.to_string(),
                        source: None,
                    }
                })?;
            let parsed = router
                .with_options(options)
                .responses()
                .parse::<Answer>(request)
                .await
                .map_err(|error| match error {
                    Error::StructuredOutput(_) => RouterError::Configuration {
                        subkind: ConfigurationErrorSubkind::InvalidConfig,
                        message: "structured output did not match the Answer schema".into(),
                        source: None,
                    }
                    .into(),
                    error => error,
                })?;
            json!({"response":parsed.response,"output_parsed":parsed.output_parsed})
        }
        "tools.run" | "tools.stream" => {
            let prompt = call["input"]["prompt"]
                .as_str()
                .unwrap_or("look up fixture");
            let model = call["input"]["model"].as_str().unwrap_or("").to_owned();
            let run = tokedex_core::run::RunOptions {
                tools: vec![lookup_tool(
                    evidence.tools.clone(),
                    call["input"]["toolDelayMs"].as_u64().unwrap_or(0),
                    defaults["manualClock"] == true,
                )],
                max_steps: Some(
                    call["input"]["maxSteps"]
                        .as_u64()
                        .and_then(|n| u32::try_from(n).ok())
                        .unwrap_or(3),
                ),
                stream_options: call["input"]
                    .get("streamOptions")
                    .map(|value| serde_json::from_value(value.clone()))
                    .transpose()
                    .map_err(|error| RouterError::Configuration {
                        subkind: ConfigurationErrorSubkind::InvalidConfig,
                        message: format!("invalid run stream options: {error}"),
                        source: None,
                    })?,
                max_output_tokens: call["input"]["maxOutputTokens"]
                    .as_u64()
                    .and_then(|n| u32::try_from(n).ok()),
                seed: call["input"]["seed"].as_i64(),
                ..Default::default()
            };
            let mut request = tokedex::RunRequest::new(model, prompt).options(run);
            request.client_dialect_id = call
                .pointer("/input/clientDialectId")
                .map(|value| serde_json::from_value(value.clone()))
                .transpose()
                .map_err(|_| RouterError::Configuration {
                    subkind: ConfigurationErrorSubkind::InvalidConfig,
                    message: "invalid helper dialect".into(),
                    source: None,
                })?;
            let output = tokedex_core::run::RunOutputOptions {
                schema_name: Some("response".into()),
                ..Default::default()
            };
            if call["operation"] == "tools.run" {
                if call["input"]["finalSchema"] == true {
                    json!(
                        tokedex::run_tools_with_output::<Answer>(
                            &router.with_options(options),
                            request,
                            output
                        )
                        .await?
                    )
                } else {
                    json!(tokedex::run_tools(&router.with_options(options), request).await?)
                }
            } else {
                let mut events = Vec::new();
                if call["input"]["finalSchema"] == true {
                    let mut stream = tokedex::stream_tools_with_output::<Answer>(
                        &router.with_options(options),
                        request,
                        output,
                    );
                    while let Some(event) = stream.next().await {
                        events.push(json!(event));
                    }
                } else {
                    let mut stream = tokedex::stream_tools(&router.with_options(options), request);
                    while let Some(event) = stream.next().await {
                        events.push(json!(event));
                    }
                }
                json!(events)
            }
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
