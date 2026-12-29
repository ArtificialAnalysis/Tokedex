//! Each trial replays whole batches through a fresh SDK. Each case has its own
//! readiness, recorded upstreams, clock tick and observation buffers.
use super::*;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::sync::atomic::{AtomicU64, Ordering};

async fn execute(router: &Router, replay: &UpstreamReplay, row: &Value) -> Value {
    *replay.exchanges.lock().expect("responses") =
        row["upstream"].as_array().expect("upstream").clone().into();
    replay.requests.lock().expect("requests").clear();
    let mut previous = BTreeMap::new();
    let mut handle = None;
    let mut turns = Vec::new();
    for step in row["steps"].as_array().expect("steps") {
        let mut options = call_options(step).expect("options");
        let decisions = Arc::new(Mutex::new(Vec::new()));
        let admitted = decisions.clone();
        options.on_fidelity_decision = Some(Arc::new(move |decision| {
            admitted.lock().expect("decisions").push(json!(decision));
        }));
        let projections = Arc::new(Mutex::new(Vec::new()));
        let reports = projections.clone();
        options.on_response_projection_report = Some(Arc::new(move |report| {
            reports.lock().expect("projections").push(json!(report));
        }));
        let served = Arc::new(Mutex::new(Vec::new()));
        let observed = served.clone();
        options.on_served = Some(Arc::new(move |receipt| {
            observed
                .lock()
                .expect("served")
                .push(receipt.deployment.clone());
        }));
        let mut turn = match observe_step(router, step, &mut previous, options).await {
            Ok(result) => {
                if row["handle"].is_string() && turns.is_empty() {
                    handle = previous.get("nativeCallId").cloned();
                }
                json!({"ok":true,"result":result})
            }
            Err(StepFailure::Stream { reported, .. }) => json!({"ok":false,"error":reported}),
            Err(StepFailure::Sdk(error)) => {
                json!({"ok":false,"error":error_record(&error)})
            }
        };
        turn["projections"] = json!(*projections.lock().expect("projections"));
        turn["decisions"] = json!(*decisions.lock().expect("decisions"));
        turn["served"] = json!(*served.lock().expect("served"));
        turn["count"] = json!(replay.requests.lock().expect("requests").len());
        let stop = turn["ok"] != true;
        turns.push(turn);
        if stop {
            break;
        }
    }
    json!({"id":row["id"],"turns":turns,"requests":*replay.requests.lock().expect("requests"),"handle":handle})
}

async fn batch(paths: &[PathBuf]) -> Result<(), Failed> {
    let path = &paths[0];
    let settings = read_json(&path.with_file_name("settings.json"));
    let credentials: BTreeMap<String, String> =
        serde_json::from_value(settings["credentials"].clone())?;
    let clock = Arc::new(AtomicU64::new(1767312000000));
    let now = clock.clone();
    let replay = Arc::new(UpstreamReplay {
        issuers: serde_json::from_value(settings["issuers"].clone())?,
        ..Default::default()
    });
    let router = Router::builder()
        .credentials(Arc::new(move |name| credentials.get(name).cloned()))
        .clock(Arc::new(move || now.load(Ordering::Relaxed)))
        .transport(replay.clone())
        .document_transport(replay.clone())
        .build()?;
    for path in paths {
        let mut seen = BTreeSet::new();
        let input = BufReader::new(std::fs::File::open(path)?);
        let output_path = path.with_extension("rust.jsonl");
        let mut output = BufWriter::new(std::fs::File::create_new(output_path)?);
        for line in input.lines() {
            let row: Value = serde_json::from_str(&line?)?;
            assert!(seen.insert(row["id"].as_str().expect("case ID").to_owned()));
            clock.fetch_add(3_600_000, Ordering::Relaxed);
            let ready = serde_json::from_value(row["ready"].clone())?;
            let result = tokedex_engine::PARITY_READY
                .scope(ready, execute(&router, &replay, &row))
                .await;
            serde_json::to_writer(&mut output, &result)?;
            writeln!(output)?;
        }
        assert!(!seen.is_empty());
        output.flush()?;
    }
    Ok(())
}

pub(super) fn trials() -> Vec<Trial> {
    let dir = std::env::var_os("TOKEDEX_PARITY_MATRIX").expect("catalogue reference directory");
    let mut files = std::fs::read_dir(dir)
        .expect("read reference")
        .filter_map(|entry| {
            let entry = entry.expect("file");
            let path = entry.path();
            if path.extension()? != "jsonl" {
                return None;
            }
            let index = path.file_stem()?.to_str()?.parse::<usize>().ok()?;
            let bytes = entry.metadata().expect("reference batch size").len();
            Some((std::cmp::Reverse(bytes), index, path))
        })
        .collect::<Vec<_>>();
    assert!(!files.is_empty(), "missing gateway catalogue reference");
    // Large router cohorts involve more work than a typical direct batch.
    // Assign the largest files first, breaking ties by numeric batch ID.
    // Keep each fallback sequence intact and the same number of fresh SDKs.
    files.sort_unstable();
    let mut buckets = vec![(0_u64, Vec::new()); files.len().div_ceil(8)];
    for (std::cmp::Reverse(bytes), _, path) in files {
        let (total, paths) = buckets
            .iter_mut()
            .min_by_key(|(total, paths)| (*total, paths.len()))
            .expect("at least one trial");
        *total += bytes;
        paths.push(path);
    }
    buckets
        .into_iter()
        .map(|(_, paths)| {
            let name = format!(
                "catalogue-matrix/{}",
                paths[0].file_stem().expect("batch").to_string_lossy()
            );
            Trial::test(name, move || runtime().block_on(batch(&paths)))
        })
        .collect()
}
