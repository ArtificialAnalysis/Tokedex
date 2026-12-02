//! Shared conformance vectors: provider order, follow-up retries and `Retry-After`.
//!
//! Consumer harness for `conformance/vectors/provider-routing/` (see
//! `conformance/VECTORS.md` and `spec/failover.md`). Each case is one test, named
//! `<file>::<case>`, driven through the engine's own parsers and rules and, for
//! the per-dialect follow-up cases, through each dialect's public request decoder.
use libtest_mimic::{Arguments, Failed, Trial};
use serde_json::{Value, json};
use std::time::{Duration, UNIX_EPOCH};
use tokedex_core::errors::ProviderErrorSubkind;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::retry::{parse_retry_after_milliseconds, parse_retry_after_ms_at};
use tokedex_engine::{
    EngineError, FollowUpRetry, GatewayErrorKind, PROVIDER_ORDER_HEADER, PROVIDER_PIN_HEADER,
    RetryAttempt, RetryFailure, RetryOperation, effective_provider_order, follow_up_retry_wait,
    is_follow_up_turn, provider_order, provider_order_from_header, provider_pin,
    provider_pin_from_header,
};
use tokedex_test_suite::vectors::load_json;

fn check(condition: bool, message: impl FnOnce() -> String) -> Result<(), Failed> {
    if condition {
        Ok(())
    } else {
        Err(message().into())
    }
}

fn strings(value: &Value) -> Option<Vec<String>> {
    value.as_array().map(|items| {
        items
            .iter()
            .map(|item| item.as_str().expect("an id").to_owned())
            .collect()
    })
}

/// A refusal is `400 invalid_request` naming the header that carried the value.
fn refused_naming(error: &EngineError, header: &str) -> bool {
    matches!(
        error,
        EngineError::Gateway(error)
            if error.kind == GatewayErrorKind::BadRequest
                && error.code.as_deref() == Some("invalid_request")
                && error.message.starts_with(header)
    )
}

fn header_grammar(file: &Value) -> Vec<Trial> {
    let headers = strings(&file["headers"]).expect("the vector's headers");
    assert_eq!(headers, [PROVIDER_PIN_HEADER, PROVIDER_ORDER_HEADER]);
    let mut trials = Vec::new();
    for case in file["cases"].as_array().expect("cases") {
        let bound = strings(&case["headers"]).unwrap_or_else(|| headers.clone());
        for header in bound {
            let case = case.clone();
            let name = format!(
                "header-grammar::{}::{header}",
                case["name"].as_str().unwrap()
            );
            let list = &case["input"]["list"];
            // The typed option holds only strings, so a list with any other item
            // cannot be written in Rust.
            let ignored = list
                .as_array()
                .is_some_and(|items| items.iter().any(|item| !item.is_string()));
            trials.push(
                Trial::test(name, move || {
                    let order = header == PROVIDER_ORDER_HEADER;
                    let parsed = if let Some(value) = case["input"]["header"].as_str() {
                        if order {
                            provider_order_from_header(value)
                        } else {
                            provider_pin_from_header(value)
                        }
                    } else {
                        let list = strings(&case["input"]["list"]).expect("a list of ids");
                        if order {
                            provider_order(list)
                        } else {
                            provider_pin(list)
                        }
                    };
                    match (&case["expected"]["ids"], parsed) {
                        (Value::Null, Err(error)) => check(refused_naming(&error, &header), || {
                            format!("expected a refusal naming {header}, got {error:?}")
                        }),
                        (Value::Null, Ok(ids)) => {
                            Err(format!("expected a refusal, got {ids:?}").into())
                        }
                        (expected, Ok(ids)) => check(json!(ids) == *expected, || {
                            format!("expected {expected}, got {ids:?}")
                        }),
                        (expected, Err(error)) => {
                            Err(format!("expected {expected}, got {error:?}").into())
                        }
                    }
                })
                .with_ignored_flag(ignored),
            );
        }
    }
    trials
}

