//! What a caller of each API gets from an answer its API writes differently: one the provider
//! says failed, one that ends for a reason nobody has named, and text around a tool call.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokedex::{
    Error, FidelityPhase, FidelityPolicy, RequestOptions, Router, RouterCustomModel,
    RouterCustomProtocol, RouterError, RouterOptions, StreamExt,
};
use tokedex_core::errors::ProviderErrorSubkind;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};

#[derive(Default)]
struct Upstream {
    replies: Mutex<VecDeque<String>>,
    sent: Mutex<Vec<HttpRequest>>,
}

#[async_trait]
impl HttpTransport for Upstream {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.sent.lock().unwrap().push(request);
        let reply = self.replies.lock().unwrap().pop_front();
        Ok(HttpResponse::bytes(
            200,
            reply.expect("no provider call beyond the scripted ones"),
        ))
    }
}

impl Upstream {
    fn answering(replies: impl IntoIterator<Item = String>) -> Arc<Self> {
        Arc::new(Self {
            replies: Mutex::new(replies.into_iter().collect()),
            ..Default::default()
        })
    }
    fn providers(&self) -> Vec<String> {
        let sent = self.sent.lock().unwrap();
        sent.iter()
            .map(|request| request.provider.clone())
            .collect()
    }
}

fn expand(node: &Value, shared: &Value) -> Value {
    match node {
        Value::Object(members) if members.len() == 1 && members.contains_key("$shared") => {
            expand(&shared[members["$shared"].as_str().unwrap()], shared)
        }
        Value::Object(members) => Value::Object(
            members
                .iter()
                .map(|(key, value)| (key.clone(), expand(value, shared)))
                .collect(),
        ),
        Value::Array(items) => items.iter().map(|item| expand(item, shared)).collect(),
        other => other.clone(),
    }
}

fn credential(name: &str) -> Option<String> {
    (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "obvious-offline-fixture-key".into())
}

/// The parity corpus's fixture Groups: `fixture-<api>` is one deployment on that provider API,
/// offered on every client API.
fn installed(upstream: &Arc<Upstream>) -> Router {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../conformance/parity/authorities.v1.json");
    let packed: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    Router::new(RouterOptions {
        authority: Some(expand(&packed["authorities"]["native"], &packed["shared"])),
        credentials: Some(Arc::new(credential)),
        transport: Some(upstream.clone()),
        ..Default::default()
    })
    .unwrap()
}

const HOSTED: &str = "fixture/two-hosts";

/// One model on two hosts, the first on `first`'s protocol and the next on Chat Completions.
fn two_hosts(first: RouterCustomProtocol, upstream: &Arc<Upstream>) -> (Router, [String; 2]) {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    let providers: std::collections::BTreeSet<String> = catalogue.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|deployment| {
            deployment["slots"].is_null() && deployment["nativeTransport"].is_null()
        })
        .filter_map(|deployment| deployment["providerId"].as_str().map(str::to_owned))
        .collect();
    let model = |provider: &str, protocol: &RouterCustomProtocol| {
        RouterCustomModel::on_provider(HOSTED, provider, "fixture-upstream")
            .with_protocol(protocol.clone())
    };
    let host = |protocol: &RouterCustomProtocol, taken: Option<&str>| {
        providers
            .iter()
            .filter(|provider| Some(provider.as_str()) != taken)
            .find(|provider| {
                Router::builder()
                    .credentials(Arc::new(|_| None))
                    .custom_model(model(provider, protocol))
                    .build()
                    .is_ok()
            })
            .expect("an installed provider hosts custom models on this protocol")
            .clone()
    };
    let next = RouterCustomProtocol::ChatCompletions;
    let primary = host(&first, None);
    let fallback = host(&next, Some(&primary));
    let hosts = [primary, fallback];
    let router = Router::builder()
        .credentials(Arc::new(credential))
        .transport(upstream.clone())
        .custom_model(model(&hosts[0], &first))
        .custom_model(model(&hosts[1], &next))
        .provider_order(HOSTED, [&hosts[0], &hosts[1]])
        .build()
        .unwrap();
    (router, hosts)
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Api {
    Chat,
    Responses,
    Messages,
    Gemini,
}

