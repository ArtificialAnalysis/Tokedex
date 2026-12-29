//! Nongenerating native Messages counts expose estimator provenance.
use async_trait::async_trait;
use std::sync::Arc;
use tokedex::{Router, RouterCustomModel, RouterCustomProtocol, wire};
use tokedex_core::{
    errors::RouterError,
    provider::RequestContext,
    transport::{HttpRequest, HttpResponse, HttpTransport},
};

struct NoHttp;
#[async_trait]
impl HttpTransport for NoHttp {
    async fn send(&self, _: HttpRequest, _: RequestContext) -> Result<HttpResponse, RouterError> {
        panic!("custom token counting must not invent an upstream tokenizer endpoint")
    }
}

fn router() -> Router {
    Router::builder()
        .transport(Arc::new(NoHttp))
        .custom_model(
            RouterCustomModel::new("fixture", "http://localhost:1").with_protocol(
                RouterCustomProtocol::Messages {
                    api_version: "2023-06-01".into(),
                    max_output_tokens: 127,
                },
            ),
        )
        .build()
        .unwrap()
}

#[tokio::test]
async fn custom_count_is_an_explicit_estimate_and_checks_generation_controls() {
    let router = router();
    let request = wire::MessagesRequest::new("fixture", vec![wire::Message::user("hello")]);
    let result = router
        .messages()
        .count_tokens(request.clone())
        .await
        .unwrap();
    assert!(result.estimated);
    assert!(result.input_tokens > 0);
    for field in ["fallbacks", "fallback_credit_token"] {
        let mut request = request.clone();
        request.fields.insert(field.into(), serde_json::json!([]));
        assert!(router.messages().count_tokens(request).await.is_err());
    }
    let mut request = request;
    request.max_tokens = Some(128.into());
    assert!(
        router.messages().count_tokens(request).await.is_err(),
        "counting retains ordinary request admission"
    );
}

#[tokio::test]
async fn cancellation_prevents_even_estimated_counts() {
    let token = tokedex::CancellationToken::new();
    token.cancel();
    let router = router().with_options(tokedex::RequestOptions::default().cancel(token));
    let error = router
        .messages()
        .count_tokens(wire::MessagesRequest::new(
            "fixture",
            vec![wire::Message::user("hello")],
        ))
        .await
        .unwrap_err();
    assert!(
        matches!(error, tokedex::Error::Router(error) if matches!(*error, RouterError::Network {subkind: tokedex_core::errors::NetworkErrorSubkind::Abort, ..}))
    );
}

#[tokio::test]
async fn an_explicit_best_effort_count_also_reports_unchanged_admission() {
    let router = router();
    let mut input = wire::MessagesRequest::new("fixture", vec![wire::Message::user("hello")]);
    input.max_tokens = Some(32.into());
    let implicit = router.messages().count_tokens(input.clone()).await.unwrap();
    assert!(
        router
            .with_options(
                tokedex::RequestOptions::default().fidelity(tokedex::FidelityPolicy::Strict)
            )
            .messages()
            .count_tokens(input.clone())
            .await
            .unwrap()
            .fidelity
            .is_none()
    );
    let result = router
        .with_options(tokedex::RequestOptions {
            fidelity: Some(tokedex::FidelityPolicy::BestEffort),
            ..Default::default()
        })
        .messages()
        .count_tokens(input)
        .await
        .unwrap();
    assert!(result.estimated);
    assert_eq!(result.fidelity, implicit.fidelity);
    assert!(result.fidelity.unwrap().degradations.is_empty());
}

#[derive(Default)]
struct CountService(std::sync::Mutex<Vec<serde_json::Value>>);

#[async_trait]
impl HttpTransport for CountService {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        let mut bodies = self.0.lock().unwrap();
        bodies.push(request.body);
        Ok(if request.url.ends_with("/messages") {
            HttpResponse::bytes(
                200,
                r#"{"type":"message","id":"msg_fixture","role":"assistant","model":"fixture","content":[{"type":"text","text":"hello"}],"stop_reason":"end_turn","usage":{"input_tokens":17,"output_tokens":1}}"#,
            )
        } else if bodies.len() == 1 {
            assert!(request.url.ends_with("/count_tokens"));
            HttpResponse::bytes(200, r#"{"input_tokens":17}"#)
        } else {
            HttpResponse::bytes(503, "{}")
        })
    }
}

#[tokio::test]
async fn admitted_count_and_fallback_estimate_disclose_the_budget_removed_from_the_wire() {
    use serde_json::json;
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap().compiled();
    let deployment = catalogue["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|deployment| deployment["native"]["messagesWire"]["budgetWithEffort"] == "refused")
        .expect("a Messages deployment that refuses effort beside a budget");
    let group = catalogue["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["addressable"] != false
                && group["clientDialectId"] == "anthropic.messages"
                && group["deploymentIds"]
                    .as_array()
                    .unwrap()
                    .contains(&deployment["deploymentId"])
        })
        .expect("a Group serving this deployment");
    let transport = Arc::new(CountService::default());
    let router = Router::builder()
        .credentials(Arc::new(|_| Some("fixture-key".into())))
        .transport(transport.clone())
        .build()
        .unwrap();
    let options = tokedex::RequestOptions::default()
        .providers([deployment["providerId"].as_str().unwrap().to_owned()]);
    let input = json!({
        "model":group["publicModelId"], "max_tokens":4096,
        "messages":[{"role":"user","content":"hello"}],
        "thinking":{"type":"enabled","budget_tokens":1024},
        "output_config":{"effort":"high"}
    });
    let strict = router.with_options(tokedex::RequestOptions {
        fidelity: Some(tokedex::FidelityPolicy::Strict),
        ..options.clone()
    });
    assert!(strict.messages().count_tokens(input.clone()).await.is_err());
    assert!(transport.0.lock().unwrap().is_empty());

    let observed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = observed.clone();
    let best_effort = router.with_options(tokedex::RequestOptions {
        fidelity: Some(tokedex::FidelityPolicy::BestEffort),
        on_fidelity_decision: Some(Arc::new(move |decision| {
            seen.lock().unwrap().push(decision)
        })),
        ..options
    });
    let counted = best_effort
        .messages()
        .count_tokens(input.clone())
        .await
        .unwrap();
    assert!(!counted.estimated);
    assert_eq!(counted.input_tokens, 17);
    let estimated = best_effort
        .messages()
        .count_tokens(input.clone())
        .await
        .unwrap();
    best_effort.messages().create(input).await.unwrap();
    assert!(estimated.estimated);
    assert_eq!(estimated.fidelity, counted.fidelity);
    let decision = counted.fidelity.unwrap();
    assert_eq!(
        observed.lock().unwrap().as_slice(),
        &[decision.clone(), decision.clone(), decision.clone()]
    );
    let loss = decision
        .degradations
        .iter()
        .find(|change| change.code == "provider.degradation.anthropic.thinking_budget_omitted")
        .unwrap();
    assert_eq!(
        json!(loss.reasoning),
        json!({
            "requested":{"mode":"manual","effort":"high","budgetTokens":1024},
            "effective":{"mode":"adaptive","effort":"high"}
        })
    );
    assert!(loss.reason.ends_with(" Requested mode=manual, effort=high, budgetTokens=1024. Effective mode=adaptive, effort=high."));
    for body in transport.0.lock().unwrap().iter() {
        assert_eq!(body["thinking"], json!({"type":"adaptive"}));
        assert_eq!(body["output_config"]["effort"], "high");
    }
}
