//! Every provider answer through the Rust SDK: each answer in
//! `conformance/parity/provider-answers.v1.json` gives the caller the text, stop
//! reason, token counts and items the gateway gave, and the same reports on what was
//! unusual about it, or an error where the gateway gave one.
use super::*;
use tokedex_core::ir::FidelityDecision;

fn blocks(list: &Value) -> &[Value] {
    list.as_array().map(Vec::as_slice).unwrap_or_default()
}

/// The text and stop reason in one buffered body or stream event of any client API.
fn said(part: &Value) -> (String, String) {
    let kind = part["type"].as_str().unwrap_or_default();
    let whole = part["object"] == "response";
    let (choice, candidate) = (&part["choices"][0], &part["candidates"][0]);
    let mut texts = vec![
        &choice["message"]["content"],
        &choice["delta"]["content"],
        &part["delta"]["text"],
    ];
    if kind == "response.output_text.delta" {
        texts.push(&part["delta"]);
    }
    let mut said: String = texts.into_iter().filter_map(Value::as_str).collect();
    let output = if whole { blocks(&part["output"]) } else { &[] };
    for block in blocks(&part["content"])
        .iter()
        .chain(blocks(&candidate["content"]["parts"]))
        .chain(
            output
                .iter()
                .filter(|item| item["type"] == "message")
                .flat_map(|item| blocks(&item["content"])),
        )
    {
        said.push_str(block["text"].as_str().unwrap_or_default());
    }
    let ended = matches!(kind, "response.completed" | "response.incomplete");
    let status = match (whole, ended) {
        (true, _) => &part["status"],
        (_, true) => &part["response"]["status"],
        _ => &Value::Null,
    };
    let stop = [
        &choice["finish_reason"],
        &candidate["finishReason"],
        &part["stop_reason"],
        &part["delta"]["stop_reason"],
        status,
    ];
    (said, stop.into_iter().filter_map(Value::as_str).collect())
}

/// A failure the client API has an answer for: Responses returns a failed response as it is.
fn failed(part: &Value) -> bool {
    matches!(part["type"].as_str(), Some("error" | "response.failed")) || part["error"].is_object()
}

/// The last usage the caller got, in the same terms for every client API.
fn tokens(parts: &[Value]) -> Value {
    let mut usage = json!({});
    for part in parts {
        let found = [part, &part["response"], &part["message"]]
            .into_iter()
            .flat_map(|place| [&place["usage"], &place["usageMetadata"]])
            .find_map(Value::as_object);
        for (name, value) in found.into_iter().flatten() {
            usage[name] = value.clone();
        }
    }
    if usage == json!({}) {
        return usage;
    }
    let number = |paths: &[&str]| {
        paths
            .iter()
            .find_map(|path| usage.pointer(path)?.as_i64())
            .unwrap_or_default()
    };
    let cached = number(&[
        "/prompt_tokens_details/cached_tokens",
        "/input_tokens_details/cached_tokens",
        "/cache_read_input_tokens",
        "/cachedContentTokenCount",
    ]);
    let written = number(&[
        "/prompt_tokens_details/cache_write_tokens",
        "/input_tokens_details/cache_write_tokens",
        "/cache_creation_input_tokens",
    ]);
    let thought = number(&[
        "/completion_tokens_details/reasoning_tokens",
        "/output_tokens_details/reasoning_tokens",
        "/output_tokens_details/thinking_tokens",
        "/thoughtsTokenCount",
    ]);
    let has = |name: &str| usage[name].is_i64();
    let input = number(&["/prompt_tokens", "/input_tokens", "/promptTokenCount"]);
    let output = number(&[
        "/completion_tokens",
        "/output_tokens",
        "/candidatesTokenCount",
    ]);
    json!({
        "cached": cached,
        "written": written,
        "thought": thought,
        "input": input + if has("cache_read_input_tokens") { cached + written } else { 0 },
        "output": output + if has("candidatesTokenCount") { thought } else { 0 },
    })
}

/// The items in a whole Responses answer, or in the one a stream ends with.
fn items(parts: &[Value]) -> Value {
    let whole = parts.iter().filter_map(|part| {
        if part["object"] == "response" {
            Some(part)
        } else {
            (part["type"] == "response.completed").then(|| &part["response"])
        }
    });
    whole
        .flat_map(|response| blocks(&response["output"]))
        .cloned()
        .collect()
}

/// What the caller was told is unusual about the answer, by code.
fn told(reports: &[FidelityDecision], parts: &[Value]) -> Value {
    let sent = parts
        .iter()
        .map(|part| part["x-tokedex-fidelity-v1"].clone())
        .chain(reports.iter().map(|report| json!(report)));
    let codes: std::collections::BTreeSet<String> = sent
        .flat_map(|report| {
            [blocks(&report["degradations"]), blocks(&report["issues"])]
                .concat()
                .into_iter()
                .filter_map(|entry| {
                    let code = entry["code"].as_str()?.strip_prefix("provider.")?;
                    let code = code.strip_prefix("degradation.").unwrap_or(code);
                    code.strip_prefix("answer.").map(str::to_owned)
                })
                .collect::<Vec<_>>()
        })
        .collect();
    json!(codes)
}

