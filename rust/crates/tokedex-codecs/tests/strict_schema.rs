//! `strict: true` on a tool or an answer's schema, and a request for encrypted reasoning, on a
//! target with no field for either. The TypeScript reference is
//! `codecs/src/shared/strict-schema.test.ts`.
use serde_json::{Value, json};
use tokedex_codecs::canonical::{analyze_native_request, chat_request};
use tokedex_codecs::{bedrock_converse, cohere};
use tokedex_core::ir::{CanonicalResponseRequest, Fidelity, FidelityPolicy, FidelityReport};
use tokedex_core::tools::ToolDef;
use tokedex_core::types::{ChatRequest, Message};

const POLICIES: [FidelityPolicy; 2] = [FidelityPolicy::Strict, FidelityPolicy::BestEffort];

fn request(fields: Value) -> Value {
    let mut request = json!({"model": "fixture-model", "maxOutputTokens": 64, "input": "Hi"});
    for (field, value) in fields.as_object().unwrap() {
        request[field] = value.clone();
    }
    request
}

fn analyze(family: &str, request: &Value, policy: FidelityPolicy) -> FidelityReport {
    let (provider, dialect) = match family {
        "anthropic" => ("anthropic", "anthropic.messages"),
        "google" => ("google", "google.generate-content"),
        "cohere" => (cohere::PROVIDER, cohere::COHERE),
        _ => return bedrock_converse::analyze(request, policy, Default::default()).0,
    };
    let mut request = CanonicalResponseRequest::from_value(request.clone()).unwrap();
    request.fidelity = Some(policy);
    analyze_native_request(provider, dialect, &request).unwrap()
}

/// What a request loses nothing by, but is told about.
fn notes(report: &FidelityReport) -> Vec<(&str, &str)> {
    report
        .issues
        .iter()
        .filter(|issue| issue.fidelity == Fidelity::Native)
        .map(|issue| (issue.code.as_deref().unwrap_or(""), issue.path.as_str()))
        .collect()
}

#[test]
fn a_strict_function_tool_loses_its_promise_on_gemini_and_converse() {
    let tool = |name: &str, strict: Option<bool>| {
        let mut tool = json!({"type": "function", "name": name, "parameters": {"type": "object"}});
        if let Some(strict) = strict {
            tool["strict"] = json!(strict);
        }
        tool
    };
    let asked = request(json!({"tools": [tool("run_0", None), tool("run_1", Some(true))]}));
    for family in ["google", "bedrock"] {
        let served = analyze(family, &asked, FidelityPolicy::BestEffort);
        assert_ne!(served.fidelity, Fidelity::Unsupported, "{family}");
        let code = format!("provider.degradation.{family}.strict_tool_schema_omitted");
        assert_eq!(
            served
                .degradations
                .iter()
                .map(|loss| (loss.code.as_str(), loss.path.as_str()))
                .collect::<Vec<_>>(),
            [(code.as_str(), "$.strictTools")]
        );

        let refused = analyze(family, &asked, FidelityPolicy::Strict);
        assert_eq!(refused.fidelity, Fidelity::Unsupported, "{family}");
        assert_eq!(
            refused.issues[0].related_paths,
            Some(vec!["$.tools[1].strict".to_owned()])
        );
        for strict in [None, Some(false)] {
            let plain = request(json!({"tools": [tool("run", strict)]}));
            assert_ne!(
                analyze(family, &plain, FidelityPolicy::Strict).fidelity,
                Fidelity::Unsupported,
                "{family} {strict:?}"
            );
        }
    }
    let sent = bedrock_converse::encode(&asked, Default::default()).unwrap();
    assert!(!sent.to_string().contains("strict"), "{sent}");
}

#[test]
fn a_tool_only_the_tool_helper_marked_strict_is_noted_and_loses_nothing() {
    let mut marked = ToolDef::passthrough("run", "Run it.", json!({"type": "object"}));
    marked.strict_compatible = Some(true);
    let helper = chat_request(
        &ChatRequest::builder()
            .model("fixture-model")
            .messages(vec![Message::User {
                content: "Hi".into(),
            }])
            .tools(vec![marked])
            .max_output_tokens(64)
            .build(),
    )
    .unwrap();
    let mut beside = helper.clone();
    let own = json!({"type": "function", "name": "own", "parameters": {"type": "object"}, "strict": true});
    beside["tools"].as_array_mut().unwrap().push(own);
    for family in ["google", "bedrock"] {
        for policy in POLICIES {
            let report = analyze(family, &helper, policy);
            assert_ne!(
                report.fidelity,
                Fidelity::Unsupported,
                "{family}: {report:?}"
            );
            assert_eq!(report.degradations, [], "{family}");
            assert_eq!(
                notes(&report),
                [("request.legacy_chat_shape", "$.strictTools")]
            );
        }
        // A tool the caller made strict is a loss, which names that tool alone.
        let refused = analyze(family, &beside, FidelityPolicy::Strict);
        assert_eq!(
            refused.issues[0].related_paths,
            Some(vec!["$.tools[1].strict".to_owned()]),
            "{family}"
        );
    }
}

#[test]
fn a_strict_answer_schema_is_noted_where_sending_a_schema_already_asks_for_it() {
    let asked = |strict: Option<bool>| {
        let mut format = json!({"type": "json_schema", "name": "answer", "schema": {
            "type": "object", "properties": {"ok": {"type": "boolean"}}, "required": ["ok"],
            "additionalProperties": false,
        }});
        if let Some(strict) = strict {
            format["strict"] = json!(strict);
        }
        request(json!({"text": {"format": format}}))
    };
    for family in ["anthropic", "google", "cohere"] {
        for policy in POLICIES {
            let report = analyze(family, &asked(Some(true)), policy);
            assert_ne!(
                report.fidelity,
                Fidelity::Unsupported,
                "{family}: {report:?}"
            );
            assert_eq!(
                notes(&report),
                [(
                    format!("provider.{family}.json_schema_strict_implied").as_str(),
                    "$.text.format.strict"
                )]
            );
            for strict in [None, Some(false)] {
                assert_eq!(
                    notes(&analyze(family, &asked(strict), policy)),
                    [],
                    "{family}"
                );
            }
        }
    }
}

#[test]
fn a_request_for_encrypted_reasoning_is_noted_where_reasoning_is_signed_either_way() {
    let asked = request(json!({"include": ["reasoning.encrypted_content"]}));
    for family in ["anthropic", "bedrock"] {
        for policy in POLICIES {
            let report = analyze(family, &asked, policy);
            assert_ne!(
                report.fidelity,
                Fidelity::Unsupported,
                "{family}: {report:?}"
            );
            assert_eq!(
                notes(&report),
                [(
                    format!("provider.{family}.reasoning_state_in_signatures").as_str(),
                    "$.include"
                )]
            );
            assert_eq!(notes(&analyze(family, &request(json!({})), policy)), []);
        }
    }
    // A note is not a refusal, so the encoder still builds the body.
    assert!(bedrock_converse::encode(&asked, Default::default()).is_ok());
}
