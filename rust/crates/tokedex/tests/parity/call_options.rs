//! Every call option holds on every operation that reaches a provider: a call
//! that has ended, may not use the provider or may lose nothing is never sent.
//! TypeScript and Python run the same table, `conformance/parity/call-options.v1.json`.
use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokedex::{RunEvent, RunRequest, run_tools, stream_tools};

/// A provider that refuses every request, and counts them.
#[derive(Default)]
struct Refusing(AtomicUsize);

#[async_trait]
impl HttpTransport for Refusing {
    async fn send(
        &self,
        _request: HttpRequest,
        _context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(HttpResponse::bytes(
            400,
            compact(&json!({"error": {"message": "refused"}})),
        ))
    }
}

/// A caller that takes no loss.
fn turn_down() -> tokedex_core::provider::FidelityAdmission {
    Arc::new(|_decision| {
        Box::pin(async {
            Err(RouterError::Configuration {
                subkind: tokedex_core::errors::ConfigurationErrorSubkind::InvalidConfig,
                message: "not that".into(),
                source: None,
            })
        })
    })
}

/// One option of a call, or of the Router it is made on.
#[derive(Default)]
struct Case {
    call: RequestOptions,
    router_providers: Option<Vec<String>>,
    lossy: bool,
    slow_key: bool,
}

fn case(option: &str) -> Case {
    let elsewhere = || vec!["cohere".to_owned()];
    match option {
        "none" => Case::default(),
        "lossy" => Case {
            lossy: true,
            ..Default::default()
        },
        "cancelled" => {
            let token = tokedex::CancellationToken::new();
            token.cancel();
            Case {
                call: RequestOptions::default().cancel(token),
                ..Default::default()
            }
        }
        "no time left" => Case {
            call: RequestOptions::default().timeout(Duration::ZERO),
            ..Default::default()
        },
        // A blocked thread holds the timer back, so only the deadline itself can stop the call.
        "time runs out as the key is read" => Case {
            call: RequestOptions::default().timeout(Duration::from_millis(5)),
            slow_key: true,
            ..Default::default()
        },
        "another provider only" => Case {
            call: RequestOptions::default().providers(elsewhere()),
            ..Default::default()
        },
        "the Router's list of another provider" => Case {
            router_providers: Some(elsewhere()),
            ..Default::default()
        },
        "strict" => Case {
            call: RequestOptions {
                fidelity: Some(FidelityPolicy::Strict),
                ..Default::default()
            },
            lossy: true,
            ..Default::default()
        },
        "the caller turns the losses down" => Case {
            call: RequestOptions {
                admit_fidelity: Some(turn_down()),
                ..Default::default()
            },
            lossy: true,
            ..Default::default()
        },
        other => panic!("no option {other}"),
    }
}

const OPTIONS: [&str; 7] = [
    "cancelled",
    "no time left",
    "time runs out as the key is read",
    "another provider only",
    "the Router's list of another provider",
    "strict",
    "the caller turns the losses down",
];

/// Whether the call failed.
async fn fails(name: &str, router: Router, body: Value, options: RequestOptions) -> bool {
    // The driver reads neither a Batch job's options nor a tool run.
    match name {
        "batches.create" => method(name)(
            router.with_options(options),
            body,
            RequestOptions::default(),
        )
        .await
        .is_err(),
        "run_tools" | "stream_tools" => {
            let router = router.with_options(options);
            let mut request = RunRequest::new(
                body["model"].as_str().unwrap_or_default(),
                "Reply ready.".to_owned(),
            );
            request.options.seed = body["seed"].as_i64();
            if name == "run_tools" {
                return run_tools(&router, request).await.is_err();
            }
            // A failed run ends its stream with an event, and returns no error.
            stream_tools(&router, request)
                .any(|event| async move {
                    matches!(
                        event,
                        RunEvent::RunFailed { .. } | RunEvent::RunCancelled { .. }
                    )
                })
                .await
        }
        _ => method(name)(router, body, options).await.is_err(),
    }
}

/// How many requests the call sent, and whether it failed.
async fn sent(table: &Value, name: &str, option: &str) -> (usize, bool) {
    let operation = &table["operations"][name];
    let Case {
        call: options,
        router_providers,
        lossy,
        slow_key,
    } = case(option);
    let credentials: BTreeMap<String, String> =
        serde_json::from_value(table["credentials"].clone()).expect("credentials");
    let provider = Arc::new(Refusing::default());
    let packed = read_json(&corpus().join("authorities.v1.json"));
    let authority = operation["authority"].as_str().expect("authority");
    let mut router = RouterOptions {
        authority: Some(expand_shared(
            &packed["authorities"][authority],
            &packed["shared"],
        )),
        credentials: Some(Arc::new(move |name| {
            if slow_key {
                std::thread::sleep(Duration::from_millis(10));
            }
            credentials.get(name).cloned()
        })),
        transport: Some(provider.clone()),
        document_transport: Some(provider.clone()),
        providers: router_providers,
        ..Default::default()
    };
    router.continuation.owner_key = table["ownerKey"].as_str().map(str::to_owned);
    router.batch_receipt_secret = Some("obvious-fixture-receipt".to_owned());
    let mut body = operation["body"].clone();
    if lossy {
        for (key, value) in operation["lossy"].as_object().expect("lossy") {
            body[key] = value.clone();
        }
    }
    let failed = fails(name, Router::new(router).expect("router"), body, options).await;
    (provider.0.load(Ordering::SeqCst), failed)
}

pub(super) fn trials() -> Vec<Trial> {
    let table = Arc::new(read_json(&corpus().join("call-options.v1.json")));
    let mut trials = Vec::new();
    for (name, operation) in table["operations"].as_object().expect("operations") {
        let lossy = operation.get("lossy").is_some();
        let mut add = |option: &'static str, expected: usize| {
            let (table, name) = (table.clone(), name.clone());
            trials.push(Trial::test(
                format!("call-options {name}: {option}"),
                move || {
                    let (sent, failed) = runtime().block_on(sent(&table, &name, option));
                    if sent == expected && failed {
                        Ok(())
                    } else {
                        Err(
                            format!("{sent} requests sent, expected {expected}; failed: {failed}")
                                .into(),
                        )
                    }
                },
            ));
        };
        add("none", 1);
        if lossy {
            add("lossy", 1);
        }
        for option in OPTIONS {
            if lossy || !case(option).lossy {
                add(option, 0);
            }
        }
    }
    trials
}
