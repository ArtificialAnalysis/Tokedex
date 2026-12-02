use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_anthropic as anthropic;
use tokedex_anthropic::AnthropicOptions;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::CanonicalResponseRequest;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;

use tokedex_catalogue::Catalogue;
struct Recorded(Mutex<Vec<Value>>);
#[async_trait]
impl HttpTransport for Recorded {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.0.lock().unwrap().push(request.body);
        Ok(HttpResponse::bytes(200,json!({"id":"native","content":[{"type":"text","text":"ready"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}).to_string()))
    }
}
#[tokio::test]
async fn messages_breakpoints_preserve_ttl_and_native_members_at_all_placements() {
    let model = Catalogue::bundled().unwrap().facts()["anthropic"]["ceilings"]
        .as_array()
        .unwrap()[0][0]
        .as_str()
        .unwrap()
        .to_owned();
    let marker = json!({"type":"prompt_cache_breakpoint","ttl":"1h","extensions":{"anthropic.messages":{"type":"ignored","ttl":"5m","fixture_hint":{"camelCase":"kept"}}}});
    let request=CanonicalResponseRequest::from_value(json!({"model":model,"maxOutputTokens":128,"tools":[{"type":"function","name":"lookup","parameters":{"type":"object","properties":{}},"promptCacheBreakpoint":marker}],"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"ordinary","promptCacheBreakpoint":marker}]},{"type":"function_call","callId":"call-fixture","callIdSource":"provider","name":"lookup","arguments":"{}","assistantMessageId":"turn-fixture"},{"type":"function_call_output","callId":"call-fixture","isError":true,"output":[{"type":"input_text","text":"fixture answer","promptCacheBreakpoint":marker}],"promptCacheBreakpoint":marker}]})).unwrap();
    let original = serde_json::to_value(&request).unwrap();
    let recorded = Arc::new(Recorded(Mutex::new(vec![])));
    let mut options = AnthropicOptions::new("fixture-key");
    options.transport = Some(recorded.clone());
    let provider = anthropic::anthropic(options).unwrap();
    provider
        .invoke(request.clone(), Default::default())
        .await
        .unwrap();
    let requests = recorded.0.lock().unwrap();
    let body = &requests[0];
    let tool_result = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|message| message["content"].as_array().unwrap())
        .find(|block| block["type"] == "tool_result")
        .unwrap();
    assert_eq!(tool_result["is_error"], json!(true));
    let expected = json!({"type":"ephemeral","ttl":"1h","fixture_hint":{"camelCase":"kept"}});
    assert_eq!(body["tools"][0]["cache_control"], expected);
    let mut blocks = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|message| message["content"].as_array().unwrap())
        .filter(|block| block["type"] == "tool_result" || block["type"] == "text");
    assert_eq!(blocks.next().unwrap()["cache_control"], expected);
    let result = blocks.next().unwrap();
    assert_eq!(result["cache_control"], expected);
    assert_eq!(result["content"][0]["cache_control"], expected);
    assert_eq!(serde_json::to_value(request).unwrap(), original);
}
