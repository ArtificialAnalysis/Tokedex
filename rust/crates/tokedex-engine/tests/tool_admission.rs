use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_catalogue::Catalogue;
use tokedex_core::{
    errors::RouterError,
    ir::CanonicalResponseRequest,
    provider::RequestContext,
    transport::{HttpRequest, HttpResponse, HttpTransport},
};
use tokedex_engine::{CallOptions, CompiledEngine, EngineError, EngineOptions};

#[derive(Default)]
struct Recorded(Mutex<Vec<Value>>);
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.0.lock().unwrap().push(request.body);
        Ok(HttpResponse::bytes(200, serde_json::to_vec(&json!({
            "id":"native-fixture", "object":"response", "model":request.model,
            "status":"completed", "output":[{"id":"message-fixture","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ready","annotations":[]}]}],
            "usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}
        })).unwrap()))
    }
}

#[tokio::test]
async fn compiled_tool_controls_require_reviewed_families_before_dispatch() {
    let catalogue = Catalogue::bundled().unwrap();
    let model = catalogue.compiled()["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| {
            group["enabled"] == true
                && group["clientDialectId"] == "openai.responses"
                && group["operations"][0]["providerDialectId"] == "openai.responses"
                && group["capabilities"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|capability| capability == "tools.function-roundtrip")
                // The fixture credential fills no endpoint slot, so every member needs none.
                && group["deploymentIds"].as_array().unwrap().iter().all(|id| {
                    catalogue.deployment(id.as_str().unwrap()).unwrap()["slotResolverRefs"].is_null()
                })
        })
        .unwrap()["publicModelId"]
        .as_str()
        .unwrap()
        .to_owned();
    let transport = Arc::new(Recorded::default());
    let engine = CompiledEngine::new(EngineOptions {
        credentials: Some(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "obvious-fixture-key".into())
        })),
        transport: Some(transport.clone()),
        ..Default::default()
    })
    .unwrap();
    let request = |fields: Value| {
        let mut request = json!({"model":model,"input":"hello"});
        request
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        CanonicalResponseRequest::from_value(request).unwrap()
    };
    engine.respond(request(json!({"tools":[{"type":"function","name":"lookup","parameters":{"type":"object","properties":{},"additionalProperties":false},"strict":true}]})), CallOptions::default(), false).await.unwrap();
    assert_eq!(transport.0.lock().unwrap().len(), 1);
    let native_mcp =
        json!({"type":"mcp","serverLabel":"fixture","serverUrl":"https://tool.fixture.invalid"});
    for controls in [
        json!({"tools":[native_mcp.clone()]}),
        json!({"tools":[native_mcp.clone()],"toolChoice":{"type":"mcp","serverLabel":"fixture"}}),
        json!({"tools":[native_mcp],"toolChoice":{"type":"allowed_tools","mode":"auto","tools":[{"type":"mcp","serverLabel":"fixture"}]}}),
        json!({"input":[{"type":"mcp_call","id":"call-fixture","assistantMessageId":"turn-fixture","serverLabel":"fixture","name":"lookup","arguments":"{}"}]}),
        json!({"input":[{"type":"opaque","id":"opaque-fixture","dialect":"openai.responses","nativeType":"function_call","data":{"type":"function_call","name":"hidden","call_id":"hidden","arguments":"{}"}}]}),
        json!({"tools":[{"type":"namespace","config":{"name":"fixture","tools":[{"type":"web_search"}]}}]}),
        json!({"input":[{"type":"opaque","id":"image-fixture","dialect":"openai.responses","nativeType":"image_generation_call","data":{"type":"image_generation_call","result":"opaque-provider-state"}}]}),
    ] {
        let error = engine
            .respond(request(controls.clone()), CallOptions::default(), false)
            .await
            .unwrap_err();
        assert!(
            matches!(&error, EngineError::Router(error) if matches!(error.as_ref(),RouterError::FidelityError(_))),
            "{controls}: {error}"
        );
        assert_eq!(
            transport.0.lock().unwrap().len(),
            1,
            "refusal dispatched: {controls}"
        );
    }
}
