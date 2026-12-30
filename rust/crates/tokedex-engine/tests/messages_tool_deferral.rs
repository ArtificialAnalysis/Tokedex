//! What only the Messages API carries reaches Anthropic, and is reported or refused elsewhere.
//! Every other target loads a tool marked defer_loading eagerly and has no block breakpoint:
//! both are dropped and reported at best effort, refused under strict. No other target reads a
//! tool call Gemini signed, so one in Messages history is refused.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_catalogue::{Catalogue, content_digest};
use tokedex_codecs::public_wire::MessagesRequestSnapshot;
use tokedex_core::errors::RouterError;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
use tokedex_engine::{CallOptions, CompiledEngine, EngineError, EngineOptions};

const MESSAGES: &str = "anthropic.messages";

struct Recorded(Mutex<Vec<Value>>);

#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let body = request.body;
        self.0.lock().unwrap().push(body.clone());
        let response = if body.get("messages").is_some() {
            json!({"id":"msg_fixture","type":"message","role":"assistant","model":body["model"],
                "content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn",
                "usage":{"input_tokens":1,"output_tokens":1}})
        } else {
            json!({"id":"resp_fixture","object":"response","model":body["model"],"status":"completed",
                "output":[{"type":"message","id":"msg_fixture","role":"assistant","status":"completed",
                    "content":[{"type":"output_text","text":"ready","annotations":[]}]}],
                "usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}})
        };
        Ok(HttpResponse::bytes(200, response.to_string()))
    }
}

/// Claude Code declares tools it would load on demand with defer_loading.
fn body(model: &str) -> Value {
    json!({"model": model, "max_tokens": 32, "messages": [{"role":"user","content":"Hi"}],
    "tools": [
        {"name":"Read","input_schema":{"type":"object"}},
        {"name":"Placeholder","input_schema":{"type":"object"},"defer_loading":true}
    ]})
}

/// A failed tool call and its result, as a Messages caller replays them.
fn history(model: &str, call: Value, result: Value) -> Value {
    let mut history = json!({"model": model, "max_tokens": 32,
    "tools": [{"name":"lookup","input_schema":{"type":"object"}}],
    "messages": [
        {"role":"user","content":"Look it up."},
        {"role":"assistant","content":[
            {"type":"tool_use","id":"toolu_1","name":"lookup","input":{}}
        ]},
        {"role":"user","content":[
            {"type":"tool_result","tool_use_id":"toolu_1","content":"not found","is_error":true}
        ]}
    ]});
    for (index, fields) in [(1, call), (2, result)] {
        for (field, value) in fields.as_object().unwrap() {
            history["messages"][index]["content"][0][field] = value.clone();
        }
    }
    history
}

async fn send(
    engine: &CompiledEngine,
    model: &str,
    fidelity: Option<&str>,
) -> Result<tokedex_core::ir::FidelityDecision, EngineError> {
    send_body(engine, &body(model), fidelity).await
}

async fn send_body(
    engine: &CompiledEngine,
    body: &Value,
    fidelity: Option<&str>,
) -> Result<tokedex_core::ir::FidelityDecision, EngineError> {
    let snapshot = Arc::new(MessagesRequestSnapshot::decode(body).unwrap());
    let mut request = serde_json::to_value(snapshot.request()).unwrap();
    if let Some(fidelity) = fidelity {
        request["fidelity"] = json!(fidelity);
    }
    let options = CallOptions {
        messages_request: Some(snapshot),
        client_dialect: Some(MESSAGES.into()),
        ..Default::default()
    };
    engine
        .respond_with_fidelity(
            tokedex_core::ir::CanonicalResponseRequest::from_value(request).unwrap(),
            options,
            false,
        )
        .await
        .map(|(_, fidelity)| fidelity)
}