fn order(file: &Value) -> Vec<Trial> {
    file["cases"]
        .as_array()
        .expect("cases")
        .iter()
        .map(|case| {
            let case = case.clone();
            Trial::test(
                format!("order::{}", case["name"].as_str().unwrap()),
                move || {
                    let members: Vec<(String, String)> = case["members"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|member| {
                            (
                                member["deploymentId"].as_str().unwrap().to_owned(),
                                member["providerId"].as_str().unwrap().to_owned(),
                            )
                        })
                        .collect();
                    let known = strings(&case["known"]).unwrap();
                    let order = strings(&case["order"]);
                    let pin = strings(&case["pin"]);
                    let tried = effective_provider_order(
                        &members,
                        &known,
                        order.as_deref(),
                        pin.as_deref(),
                        case["continuation"].as_str(),
                    );
                    let expected = &case["expected"];
                    match (expected["refused"].as_str(), tried) {
                        (None, Ok(deployments)) => {
                            check(json!(deployments) == expected["deployments"], || {
                                format!("expected {}, got {deployments:?}", expected["deployments"])
                            })
                        }
                        (Some("unknown-provider"), Err(error)) => {
                            let header = expected["param"].as_str().unwrap();
                            check(refused_naming(&error, header), || {
                                format!("expected a refusal naming {header}, got {error:?}")
                            })
                        }
                        (Some("provider-not-served"), Err(error)) => {
                            check(matches!(error, EngineError::ProviderNotServed(_)), || {
                                format!("expected provider_not_served, got {error:?}")
                            })
                        }
                        (refused, tried) => {
                            Err(format!("expected {refused:?} / {expected}, got {tried:?}").into())
                        }
                    }
                },
            )
        })
        .collect()
}

/// The canonical request as the engine reads it: typed, then serialized.
fn canonical(request: &Value) -> Value {
    let mut request = request.clone();
    request["model"] = json!("fixture/follow-up-model");
    let typed = CanonicalResponseRequest::from_value(request).expect("a canonical request");
    serde_json::to_value(typed).unwrap()
}

fn decoded(dialect: &str, model: &str, body: &Value) -> Value {
    use tokedex_codecs::public_wire as wire;
    let request = match dialect {
        "openai.chat-completions" => wire::decode_chat_request(body),
        "openai.responses" => wire::decode_responses_request(body),
        "anthropic.messages" => wire::decode_messages_request(body),
        "google.generate-content" => {
            wire::decode_gemini_request(body, model, false, "google.generate-content.request.v2")
        }
        other => panic!("unknown client dialect in the vectors: {other}"),
    }
    .unwrap_or_else(|error| panic!("{dialect} decodes the request: {error}"));
    serde_json::to_value(request).unwrap()
}

fn follow_up_turn(file: &Value) -> Vec<Trial> {
    let mut trials = Vec::new();
    for case in file["canonical"].as_array().expect("canonical cases") {
        let case = case.clone();
        trials.push(Trial::test(
            format!(
                "follow-up-turn::canonical::{}",
                case["name"].as_str().unwrap()
            ),
            move || {
                let follow_up =
                    is_follow_up_turn(&canonical(&case["request"])) || case["continuation"] == true;
                check(json!(follow_up) == case["expected"], || {
                    format!("expected {}, got {follow_up}", case["expected"])
                })
            },
        ));
    }
    for dialect in file["dialects"].as_array().expect("dialect cases") {
        let id = dialect["clientDialectId"].as_str().unwrap().to_owned();
        for case in dialect["cases"].as_array().unwrap() {
            let (id, case) = (id.clone(), case.clone());
            trials.push(Trial::test(
                format!("follow-up-turn::{id}::{}", case["name"].as_str().unwrap()),
                move || {
                    let request = decoded(&id, case["model"].as_str().unwrap(), &case["body"]);
                    let follow_up = is_follow_up_turn(&request);
                    check(json!(follow_up) == case["expected"], || {
                        format!("expected {}, got {follow_up}", case["expected"])
                    })
                },
            ));
        }
    }
    trials
}

