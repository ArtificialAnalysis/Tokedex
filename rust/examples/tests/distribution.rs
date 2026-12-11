//! The packaged SDK crate family builds and runs in an isolated consumer.
//!
//! `cargo package` writes the public crate family to `target/package`. This
//! test extracts those archives, checks that the catalogue crate ships the
//! shared SDK authority byte for byte, and builds a fresh external crate whose
//! only Tokedex sources are the extracted packages. It then runs two programs
//! in that crate: the `sdk_consumer` example the `tokedex` archive ships, and
//! `distribution/public_surface.rs`, which drives the public factories,
//! telemetry and gateway batches. When the shared catalogue binds the built-in
//! routers, `sdk_consumer` also replays each router's dispatch offline:
//! rate-limited attempts fall through to the router's own members until its
//! attempt cap, and an explicit authority
//! refuses the router before any request.
//!
//! It needs the archives first, so it is ignored by default. From `rust/`:
//!
//! ```sh
//! python3 scripts/stage_catalogue.py
//! cargo package --workspace --exclude tokedex-examples --all-features --no-verify --allow-dirty
//! cargo nextest run -p tokedex-examples --test distribution --run-ignored only
//! ```
//!
//! `--allow-dirty` is needed in a git checkout, because git ignores the staged
//! catalogue copies the archive must carry.
//!
//! The consumer builds with the toolchain running the test, so setting
//! `RUSTUP_TOOLCHAIN` checks it on another one (CI runs it on the MSRV too).
//! `TOKEDEX_PACKAGE_DIR` reads the archives from another directory. Setting
//! `TOKEDEX_DISTRIBUTION_OUTPUT_DIR` to an empty directory keeps the archives,
//! the extracted packages, the consumer crate, its built `sdk_consumer` and
//! `batch_consumer` binaries and a `receipt.json` there, for candidate
//! delivery. `TOKEDEX_ROUTER_ORACLE` names a canonical
//! TypeScript offline replay to compare the router dispatch against.

use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::thread;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// The second consumer program. It lives beside this file so rustfmt and
/// review see real source; only the consumer crate compiles it.
const PUBLIC_SURFACE: &str = include_str!("distribution/public_surface.rs");

/// The shared SDK authority the catalogue crate must ship unchanged.
const REQUIRED_ASSETS: [&str; 3] = [
    "runtime.v1.json",
    "provider-facts.v1.json",
    "canonical-ir.v1.json",
];

/// The built-in router definitions, shipped beside the authority when the
/// catalogue binds them (`scripts/stage_catalogue.py` applies the same rule).
const ROUTER_ASSET: &str = "resolved-routers.v1.json";

/// Crates the consumer depends on by name; the rest of the family arrives
/// through them.
const CONSUMER_CRATES: [&str; 5] = [
    "tokedex",
    "tokedex-core",
    "tokedex-openai",
    "tokedex-openai-compatible",
    "tokedex-test-suite",
];

