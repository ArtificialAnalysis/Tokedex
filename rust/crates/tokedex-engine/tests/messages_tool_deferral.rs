//! Messages defer_loading reaches Anthropic, and every other target loads each
//! tool eagerly: dropped and reported at best effort, refused under strict.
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

async fn send(
    engine: &CompiledEngine,
    model: &str,
    fidelity: Option<&str>,
) -> Result<tokedex_core::ir::FidelityDecision, EngineError> {
    let snapshot = Arc::new(MessagesRequestSnapshot::decode(&body(model)).unwrap());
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

#[tokio::test]
async fn messages_defer_loading_reaches_anthropic_and_is_dropped_elsewhere_at_best_effort() {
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
    let EngineError::Router(router) = &refused else {
        panic!("expected a fidelity refusal, got {refused:?}");
    };
    let RouterError::FidelityError(error) = router.as_ref() else {
        panic!("expected a fidelity refusal, got {refused:?}");
    };
    assert_eq!(
        error
            .issues
            .iter()
            .map(|issue| issue.path.as_str())
            .collect::<Vec<_>>(),
        vec!["$.tools[1].defer_loading"]
    );
    assert_eq!(
        recorded.0.lock().unwrap().len(),
        2,
        "strict refuses before dispatch"
    );
}
