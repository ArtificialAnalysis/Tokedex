//! Claude's own web search through the Anthropic client on its own, without an engine.
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokedex_anthropic::{AnthropicOptions, anthropic};
use tokedex_core::canonical_execution::{
    ResponseCallOptions, count_input_tokens, respond, stream_response,
};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{CanonicalResponseRequest, FidelityPolicy};
use tokedex_core::provider::RequestContext;
use tokedex_core::router::{Route, RouterConfig, TokedexRouter, create_router};
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

const MODEL: &str = "fixture-model";
const POLICIES: [FidelityPolicy; 2] = [FidelityPolicy::Strict, FidelityPolicy::BestEffort];

/// Two searches, one of which failed, in a signed turn that cites the other.
fn answer() -> Value {
    json!([
        {"type":"thinking","thinking":"Check the weather.","signature":"signed"},
        {"type":"text","text":"Let me look."},
        {"type":"server_tool_use","id":"srvtoolu_1","name":"web_search","input":{"query":"rain"},"caller":{"type":"direct"}},
        {"type":"web_search_tool_result","tool_use_id":"srvtoolu_1","caller":{"type":"direct"},"content":[
            {"type":"web_search_result","url":"https://example.com/a","title":"A","encrypted_content":"result","page_age":null}
        ]},
        {"type":"server_tool_use","id":"srvtoolu_2","name":"web_search","input":{"query":"snow"},"caller":{"type":"direct"}},
        {"type":"web_search_tool_result","tool_use_id":"srvtoolu_2","caller":{"type":"direct"},"content":
            {"type":"web_search_tool_result_error","error_code":"max_uses_exceeded"}},
        {"type":"text","text":"It rained.","citations":[
            {"type":"web_search_result_location","url":"https://example.com/a","title":"A","encrypted_index":"index","cited_text":"Rain fell."}
        ]},
        {"type":"text","text":" It did not snow."}
    ])
}

fn message(content: &Value) -> Value {
    json!({"id":"msg_1","type":"message","role":"assistant","model":MODEL,"content":content,
        "stop_reason":"end_turn","stop_sequence":null,
        "usage":{"input_tokens":10,"output_tokens":5,"server_tool_use":{"web_search_requests":2}}})
}

fn stream(content: &Value) -> String {
    let mut opening = message(&json!([]));
    opening["stop_reason"] = Value::Null;
    let mut events = vec![json!({"type":"message_start","message":opening})];
    for (index, block) in content.as_array().unwrap().iter().enumerate() {
        let mut start = block.clone();
        let mut deltas = Vec::new();
        if block["type"] == "text" {
            start = json!({"type":"text","text":""});
            for citation in block["citations"].as_array().into_iter().flatten() {
                start["citations"] = json!([]);
                deltas.push(json!({"type":"citations_delta","citation":citation}));
            }
            deltas.push(json!({"type":"text_delta","text":block["text"]}));
        } else if block["type"] == "thinking" {
            start = json!({"type":"thinking","thinking":"","signature":""});
            deltas.push(json!({"type":"thinking_delta","thinking":block["thinking"]}));
            deltas.push(json!({"type":"signature_delta","signature":block["signature"]}));
        } else if block["type"] == "server_tool_use" {
            start["input"] = json!({});
            let input = block["input"].to_string();
            let (left, right) = input.split_at(4);
            deltas.extend(
                [left, right].map(|part| json!({"type":"input_json_delta","partial_json":part})),
            );
        }
        events.push(json!({"type":"content_block_start","index":index,"content_block":start}));
        events.extend(
            deltas
                .into_iter()
                .map(|delta| json!({"type":"content_block_delta","index":index,"delta":delta})),
        );
        events.push(json!({"type":"content_block_stop","index":index}));
    }
    let done = message(content);
    events.push(json!({"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":done["usage"]}));
    events.push(json!({"type":"message_stop"}));
    events
        .iter()
        .map(|event| {
            format!(
                "event: {}\ndata: {event}\n\n",
                event["type"].as_str().unwrap()
            )
        })
        .collect()
}

#[derive(Default)]
struct Claude {
    sent: Mutex<Vec<Value>>,
}

