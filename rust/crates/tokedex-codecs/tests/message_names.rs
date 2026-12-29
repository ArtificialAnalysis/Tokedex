//! A message's name on the way to a target that takes none: best effort leaves it out and
//! reports that, and strict refuses the target. The TypeScript reference is
//! `codecs/src/shared/message-name.test.ts`; `chat_message_names.rs` covers the hosts that take
//! one.
use serde_json::{Value, json};
use tokedex_catalogue::Catalogue;
use tokedex_codecs::canonical::{
    AnalysisContract, MessagesThinkingOrigin, NativePolicy, analyze_native_request_with_policy,
    chat_wire_host, encode_gateway_request, encode_request,
};
use tokedex_codecs::{bedrock_converse, cohere};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{CanonicalResponseRequest, Fidelity, FidelityPolicy, FidelityReport};

const CHAT: &str = "openai.chat-completions";
const EVERY: &[usize] = &[0, 1, 2, 3];
const NAMES: [&str; 4] = [
    "fixture-lead",
    "fixture-ana",
    "fixture-helper",
    "fixture-bo",
];

struct Target {
    label: &'static str,
    provider: String,
    dialect: &'static str,
    /// The provider segment of the report code.
    family: &'static str,
    leading_only: bool,
    /// Which of the messages lose their name.
    omits: &'static [usize],
}