async fn cell(file: &Value, name: &str) -> Result<(), String> {
    let cell = &file["cells"][name];
    let credentials: BTreeMap<String, String> =
        serde_json::from_value(file["credentials"].clone()).expect("credentials");
    let replay = Arc::new(UpstreamReplay::default());
    let packed = read_json(&corpus().join("authorities.v1.json"));
    let authority = file["authority"].as_str().expect("authority");
    let mut options = RouterOptions {
        authority: Some(expand_shared(
            &packed["authorities"][authority],
            &packed["shared"],
        )),
        credentials: Some(Arc::new(move |name| credentials.get(name).cloned())),
        transport: Some(replay.clone()),
        document_transport: Some(replay.clone()),
        ..Default::default()
    };
    options.continuation.owner_key = file["ownerKey"].as_str().map(str::to_owned);
    let router = Router::new(options).map_err(|error| format!("{error:?}"))?;
    let mut different = Vec::new();
    for row in cell["rows"].as_array().expect("rows") {
        let streamed = row["streamed"] == true;
        let media = if streamed {
            "text/event-stream"
        } else {
            "application/json"
        };
        *replay.exchanges.lock().expect("exchanges") =
            [json!({"text": row["answer"], "headers": {"content-type": media}})].into();
        let mut body = cell["base"].clone();
        body["model"] = cell["model"].clone();
        for (key, value) in row["fields"].as_object().expect("fields") {
            body[key] = value.clone();
        }
        let mut operation = cell["operation"].as_str().expect("operation").to_owned();
        if streamed {
            operation = operation.replace(".create", ".stream");
        }
        let reports = Arc::new(Mutex::new(Vec::new()));
        let observed = reports.clone();
        let call = RequestOptions {
            on_response_projection_report: Some(Arc::new(move |report| {
                observed.lock().expect("reports").push(report);
            })),
            ..Default::default()
        };
        let (got, error) = match method(&operation)(router.clone(), body, call).await {
            Ok(result) => {
                let parts = match result {
                    Value::Array(events) => events,
                    whole => vec![whole],
                };
                let (texts, stops): (Vec<_>, Vec<_>) = parts.iter().map(said).unzip();
                let got = if parts.iter().any(failed) {
                    json!({"failed": true})
                } else {
                    let mut got = json!({
                        "text": texts.concat(),
                        "stop": stops.join(" ").trim(),
                        "tokens": tokens(&parts),
                    });
                    if row["got"].get("told").is_some() {
                        let reports = reports.lock().expect("reports");
                        got["told"] = told(&reports, &parts);
                        // A stream carries its report itself, except Gemini's.
                        let due = (!streamed || operation.starts_with("generate_content"))
                            && (got["told"] != json!([])
                                || reports.iter().any(|report| !report.degradations.is_empty()));
                        if reports.len() != usize::from(due) {
                            let kind = &row["kind"];
                            different.push(format!(
                                "{kind}: {name} told the observer {}x",
                                reports.len()
                            ));
                        }
                    }
                    if row["got"].get("items").is_some() {
                        got["items"] = items(&parts);
                    }
                    got
                };
                (got, String::new())
            }
            Err(error) => {
                // A failure the gateway puts on the provider must not read as the caller's here.
                let theirs = matches!(&error, tokedex::Error::Router(error)
                    if matches!(**error, RouterError::Provider { .. }));
                let mut got = json!({"failed": true});
                if !theirs || row["got"].get("callersFault").is_some() {
                    got["callersFault"] = json!(true);
                }
                (got, format!("{error:?}"))
            }
        };
        let names_rust = |list: &Value| {
            list.as_array()
                .is_some_and(|languages| languages.contains(&json!("rust")))
        };
        if names_rust(&row["neverAsks"]) {
            // The request is refused, so no such answer can come. If it is ever sent, serve it.
            let asked = replay.exchanges.lock().expect("exchanges").is_empty();
            if asked || got["failed"] != true {
                let kind = &row["kind"];
                different.push(format!("{kind}: {name} was asked for: {got}"));
            }
            continue;
        }
        let recorded = names_rust(&row["differs"]);
        // A recorded gap must still differ: one that is fixed loses its row.
        if (got != row["got"]) != recorded {
            different.push(format!(
                "{}: {name} {}\n  sdk:     {got} {error}\n  gateway: {}",
                row["kind"].as_str().unwrap_or_default(),
                if streamed { "streamed" } else { "buffered" },
                row["got"]
            ));
        }
    }
    if different.is_empty() {
        Ok(())
    } else {
        Err(different.join("\n"))
    }
}

pub(super) fn trials() -> Vec<Trial> {
    let file = Arc::new(read_json(&corpus().join("provider-answers.v1.json")));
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
            Trial::test(format!("provider-answers {name}"), move || {
                runtime().block_on(cell(&file, &name)).map_err(Failed::from)
            })
        })
        .collect()
}