/// Every record the caller received, and the error that ended the call.
async fn call(router: &Router, api: Api, model: &str, stream: bool) -> (Vec<Value>, Option<Error>) {
    async fn collect<T: serde::Serialize>(
        mut events: impl futures::Stream<Item = Result<T, Error>> + Unpin,
    ) -> (Vec<Value>, Option<Error>) {
        let mut seen = Vec::new();
        let mut failure = None;
        while let Some(event) = events.next().await {
            assert!(failure.is_none(), "the stream went on after its error");
            match event {
                Ok(event) => seen.push(json!(event)),
                Err(error) => failure = Some(error),
            }
        }
        (seen, failure)
    }
    fn reply<T: serde::Serialize>(result: Result<T, Error>) -> (Vec<Value>, Option<Error>) {
        match result {
            Ok(reply) => (vec![json!(reply)], None),
            Err(error) => (Vec::new(), Some(error)),
        }
    }
    let user = json!([{"role":"user","content":"Reply ready."}]);
    let chat = json!({"model":model,"messages":user});
    let messages = json!({"model":model,"max_tokens":32,"messages":user});
    let responses = json!({"model":model,"input":"Reply ready.","store":false});
    let gemini = json!({"contents":[{"role":"user","parts":[{"text":"Reply ready."}]}]});
    match (api, stream) {
        (Api::Chat, true) => collect(router.chat().completions().stream(chat)).await,
        (Api::Chat, false) => reply(router.chat().completions().create(chat).await),
        (Api::Responses, true) => collect(router.responses().stream(responses)).await,
        (Api::Responses, false) => reply(router.responses().create(responses).await),
        (Api::Messages, true) => collect(router.messages().stream(messages)).await,
        (Api::Messages, false) => reply(router.messages().create(messages).await),
        (Api::Gemini, true) => collect(router.generate_content().stream(model, gemini)).await,
        (Api::Gemini, false) => reply(router.generate_content().create(model, gemini).await),
    }
}

/// The subkind, status, code and message of the provider's failure.
fn provider_failure(
    error: Option<Error>,
    case: &str,
) -> (ProviderErrorSubkind, Option<u16>, Option<String>, String) {
    match error {
        Some(Error::Router(error)) => match *error {
            RouterError::Provider {
                subkind,
                status_code,
                provider_code,
                message,
                invalid_response: false,
                ..
            } => (subkind, status_code, provider_code, message),
            error => panic!("{case}: expected the provider's failure, got {error:?}"),
        },
        other => panic!("{case}: expected the provider's failure, got {other:?}"),
    }
}

/// The answer has something the caller's API cannot say.
fn assert_refused(error: Option<Error>, case: &str) {
    match error {
        Some(Error::Router(error)) => match *error {
            RouterError::FidelityError(refusal) => {
                assert_eq!(refusal.phase, FidelityPhase::Response, "{case}");
            }
            error => panic!("{case}: expected a refusal, got {error:?}"),
        },
        other => panic!("{case}: expected a refusal, got {other:?}"),
    }
}

fn sse(packets: &[Value]) -> String {
    packets
        .iter()
        .map(|packet| match packet["type"].as_str() {
            Some(kind) => format!("event: {kind}\ndata: {packet}\n\n"),
            None => format!("data: {packet}\n\n"),
        })
        .collect()
}