/// An engine serving `fixture-native` from Anthropic and `fixture-crossed` from OpenAI Responses.
fn fixture() -> (CompiledEngine, Arc<Recorded>) {
    let catalogue = Catalogue::bundled().unwrap();
    let mut authority = catalogue.compiled().clone();
    let provider = |authority: &Value, group: &Value| {
        authority["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["deploymentId"] == group["deploymentIds"][0])
            .unwrap()["providerId"]
            .clone()
    };
    let groups = authority["deploymentGroups"].as_array().unwrap();
    let native = groups
        .iter()
        .position(|group| {
            group["enabled"] == true
                && group["clientDialectId"] == MESSAGES
                && group["operations"][0]["providerDialectId"] == MESSAGES
                && provider(&authority, group) == "anthropic"
        })
        .unwrap();
    let crossed = groups
        .iter()
        .position(|group| {
            group["enabled"] == true
                && group["clientDialectId"] == MESSAGES
                && group["operations"][0]["providerDialectId"] == "openai.responses"
                && provider(&authority, group) == "openai"
                && group["operations"][0]["fidelityAdmission"]["degradationDecisions"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|rule| rule["degradationId"] == "drop-anthropic-tool-deferral")
        })
        .unwrap();
    authority["deploymentGroups"][native]["publicModelId"] = json!("fixture-native");
    authority["deploymentGroups"][crossed]["publicModelId"] = json!("fixture-crossed");
    authority.as_object_mut().unwrap().remove("contentDigest");
    authority["contentDigest"] = json!(content_digest(
        "compiled-provider-configuration.v1/content",
        &authority
    ));
    let recorded = Arc::new(Recorded(Mutex::new(vec![])));
    let engine = CompiledEngine::new(EngineOptions {
        authority: Some(authority),
        transport: Some(recorded.clone()),
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "obvious-fixture-key".into())
        })),
        ..Default::default()
    })
    .unwrap();
    (engine, recorded)
}

fn refused_paths(error: &EngineError) -> Vec<&str> {
    let EngineError::Router(router) = error else {
        panic!("expected a fidelity refusal, got {error:?}");
    };
    let RouterError::FidelityError(refusal) = router.as_ref() else {
        panic!("expected a fidelity refusal, got {error:?}");
    };
    refusal
        .issues
        .iter()
        .map(|issue| issue.path.as_str())
        .collect()
}

#[tokio::test]
async fn messages_defer_loading_reaches_anthropic_and_is_dropped_elsewhere_at_best_effort() {
    let (engine, recorded) = fixture();
    send(&engine, "fixture-native", None).await.unwrap();
    {
        let sent = recorded.0.lock().unwrap();
        let flags: Vec<_> = sent[0]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool.get("defer_loading").cloned())
            .collect();
        assert_eq!(flags, vec![None, Some(json!(true))]);
    }

    let decision = send(&engine, "fixture-crossed", Some("best_effort"))
        .await
        .unwrap();
    {
        let sent = recorded.0.lock().unwrap();
        assert_eq!(sent.len(), 2);
        let tools = sent[1]["tools"].to_string();
        assert!(
            tools.contains("\"Placeholder\""),
            "the deferred tool is sent"
        );
        assert!(!sent[1].to_string().contains("defer_loading"));
    }
    assert!(
        decision.degradations.iter().any(|loss| {
            loss.code.ends_with(".tool_deferral_omitted")
                && loss.related_paths.as_deref()
                    == Some(&["$.tools[1].defer_loading".to_owned()][..])
        }),
        "{decision:?}"
    );

    let refused = send(&engine, "fixture-crossed", Some("strict"))
        .await
        .unwrap_err();
    assert_eq!(refused_paths(&refused), ["$.tools[1].defer_loading"]);
    assert_eq!(
        recorded.0.lock().unwrap().len(),
        2,
        "strict refuses before dispatch"
    );
}