fn follow_up_retry(file: &Value) -> Vec<Trial> {
    assert_eq!(
        file["maxNativeCallsPerRequest"],
        json!(tokedex_engine::MAX_NATIVE_CALLS_PER_REQUEST)
    );
    file["cases"]
        .as_array()
        .expect("cases")
        .iter()
        .map(|case| {
            let case = case.clone();
            Trial::test(
                format!("follow-up-retry::{}", case["name"].as_str().unwrap()),
                move || {
                    let operation = match case["operation"].as_str().unwrap() {
                        "create" => RetryOperation::Create,
                        "stream" => RetryOperation::Stream,
                        "count-tokens" => RetryOperation::CountTokens,
                        "batch-create" => RetryOperation::BatchCreate,
                        other => panic!("unknown operation {other}"),
                    };
                    let attempt = RetryAttempt {
                        operation,
                        follow_up: case["followUp"] == true,
                        tries_on_deployment: case["triesOnDeployment"].as_u64().unwrap() as u32,
                        native_calls: case["nativeCalls"].as_u64().unwrap() as u32,
                        committed: case["committed"] == true,
                        remaining_ms: case["remainingMs"].as_u64(),
                    };
                    let policy: Option<FollowUpRetry> =
                        serde_json::from_value(case["policy"].clone()).unwrap();
                    let failure = &case["failure"];
                    let failure = RetryFailure {
                        class: failure["class"].as_str().map(str::to_owned),
                        status_code: failure["statusCode"].as_u64().map(|code| code as u16),
                        subkind: failure.get("subkind").map(|subkind| {
                            serde_json::from_value::<ProviderErrorSubkind>(subkind.clone()).unwrap()
                        }),
                        credential_fault: failure["credentialFault"] == true,
                        signed_state_rejected: failure["signedStateRejected"] == true,
                        retry_after_ms: failure["retryAfterMs"].as_u64(),
                    };
                    let decided = match follow_up_retry_wait(&attempt, policy.as_ref(), &failure) {
                        Some(wait) => json!({"action": "retry", "waitMs": wait}),
                        None => json!({"action": "move-on"}),
                    };
                    check(decided == case["expected"], || {
                        format!("expected {}, got {decided}", case["expected"])
                    })
                },
            )
        })
        .collect()
}

/// Each `Retry-After` value read at the file's `now`, and each Anthropic
/// `retry-after-ms` value, through the parsers every provider adapter uses:
/// the milliseconds it asks for, or none.
fn retry_after(file: &Value) -> Vec<Trial> {
    let now = UNIX_EPOCH + Duration::from_millis(file["now"].as_u64().expect("now"));
    let headers = file["cases"].as_array().expect("cases").iter().map(|case| {
        let case = case.clone();
        Trial::test(format!("retry-after::{}", case["value"]), move || {
            let parsed = parse_retry_after_ms_at(case["value"].as_str(), now);
            check(parsed == case["expectedMs"].as_u64(), || {
                format!("expected {}, got {parsed:?}", case["expectedMs"])
            })
        })
    });
    let milliseconds = file["retryAfterMs"]["cases"]
        .as_array()
        .expect("retryAfterMs cases")
        .iter()
        .map(|case| {
            let case = case.clone();
            Trial::test(format!("retry-after-ms::{}", case["value"]), move || {
                let parsed = parse_retry_after_milliseconds(case["value"].as_str());
                check(parsed == case["expectedMs"].as_u64(), || {
                    format!("expected {}, got {parsed:?}", case["expectedMs"])
                })
            })
        });
    headers.chain(milliseconds).collect()
}

/// Builds one vector file's trials.
type Suite = fn(&Value) -> Vec<Trial>;

/// One test per vector case, plus a floor per file that keeps a renamed or
/// emptied vector file from passing as an empty suite.
fn main() {
    let arguments = Arguments::from_args();
    let files: [(&str, Suite, usize); 5] = [
        ("header-grammar", header_grammar, 40),
        ("order", order, 10),
        ("follow-up-turn", follow_up_turn, 30),
        ("follow-up-retry", follow_up_retry, 30),
        ("retry-after", retry_after, 30),
    ];
    let mut trials = Vec::new();
    for (name, build, floor) in files {
        let file: Value = load_json(&format!("provider-routing/{name}.json"));
        let cases = build(&file);
        let count = cases.len();
        trials.push(Trial::test(format!("{name}::case_count"), move || {
            check(count >= floor, || {
                format!("expected at least {floor} {name} cases, found {count}")
            })
        }));
        trials.extend(cases);
    }
    libtest_mimic::run(&arguments, trials).exit();
}
