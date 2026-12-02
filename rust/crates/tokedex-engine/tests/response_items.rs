//! Provider factories encode typed history without leaking router-only metadata.
use async_trait::async_trait;
use serde_json::json;
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_core::types::InputModality;
use tokedex_openai as openai;
use tokedex_openai::OpenAiOptions;

struct Recorded(Mutex<Vec<HttpRequest>>);
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.0.lock().unwrap().push(request);
        Ok(HttpResponse::bytes(
            200,
            json!({"id":"fixture-response","model":"invented","status":"completed","output":[]})
                .to_string(),
        ))
    }
}
fn provider(transport: Arc<Recorded>) -> openai::OpenAiProvider {
    let mut options = OpenAiOptions::new("obvious-fixture-key");
    options.transport = Some(transport);
    options.input_modalities = Some(vec![InputModality::File]);
    openai::openai(options).unwrap()
}
#[tokio::test]
async fn typed_history_retains_call_state_and_configured_tools_with_native_compaction() {
    let transport = Arc::new(Recorded(Mutex::new(vec![])));
    let provider = provider(transport.clone());
    let namespace = json!({"type":"namespace","config":{"name":"fixture","description":"Fixture namespace.","tools":[{"type":"function","name":"lookup","parameters":{"type":"object","properties":{"nameCase":{"type":"string"}}}}]}});
    let input = json!([
        {"type":"reasoning","id":"router-reasoning","idSource":"router","assistantMessageId":"am_reason","status":"completed","content":[],"summary":[{"type":"summary_text","text":"Reasoned."}]},
        {"type":"function_call","id":"fc_provider","idSource":"provider","assistantMessageId":"am_function","status":"completed","callId":"call_function","callIdSource":"provider","name":"lookup","arguments":"{}"},
        {"type":"function_call_output","callId":"call_function","status":"completed","name":"ignore_without_namespace","output":"found"},
        {"type":"custom_tool_call","id":"cc_provider","idSource":"provider","assistantMessageId":"am_custom","status":"completed","callId":"call_custom","callIdSource":"provider","name":"patch","input":"edit"},
        {"type":"custom_tool_call_output","callId":"call_custom","status":"completed","output":"edited"},
        {"type":"additional_tools","role":"developer","tools":[namespace.clone()]},
        {"type":"tool_search_call","id":"search_fixture","assistantMessageId":"am_search","callId":null,"execution":"client","arguments":{"nameCase":"unchanged"}},
        {"type":"tool_search_output","callId":null,"execution":"client","tools":[namespace]},
        {"type":"context_compaction","id":"context_fixture","assistantMessageId":"am_context","encryptedContent":"fixture-encrypted-context"},
        {"type":"compaction_trigger","payload":{"contextWindowTokens":42}}
    ]);
    provider
        .invoke(
            CanonicalResponseRequest::from_value(json!({"model":"invented","input":input}))
                .unwrap(),
            Default::default(),
        )
        .await
        .unwrap();
    let requests = transport.0.lock().unwrap();
    let input = &requests[0].body["input"];
    assert!(input[0].get("id").is_none());
    assert!(input[0].get("status").is_none());
    assert!(input[0].get("content").is_none());
    assert!(input[1].get("status").is_none());
    assert_eq!(input[1]["id"], "fc_provider");
    assert!(input[2].get("status").is_none());
    assert!(input[2].get("name").is_none());
    assert_eq!(input[3]["status"], "completed");
    assert_eq!(input[4]["status"], "completed");
    assert_eq!(input[5]["tools"][0]["name"], "fixture");
    assert!(input[5]["tools"][0].get("config").is_none());
    assert!(
        input[5]["tools"][0]["tools"][0]["parameters"]["properties"]
            .get("nameCase")
            .is_some()
    );
    assert_eq!(input[6]["arguments"], json!({"nameCase":"unchanged"}));
    assert_eq!(input[7]["tools"][0]["name"], "fixture");
    assert_eq!(
        input[8],
        json!({"type":"compaction","encrypted_content":"fixture-encrypted-context"})
    );
    assert_eq!(
        input[9],
        json!({"type":"compaction_trigger","context_window_tokens":42})
    );
    assert!(!input.to_string().contains("assistant_message_id"));
    assert!(!input.to_string().contains("id_source"));
}
#[tokio::test]
async fn compaction_payload_cannot_replace_its_admitted_item_type() {
    let transport = Arc::new(Recorded(Mutex::new(vec![])));
    let provider = provider(transport.clone());
    let request=CanonicalResponseRequest::from_value(json!({"model":"invented","input":[{"type":"compaction_trigger","payload":{"type":"item_reference","id":"unreviewed-reference"}}]})).unwrap();
    assert!(provider.invoke(request, Default::default()).await.is_err());
    assert!(transport.0.lock().unwrap().is_empty());
}
#[tokio::test]
async fn document_context_and_cited_replay_are_disclosed_and_citation_requests_need_best_effort() {
    let transport = Arc::new(Recorded(Mutex::new(vec![])));
    let provider = provider(transport.clone());
    let mut value = json!({"model":"invented","input":[
        {"type":"message","role":"assistant","id":"message_fixture","assistantMessageId":"am_fixture","content":[{"type":"output_text","text":"Cited answer.","annotations":[{"type":"provider_citation","dialect":"anthropic.messages","citation":{"type":"char_location","cited_text":"answer"}}]}]},
        {"type":"message","role":"user","content":[{"type":"input_file","source":{"type":"base64","mediaType":"application/pdf","data":"JVBERi0x"},"extensions":{"anthropic.messages":{"context":"Fixture context.","citations":{"enabled":true}}}}]}
    ]});
    assert!(
        provider
            .invoke(
                CanonicalResponseRequest::from_value(value.clone()).unwrap(),
                Default::default()
            )
            .await
            .is_err()
    );
    assert!(transport.0.lock().unwrap().is_empty());
    value["fidelity"] = json!("best_effort");
    let result = provider
        .invoke(
            CanonicalResponseRequest::from_value(value).unwrap(),
            Default::default(),
        )
        .await
        .unwrap();
    let encoded = serde_json::to_value(result).unwrap();
    let decision = &encoded["invocation"]["fidelity"];
    assert!(
        decision["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|issue| issue["code"] == "provider.openai.document_context_inlined")
    );
    assert!(
        decision["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|issue| issue["code"] == "provider.openai.replayed_citations_omitted")
    );
    assert!(
        decision["degradations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|issue| issue["code"] == "provider.degradation.openai.document_citations_omitted")
    );
    let requests = transport.0.lock().unwrap();
    assert_eq!(requests.len(), 1);
    let input = &requests[0].body["input"];
    assert_eq!(input[0]["content"][0]["annotations"], json!([]));
    assert_eq!(
        input[1]["content"][0],
        json!({"type":"input_text","text":"Fixture context."})
    );
    assert_eq!(input[1]["content"][1]["type"], "input_file");
}