fn targets() -> Vec<Target> {
    let closed = Catalogue::bundled().unwrap().facts()["openAiCompatibleHosts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|host| host["requestFields"].is_array())
        .expect("a host with a closed request schema")["providerId"]
        .as_str()
        .unwrap()
        .to_owned();
    let target = |label, provider: &str, dialect, family| Target {
        label,
        provider: provider.into(),
        dialect,
        family,
        leading_only: false,
        omits: EVERY,
    };
    vec![
        target("Messages", "anthropic", "anthropic.messages", "anthropic"),
        target("Gemini", "google", "google.generate-content", "google"),
        target(
            "Converse",
            bedrock_converse::PROVIDER,
            bedrock_converse::BEDROCK_CONVERSE,
            "bedrock",
        ),
        target("Cohere", cohere::PROVIDER, cohere::COHERE, "cohere"),
        target("Responses", "openai", "openai.responses", "openai"),
        target("a closed Chat host", &closed, CHAT, "openai"),
        Target {
            leading_only: true,
            omits: &EVERY[..1],
            ..target(
                "a Chat host with one leading instruction",
                "fixture-host",
                CHAT,
                "openai",
            )
        },
    ]
}

impl Target {
    fn policy(&self) -> NativePolicy {
        NativePolicy {
            provider: self.provider.clone(),
            dialect: self.dialect.into(),
            model: "fixture-model".into(),
            catalogue_model: None,
            max_output_tokens: None,
            messages_wire: None,
            caller_cache_placement: false,
            messages_thinking_origin: MessagesThinkingOrigin::Anthropic,
            request_contract_id: None,
            reviewed_chat: false,
            exact_reasoning_aliases: false,
            chat_media: None,
            responses_cache: None,
            chat_wire: if self.leading_only {
                Some(json!({"systemMessages": "leading-only"}))
            } else {
                chat_wire_host(&self.provider).unwrap()
            },
        }
    }

    fn analyze(&self, request: &Value) -> FidelityReport {
        if self.dialect == bedrock_converse::BEDROCK_CONVERSE {
            let policy = if request["fidelity"] == "strict" {
                FidelityPolicy::Strict
            } else {
                FidelityPolicy::BestEffort
            };
            return bedrock_converse::analyze(request, policy, Default::default()).0;
        }
        analyze_native_request_with_policy(
            &self.provider,
            self.dialect,
            &CanonicalResponseRequest::from_value(request.clone()).unwrap(),
            None,
            None,
            Some(AnalysisContract {
                request_id: "",
                origin: MessagesThinkingOrigin::Anthropic,
                reviewed_chat: false,
                preserves_messages: false,
                leading_system_message: self.leading_only,
                original_image_detail: false,
            }),
            None,
        )
        .unwrap()
    }

    fn encode(&self, request: &Value) -> Result<Value, RouterError> {
        if self.dialect == bedrock_converse::BEDROCK_CONVERSE {
            return bedrock_converse::encode(request, Default::default());
        }
        encode_request(request, &self.policy())
    }

    fn code(&self) -> String {
        format!("provider.degradation.{}.message_name_omitted", self.family)
    }
}

fn request(input: Value, fidelity: &str) -> Value {
    json!({"model": "fixture-model", "maxOutputTokens": 64, "fidelity": fidelity, "input": input})
}

fn named(fidelity: &str) -> Value {
    request(
        json!([
            {"type": "message", "role": "system", "name": NAMES[0], "content": "Be brief."},
            {"type": "message", "role": "user", "name": NAMES[1], "content": "Hi"},
            {"type": "message", "role": "assistant", "assistantMessageId": "a1", "name": NAMES[2],
                "content": [{"type": "output_text", "text": "Hello", "annotations": []}]},
            {"type": "message", "role": "user", "name": NAMES[3], "content": "Bye"},
        ]),
        fidelity,
    )
}

fn codes(report: &FidelityReport) -> Vec<String> {
    report
        .degradations
        .iter()
        .map(|loss| loss.code.clone())
        .collect()
}

#[test]
fn best_effort_leaves_the_name_out_and_reports_it() {
    for target in targets() {
        let request = named("best_effort");
        let report = target.analyze(&request);
        assert_ne!(
            report.fidelity,
            Fidelity::Unsupported,
            "{}: {report:?}",
            target.label
        );
        assert_eq!(codes(&report), [target.code()], "{}", target.label);
        assert_eq!(report.degradations[0].path, "$.input");
        let sent = target.encode(&request).unwrap().to_string();
        for (index, name) in NAMES.iter().enumerate() {
            assert_eq!(
                sent.contains(name),
                !target.omits.contains(&index),
                "{} {name}: {sent}",
                target.label
            );
        }
    }
}

#[test]
fn strict_refuses_the_target_and_only_while_a_message_has_a_name() {
    for target in targets() {
        let report = target.analyze(&named("strict"));
        assert_eq!(report.fidelity, Fidelity::Unsupported, "{}", target.label);
        let issue = report
            .issues
            .iter()
            .find(|issue| issue.code.as_deref() == Some(target.code().as_str()))
            .unwrap_or_else(|| panic!("{}: {report:?}", target.label));
        let paths: Vec<String> = target
            .omits
            .iter()
            .map(|index| format!("$.input[{index}].name"))
            .collect();
        assert_eq!(
            issue.related_paths.as_ref(),
            Some(&paths),
            "{}",
            target.label
        );

        let mut unnamed = named("strict");
        for item in unnamed["input"].as_array_mut().unwrap() {
            item.as_object_mut().unwrap().remove("name");
        }
        let report = target.analyze(&unnamed);
        assert_ne!(
            report.fidelity,
            Fidelity::Unsupported,
            "{}: {report:?}",
            target.label
        );
    }
}

#[test]
fn a_strict_refusal_lists_the_message_name_in_its_place() {
    let refusal = json!({"type": "message", "role": "assistant", "assistantMessageId": "a2",
        "content": [{"type": "refusal", "refusal": "No."}]});
    let original = json!({"type": "message", "role": "user", "content": [{"type": "input_image",
        "source": {"type": "url", "url": "https://example.test/a.png"}, "detail": "original"}]});
    let strict_tool = json!([{"type": "function", "name": "lookup", "strict": true,
        "parameters": {"type": "object", "properties": {}}}]);
    let betas = json!({"anthropic": {"betas": ["fixture-2025-01-01"]}});
    let edits = json!([{"type": "compaction", "compactThreshold": 1000}]);
    let none = Value::Null;
    let cases: [(&str, [&Value; 3], &Value, &[&str]); 8] = [
        (
            "Messages",
            [&none; 3],
            &refusal,
            &["refusal", "message name"],
        ),
        (
            "Messages",
            [&none; 3],
            &original,
            &["original image detail", "message name"],
        ),
        (
            "Gemini",
            [&strict_tool, &none, &none],
            &refusal,
            &["refusal", "message name", "strict tool schema"],
        ),
        (
            "Gemini",
            [&strict_tool, &none, &none],
            &original,
            &[
                "message name",
                "strict tool schema",
                "original image detail",
            ],
        ),
        (
            "Converse",
            [&none, &betas, &edits],
            &none,
            &["Anthropic beta header", "message name", "contextManagement"],
        ),
        (
            "Cohere",
            [&none, &betas, &edits],
            &none,
            &["Anthropic beta header", "message name", "contextManagement"],
        ),
        (
            "Responses",
            [&none, &betas, &none],
            &none,
            &["Anthropic beta header", "message name"],
        ),
        (
            "a closed Chat host",
            [&none, &betas, &none],
            &none,
            &["Anthropic beta header", "message name"],
        ),
    ];
    let targets = targets();
    for (label, fields, item, expected) in cases {
        let target = targets.iter().find(|target| target.label == label).unwrap();
        let mut request = named("strict");
        for (field, value) in ["tools", "providerOptions", "contextManagement"]
            .iter()
            .zip(fields)
        {
            if !value.is_null() {
                request[*field] = value.clone();
            }
        }
        if !item.is_null() {
            request["input"].as_array_mut().unwrap().push(item.clone());
        }
        let report = target.analyze(&request);
        let refused: Vec<&str> = report
            .issues
            .iter()
            .filter(|issue| issue.fidelity == Fidelity::Unsupported)
            .map(|issue| issue.feature.as_str())
            .collect();
        assert_eq!(refused, expected, "{label}");
    }
}

#[test]
fn a_named_instruction_item_is_judged_as_an_input_message_is() {
    // OpenAI Responses refuses every instruction item, a named one or not.
    for target in targets()
        .iter()
        .filter(|target| target.dialect != "openai.responses")
    {
        let mut request = request(json!("Hi"), "strict");
        request["instructions"] = json!([
            {"type": "message", "role": "system", "name": NAMES[0], "content": "Be brief."}
        ]);
        let report = target.analyze(&request);
        let issue = report
            .issues
            .iter()
            .find(|issue| issue.code.as_deref() == Some(target.code().as_str()))
            .unwrap_or_else(|| panic!("{}: {report:?}", target.label));
        assert_eq!(
            issue.related_paths,
            Some(vec!["$.instructions[0].name".to_owned()]),
            "{}",
            target.label
        );
    }
}

/// Converse's encoder leaves the policy to its analysis, which always runs first.
#[test]
fn an_encoder_that_judges_the_policy_refuses_a_name_it_would_drop_under_strict() {
    for target in targets() {
        if target.dialect != bedrock_converse::BEDROCK_CONVERSE {
            assert!(target.encode(&named("strict")).is_err(), "{}", target.label);
        }
    }
}

#[test]
fn a_target_that_takes_no_name_is_not_sent_the_empty_message_that_only_held_one() {
    let turn = |named: bool| {
        let mut input = vec![json!({"type": "message", "role": "user", "content": "Look it up."})];
        if named {
            input.push(
                json!({"type": "message", "role": "assistant", "assistantMessageId": "a1",
                "name": NAMES[2], "content": []}),
            );
        }
        input.extend([
            json!({"type": "function_call", "assistantMessageId": "a1", "callId": "call_1", "callIdSource": "provider",
                "name": "lookup", "arguments": "{\"key\":\"a\"}"}),
            json!({"type": "function_call_output", "callId": "call_1", "output": "found"}),
        ]);
        let mut request = request(json!(input), "best_effort");
        request["tools"] = json!([{"type": "function", "name": "lookup",
            "parameters": {"type": "object", "properties": {"key": {"type": "string"}}}}]);
        request
    };
    for target in targets().iter().filter(|target| target.omits == EVERY) {
        let mut expected = codes(&target.analyze(&turn(false)));
        expected.push(target.code());
        expected.sort();
        let mut lost = codes(&target.analyze(&turn(true)));
        lost.sort();
        assert_eq!(lost, expected, "{}", target.label);
        assert_eq!(
            target.encode(&turn(true)).unwrap(),
            target.encode(&turn(false)).unwrap(),
            "{}",
            target.label
        );
    }
}

/// A tool call and its result, which a Chat client may name.
fn answered(name: Option<&str>, fidelity: &str) -> Value {
    let mut result = json!({"type": "function_call_output", "callId": "call_1", "output": "found"});
    if let Some(name) = name {
        result["name"] = json!(name);
    }
    let mut request = request(
        json!([
            {"type": "message", "role": "user", "content": "Look it up."},
            {"type": "function_call", "assistantMessageId": "a1", "callId": "call_1", "callIdSource": "provider",
                "name": "lookup", "arguments": "{\"key\":\"a\"}"},
            result,
        ]),
        fidelity,
    );
    request["tools"] = json!([{"type": "function", "name": "lookup",
        "parameters": {"type": "object", "properties": {"key": {"type": "string"}}}}]);
    request
}

#[test]
fn a_tool_result_named_after_its_call_is_noted_and_loses_nothing() {
    let feature = |target: &Target, name, fidelity, feature: &str| -> Vec<Value> {
        let report = target.analyze(&answered(name, fidelity));
        report
            .issues
            .iter()
            .filter(|issue| issue.feature == feature)
            .map(|issue| json!([issue.code, issue.fidelity, issue.related_paths]))
            .collect()
    };
    for target in targets() {
        let code = format!("provider.{}.tool_result_name_implied", target.family);
        for fidelity in ["best_effort", "strict"] {
            // Gemini refuses the call itself under strict: it carries no signature.
            if target.family == "google" && fidelity == "strict" {
                continue;
            }
            assert_eq!(
                feature(&target, Some("lookup"), fidelity, "tool result name"),
                [json!([code, "native", ["$.input[2].name"]])],
                "{} {fidelity}",
                target.label
            );
            assert!(feature(&target, Some("lookup"), fidelity, "message name").is_empty());
            assert!(feature(&target, None, fidelity, "tool result name").is_empty());
        }
        let best_effort = |name| target.encode(&answered(name, "best_effort")).unwrap();
        assert_eq!(
            best_effort(Some("lookup")),
            best_effort(None),
            "{}",
            target.label
        );

        // Any other name is lost.
        let report = target.analyze(&answered(Some("catalogue"), "best_effort"));
        assert!(codes(&report).contains(&target.code()), "{report:?}");
        assert_eq!(best_effort(Some("catalogue")), best_effort(None));
        assert_eq!(
            target
                .analyze(&answered(Some("catalogue"), "strict"))
                .fidelity,
            Fidelity::Unsupported,
            "{}",
            target.label
        );
    }
}

#[test]
fn a_gateway_is_sent_every_name_and_judges_them_for_its_own_target() {
    let policy = NativePolicy {
        provider: "tokedex".into(),
        dialect: "openai.responses".into(),
        ..targets()[0].policy()
    };
    for fidelity in ["strict", "best_effort"] {
        let body = encode_gateway_request(&named(fidelity), &policy).unwrap();
        let sent: Vec<&str> = body["input"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["name"].as_str())
            .collect();
        assert_eq!(sent, NAMES, "{fidelity}");
    }
}

#[test]
fn losses_are_reported_in_the_profile_s_order() {
    for target in targets() {
        // The analysis finds these two in separate steps.
        let mut request = named("best_effort");
        request["input"][1]["content"] = json!([{"type": "input_text", "text": "Hi",
            "promptCacheBreakpoint": {"type": "prompt_cache_breakpoint"}}]);
        request["metadata"] = json!({"team": "fixture"});
        let lost = codes(&target.analyze(&request));
        let expected: &[&str] = match target.family {
            "anthropic" => continue, // Messages carries both, so its order is not in question.
            "google" => &[
                "message_name_omitted",
                "cache_control_omitted",
                "request_metadata_omitted",
            ],
            _ if target.dialect == "openai.responses" => {
                &["cache_control_omitted", "message_name_omitted"]
            }
            _ => &[
                "cache_control_omitted",
                "message_name_omitted",
                "request_metadata_omitted",
            ],
        };
        let lost: Vec<&str> = lost
            .iter()
            .map(|code| code.rsplit('.').next().unwrap())
            .collect();
        assert_eq!(lost, expected, "{}", target.label);
    }
}