#[async_trait]
impl HttpTransport for Claude {
    async fn send(
        &self,
        request: HttpRequest,
        _context: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        if request.url.ends_with("/count_tokens") {
            self.sent.lock().unwrap().push(request.body);
            return Ok(HttpResponse::bytes(200, r#"{"input_tokens":7}"#));
        }
        let streamed = request.body["stream"] == true;
        self.sent.lock().unwrap().push(request.body);
        Ok(HttpResponse::bytes(
            200,
            if streamed {
                stream(&answer())
            } else {
                message(&answer()).to_string()
            },
        ))
    }
}

struct Client {
    claude: Arc<Claude>,
    router: TokedexRouter,
}

impl Client {
    fn new() -> Self {
        let claude = Arc::new(Claude::default());
        let mut options = AnthropicOptions::new("fixture-key");
        options.max_output_tokens = Some(512);
        options.transport = Some(claude.clone());
        let router = create_router(RouterConfig {
            routes: vec![Route {
                deployment_id: None,
                provider: Arc::new(anthropic(options).unwrap()),
                model: MODEL.into(),
                tags: None,
            }],
            ..Default::default()
        })
        .unwrap();
        Self { claude, router }
    }

    /// The finished answer, or the paths the request was refused at.
    async fn ask(
        &self,
        fields: Value,
        policy: FidelityPolicy,
        streamed: bool,
    ) -> Result<Value, Vec<String>> {
        let mut request = json!({"model":MODEL,"input":"Did it rain?"});
        for (name, value) in fields.as_object().unwrap() {
            request[name] = value.clone();
        }
        let request = CanonicalResponseRequest::from_value(request).unwrap();
        let options = ResponseCallOptions {
            fidelity: Some(policy),
            ..Default::default()
        };
        let refused = |error: RouterError| -> Vec<String> {
            let RouterError::FidelityError(error) = error else {
                panic!("{error:?}")
            };
            error.issues.into_iter().map(|issue| issue.path).collect()
        };
        if !streamed {
            let result = respond(&self.router, request, options)
                .await
                .map_err(refused)?;
            return Ok(json!(result.responses[0]));
        }
        let mut events = stream_response(&self.router, request, options);
        let mut finished = Vec::new();
        let mut last = Value::Null;
        while let Some(event) = events.next().await {
            last = json!(event.map_err(refused)?)["event"].take();
            if last["type"] == "response.output_item.done" {
                finished.push(last["item"].clone());
            }
        }
        assert_eq!(last["type"], "response.completed");
        assert_eq!(
            last["response"]["output"],
            json!(finished),
            "each item ends as it is in the finished answer"
        );
        Ok(last["response"].clone())
    }

    fn sent(&self) -> Vec<Value> {
        std::mem::take(&mut *self.claude.sent.lock().unwrap())
    }
}

/// A strict stream is refused, as in TypeScript.
fn runs() -> impl Iterator<Item = (FidelityPolicy, bool)> {
    POLICIES
        .into_iter()
        .flat_map(|policy| [(policy, false), (policy, true)])
        .filter(|run| *run != (FidelityPolicy::Strict, true))
}

#[tokio::test]
async fn sends_the_search_tool_and_its_controls() {
    let location = json!({"type":"approximate","city":"Oslo","country":"NO"});
    let lookup = json!({"type":"function","name":"lookup","parameters":{"type":"object"}});
    let own =
        |fields: Value| json!({"type":"web_search","extensions":{"anthropic.messages":fields}});
    let sent = |fields: Value| {
        let mut tool = json!({"type":"web_search_20250305","name":"web_search"});
        for (name, value) in fields.as_object().unwrap() {
            tool[name] = value.clone();
        }
        tool
    };
    let client = Client::new();
    for (tool, wire) in [
        (json!({"type":"web_search"}), json!({})),
        (
            json!({"type":"web_search","userLocation":location}),
            json!({"user_location":location}),
        ),
        (
            own(json!({"max_uses":2,"allowed_domains":["example.com"]})),
            json!({"max_uses":2,"allowed_domains":["example.com"]}),
        ),
        (
            own(json!({"blocked_domains":["example.com"],"cache_control":{"type":"ephemeral"}})),
            json!({"blocked_domains":["example.com"],"cache_control":{"type":"ephemeral"}}),
        ),
    ] {
        for (policy, streamed) in runs() {
            client
                .ask(json!({"tools":[tool, lookup]}), policy, streamed)
                .await
                .unwrap();
            let [body] = &client.sent()[..] else {
                panic!("one request")
            };
            assert_eq!(body["tools"][0], sent(wire.clone()), "{policy:?}");
            assert_eq!(body["tools"][1]["name"], "lookup");
            assert_eq!(body["tools"].as_array().unwrap().len(), 2);
        }
    }

    for streamed in [false, true] {
        client
            .ask(
                json!({"tools":[{"type":"web_search"}],"toolChoice":{"type":"web_search"},"parallelToolCalls":false}),
                FidelityPolicy::BestEffort,
                streamed,
            )
            .await
            .unwrap();
        let body = client.sent().remove(0);
        assert_eq!(body["tools"], json!([sent(json!({}))]));
        assert_eq!(
            body["tool_choice"],
            json!({"type":"tool","name":"web_search","disable_parallel_tool_use":true})
        );
    }
}

#[tokio::test]
async fn counts_the_tokens_of_a_request_that_searches() {
    let client = Client::new();
    let request = json!({"model":MODEL,"input":"Did it rain?","tools":[{"type":"web_search"}]});
    let request = CanonicalResponseRequest::from_value(request).unwrap();
    let count = count_input_tokens(&client.router, request, Default::default()).await;
    assert_eq!(count.unwrap().input_tokens, 7);
    assert_eq!(
        client.sent()[0]["tools"],
        json!([{"type":"web_search_20250305","name":"web_search"}])
    );
}

#[tokio::test]
async fn refuses_by_name_what_claudes_search_has_no_control_for() {
    let own =
        |fields: Value| json!({"type":"web_search","extensions":{"anthropic.messages":fields}});
    let client = Client::new();
    for (tool, path) in [
        (
            json!({"type":"web_search","filters":{"allowed_domains":["example.com"]}}),
            "$.tools[0].filters",
        ),
        (
            json!({"type":"web_search","searchContextSize":"low"}),
            "$.tools[0].searchContextSize",
        ),
        (own(json!({"max_uses":0})), "$.tools[0]"),
        (own(json!({"unknown":1})), "$.tools[0]"),
        (own(json!({"allowed_domains":[]})), "$.tools[0]"),
        (
            own(json!({"allowed_domains":["a.example"],"blocked_domains":["b.example"]})),
            "$.tools[0]",
        ),
        (
            json!({"type":"web_search","extensions":{"openai.responses":{"external_web_access":false}}}),
            "$.tools[0]",
        ),
    ] {
        for policy in POLICIES {
            for streamed in [false, true] {
                let refused = client
                    .ask(json!({"tools":[tool]}), policy, streamed)
                    .await
                    .unwrap_err();
                assert!(refused.contains(&path.to_owned()), "{tool}: {refused:?}");
            }
        }
    }
    let search = json!([{"type":"web_search"}]);
    let strict = FidelityPolicy::Strict;
    assert_eq!(
        client.ask(json!({"tools":search}), strict, true).await,
        Err(vec!["$.tools[0]".to_owned()])
    );
    assert_eq!(
        client
            .ask(
                json!({"tools":search,"toolChoice":{"type":"web_search"}}),
                strict,
                false
            )
            .await,
        Err(vec!["$.toolChoice".to_owned()])
    );
    assert_eq!(client.sent(), Vec::<Value>::new());
}

#[tokio::test]
async fn reads_the_searches_and_sends_them_back_unchanged() {
    let blocks = answer();
    let tools = json!([{"type":"web_search"}]);
    let client = Client::new();
    for (policy, streamed) in runs() {
        let response = client
            .ask(json!({"tools":tools}), policy, streamed)
            .await
            .unwrap();
        client.sent();
        let items = response["output"].as_array().unwrap();
        let kinds: Vec<_> = items.iter().map(|item| &item["type"]).collect();
        assert_eq!(
            json!(kinds),
            json!([
                "reasoning",
                "message",
                "web_search_call",
                "web_search_call",
                "message"
            ])
        );
        let output = &items[1..];
        assert_eq!(output[1]["id"], "srvtoolu_1");
        assert_eq!(output[1]["status"], "completed");
        assert_eq!(
            output[1]["action"],
            json!({"type":"search","query":"rain","sources":[{"type":"url","url":"https://example.com/a"}]})
        );
        assert_eq!(output[2]["status"], "failed");
        assert_eq!(output[2]["action"], json!({"type":"search","query":"snow"}));
        assert_eq!(
            output[3]["content"][0]["annotations"],
            json!([{"type":"provider_citation","dialect":"anthropic.messages","citation":blocks[6]["citations"][0]}])
        );
        assert_eq!(output[3]["content"][1]["text"], " It did not snow.");
        assert_eq!(response["usage"]["inputTokens"], 10);
        assert_eq!(response["usage"]["outputTokens"], 5);

        let mut input = vec![json!({"type":"message","role":"user","content":"Did it rain?"})];
        input.extend(items.iter().cloned());
        input.push(json!({"type":"message","role":"user","content":"And today?"}));
        client
            .ask(json!({"tools":tools,"input":input}), policy, streamed)
            .await
            .unwrap();
        let next = client.sent().remove(0);
        assert_eq!(next["messages"][1]["role"], "assistant");
        assert_eq!(next["messages"][1]["content"], blocks, "{policy:?}");
    }
}