#[tokio::test]
async fn a_breakpoint_on_a_tool_call_or_its_result_reaches_anthropic_and_is_told_elsewhere() {
    let (engine, recorded) = fixture();
    let marker = json!({"cache_control": {"type": "ephemeral"}});
    for (call, result) in [(&marker, &json!({})), (&json!({}), &marker)] {
        recorded.0.lock().unwrap().clear();
        let turns = |model: &str| history(model, call.clone(), result.clone());
        send_body(&engine, &turns("fixture-native"), Some("strict"))
            .await
            .unwrap();
        let decision = send_body(&engine, &turns("fixture-crossed"), Some("best_effort"))
            .await
            .unwrap();
        assert!(
            decision.degradations.iter().any(|loss| {
                loss.path == "$.promptCacheBreakpoint"
                    && loss.code.ends_with(".cache_control_omitted")
            }),
            "{decision:?}"
        );
        let refused = send_body(&engine, &turns("fixture-crossed"), Some("strict"))
            .await
            .unwrap_err();
        assert_eq!(refused_paths(&refused), ["$.promptCacheBreakpoint"]);
        let sent = recorded.0.lock().unwrap();
        assert_eq!(sent.len(), 2, "strict refuses before dispatch");
        assert_eq!(sent[0]["messages"], turns("")["messages"]);
        assert!(!sent[1].to_string().contains("cache_control"));
    }
}

#[tokio::test]
async fn a_tool_call_gemini_signed_is_sent_without_the_signature_under_best_effort() {
    let (engine, recorded) = fixture();
    let signature = json!({"signature": "U0lHTkVE"});
    for model in ["fixture-native", "fixture-crossed"] {
        recorded.0.lock().unwrap().clear();
        let signed = history(model, signature.clone(), json!({}));
        let strict = send_body(&engine, &signed, Some("strict")).await;
        assert!(strict.is_err(), "{model}");
        assert_eq!(recorded.0.lock().unwrap().len(), 0, "{model}");

        let decision = send_body(&engine, &signed, Some("best_effort"))
            .await
            .unwrap();
        assert!(
            decision.degradations.iter().any(|loss| {
                loss.source == "continuation.signed-tool-state" && loss.path == "$.input"
            }),
            "{model}: {decision:?}"
        );
        let sent = recorded.0.lock().unwrap();
        assert_eq!(sent.len(), 1, "{model}");
        assert!(!sent[0].to_string().contains("U0lHTkVE"), "{model}");
    }
}

#[tokio::test]
async fn fields_that_ask_for_nothing_reach_anthropic_as_sent_and_no_other_provider() {
    let (engine, recorded) = fixture();
    let plain = |model: &str| {
        json!({"model": model, "max_tokens": 32, "messages": [
            {"role":"user","content":[{"type":"text","text":"Hi"}]}
        ], "tools": [{"name":"lookup","input_schema":{"type":"object"}}]})
    };
    let defaults = |model: &str| {
        let mut body = plain(model);
        for (field, value) in [
            ("container", Value::Null),
            ("fallbacks", Value::Null),
            ("mcp_servers", json!([])),
            ("metadata", json!({})),
            ("service_tier", json!("auto")),
            ("speed", json!("standard")),
        ] {
            body[field] = value;
        }
        body["messages"][0]["content"][0]["cache_control"] = Value::Null;
        body["tools"][0]["cache_control"] = Value::Null;
        body["tools"][0]["eager_input_streaming"] = json!(false);
        body
    };
    for fidelity in ["strict", "best_effort"] {
        recorded.0.lock().unwrap().clear();
        for body in [
            defaults("fixture-native"),
            plain("fixture-crossed"),
            defaults("fixture-crossed"),
        ] {
            let decision = send_body(&engine, &body, Some(fidelity)).await.unwrap();
            assert_eq!(decision.degradations, [], "{body}");
        }
        let sent = recorded.0.lock().unwrap();
        for (field, value) in defaults("").as_object().unwrap() {
            if field != "model" {
                assert_eq!(&sent[0][field], value, "{field}");
            }
        }
        assert_eq!(sent[2], sent[1]);
    }
}
