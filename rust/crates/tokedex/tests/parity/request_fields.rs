//! Every field of every client API through the Rust SDK: each request in
//! `conformance/parity/request-fields.v1.json` sends the provider what the
//! gateway sent, tells the caller the same, or is refused where the gateway
//! refused it.
use super::*;

/// Adds what a report tells the caller to `told`, once each and in order.
fn record<T: serde::Serialize>(told: &Arc<Mutex<Vec<Value>>>) -> impl Fn(T) + use<T> {
    let told = told.clone();
    move |report| {
        let report = json!(report);
        for loss in ["degradations", "issues"]
            .into_iter()
            .filter_map(|list| report[list].as_array())
            .flatten()
        {
            let named = json!(format!(
                "{} {}",
                loss["path"].as_str().unwrap_or_default(),
                loss["code"].as_str().unwrap_or_default()
            ));
            let mut told = told.lock().expect("told");
            if !told.contains(&named) {
                told.push(named);
                told.sort_by_key(|entry| entry.as_str().map(str::to_owned));
            }
        }
    }
}

async fn cell(file: &Value, cell: &Value) -> Result<(), String> {
    let credentials: BTreeMap<String, String> =
        serde_json::from_value(file["credentials"].clone()).expect("credentials");
    let replay = Arc::new(UpstreamReplay::default());
    let packed = read_json(&corpus().join("authorities.v1.json"));
    let name = file["authority"].as_str().expect("authority");
    let mut options = RouterOptions {
        authority: Some(expand_shared(
            &packed["authorities"][name],
            &packed["shared"],
        )),
        credentials: Some(Arc::new(move |name| credentials.get(name).cloned())),
        now: Some(Arc::new(|| 1_767_312_000_000)),
        transport: Some(replay.clone()),
        document_transport: Some(replay.clone()),
        ..Default::default()
    };
    options.continuation.owner_key = file["ownerKey"].as_str().map(str::to_owned);
    let router = Router::new(options).map_err(|error| format!("{error:?}"))?;
    let operation = cell["operation"].as_str().expect("operation");
    let mut different = Vec::new();
    for row in cell["rows"].as_array().expect("rows") {
        let policies = match row["fidelity"].as_str() {
            Some(policy) => vec![policy],
            None => vec!["strict", "best_effort"],
        };
        for policy in policies {
            *replay.exchanges.lock().expect("exchanges") = [json!({"json": cell["answer"]})].into();
            replay.requests.lock().expect("requests").clear();
            let mut body = cell["base"].clone();
            body["model"] = cell["model"].clone();
            for (key, value) in row["fields"].as_object().expect("fields") {
                body[key] = value.clone();
            }
            let told = Arc::new(Mutex::new(Vec::new()));
            let mut call = call_options(&json!({ "fidelity": policy })).expect("options");
            // The gateway sends one report; the SDK gives the route's changes and
            // the reply's to a callback each.
            call.on_fidelity_decision = Some(Arc::new(record(&told)));
            call.on_response_projection_report = Some(Arc::new(record(&told)));
            let result = method(operation)(router.clone(), body, call).await;
            let sent = replay.requests.lock().expect("requests").clone();
            let told = told.lock().expect("told").clone();
            let mut observed = json!({});
            match result {
                Ok(_) => {
                    observed["sent"] = sent[0]["body"].clone();
                    if !told.is_empty() {
                        observed["told"] = Value::Array(told);
                    }
                }
                Err(_) if sent.is_empty() => observed["refused"] = json!(true),
                Err(error) => observed["failed"] = json!(format!("{error:?}")),
            }
            let mut expected = row.clone();
            let members = expected.as_object_mut().expect("row");
            members.remove("fields");
            members.remove("fidelity");
            let recorded = members.remove("differs").is_some_and(|languages| {
                languages
                    .as_array()
                    .is_some_and(|names| names.contains(&json!("rust")))
            });
            // A recorded gap must still differ: one that is fixed loses its row.
            if (numbers_by_value(&observed) != numbers_by_value(&expected)) != recorded {
                different.push(format!(
                    "{policy} {}\n  sdk:     {observed}\n  gateway: {expected}",
                    row["fields"]
                ));
            }
        }
    }
    if different.is_empty() {
        Ok(())
    } else {
        Err(different.join("\n"))
    }
}

pub(super) fn trials() -> Vec<Trial> {
    let file = Arc::new(read_json(&corpus().join("request-fields.v1.json")));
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
            Trial::test(format!("request-fields {name}"), move || {
                runtime()
                    .block_on(cell(&file, &file["cells"][&name]))
                    .map_err(Failed::from)
            })
        })
        .collect()
}
