use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_core::errors::RouterError;
use tokedex_core::provider::Provider;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::HttpRequest;
use tokedex_core::transport::HttpResponse;
use tokedex_core::transport::HttpTransport;
use tokedex_core::types::ChatRequest;
use tokedex_openai as openai;
use tokedex_openai::OpenAiOptions;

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
        Ok(HttpResponse::bytes(200, json!({"id":"native-fixture","model":"fixture","created":1,"choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}).to_string()))
    }
}

#[tokio::test]
async fn caller_authored_tool_preserves_cached_schema_and_strict_presence() {
    let mut failures = vec![];
    for schema in [
        None,
        Some(Value::Null),
        Some(json!({"type":"object","properties":{}})),
    ] {
        for strict in [None, Some(false), Some(true)] {
            let mut tool = json!({"name":"lookup","description":"fixture"});
            if let Some(schema) = &schema {
                tool["parameters"] = schema.clone();
            }
            if let Some(strict) = strict {
                tool["strictCompatible"] = json!(strict);
            }
            let typed = serde_json::from_value::<ChatRequest>(
                json!({"model":"fixture","messages":[{"role":"user","content":"hello"}],"tools":[tool]}),
            );
            let request = match typed {
                Ok(request) => request,
                Err(error) => {
                    failures.push(format!("{schema:?}/{strict:?}: {error}"));
                    continue;
                }
            };
            let http = Arc::new(Recorded::default());
            let mut options = OpenAiOptions::new("fixture-key");
            options.transport = Some(http.clone());
            let provider = openai::openai(options).unwrap();
            let result = provider.chat(request, RequestContext::default()).await;
            let sent = http.0.lock().unwrap();
            if schema == Some(Value::Null) {
                if !matches!(
                    &result,
                    Err(RouterError::Configuration {
                        subkind:
                            tokedex_core::errors::ConfigurationErrorSubkind::UnsupportedRequest,
                        ..
                    })
                ) || !sent.is_empty()
                {
                    failures.push(format!(
                        "null schema was not refused before dispatch: {strict:?}: {result:?}"
                    ));
                }
            } else if result.is_err() || sent.len() != 1 {
                failures.push(format!(
                    "{schema:?}/{strict:?}: {result:?}, dispatches={}",
                    sent.len()
                ));
            } else {
                let function = &sent[0]["tools"][0]["function"];
                if function.get("parameters") != schema.as_ref()
                    || function.get("strict") != strict.map(Value::Bool).as_ref()
                {
                    failures.push(format!("{schema:?}/{strict:?}: {function}"));
                }
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