pub(super) fn check_packaged_crate_family(native_timeout_only: bool) {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("examples crate sits in the workspace")
        .to_path_buf();
    let metadata = cargo_metadata(&workspace.join("Cargo.toml"));
    let target = PathBuf::from(metadata["target_directory"].as_str().expect("target"));
    let (family, version) = public_family(&metadata);
    let authority = workspace.join("../typescript/catalogue/sdk-runtime");
    let assets = catalogue_assets(&authority);
    let oracle = env::var_os("TOKEDEX_ROUTER_ORACLE").map(PathBuf::from);
    assert!(
        oracle.is_none() || assets.contains(&ROUTER_ASSET),
        "TOKEDEX_ROUTER_ORACLE requires a router sidecar"
    );

    let archives_dir = env::var_os("TOKEDEX_PACKAGE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| target.join("package"));
    let expected: BTreeSet<String> = family
        .iter()
        .map(|name| format!("{name}-{version}.crate"))
        .collect();
    let present: BTreeSet<String> = fs::read_dir(&archives_dir)
        .unwrap_or_else(|error| {
            panic!(
                "no packaged crates in {}: {error}; run `cargo package` first",
                archives_dir.display()
            )
        })
        .map(|entry| entry.expect("archive entry").file_name())
        .filter_map(|name| name.into_string().ok())
        .filter(|name| name.ends_with(".crate"))
        .collect();
    assert_eq!(
        present,
        expected,
        "{} must contain exactly the public SDK crate family",
        archives_dir.display()
    );

    let retained = env::var_os("TOKEDEX_DISTRIBUTION_OUTPUT_DIR").map(PathBuf::from);
    let staging = match &retained {
        Some(directory) => {
            fs::create_dir_all(directory).expect("create the output directory");
            assert!(
                fs::read_dir(directory)
                    .expect("read the output directory")
                    .next()
                    .is_none(),
                "TOKEDEX_DISTRIBUTION_OUTPUT_DIR must be empty"
            );
            Staging::kept(directory.canonicalize().expect("output directory"))
        }
        None => Staging::temporary(),
    };

    let extracted = staging.path.join("packages");
    fs::create_dir_all(&extracted).expect("create the extraction directory");
    let mut archives = BTreeMap::new();
    for name in &family {
        let archive = archives_dir.join(format!("{name}-{version}.crate"));
        let bytes = fs::read(&archive).expect("read archive");
        archives.insert(name.clone(), hex(&Sha256::digest(&bytes)));
        if retained.is_some() {
            let kept = staging.path.join("archives");
            fs::create_dir_all(&kept).expect("create the archive copy directory");
            fs::copy(
                &archive,
                kept.join(archive.file_name().expect("archive name")),
            )
            .expect("keep archive");
        }
        run(Command::new("tar")
            .arg("-xzf")
            .arg(&archive)
            .arg("-C")
            .arg(&extracted));
    }

    // The catalogue crate builds from its packaged copy of the authority, so
    // the archive must carry the build script and the exact shared bytes.
    let catalogue = extracted.join(format!("tokedex-catalogue-{version}"));
    assert!(
        catalogue.join("build.rs").is_file(),
        "the catalogue archive must ship build.rs"
    );
    for asset in &assets {
        assert!(
            fs::read(catalogue.join("packaged").join(asset)).expect("packaged asset")
                == fs::read(authority.join(asset)).expect("shared asset"),
            "the catalogue archive's packaged/{asset} differs from the shared SDK authority"
        );
    }

    // crates.io renders the SDK crate's own README, so the archive must name
    // it and carry it unchanged.
    let sdk = extracted.join(format!("tokedex-{version}"));
    let packaged = cargo_metadata(&sdk.join("Cargo.toml"));
    assert_eq!(
        packaged["packages"][0]["readme"], "README.md",
        "the tokedex archive's manifest must name README.md"
    );
    let sdk_source = metadata["packages"]
        .as_array()
        .expect("packages")
        .iter()
        .find(|package| package["name"] == "tokedex")
        .and_then(|package| package["manifest_path"].as_str())
        .map(|manifest| Path::new(manifest).with_file_name("README.md"))
        .expect("the tokedex crate's manifest");
    assert!(
        fs::read(sdk.join("README.md")).expect("packaged README")
            == fs::read(&sdk_source).expect("crate README"),
        "the tokedex archive's README.md differs from {}",
        sdk_source.display()
    );

    let consumer = staging.path.join("consumer");
    fs::create_dir_all(consumer.join("src/bin")).expect("create the consumer crate");
    fs::write(
        consumer.join("Cargo.toml"),
        consumer_manifest(&family, &version, &extracted),
    )
    .expect("write the consumer manifest");
    // Resolve the external dependencies to the workspace's locked versions,
    // so the consumer builds on the same toolchains the workspace does.
    if workspace.join("Cargo.lock").is_file() {
        fs::copy(workspace.join("Cargo.lock"), consumer.join("Cargo.lock"))
            .expect("seed the consumer lockfile");
    }
    fs::copy(
        extracted.join(format!("tokedex-{version}/examples/sdk_consumer.rs")),
        consumer.join("src/main.rs"),
    )
    .expect("copy the packaged sdk_consumer example");
    fs::write(consumer.join("src/bin/public_surface.rs"), PUBLIC_SURFACE)
        .expect("write the public surface consumer");
    if retained.is_some() {
        fs::copy(
            workspace.join("scripts/batch_consumer.rs"),
            consumer.join("src/bin/batch_consumer.rs"),
        )
        .expect("copy the batch consumer");
    }

    let build = target.join("distribution");
    let manifest = consumer.join("Cargo.toml");
    let consumer_run = |binary: &str| {
        let mut command = cargo();
        command
            .args([
                "run",
                "--quiet",
                "--offline",
                "--bin",
                binary,
                "--manifest-path",
            ])
            .arg(&manifest)
            .env("CARGO_TARGET_DIR", &build);
        command
    };

    if native_timeout_only {
        let timeout = json_output(&run(
            consumer_run("public_surface").args(["--", "--native-timeout"])
        ));
        assert_eq!(timeout["classification"]["kind"], "Network", "{timeout}");
        assert_eq!(timeout["classification"]["subkind"], "Timeout", "{timeout}");
        assert_eq!(timeout["acceptedDispatches"], 1, "{timeout}");
        return;
    }

    let fixture = json!({
        "operation": "native.chat.completions.create",
        "credentials": {},
        "customModels": [{"model": "distribution-fixture", "baseUrl": "http://localhost:1"}],
        "input": {"model": "distribution-fixture", "messages": [{"role": "user", "content": "hello"}]},
        "fixtures": [{"status": 200, "json": {
            "id": "fixture-response", "model": "distribution-fixture",
            "choices": [{"message": {"role": "assistant", "content": "packaged"},
                         "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        }}],
    });
    let output = json_output(&run_with_input(
        &mut consumer_run("sdk-distribution-consumer"),
        &format!("{fixture}\n"),
    ));
    assert_eq!(output["ok"], true, "{output}");
    assert_eq!(
        output["requests"].as_array().map(Vec::len),
        Some(1),
        "{output}"
    );
    assert_eq!(
        output["result"]["choices"][0]["message"]["content"], "packaged",
        "{output}"
    );

    let routers = if assets.contains(&ROUTER_ASSET) {
        verify_routers(
            &build.join("debug/sdk-distribution-consumer"),
            &authority,
            oracle.as_deref(),
        )
    } else {
        Vec::new()
    };

    let public = json_output(&run(&mut consumer_run("public_surface")));
    assert_eq!(public["ok"], true, "{public}");
    assert_eq!(public["telemetryEvents"], 2, "{public}");

    let toolchain = String::from_utf8(run(cargo().arg("-V")).stdout)
        .expect("cargo version")
        .trim()
        .to_owned();
    let mut receipt = json!({
        "ok": true,
        "toolchain": toolchain,
        "packagedCrates": family,
        "archives": archives,
        "requestCount": 4,
        "publicSurface": public,
        "resolvedRouters": routers,
    });
    if retained.is_some() {
        let binaries = staging.path.join("bin");
        fs::create_dir_all(&binaries).expect("create the binary directory");
        let mut build_batch = cargo();
        build_batch
            .args([
                "build",
                "--quiet",
                "--offline",
                "--bin",
                "batch_consumer",
                "--manifest-path",
            ])
            .arg(&manifest)
            .env("CARGO_TARGET_DIR", &build);
        run(&mut build_batch);
        for (built, kept, key) in [
            ("sdk-distribution-consumer", "sdk_consumer", "consumer"),
            ("batch_consumer", "batch_consumer", "batchConsumer"),
        ] {
            let binary = binaries.join(kept);
            fs::copy(build.join("debug").join(built), &binary).expect("keep consumer binary");
            receipt[key] = json!({
                "path": binary,
                "sha256": hex(&Sha256::digest(fs::read(&binary).expect("read binary"))),
            });
        }
        fs::write(
            staging.path.join("receipt.json"),
            format!(
                "{}\n",
                serde_json::to_string_pretty(&receipt).expect("receipt")
            ),
        )
        .expect("write receipt");
    }
    println!("{receipt}");
}

/// The catalogue files the archive must carry: the authority, plus the router
/// sidecar when the authority's revision inputs bind it.
fn catalogue_assets(authority: &Path) -> Vec<&'static str> {
    let facts = read_json(&authority.join("provider-facts.v1.json"));
    let inputs = &facts["revisionInputs"];
    let routers = inputs.get("resolvedRoutersDigest").is_some();
    let revision = inputs.get("catalogueRevision").is_some();
    assert!(
        routers == revision && (routers || !authority.join(ROUTER_ASSET).exists()),
        "inconsistent shared SDK catalogue router binding"
    );
    let mut assets = REQUIRED_ASSETS.to_vec();
    if routers {
        assets.push(ROUTER_ASSET);
    }
    assets
}

/// Replays every resolved built-in router through the packaged consumer with
/// recorded upstream responses: 0, 1 and the cap's worth of rate limits before
/// a success. Each attempt must reach one of the router's own members, the cap
/// must bound the attempts, and an explicit authority without the router must
/// refuse it before dispatch. Returns the dispatch it observed.
fn verify_routers(consumer: &Path, authority: &Path, oracle: Option<&Path>) -> Vec<Value> {
    let runtime = read_json(&authority.join("runtime.v1.json"));
    let routers = read_json(&authority.join(ROUTER_ASSET));
    let rows: BTreeMap<&str, &Value> = routers["routers"]
        .as_array()
        .expect("routers")
        .iter()
        .filter(|router| router["state"] == "resolved")
        .map(|router| {
            (
                router["publicModelId"].as_str().expect("publicModelId"),
                &router["row"],
            )
        })
        .collect();
    let definitions = read_json(&authority.join("../production/router-authority.v1.json"));
    let installed: BTreeSet<&str> = definitions["definitions"]
        .as_array()
        .expect("definitions")
        .iter()
        .map(|definition| definition["publicModelId"].as_str().expect("publicModelId"))
        .collect();
    let recorded: BTreeSet<&str> = routers["routers"]
        .as_array()
        .expect("routers")
        .iter()
        .map(|router| router["publicModelId"].as_str().expect("publicModelId"))
        .collect();
    assert!(
        !rows.is_empty() && recorded == installed,
        "{recorded:?} != {installed:?}"
    );
    let compiled = &runtime["compiled"];
    let deployments: BTreeMap<&str, &Value> = compiled["deployments"]
        .as_array()
        .expect("deployments")
        .iter()
        .map(|deployment| (deployment["deploymentId"].as_str().expect("id"), deployment))
        .collect();
    let groups: BTreeMap<&str, &Value> = compiled["deploymentGroups"]
        .as_array()
        .expect("deploymentGroups")
        .iter()
        .map(|group| (group["groupId"].as_str().expect("groupId"), group))
        .collect();
    let credentials: serde_json::Map<String, Value> = deployments
        .values()
        .map(|deployment| &deployment["credentialResolverRef"])
        .filter(|reference| reference["kind"] == "environment")
        .map(|reference| {
            (
                reference["reference"]
                    .as_str()
                    .expect("reference")
                    .to_owned(),
                json!("obvious-fixture-key"),
            )
        })
        .collect();
    let call = |model: &str, fixtures: Vec<Value>, authority: Option<&Value>| -> Value {
        let mut fixture = json!({
            "live": false,
            "batch": {"receiptSecret": "fixture-receipt-secret-not-for-production"},
            "credentials": credentials,
            "operation": "native.chat.completions.create",
            "input": {"model": model, "messages": [{"role": "user", "content": "offline replay"}]},
            "fixtures": fixtures,
        });
        if let Some(authority) = authority {
            fixture["authority"] = authority.clone();
        }
        fixture
    };
    let cap = |row: &Value| {
        row["maxRequestNativeAttempts"]
            .as_u64()
            .expect("attempt cap")
    };

    let failure = json!({"status": 429, "json": {"type": "error", "error": {
        "type": "rate_limit_error", "code": "rate_limit_exceeded", "message": "fixture rate limit"}}});
    let content = "offline replay";
    // Every codec ignores the other envelopes' extra fields.
    let success = json!({"json": {
        "id": "fixture-response", "type": "message", "role": "assistant", "model": "fixture",
        "content": [{"type": "text", "text": content}], "stop_reason": "end_turn",
        "choices": [{"index": 0, "message": {"role": "assistant", "content": content},
                     "finish_reason": "stop"}],
        "candidates": [{"content": {"role": "model", "parts": [{"text": content}]},
                        "finishReason": "STOP"}],
        "object": "response", "status": "completed",
        "output": [{"type": "message", "id": "fixture-output", "role": "assistant",
                    "status": "completed",
                    "content": [{"type": "output_text", "text": content, "annotations": []}]}],
        "usageMetadata": {"promptTokenCount": 2, "candidatesTokenCount": 3, "totalTokenCount": 5},
        "usage": {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5,
                  "input_tokens": 2, "output_tokens": 3},
    }});
    // Each router replays with no, one and `cap` rate-limited attempts, then
    // against an explicit authority. One consumer process runs every replay:
    // starting one loads the bundled catalogue, which takes seconds in an
    // unoptimized build, while a replay takes milliseconds.
    let mut inputs = Vec::new();
    for (model, row) in &rows {
        let cap = cap(row);
        for count in [0, 1, cap] {
            let mut fixtures = vec![failure.clone(); usize::try_from(count).expect("count")];
            fixtures.push(success.clone());
            inputs.push(call(model, fixtures, None));
        }
        inputs.push(call(model, Vec::new(), Some(compiled)));
    }
    let mut outputs = replay(consumer, &inputs).into_iter();
    let mut observed = Vec::new();
    for (model, row) in &rows {
        let cap = cap(row);
        let cell = row["clientDialects"]
            .as_array()
            .expect("clientDialects")
            .iter()
            .find(|cell| cell["clientDialectId"] == "openai.chat-completions")
            .expect("an OpenAI Chat Completions cell");
        let members: BTreeSet<&str> = cell["candidates"]
            .as_array()
            .expect("candidates")
            .iter()
            .flat_map(|candidate| {
                groups[candidate["groupId"].as_str().expect("groupId")]["deploymentIds"]
                    .as_array()
                    .expect("deploymentIds")
            })
            .map(|id| {
                deployments[id.as_str().expect("deployment id")]["upstreamModelId"]
                    .as_str()
                    .expect("upstreamModelId")
            })
            .collect();
        for count in [0, 1, cap] {
            let output = outputs.next().expect("a replay per input");
            let exhausted = count == cap;
            assert_eq!(output["ok"], !exhausted, "{output}");
            if !exhausted {
                assert_eq!(output["result"]["model"], *model, "{output}");
                assert_eq!(
                    output["result"]["choices"][0]["message"]["content"], content,
                    "{output}"
                );
            }
            let attempts: Vec<Value> = output["requests"]
                .as_array()
                .expect("requests")
                .iter()
                .map(|request| {
                    json!({
                        "path": url_path(request["url"].as_str().expect("url")),
                        "upstream": upstream_model(request),
                    })
                })
                .collect();
            // Every router ranks per effort, so a level ranks only the members that meet
            // its threshold at the request's effort and may run out before the cap.
            if exhausted {
                assert!(
                    !attempts.is_empty() && attempts.len() as u64 <= cap,
                    "{output}"
                );
                let upstreams: BTreeSet<&str> = attempts
                    .iter()
                    .filter_map(|attempt| attempt["upstream"].as_str())
                    .collect();
                assert_eq!(upstreams.len(), attempts.len(), "{attempts:?}");
            } else {
                assert_eq!(attempts.len() as u64, (count + 1).min(cap), "{output}");
            }
            assert!(
                attempts.iter().all(|attempt| attempt["upstream"]
                    .as_str()
                    .is_some_and(|upstream| members.contains(upstream))),
                "{model} dispatched outside its members: {attempts:?}"
            );
            if !exhausted {
                observed.push(json!({
                    "model": model,
                    "injectRateLimit": count > 0,
                    "attempts": attempts,
                }));
            }
        }
        let explicit = outputs.next().expect("a replay per input");
        assert_eq!(explicit["ok"], false, "{explicit}");
        assert_eq!(explicit["requests"], json!([]), "{explicit}");
    }
    if let Some(oracle) = oracle {
        let key = |row: &Value| (row["model"].to_string(), row["injectRateLimit"] == true);
        let mut expected: Vec<Value> = read_json(oracle)["requests"]
            .as_array()
            .expect("oracle requests")
            .iter()
            .filter(|row| rows.contains_key(row["model"].as_str().unwrap_or_default()))
            .map(|row| {
                json!({
                    "model": row["model"],
                    "injectRateLimit": row["injectRateLimit"],
                    "attempts": row["attempts"],
                })
            })
            .collect();
        let mut actual = observed.clone();
        expected.sort_by_key(key);
        actual.sort_by_key(key);
        assert_eq!(actual, expected, "router dispatch differs from the oracle");
    }
    observed
}

/// Runs `consumer` once over `inputs`, one JSON line each, and returns its
/// output line for each input, in order.
fn replay(consumer: &Path, inputs: &[Value]) -> Vec<Value> {
    let input: String = inputs.iter().map(|input| format!("{input}\n")).collect();
    let output = run_with_input(&mut Command::new(consumer), &input);
    let outputs: Vec<Value> = String::from_utf8(output.stdout)
        .expect("UTF-8 consumer output")
        .lines()
        .map(|line| {
            serde_json::from_str(line)
                .unwrap_or_else(|error| panic!("expected a JSON line ({error}):\n{line}"))
        })
        .collect();
    assert_eq!(outputs.len(), inputs.len(), "one output line per input");
    outputs
}

/// The upstream model a recorded request names: Gemini puts it in the path
/// (`.../models/<id>:generateContent`), the other native APIs in the body.
fn upstream_model(request: &Value) -> Value {
    let path = url_path(request["url"].as_str().expect("url"));
    match path
        .strip_suffix(":generateContent")
        .and_then(|rest| rest.rsplit_once("/models/"))
    {
        Some((_, model)) => json!(model),
        None => request["body"]["model"].clone(),
    }
}

/// The path of an absolute URL, without its query or fragment.
fn url_path(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let path = rest.find('/').map_or("", |start| &rest[start..]);
    path.split(['?', '#']).next().unwrap_or_default()
}

fn read_json(path: &Path) -> Value {
    serde_json::from_slice(
        &fs::read(path).unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display())),
    )
    .unwrap_or_else(|error| panic!("cannot parse {}: {error}", path.display()))
}

/// The crates published together: everything `tokedex` and `tokedex-bundle`
/// reach through workspace path dependencies of any kind, which is exactly
/// what `cargo package --workspace --exclude tokedex-examples` writes.
fn public_family(metadata: &Value) -> (BTreeSet<String>, String) {
    let members: BTreeMap<&str, &Value> = metadata["packages"]
        .as_array()
        .expect("packages")
        .iter()
        .map(|package| (package["name"].as_str().expect("name"), package))
        .collect();
    let mut family = BTreeSet::new();
    let mut pending = vec!["tokedex", "tokedex-bundle"];
    while let Some(name) = pending.pop() {
        if !family.insert(name.to_owned()) {
            continue;
        }
        let package = members
            .get(name)
            .unwrap_or_else(|| panic!("{name} is not a workspace member"));
        for dependency in package["dependencies"].as_array().expect("dependencies") {
            let dependency_name = dependency["name"].as_str().expect("dependency name");
            if dependency["path"].is_string() && members.contains_key(dependency_name) {
                pending.push(dependency_name);
            }
        }
    }
    let version = members["tokedex"]["version"]
        .as_str()
        .expect("version")
        .to_owned();
    (family, version)
}

/// A real external crate: it requires each Tokedex crate at the exact packaged
/// version, and its patches point only at the extracted archives.
fn consumer_manifest(family: &BTreeSet<String>, version: &str, extracted: &Path) -> String {
    let mut manifest = String::from(
        "[package]\nname = \"sdk-distribution-consumer\"\nversion = \"0.0.0\"\nedition = \"2024\"\n\n[dependencies]\n",
    );
    for name in CONSUMER_CRATES {
        manifest.push_str(&format!("{name} = \"={version}\"\n"));
    }
    manifest.push_str(&format!(
        "tokedex-bundle = {{ version = \"={version}\", features = [\"full\"] }}\n"
    ));
    manifest.push_str(concat!(
        "async-trait = \"0.1.92\"\n",
        "serde = { version = \"1\", features = [\"derive\"] }\n",
        "schemars = \"0.8\"\n",
        "futures-util = \"0.3\"\n",
        "futures = \"0.3\"\n",
        "serde_json = \"1\"\n",
        "tokio = { version = \"1\", features = [\"macros\", \"rt-multi-thread\", \"test-util\"] }\n",
        "\n[workspace]\n\n[patch.crates-io]\n",
    ));
    for name in family {
        let path = extracted.join(format!("{name}-{version}"));
        manifest.push_str(&format!(
            "{name} = {{ path = {} }}\n",
            Value::String(path.display().to_string())
        ));
    }
    manifest
}

fn cargo_metadata(manifest: &Path) -> Value {
    json_output(&run(cargo()
        .args([
            "metadata",
            "--format-version",
            "1",
            "--no-deps",
            "--offline",
            "--manifest-path",
        ])
        .arg(manifest)))
}

/// The Cargo running this test, so the consumer builds on the same toolchain.
fn cargo() -> Command {
    Command::new(env::var_os("CARGO").unwrap_or_else(|| OsString::from("cargo")))
}

fn run(command: &mut Command) -> Output {
    let output = command
        .stdin(Stdio::null())
        .output()
        .unwrap_or_else(|error| panic!("{command:?} could not start: {error}"));
    check(command, output)
}

fn run_with_input(command: &mut Command, input: &str) -> Output {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap_or_else(|error| panic!("{command:?} could not start: {error}"));
    let mut stdin = child.stdin.take().expect("stdin");
    // Write from another thread: the consumer answers each line as it reads
    // it, so a long input would otherwise fill both pipes and stall.
    let (written, output) = thread::scope(|scope| {
        let writer = scope.spawn(move || stdin.write_all(input.as_bytes()));
        let output = child.wait_with_output().expect("consumer exits");
        (writer.join().expect("input writer"), output)
    });
    let output = check(command, output);
    written.expect("write consumer input");
    output
}

fn check(command: &Command, output: Output) -> Output {
    assert!(
        output.status.success(),
        "{command:?} failed with {}\nstdout:\n{}\nstderr:\n{}",
        output.status,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

fn json_output(output: &Output) -> Value {
    serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
        panic!(
            "expected JSON on stdout ({error}):\n{}",
            String::from_utf8_lossy(&output.stdout)
        )
    })
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Where the archives are extracted and the consumer is written: a fresh
/// temporary directory removed afterwards, or the caller's kept directory.
struct Staging {
    path: PathBuf,
    remove: bool,
}

impl Staging {
    fn temporary() -> Self {
        let path =
            env::temp_dir().join(format!("tokedex-rust-distribution-{}", std::process::id()));
        if path.exists() {
            fs::remove_dir_all(&path).expect("clear a stale staging directory");
        }
        fs::create_dir_all(&path).expect("create the staging directory");
        Self { path, remove: true }
    }

    fn kept(path: PathBuf) -> Self {
        Self {
            path,
            remove: false,
        }
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        if self.remove {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}