fn responses_body(status: &str, extra: Value) -> Value {
    let mut body = json!({"id":"resp_fixture","object":"response","created_at":1,"model":"fixture",
        "status":status,"output":[]});
    let members = body.as_object_mut().unwrap();
    members.extend(extra.as_object().unwrap().clone());
    body
}
fn responses_text() -> Vec<Value> {
    let item = |status: &str, content: Value| json!({"type":"message","id":"msg_fixture","role":"assistant","status":status,"content":content});
    vec![
        responses_created(),
        json!({"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":item("in_progress",json!([]))}),
        json!({"type":"response.content_part.added","sequence_number":2,"output_index":0,"item_id":"msg_fixture","content_index":0,"part":{"type":"output_text","text":"","annotations":[]}}),
        json!({"type":"response.output_text.delta","sequence_number":3,"output_index":0,"item_id":"msg_fixture","content_index":0,"delta":"Partial."}),
    ]
}
fn responses_created() -> Value {
    json!({"type":"response.created","sequence_number":0,"response":responses_body("in_progress", json!({}))})
}
/// A Responses stream of `events` that ends with `body`.
fn responses_stream(events: Vec<Value>, body: Value) -> String {
    let mut packets = events;
    packets.push(json!({"type":format!("response.{}", body["status"].as_str().unwrap()),"sequence_number":9,"response":body}));
    sse(&packets)
}
fn responses_failed() -> Value {
    responses_body(
        "failed",
        json!({"error":{"code":"fixture_busy","message":"The fixture is busy."}}),
    )
}
fn gemini(parts: Value, reason: &str) -> Value {
    json!({"responseId":"fixture","modelVersion":"fixture",
        "candidates":[{"index":0,"content":{"role":"model","parts":parts},"finishReason":reason}],
        "usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5}})
}
/// A Messages stream the provider breaks off with an `error` event, after text or before anything.
fn messages_error(text: bool) -> String {
    let mut packets = Vec::new();
    if text {
        packets.push(json!({"type":"message_start","message":{"id":"msg_fixture","type":"message","role":"assistant","model":"fixture","content":[],"usage":{"input_tokens":3,"output_tokens":0}}}));
        packets.push(json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}));
        packets.push(json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Partial."}}));
    }
    packets.push(
        json!({"type":"error","error":{"type":"overloaded_error","message":"The fixture is busy."}}),
    );
    sse(&packets)
}
fn chat_answer(stream: bool, reason: &str) -> String {
    let message = json!({"role":"assistant","content":"ready"});
    if stream {
        let chunk = json!({"id":"fixture","object":"chat.completion.chunk","created":1,"model":"fixture",
            "choices":[{"index":0,"delta":message,"finish_reason":reason}]});
        format!("data: {chunk}\n\ndata: [DONE]\n\n")
    } else {
        json!({"id":"fixture","object":"chat.completion","created":1,"model":"fixture",
            "choices":[{"index":0,"message":message,"finish_reason":reason}],
            "usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}})
        .to_string()
    }
}

#[tokio::test]
async fn a_failed_response_is_the_providers_failure_where_the_client_api_has_none() {
    for stream in [false, true] {
        let malformed = gemini(json!([]), "MALFORMED_FUNCTION_CALL");
        let responses = if stream {
            responses_stream(vec![responses_created()], responses_failed())
        } else {
            responses_failed().to_string()
        };
        let google = if stream {
            sse(&[malformed])
        } else {
            malformed.to_string()
        };
        for (model, answer, code, message) in [
            (
                "fixture-responses",
                responses,
                "fixture_busy",
                "The fixture is busy.",
            ),
            (
                "fixture-google",
                google,
                "provider_error",
                "provider response failed",
            ),
        ] {
            for api in [Api::Chat, Api::Messages] {
                let case = format!("{api:?} on {model}, stream {stream}");
                let upstream = Upstream::answering([answer.clone()]);
                let (seen, error) = call(&installed(&upstream), api, model, stream).await;
                // The start of a stream says nothing of how it went.
                assert!(seen.len() <= usize::from(stream), "{case}: {seen:?}");
                let expected = (
                    ProviderErrorSubkind::ServerError,
                    None,
                    Some(code.to_owned()),
                    message.to_owned(),
                );
                assert_eq!(provider_failure(error, &case), expected, "{case}");
            }
        }
    }
}

#[tokio::test]
async fn responses_and_gemini_callers_keep_a_failed_response_as_their_api_writes_it() {
    for stream in [false, true] {
        let answer = if stream {
            responses_stream(vec![responses_created()], responses_failed())
        } else {
            responses_failed().to_string()
        };
        let upstream = Upstream::answering([answer]);
        let router = installed(&upstream);
        let (seen, error) = call(&router, Api::Responses, "fixture-responses", stream).await;
        assert!(error.is_none(), "stream {stream}: {error:?}");
        let last = seen.last().unwrap();
        let response = if stream {
            assert_eq!(last["type"], "response.failed");
            &last["response"]
        } else {
            last
        };
        assert_eq!(response["status"], "failed", "stream {stream}");
        assert_eq!(response["error"]["code"], "fixture_busy", "stream {stream}");

        let malformed = gemini(json!([]), "MALFORMED_FUNCTION_CALL");
        let upstream = Upstream::answering([if stream {
            sse(&[malformed])
        } else {
            malformed.to_string()
        }]);
        let (seen, error) =
            call(&installed(&upstream), Api::Gemini, "fixture-gemini", stream).await;
        assert!(error.is_none(), "stream {stream}: {error:?}");
        assert_eq!(
            seen.last().unwrap()["candidates"][0]["finishReason"],
            "MALFORMED_FUNCTION_CALL",
            "stream {stream}"
        );
    }
}

#[tokio::test]
async fn a_failure_before_any_output_falls_back_to_the_next_host() {
    let messages = RouterCustomProtocol::Messages {
        api_version: "2023-06-01".into(),
        max_output_tokens: 64,
    };
    let failed = responses_failed();
    let cases = [
        (
            RouterCustomProtocol::Responses,
            false,
            failed.to_string(),
            vec![Api::Chat, Api::Messages],
        ),
        (
            RouterCustomProtocol::Responses,
            true,
            responses_stream(Vec::new(), failed),
            vec![Api::Chat, Api::Messages],
        ),
        // No client API writes a provider's `error` event as an answer.
        (
            messages,
            true,
            messages_error(false),
            vec![Api::Chat, Api::Messages, Api::Responses],
        ),
    ];
    for (protocol, stream, answer, apis) in cases {
        for api in apis {
            let case = format!("{api:?} on {protocol:?}, stream {stream}");
            let upstream = Upstream::answering([answer.clone(), chat_answer(stream, "stop")]);
            let (router, hosts) = two_hosts(protocol.clone(), &upstream);
            let (seen, error) = call(&router, api, HOSTED, stream).await;
            assert!(error.is_none(), "{case}: {error:?}");
            assert!(
                json!(seen).to_string().contains("ready"),
                "{case}: {seen:?}"
            );
            assert_eq!(upstream.providers(), hosts, "{case}");
        }
    }
}

#[tokio::test]
async fn a_failure_after_output_ends_the_stream_with_one_provider_error() {
    let busy = (
        ProviderErrorSubkind::ServiceUnavailable,
        Some(529),
        Some("overloaded_error".to_owned()),
        "anthropic: provider response failed".to_owned(),
    );
    let failed = (
        ProviderErrorSubkind::ServerError,
        None,
        Some("fixture_busy".to_owned()),
        "The fixture is busy.".to_owned(),
    );
    let every = [Api::Chat, Api::Messages, Api::Responses];
    for (model, answer, expected, apis) in [
        ("fixture-messages", messages_error(true), busy, &every[..]),
        (
            "fixture-responses",
            responses_stream(responses_text(), responses_failed()),
            failed,
            &every[..2],
        ),
    ] {
        for api in apis {
            let case = format!("{api:?} on {model}");
            let upstream = Upstream::answering([answer.clone()]);
            let (seen, error) = call(&installed(&upstream), *api, model, true).await;
            assert!(
                json!(seen).to_string().contains("Partial."),
                "{case}: {seen:?}"
            );
            assert!(
                !seen.iter().any(|event| event["type"] == "error"),
                "{case}: {seen:?}"
            );
            assert_eq!(provider_failure(error, &case), expected, "{case}");
        }
    }
}

#[tokio::test]
async fn a_completed_answer_whose_ending_nobody_has_named_ends_the_same_streamed_or_not() {
    for stream in [false, true] {
        let google = gemini(json!([{"text":"ready"}]), "NEW_REASON");
        let google = if stream {
            sse(&[google])
        } else {
            google.to_string()
        };
        for (model, answer) in [
            ("fixture-google", google),
            ("fixture-chat", chat_answer(stream, "new_reason")),
        ] {
            for api in [Api::Chat, Api::Messages] {
                let case = format!("{api:?} on {model}, stream {stream}");
                let upstream = Upstream::answering([answer.clone()]);
                let (seen, error) = call(&installed(&upstream), api, model, stream).await;
                assert!(error.is_none(), "{case}: {error:?}");
                assert!(
                    json!(seen).to_string().contains("ready"),
                    "{case}: {seen:?}"
                );
                match (api, stream) {
                    (Api::Chat, _) => {
                        // A client of the provider's own API reads what the provider sent.
                        let stop = if model == "fixture-chat" {
                            "new_reason"
                        } else {
                            "stop"
                        };
                        assert!(
                            seen.iter()
                                .any(|part| part["choices"][0]["finish_reason"] == stop),
                            "{case}: {seen:?}"
                        );
                    }
                    (_, false) => assert_eq!(seen[0]["stop_reason"], "end_turn", "{case}"),
                    (_, true) => {
                        let ending = seen.iter().find(|part| part["type"] == "message_delta");
                        assert_eq!(ending.unwrap()["delta"]["stop_reason"], "end_turn");
                        assert_eq!(seen.last().unwrap()["type"], "message_stop", "{case}");
                    }
                }
            }
        }
    }
}

#[tokio::test]
async fn a_stream_cut_short_for_a_reason_nobody_has_named_ends_at_its_length() {
    for details in [json!({"reason":"new_reason"}), Value::Null] {
        let body = responses_body("incomplete", json!({"incomplete_details":details}));
        for api in [Api::Chat, Api::Messages] {
            let answer = responses_stream(vec![responses_created()], body.clone());
            let upstream = Upstream::answering([answer]);
            let (seen, error) = call(&installed(&upstream), api, "fixture-responses", true).await;
            let case = format!("{api:?} {details}: {seen:?}");
            assert!(error.is_none(), "{case}: {error:?}");
            let stop = match api {
                Api::Chat => seen
                    .iter()
                    .find_map(|part| part["choices"][0]["finish_reason"].as_str()),
                _ => seen
                    .iter()
                    .find_map(|part| part["delta"]["stop_reason"].as_str()),
            };
            assert!(matches!(stop, Some("length" | "max_tokens")), "{case}");
        }
    }
}

/// One Chat turn that offers a tool: the text, the calls and how the turn ended.
async fn chat_turn(
    router: &Router,
    messages: &[Value],
    stream: bool,
) -> Result<(String, Vec<Value>, String), Error> {
    let body = json!({"model":"fixture-google","messages":messages,"tools":[{"type":"function",
        "function":{"name":"lookup","parameters":{"type":"object","properties":{}}}}]});
    let choices: Vec<Value> = if stream {
        let mut chunks = router.chat().completions().stream(body);
        let mut choices = Vec::new();
        while let Some(chunk) = chunks.next().await {
            choices.extend(json!(chunk?)["choices"].as_array().unwrap().clone());
        }
        choices
    } else {
        let reply = json!(router.chat().completions().create(body).await?);
        reply["choices"].as_array().unwrap().clone()
    };
    let part = |choice: &Value| choice[if stream { "delta" } else { "message" }].clone();
    let text = choices
        .iter()
        .filter_map(|choice| part(choice)["content"].as_str().map(str::to_owned))
        .collect();
    let calls = choices
        .iter()
        .filter_map(|choice| part(choice)["tool_calls"].as_array().cloned())
        .flatten()
        .filter(|call| call["id"].is_string())
        .collect();
    let stop = choices
        .iter()
        .filter_map(|choice| choice["finish_reason"].as_str())
        .collect();
    Ok((text, calls, stop))
}

#[tokio::test]
async fn text_around_a_signed_gemini_call_reaches_a_chat_caller_who_can_send_the_turn_back() {
    let text = |text: &str| json!({"text":text});
    let signed = |id: &str| json!({"functionCall":{"id":id,"name":"lookup","args":{}},"thoughtSignature":"cHJpdmF0ZQ=="});
    for parts in [
        json!([text("Looking it up. "), signed("one"), text("One moment.")]),
        json!([signed("one"), text("Looking it up. One moment.")]),
        json!([
            text("Looking it up. "),
            signed("one"),
            text("One "),
            {"functionCall":{"id":"two","name":"lookup","args":{}}},
            text("moment.")
        ]),
    ] {
        for stream in [false, true] {
            let case = format!("{parts}, stream {stream}");
            let answer = |parts: &Value| {
                let body = gemini(parts.clone(), "STOP");
                if stream {
                    sse(&[body])
                } else {
                    body.to_string()
                }
            };
            let upstream = Upstream::answering([answer(&parts), answer(&json!([text("Done.")]))]);
            let reports = Arc::new(Mutex::new(Vec::new()));
            let heard = reports.clone();
            let options = RequestOptions {
                on_response_projection_report: Some(Arc::new(move |report| {
                    heard.lock().unwrap().push(json!(report));
                })),
                ..Default::default()
            };
            let router = installed(&upstream).with_options(options);
            let user = json!({"role":"user","content":"Use lookup"});
            let (said, calls, stop) = chat_turn(&router, std::slice::from_ref(&user), stream)
                .await
                .unwrap_or_else(|error| panic!("{case}: {error:?}"));
            assert_eq!(said, "Looking it up. One moment.", "{case}");
            assert_eq!(stop, "tool_calls", "{case}");
            if !stream {
                // Chunks keep the order they arrived in, so only a buffered reply has a change to report.
                let reports = json!(*reports.lock().unwrap()).to_string();
                assert!(
                    reports.contains("provider.degradation.chat.block_order_changed"),
                    "{case}: {reports}"
                );
            }

            let calls: Vec<Value> = calls
                .iter()
                .map(|call| json!({"id":call["id"],"type":"function","function":{"name":"lookup","arguments":"{}"}}))
                .collect();
            let mut turn = vec![
                user,
                json!({"role":"assistant","content":said,"tool_calls":calls}),
            ];
            turn.extend(
                calls
                    .iter()
                    .map(|call| json!({"role":"tool","tool_call_id":call["id"],"content":"found"})),
            );
            let (said, ..) = chat_turn(&router, &turn, stream)
                .await
                .unwrap_or_else(|error| panic!("{case}: {error:?}"));
            assert_eq!(said, "Done.", "{case}");
            let sent = upstream.sent.lock().unwrap();
            let contents = sent[1].body["contents"].as_array().unwrap();
            let model = contents.iter().find(|turn| turn["role"] == "model");
            assert_eq!(model.unwrap()["parts"], parts, "{case}");
        }
    }
}

#[tokio::test]
async fn strict_refuses_to_move_text_a_signed_gemini_call_interrupted() {
    let parts = json!([
        {"functionCall":{"id":"one","name":"lookup","args":{}},"thoughtSignature":"cHJpdmF0ZQ=="},
        {"text":"One moment."}
    ]);
    let upstream = Upstream::answering([gemini(parts, "STOP").to_string()]);
    let router = installed(&upstream)
        .with_options(RequestOptions::default().fidelity(FidelityPolicy::Strict));
    let user = json!({"role":"user","content":"Use lookup"});
    let error = chat_turn(&router, &[user], false).await.err();
    assert_refused(error, "strict");
}
