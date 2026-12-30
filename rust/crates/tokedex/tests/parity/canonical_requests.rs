//! Every field of the SDK's own request type, through the engine and each
//! provider client: each request in `conformance/parity/canonical-requests.v1.json`
//! sends the provider what the TypeScript SDK sent, tells the caller the same,
//! or is refused at the same path. A request that has an answer in the file is
//! sent, answered, and sent again with that answer in its history; the second
//! request is the one compared.
use super::*;
use tokedex_core::canonical_execution::{ResponseCallOptions, respond, stream_response};
use tokedex_core::ir::{
    CanonicalResponse, CanonicalResponseRequest, CanonicalStreamEvent, ModelStreamEvent,
    StreamEvent,
};
use tokedex_core::provider::Provider;
use tokedex_core::router::{Route, RouterConfig, TokedexRouter, create_router};
use tokedex_core::types::InputModality;
use tokedex_engine::{CallOptions, CompiledEngine, EngineError, EngineOptions};

const KEY: &str = "fixture-key";

/// Refuses a request the way a provider does unless it was given an answer, and keeps what each one sent.
#[derive(Default)]
struct Upstream {
    answer: Mutex<Option<(&'static str, Vec<u8>)>>,
    sent: Mutex<Vec<Value>>,
}

#[async_trait]
impl HttpTransport for Upstream {
    async fn send(
        &self,
        request: HttpRequest,
        _context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let (status, media, answer) = if request.url.starts_with("https://oauth2.googleapis.com/") {
            (
                200,
                "application/json",
                compact(
                    &json!({"access_token": "fixture", "expires_in": 3600, "token_type": "Bearer"}),
                ),
            )
        } else {
            let carried: Map<String, Value> = request
                .headers
                .iter()
                .map(|(name, value)| (name.to_ascii_lowercase(), json!(value)))
                .filter(|(name, _)| {
                    name != "content-type"
                        && rules().normalize["upstreamRequest"]["headerValues"]
                            .as_array()
                            .expect("header values")
                            .contains(&json!(name))
                })
                .collect();
            let mut sent = json!({ "sent": request.body });
            if !carried.is_empty() {
                sent["headers"] = Value::Object(carried);
            }
            self.sent.lock().expect("sent").push(sent);
            match self.answer.lock().expect("answer").take() {
                Some((media, body)) => (200, media, body),
                None => (
                    400,
                    "application/json",
                    compact(
                        &json!({"error": {"message": "stop", "type": "invalid_request_error"}}),
                    ),
                ),
            }
        };
        let mut response = HttpResponse::bytes(status, answer);
        response.headers.insert("content-type".into(), media.into());
        Ok(response)
    }
}

enum Sdk {
    Engine(Box<CompiledEngine>),
    Client(TokedexRouter),
}

fn credentials(file: &Value) -> BTreeMap<String, String> {
    let mut credentials: BTreeMap<String, String> =
        serde_json::from_value(file["credentials"].clone()).expect("credentials");
    let path = root().join(file["signingKey"].as_str().expect("signing key"));
    let key = STANDARD.encode(std::fs::read(path).expect("signing key"));
    let account = json!({
        "type": "service_account",
        "client_email": "robot@fixture.invalid",
        "private_key_id": "fixture",
        "private_key": format!("-----BEGIN PRIVATE KEY-----\n{key}\n-----END PRIVATE KEY-----"),
    });
    for name in file["serviceAccounts"]
        .as_array()
        .expect("service accounts")
    {
        credentials.insert(name.as_str().expect("name").into(), account.to_string());
    }
    credentials
}

fn provider_client(
    cell: &Value,
    transport: Arc<Upstream>,
) -> Result<Arc<dyn Provider>, RouterError> {
    let client = &cell["client"];
    let modalities = Some(vec![
        InputModality::Image,
        InputModality::File,
        InputModality::Audio,
        InputModality::Video,
    ]);
    let responses = cell["api"] == "openai.responses";
    Ok(match client["factory"].as_str().expect("factory") {
        "cohere" => Arc::new(tokedex_cohere::cohere(tokedex_cohere::CohereOptions {
            api_key: Some(KEY.into()),
            transport: Some(transport),
            input_modalities: modalities,
            ..Default::default()
        })?),
        "openai" => {
            let mut options = tokedex_openai::OpenAiOptions::new(KEY);
            options.api = if responses {
                tokedex_openai::OpenAiApi::Responses
            } else {
                tokedex_openai::OpenAiApi::ChatCompletions
            };
            options.input_modalities = modalities;
            options.transport = Some(transport);
            Arc::new(tokedex_openai::openai(options)?)
        }
        "xai" => Arc::new(tokedex_openai_compatible::xai(
            tokedex_openai_compatible::XaiOptions {
                api: if responses {
                    tokedex_openai_compatible::XaiApi::Responses
                } else {
                    tokedex_openai_compatible::XaiApi::ChatCompletions
                },
                api_key: Some(KEY.into()),
                input_modalities: modalities,
                transport: Some(transport),
                ..Default::default()
            },
        )?),
        "anthropic" => {
            let mut options = tokedex_anthropic::AnthropicOptions::new(KEY);
            options.input_modalities = modalities;
            options.transport = Some(transport);
            Arc::new(tokedex_anthropic::anthropic(options)?)
        }
        "google" => {
            let mut options = tokedex_google::GoogleOptions::new(KEY);
            options.input_modalities = modalities;
            options.transport = Some(transport);
            Arc::new(tokedex_google::google(options)?)
        }
        _ => {
            let mut options = tokedex_openai_compatible::OpenAiCompatibleOptions::new(
                client["baseUrl"].as_str().expect("base URL"),
            );
            options.name = cell["provider"].as_str().map(str::to_owned);
            options.reviewed_host = client["reviewedHost"].as_str().map(str::to_owned);
            options.api_key = Some(KEY.into());
            options.input_modalities = modalities;
            options.transport = Some(transport);
            Arc::new(tokedex_openai_compatible::openai_compatible(options)?)
        }
    })
}

/// The engine every cell without a provider client of its own shares, or that client.
fn sdk(file: &Value, cell: &Value, transport: Arc<Upstream>) -> Result<Sdk, String> {
    if cell.get("client").is_some() {
        let provider = provider_client(cell, transport).map_err(|error| format!("{error:?}"))?;
        return create_router(RouterConfig {
            routes: vec![Route {
                deployment_id: None,
                provider,
                model: cell["model"].as_str().expect("model").into(),
                tags: None,
            }],
            ..Default::default()
        })
        .map(Sdk::Client)
        .map_err(|error| format!("{error:?}"));
    }
    let credentials = credentials(file);
    let packed = read_json(&corpus().join("authorities.v1.json"));
    let name = file["authority"].as_str().expect("authority");
    let mut options = EngineOptions {
        authority: Some(expand_shared(
            &packed["authorities"][name],
            &packed["shared"],
        )),
        credentials: Some(Arc::new(move |name: &str| credentials.get(name).cloned())),
        now: Some(Arc::new(|| 1_767_312_000_000)),
        transport: Some(transport.clone()),
        document_transport: Some(transport),
        ..Default::default()
    };
    options.continuation.owner_key = file["ownerKey"].as_str().map(str::to_owned);
    CompiledEngine::new(options)
        .map(|engine| Sdk::Engine(Box::new(engine)))
        .map_err(|error| format!("{error:?}"))
}

async fn send(
    sdk: &Sdk,
    request: Value,
    policy: Option<FidelityPolicy>,
    streamed: bool,
    told: &Arc<Mutex<BTreeSet<String>>>,
) -> Result<Option<CanonicalResponse>, EngineError> {
    let request = CanonicalResponseRequest::from_value(request)?;
    let ended = |event: CanonicalStreamEvent| match event.event {
        StreamEvent::ResponseCompleted(event) => Some(*event.response),
        _ => None,
    };
    let mut answer = None;
    let told = told.clone();
    let report = move |decision: tokedex_core::ir::FidelityDecision| {
        let decision = json!(decision);
        for loss in ["degradations", "issues"]
            .into_iter()
            .filter_map(|list| decision[list].as_array())
            .flatten()
        {
            told.lock().expect("told").insert(format!(
                "{} {}",
                loss["path"].as_str().unwrap_or_default(),
                loss["code"].as_str().unwrap_or_default()
            ));
        }
    };
    match sdk {
        Sdk::Engine(engine) => {
            let options = CallOptions {
                fidelity: policy,
                on_fidelity_decision: Some(Arc::new(report)),
                ..Default::default()
            };
            if !streamed {
                return engine.respond(request, options, false).await.map(Some);
            }
            let mut events = engine.stream(request, options, false);
            while let Some(event) = events.next().await {
                answer = ended(event?).or(answer);
            }
        }
        Sdk::Client(router) => {
            let report = Arc::new(report);
            let options = ResponseCallOptions {
                fidelity: policy,
                admit_fidelity: Some(Arc::new(move |decision| {
                    report(decision);
                    Box::pin(async { Ok(None) })
                })),
                ..Default::default()
            };
            if !streamed {
                let mut result = respond(router, request, options).await?;
                return Ok(result.responses.pop());
            }
            let mut events = stream_response(router, request, options);
            while let Some(event) = events.next().await {
                if let ModelStreamEvent::Response(event) = event? {
                    answer = ended(event.event).or(answer);
                }
            }
        }
    }
    Ok(answer)
}

/// The provider's answer to a run, as a whole body or a stream.
fn answered(answer: &Value, streamed: bool) -> (&'static str, Vec<u8>) {
    match &answer["stream"] {
        _ if !streamed => ("application/json", compact(&answer["body"])),
        Value::String(events) => ("text/event-stream", events.clone().into()),
        frames => (
            "application/vnd.amazon.eventstream",
            STANDARD
                .decode(frames["base64"].as_str().expect("frames"))
                .expect("frames"),
        ),
    }
}

/// Where a refusal says the request is wrong, by the path every canonical error names.
fn refusal(error: &EngineError) -> Value {
    if let EngineError::Router(router) = error
        && let RouterError::FidelityError(fidelity) = router.as_ref()
    {
        let paths: BTreeSet<&str> = fidelity
            .issues
            .iter()
            .map(|issue| issue.path.as_str())
            .collect();
        return json!({ "refused": paths });
    }
    // A malformed request's error carries its path at the start of its message.
    let message = error.to_string();
    let named = message
        .find("$")
        .map(|at| &message[at..])
        .and_then(|rest| rest.split_once(": "))
        .map(|(path, _)| path)
        .filter(|path| !path.contains(' '));
    json!({ "refused": named.into_iter().collect::<Vec<_>>() })
}

async fn cell(file: &Value, name: &str) -> Result<(), String> {
    let cell = &file["cells"][name];
    let upstream = Arc::new(Upstream::default());
    let sdk = sdk(file, cell, upstream.clone())?;
    let mut different = Vec::new();
    for row in cell["rows"].as_array().expect("rows") {
        let request = row["request"].as_str().expect("request");
        let mut expected = row.clone();
        let members = expected.as_object_mut().expect("row");
        for bookkeeping in ["request", "runs"] {
            members.remove(bookkeeping);
        }
        let instead = members
            .remove("differs")
            .and_then(|sdks| sdks["rust"].as_str().map(str::to_owned));
        for run in row["runs"].as_array().expect("runs") {
            let run = run.as_str().expect("run");
            let policy = |place: &str| {
                run.split(' ')
                    .find_map(|part| part.strip_prefix(place))
                    .map(|policy| {
                        serde_json::from_value::<FidelityPolicy>(json!(policy)).expect("policy")
                    })
            };
            let streamed = run.ends_with("stream");
            let mut body = named_provider(&file["requests"][request], &cell["provider"]);
            body["model"] = cell["model"].clone();
            if let Some(policy) = policy("request=") {
                body["fidelity"] = json!(policy);
            }
            upstream.sent.lock().expect("sent").clear();
            let told = Arc::new(Mutex::new(BTreeSet::new()));
            let mut unanswered = None;
            if let Some(answer) = file["answers"].get(request) {
                *upstream.answer.lock().expect("answer") = Some(answered(answer, streamed));
                let first = send(&sdk, body.clone(), policy("call="), streamed, &told).await;
                let asked = !upstream.sent.lock().expect("sent").is_empty();
                *upstream.answer.lock().expect("answer") = None;
                upstream.sent.lock().expect("sent").clear();
                told.lock().expect("told").clear();
                match first {
                    Ok(Some(response)) => {
                        if let Value::String(text) = &body["input"] {
                            body["input"] =
                                json!([{"type": "message", "role": "user", "content": text}]);
                        }
                        let input = body["input"].as_array_mut().expect("input");
                        input.extend(response.output.iter().map(|item| json!(item)));
                        // A caller answers only the calls it was given.
                        let then = answer["then"].as_array().expect("then").iter();
                        let given: Vec<Value> = then
                            .filter(|item| {
                                item["callId"].is_null()
                                    || input.iter().any(|call| call["callId"] == item["callId"])
                            })
                            .cloned()
                            .collect();
                        input.extend(given);
                    }
                    first => {
                        let what = if asked { "unanswered" } else { "unasked" };
                        unanswered = Some((json!({ what: true }), format!("{first:?}")));
                    }
                }
            }
            let result = match unanswered {
                None => send(&sdk, body.clone(), policy("call="), streamed, &told).await,
                Some(_) => Ok(None),
            };
            let sent = upstream.sent.lock().expect("sent").clone();
            let told = told.lock().expect("told").clone();
            let observed = match (sent.as_slice(), &result) {
                _ if unanswered.is_some() => unanswered.as_ref().expect("no answer").0.clone(),
                ([], Err(error)) => refusal(error),
                ([], Ok(_)) => json!({"answered": true}),
                ([only], _) => {
                    let mut only = only.clone();
                    if !told.is_empty() {
                        only["told"] = json!(told);
                    }
                    only
                }
                (several, _) => json!({ "requests": several }),
            };
            let mut wanted = expected.clone();
            if streamed && let Some(body) = wanted.get_mut("sent") {
                for (key, value) in cell["stream"].as_object().expect("stream") {
                    if body.get(key).is_none() {
                        body[key] = value.clone();
                    }
                }
            }
            let same = if wanted["refused"] == json!([]) {
                // TypeScript's refusal names no path, so there is none to compare.
                observed.get("refused").is_some()
            } else {
                numbers_by_value(&observed) == numbers_by_value(&wanted)
            };
            // A listed difference must still differ, and in the way it is listed.
            let known = match &instead {
                None => same,
                Some(instead) => !same && observed.get(instead).is_some(),
            };
            if !known {
                different.push(
                    json!({
                        "request": request,
                        "run": run,
                        "listed": instead,
                        "sdk": observed,
                        "error": unanswered.map_or_else(|| result.err().map(|error| format!("{error:?}")), |(_, why)| Some(why)),
                        "typescript": wanted,
                    })
                    .to_string(),
                );
            }
        }
    }
    if different.is_empty() {
        Ok(())
    } else {
        Err(different.join("\n"))
    }
}

/// A recorded request with the cell's own provider where it names `$provider`.
fn named_provider(value: &Value, provider: &Value) -> Value {
    match value {
        Value::Array(values) => values
            .iter()
            .map(|value| named_provider(value, provider))
            .collect(),
        Value::Object(members) => members
            .iter()
            .map(|(name, value)| {
                let name = if name == "$provider" {
                    provider.as_str().expect("provider")
                } else {
                    name
                };
                (name.to_owned(), named_provider(value, provider))
            })
            .collect::<Map<_, _>>()
            .into(),
        other => other.clone(),
    }
}

pub(super) fn trials() -> Vec<Trial> {
    let file = Arc::new(read_json(&corpus().join("canonical-requests.v1.json")));
    let names: Vec<String> = file["cells"]
        .as_object()
        .expect("cells")
        .keys()
        .cloned()
        .collect();
    names
        .into_iter()
        .map(|name| {
            let file = file.clone();
            Trial::test(format!("canonical-requests {name}"), move || {
                runtime().block_on(cell(&file, &name)).map_err(Failed::from)
            })
        })
        .collect()
}
