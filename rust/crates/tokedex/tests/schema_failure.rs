//! A turn Anthropic ends with `schema_enforcement_failed` must be discarded whole. A Messages
//! caller is told so in the stop reason; other APIs must distinguish a partial reply from an unsafe call.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokedex::{
    CancellationToken, ClientDialect, Error, FidelityPhase, FidelityPolicy, RequestOptions, Router,
    RouterContinuationOptions, RouterCustomModel, RouterCustomProtocol, RouterError, RunEvent,
    RunOptions, RunRequest, StreamExt,
};
use tokedex_core::continuation::create_in_memory_continuation_lease_store;
use tokedex_core::observers::{LifecycleEvent, LifecycleStage};
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
use tokedex_engine::{
    ContinuationStoreError, ResponseContinuationStore, StoredResponse,
    create_in_memory_response_continuation_store,
};
use tokio::sync::Notify;

const MODEL: &str = "fixture/strict-agent";
const FAILED: &str = "schema_enforcement_failed";
const POLICIES: [FidelityPolicy; 2] = [FidelityPolicy::Strict, FidelityPolicy::BestEffort];

/// A body that stops after its first part until the test opens it, and says when it got there.
#[derive(Clone, Default)]
struct Gate {
    reached: Arc<Notify>,
    open: Arc<Notify>,
}

enum Reply {
    Status(u16),
    Body(Value),
    Stream(Vec<Value>),
    Gated(Vec<Value>, Gate, Vec<Value>),
}

#[derive(Default)]
struct Upstream {
    replies: Mutex<VecDeque<Reply>>,
    sent: Mutex<Vec<String>>,
}

fn sse(packets: &[Value]) -> String {
    packets
        .iter()
        .map(|packet| {
            format!(
                "event: {}\ndata: {packet}\n\n",
                packet["type"].as_str().unwrap()
            )
        })
        .collect()
}

#[async_trait]
impl HttpTransport for Upstream {
    async fn send(
        &self,
        request: HttpRequest,
        _: RequestContext,
    ) -> Result<HttpResponse, RouterError> {
        self.sent.lock().unwrap().push(request.provider);
        let reply = self.replies.lock().unwrap().pop_front();
        Ok(
            match reply.expect("no provider call beyond the scripted ones") {
                Reply::Status(status) => {
                    HttpResponse::bytes(status, r#"{"error":{"message":"fixture failure"}}"#)
                }
                Reply::Body(body) => HttpResponse::bytes(200, body.to_string()),
                Reply::Stream(packets) => HttpResponse::bytes(200, sse(&packets)),
                Reply::Gated(before, gate, after) => HttpResponse {
                    status: 200,
                    headers: BTreeMap::new(),
                    body: Box::pin(async_stream::stream! {
                        yield Ok(sse(&before).into());
                        gate.reached.notify_one();
                        gate.open.notified().await;
                        yield Ok(sse(&after).into());
                    }),
                },
            },
        )
    }
}

fn messages() -> RouterCustomProtocol {
    RouterCustomProtocol::Messages {
        api_version: "2023-06-01".into(),
        max_output_tokens: 64,
    }
}

fn hosted(provider: &str, protocol: RouterCustomProtocol) -> RouterCustomModel {
    RouterCustomModel::on_provider(MODEL, provider, "fixture-upstream").with_protocol(protocol)
}

/// An installed provider that can host a custom model on `protocol`.
fn host(protocol: &RouterCustomProtocol) -> String {
    let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
    catalogue.compiled()["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|deployment| {
            deployment["slots"].is_null() && deployment["nativeTransport"].is_null()
        })
        .filter_map(|deployment| deployment["providerId"].as_str().map(str::to_owned))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .find(|provider| {
            Router::builder()
                .credentials(Arc::new(|_| None))
                .custom_model(hosted(provider, protocol.clone()))
                .build()
                .is_ok()
        })
        .expect("an installed provider hosts custom models on this protocol")
}

/// A Messages host and a different Responses host.
fn hosts() -> &'static (String, String) {
    static HOSTS: std::sync::OnceLock<(String, String)> = std::sync::OnceLock::new();
    HOSTS.get_or_init(|| {
        let hosts = (host(&messages()), host(&RouterCustomProtocol::Responses));
        assert_ne!(hosts.0, hosts.1);
        hosts
    })
}

struct CountingStore(Arc<dyn ResponseContinuationStore>, Arc<AtomicUsize>);
#[async_trait]
impl ResponseContinuationStore for CountingStore {
    async fn get(&self, id: &str, now: u64) -> Option<StoredResponse> {
        self.0.get(id, now).await
    }
    async fn reserve(&self, id: &str, token: &str, expires_at: u64, now: u64) -> bool {
        self.0.reserve(id, token, expires_at, now).await
    }
    async fn renew(&self, id: &str, token: &str, expires_at: u64, now: u64) -> bool {
        self.0.renew(id, token, expires_at, now).await
    }
    async fn release(&self, id: &str, token: &str) {
        self.0.release(id, token).await;
    }
    async fn put(
        &self,
        id: &str,
        response: StoredResponse,
        now: u64,
    ) -> Result<(), ContinuationStoreError> {
        self.1.fetch_add(1, Ordering::SeqCst);
        self.0.put(id, response, now).await
    }
}

struct Fixture {
    router: Router,
    upstream: Arc<Upstream>,
    /// Usage of every completion the attempt observer heard.
    metered: Arc<Mutex<Vec<Value>>>,
    stored: Arc<AtomicUsize>,
}

/// The model on a Messages host, and beside it on a second provider's Responses API.
/// Calls prefer the Messages host unless a test orders them otherwise.
fn fixture(replies: Vec<Reply>) -> Fixture {
    let upstream = Arc::new(Upstream {
        replies: Mutex::new(replies.into()),
        ..Default::default()
    });
    let metered = Arc::new(Mutex::new(Vec::new()));
    let stored = Arc::new(AtomicUsize::new(0));
    let heard = metered.clone();
    let (on_messages, on_responses) = hosts();
    let router = Router::builder()
        .credentials(Arc::new(|name: &str| {
            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
        }))
        .transport(upstream.clone())
        .continuation(RouterContinuationOptions {
            store: Some(Arc::new(CountingStore(
                create_in_memory_response_continuation_store(),
                stored.clone(),
            ))),
            lease_store: Some(create_in_memory_continuation_lease_store()),
            owner_key: Some("fixture-owner".into()),
            ttl_ms: None,
        })
        .observer(Arc::new(move |event: &LifecycleEvent| {
            if let LifecycleEvent::Canonical { event, .. } = event
                && event.stage == LifecycleStage::Completion
            {
                let result = event.result.as_ref().expect("a completion has its result");
                heard.lock().unwrap().push(json!(result.responses[0].usage));
            }
        }))
        .custom_model(hosted(on_messages, messages()))
        .custom_model(hosted(on_responses, RouterCustomProtocol::Responses))
        .provider_order(MODEL, [on_messages, on_responses])
        .build()
        .unwrap();
    Fixture {
        router,
        upstream,
        metered,
        stored,
    }
}

fn start() -> Vec<Value> {
    vec![
        json!({"type":"message_start","message":{"id":"msg-fixture","type":"message","role":"assistant","model":"fixture-upstream","content":[],"usage":{"input_tokens":7,"output_tokens":0}}}),
    ]
}
fn text(index: u64) -> Vec<Value> {
    vec![
        json!({"type":"content_block_start","index":index,"content_block":{"type":"text","text":""}}),
        json!({"type":"content_block_delta","index":index,"delta":{"type":"text_delta","text":"Partial."}}),
        json!({"type":"content_block_stop","index":index}),
    ]
}
fn interrupted(index: u64) -> Vec<Value> {
    vec![
        json!({"type":"content_block_start","index":index,"content_block":{"type":"tool_use","id":format!("call-{index}"),"name":"lookup","input":{}}}),
        json!({"type":"content_block_delta","index":index,"delta":{"type":"input_json_delta","partial_json":"{\"city\":"}}),
    ]
}
fn completed(index: u64) -> Vec<Value> {
    let mut call = interrupted(index);
    call.push(json!({"type":"content_block_delta","index":index,"delta":{"type":"input_json_delta","partial_json":"\"Oslo\"}"}}));
    call.push(json!({"type":"content_block_stop","index":index}));
    call
}
fn ending(reason: &str) -> Vec<Value> {
    vec![
        json!({"type":"message_delta","delta":{"stop_reason":reason,"stop_sequence":null},"usage":{"output_tokens":5}}),
        json!({"type":"message_stop"}),
    ]
}
fn streamed(blocks: Vec<Vec<Value>>, reason: &str) -> Reply {
    Reply::Stream([start(), blocks.concat(), ending(reason)].concat())
}
fn call_block() -> Value {
    json!({"type":"tool_use","id":"call-0","name":"lookup","input":{"city":"Oslo"}})
}
/// Anthropic leaves an interrupted call out of a buffered reply.
fn buffered(content: Value) -> Reply {
    Reply::Body(
        json!({"id":"msg-fixture","type":"message","role":"assistant","model":"fixture-upstream",
        "content":content,"stop_reason":FAILED,"stop_sequence":null,"usage":{"input_tokens":7,"output_tokens":5}}),
    )
}

fn schema() -> Value {
    json!({"type":"object","properties":{"city":{"type":"string"}},"required":["city"],"additionalProperties":false})
}
fn responses_request(extra: Value) -> Value {
    let mut request = json!({"model":MODEL,"input":"Where?",
        "tools":[{"type":"function","name":"lookup","strict":true,"parameters":schema()}]});
    request
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    request
}
fn chat_request() -> Value {
    json!({"model":MODEL,"messages":[{"role":"user","content":"Where?"}],
        "tools":[{"type":"function","function":{"name":"lookup","strict":true,"parameters":schema()}}]})
}
fn messages_request() -> Value {
    json!({"model":MODEL,"max_tokens":32,"messages":[{"role":"user","content":"Where?"}],
        "tools":[{"name":"lookup","strict":true,"input_schema":schema()}]})
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Api {
    Chat,
    Responses,
    StoredResponses,
    Messages,
}

/// Every record the caller received, and the error that ended the call.
async fn call(router: &Router, api: Api, stream: bool) -> (Vec<Value>, Option<Error>) {
    async fn collect<T: serde::Serialize>(
        mut events: impl futures::Stream<Item = Result<T, Error>> + Unpin,
    ) -> (Vec<Value>, Option<Error>) {
        let mut seen = Vec::new();
        while let Some(event) = events.next().await {
            match event {
                Ok(event) => seen.push(json!(event)),
                Err(error) => return (seen, Some(error)),
            }
        }
        (seen, None)
    }
    fn reply<T: serde::Serialize>(result: Result<T, Error>) -> (Vec<Value>, Option<Error>) {
        match result {
            Ok(reply) => (vec![json!(reply)], None),
            Err(error) => (Vec::new(), Some(error)),
        }
    }
    let responses = || responses_request(json!({"store":api == Api::StoredResponses}));
    match (api, stream) {
        (Api::Chat, true) => collect(router.chat().completions().stream(chat_request())).await,
        (Api::Chat, false) => reply(router.chat().completions().create(chat_request()).await),
        (Api::Responses | Api::StoredResponses, true) => {
            collect(router.responses().stream(responses())).await
        }
        (Api::Responses | Api::StoredResponses, false) => {
            reply(router.responses().create(responses()).await)
        }
        (Api::Messages, true) => collect(router.messages().stream(messages_request())).await,
        (Api::Messages, false) => reply(router.messages().create(messages_request()).await),
    }
}

fn issues() -> Value {
    json!([{
        "path":"$.termination","feature":"Anthropic schema_enforcement_failed","fidelity":"unsupported",
        "reason":"The output never matched the request's schema, so the whole turn must be discarded, including any tool call in it. The turn was billed.",
    }])
}
fn assert_refused(error: Option<Error>, case: &str) {
    let Some(Error::Router(error)) = error else {
        panic!("{case}: expected a refusal, got {error:?}");
    };
    let RouterError::FidelityError(refusal) = *error else {
        panic!("{case}: expected a fidelity error, got {error:?}");
    };
    assert_eq!(refusal.phase, FidelityPhase::Response, "{case}");
    assert_eq!(json!(refusal.issues), issues(), "{case}");
}
fn assert_metered_once(fixture: &Fixture, case: &str, stored: bool) {
    assert_eq!(fixture.upstream.sent.lock().unwrap().len(), 1, "{case}");
    let metered = fixture.metered.lock().unwrap();
    assert_eq!(metered.len(), 1, "{case}");
    assert_eq!(metered[0]["inputTokens"], 7, "{case}");
    assert_eq!(metered[0]["outputTokens"], 5, "{case}");
    assert_eq!(
        fixture.stored.load(Ordering::SeqCst),
        usize::from(stored),
        "{case}"
    );
}
fn kinds(events: &[Value]) -> Vec<&str> {
    events
        .iter()
        .map(|event| event["type"].as_str().unwrap())
        .collect()
}
fn finishes_a_call(events: &[Value]) -> bool {
    events.iter().any(|event| {
        event["type"] == "response.function_call_arguments.done"
            || event["type"] == "response.output_item.done"
                && event["item"]["type"] == "function_call"
    })
}

#[tokio::test]
async fn a_messages_caller_receives_the_failed_turn_as_anthropic_sent_it() {
    for policy in POLICIES {
        let policed = |fixture: &Fixture| {
            fixture
                .router
                .with_options(RequestOptions::default().fidelity(policy))
        };
        let replied = fixture(vec![buffered(json!([call_block()]))]);
        let (reply, error) = call(&policed(&replied), Api::Messages, false).await;
        assert!(error.is_none(), "{error:?}");
        assert_eq!(reply[0]["stop_reason"], FAILED);
        assert_eq!(reply[0]["content"], json!([call_block()]));

        for reason in [FAILED, "max_tokens"] {
            let served = fixture(vec![streamed(vec![completed(0), interrupted(1)], reason)]);
            let (events, error) = call(&policed(&served), Api::Messages, true).await;
            assert!(error.is_none(), "{error:?}");
            let of = |kind: &str| -> Vec<&Value> {
                events
                    .iter()
                    .filter(|event| event["type"] == kind)
                    .collect()
            };
            assert_eq!(of("content_block_start").len(), 2);
            assert_eq!(
                of("content_block_delta").last().unwrap()["delta"]["partial_json"],
                "{\"city\":"
            );
            let stops = of("content_block_stop");
            assert_eq!(stops.len(), 1, "the interrupted block stays open");
            assert_eq!(stops[0]["index"], 0);
            assert_eq!(of("message_delta")[0]["delta"]["stop_reason"], reason);
            assert_eq!(events.last().unwrap()["type"], "message_stop");
            assert!(!json!(events).to_string().contains("x-tokedex-fidelity-v1"));
        }
    }
}

#[tokio::test]
async fn translated_schema_failures_are_incomplete_unless_the_turn_has_a_call() {
    let partial = json!([{"type":"text","text":"Partial."}]);
    for policy in POLICIES {
        for api in [Api::Chat, Api::Responses, Api::StoredResponses] {
            for (turn, stream, reply) in [
                ("a call", false, buffered(json!([call_block()]))),
                ("text", false, buffered(partial.clone())),
                ("nothing", false, buffered(json!([]))),
                ("a call", true, streamed(vec![completed(0)], FAILED)),
                (
                    "a call and an interrupted one",
                    true,
                    streamed(vec![completed(0), interrupted(1)], FAILED),
                ),
                (
                    "an interrupted call",
                    true,
                    streamed(vec![text(0), interrupted(1)], FAILED),
                ),
                ("text", true, streamed(vec![text(0)], FAILED)),
                ("nothing", true, streamed(Vec::new(), FAILED)),
            ] {
                let case = format!("{api:?} {policy:?} stream={stream}: {turn}");
                let fixture = fixture(vec![reply]);
                let router = fixture
                    .router
                    .with_options(RequestOptions::default().fidelity(policy));
                let (events, error) = call(&router, api, stream).await;
                if matches!(turn, "text" | "nothing") {
                    assert!(error.is_none(), "{case}: {error:?}");
                    let last = events.last().unwrap();
                    assert_eq!(
                        last["x-tokedex-fidelity-v1"]["degradations"]
                            .as_array()
                            .unwrap()
                            .last()
                            .unwrap()["source"],
                        FAILED,
                        "{case}"
                    );
                    if api == Api::Chat {
                        assert!(
                            events
                                .iter()
                                .any(|chunk| chunk["choices"][0]["finish_reason"] == "length")
                        );
                    } else {
                        let response = if stream { &last["response"] } else { last };
                        assert_eq!(
                            response["incomplete_details"]["reason"],
                            "max_output_tokens"
                        );
                    }
                    assert_metered_once(&fixture, &case, api == Api::StoredResponses);
                    continue;
                }
                assert_refused(error, &case);
                assert_metered_once(&fixture, &case, false);
                if api == Api::Chat {
                    assert!(
                        events
                            .iter()
                            .all(|chunk| chunk["choices"][0]["finish_reason"].is_null()),
                        "{case}: a Chat call is final only with a finish reason"
                    );
                } else {
                    assert!(!finishes_a_call(&events), "{case}: {events:?}");
                    assert!(!kinds(&events).contains(&"response.incomplete"), "{case}");
                }
            }
        }
    }
}

#[tokio::test]
async fn a_max_tokens_turn_with_an_interrupted_call_stays_an_ordinary_cut_short_reply() {
    for policy in POLICIES {
        let fixture = fixture(vec![streamed(vec![text(0), interrupted(1)], "max_tokens")]);
        let router = fixture
            .router
            .with_options(RequestOptions::default().fidelity(policy));
        let (events, error) = call(&router, Api::StoredResponses, true).await;
        assert!(error.is_none(), "{error:?}");
        assert!(!finishes_a_call(&events));
        let last = events.last().unwrap();
        assert_eq!(last["type"], "response.incomplete");
        assert_eq!(
            last["response"]["incomplete_details"]["reason"],
            "max_output_tokens"
        );
        assert_eq!(last["response"]["output"].as_array().unwrap().len(), 1);
        assert_eq!(
            fixture.stored.load(Ordering::SeqCst),
            1,
            "the turn can be continued"
        );
    }
}

fn responses_start() -> Vec<Value> {
    let item = |status: &str, arguments: &str| json!({"type":"function_call","id":"fc_fixture","call_id":"call-0","name":"lookup","status":status,"arguments":arguments});
    vec![
        json!({"type":"response.created","sequence_number":0,"response":{"id":"resp_fixture","object":"response","created_at":1,"model":"fixture-upstream","status":"in_progress","output":[]}}),
        json!({"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":item("in_progress","")}),
        json!({"type":"response.function_call_arguments.delta","sequence_number":2,"item_id":"fc_fixture","output_index":0,"delta":"{\"city\":\"Oslo\"}"}),
        json!({"type":"response.function_call_arguments.done","sequence_number":3,"item_id":"fc_fixture","output_index":0,"name":"lookup","arguments":"{\"city\":\"Oslo\"}"}),
        json!({"type":"response.output_item.done","sequence_number":4,"output_index":0,"item":item("completed","{\"city\":\"Oslo\"}")}),
    ]
}
fn responses_end() -> Vec<Value> {
    vec![
        json!({"type":"response.completed","sequence_number":5,"response":{"id":"resp_fixture","object":"response","created_at":1,"model":"fixture-upstream","status":"completed",
        "output":[{"type":"function_call","id":"fc_fixture","call_id":"call-0","name":"lookup","status":"completed","arguments":"{\"city\":\"Oslo\"}"}],
        "usage":{"input_tokens":7,"output_tokens":5,"total_tokens":12}}}),
    ]
}

/// What a Responses caller has while the provider is still busy after its first completed
/// call, and what it has at the end.
async fn around_the_gate(router: &Router, request: Value, gate: &Gate) -> (Vec<Value>, Vec<Value>) {
    let mut events = router.responses().stream(request);
    let mut seen = Vec::new();
    loop {
        tokio::select! {
            biased;
            event = events.next() => seen.push(json!(event.unwrap().unwrap())),
            () = gate.reached.notified() => break,
        }
    }
    let early = seen.clone();
    gate.open.notify_one();
    while let Some(event) = events.next().await {
        seen.push(json!(event.unwrap()));
    }
    (early, seen)
}

#[tokio::test]
async fn a_completed_call_waits_for_the_ending_only_while_a_messages_member_serves() {
    let (on_messages, on_responses) = hosts();
    let messages_first = [on_messages, on_responses];
    let responses_first = [on_responses, on_messages];
    let loose = json!({"tools":[{"type":"function","name":"lookup","parameters":schema()}]});
    let mut formatted = loose.clone();
    formatted["text"] =
        json!({"format":{"type":"json_schema","name":"answer","strict":true,"schema":schema()}});
    let mut unheld_order = None;
    for (case, extra, order, first_fails, messages_serves, held) in [
        ("no schema", loose, messages_first, false, true, false),
        ("strict tool", json!({}), messages_first, false, true, true),
        ("JSON schema", formatted, messages_first, false, true, true),
        (
            "another wire",
            json!({}),
            responses_first,
            false,
            false,
            false,
        ),
        (
            "failover to another wire",
            json!({}),
            messages_first,
            true,
            false,
            false,
        ),
        (
            "failover to Messages",
            json!({}),
            responses_first,
            true,
            true,
            true,
        ),
    ] {
        let gate = Gate::default();
        let mut replies = Vec::new();
        if first_fails {
            replies.push(Reply::Status(503));
        }
        replies.push(if messages_serves {
            Reply::Gated(
                [start(), text(0), completed(1)].concat(),
                gate.clone(),
                [text(2), completed(3), ending("tool_use")].concat(),
            )
        } else {
            Reply::Gated(responses_start(), gate.clone(), responses_end())
        });
        let fixture = fixture(replies);
        let router = fixture
            .router
            .with_options(RequestOptions::default().provider_order(order.map(String::as_str)));
        let (early, all) = around_the_gate(&router, responses_request(extra), &gate).await;
        assert!(
            kinds(&early).contains(&"response.function_call_arguments.delta"),
            "{case}: everything before the call completes streams live"
        );
        assert_eq!(
            finishes_a_call(&early),
            !held,
            "{case}: {:?}",
            kinds(&early)
        );
        assert!(finishes_a_call(&all), "{case}");
        assert_eq!(all.last().unwrap()["type"], "response.completed", "{case}");
        if messages_serves {
            let order: Vec<(String, Value)> = all
                .iter()
                .map(|event| {
                    let kind = event["type"].as_str().unwrap().to_owned();
                    (kind, event["sequence_number"].clone())
                })
                .collect();
            assert_eq!(
                *unheld_order.get_or_insert_with(|| order.clone()),
                order,
                "{case}: a good ending releases every event unchanged and in order"
            );
        }
    }
}

#[tokio::test]
async fn a_broken_or_cancelled_stream_drops_the_calls_it_held() {
    let before = || [start(), completed(0)].concat();
    let overloaded =
        json!({"type":"error","error":{"type":"overloaded_error","message":"fixture"}});
    for (case, reply) in [
        ("ended early", Reply::Stream(before())),
        (
            "failed",
            Reply::Stream([before(), vec![overloaded]].concat()),
        ),
    ] {
        let fixture = fixture(vec![reply]);
        let (events, error) = call(&fixture.router, Api::Responses, true).await;
        assert!(error.is_some(), "{case}");
        assert!(
            !events.is_empty() && !finishes_a_call(&events),
            "{case}: {events:?}"
        );
        assert_eq!(fixture.upstream.sent.lock().unwrap().len(), 1, "{case}");
    }

    let gate = Gate::default();
    let fixture = fixture(vec![Reply::Gated(before(), gate.clone(), Vec::new())]);
    let cancel = CancellationToken::new();
    let router = fixture
        .router
        .with_options(RequestOptions::default().cancel(cancel.clone()));
    let mut events = router.responses().stream(responses_request(json!({})));
    let mut seen = Vec::new();
    let error = loop {
        tokio::select! {
            biased;
            event = events.next() => match event.unwrap() {
                Ok(event) => seen.push(json!(event)),
                Err(error) => break error,
            },
            () = gate.reached.notified() => cancel.cancel(),
        }
    };
    assert!(matches!(error, Error::Router(error) if matches!(*error, RouterError::Network { .. })));
    assert!(!seen.is_empty() && !finishes_a_call(&seen), "{seen:?}");
}

fn counted_tool(calls: &Arc<AtomicUsize>) -> RunOptions {
    #[derive(serde::Deserialize, schemars::JsonSchema)]
    struct Place {
        city: String,
    }
    let calls = calls.clone();
    RunOptions {
        tools: vec![tokedex::tool::<Place, _, _, _, std::io::Error>(
            "lookup",
            "Look up a city.",
            move |place| {
                calls.fetch_add(1, Ordering::SeqCst);
                async move { Ok(place.city) }
            },
        )],
        ..Default::default()
    }
}
/// The run ends on its one failure, with no step, tool event or result before it.
fn assert_run_failed<R: std::fmt::Debug>(events: &[RunEvent<R>], case: &str) {
    let Some((RunEvent::RunFailed { error }, before)) = events.split_last() else {
        panic!("{case}: {events:?}");
    };
    assert_eq!(json!(error)["issues"], issues(), "{case}");
    assert!(
        before.iter().all(|event| matches!(
            event,
            RunEvent::ModelStarted { .. } | RunEvent::ModelDelta { .. }
        )),
        "{case}: {before:?}"
    );
}

#[tokio::test]
async fn a_failed_turn_cannot_supply_typed_output_even_when_its_text_parses() {
    #[derive(schemars::JsonSchema, serde::Deserialize)]
    struct Answer {
        _ready: bool,
    }
    for policy in POLICIES {
        let served = fixture(vec![buffered(
            json!([{"type":"text","text":r#"{"_ready":true}"#}]),
        )]);
        let router = served
            .router
            .with_options(RequestOptions::default().fidelity(policy));
        let result = tokedex::run_tools_with_output::<Answer>(
            &router,
            RunRequest::new(MODEL, "Ready?"),
            Default::default(),
        )
        .await
        .unwrap();
        assert!(matches!(result, tokedex::OutputRunResult::Incomplete(_)));
        assert_metered_once(&served, "typed output", false);
    }
}

#[tokio::test]
async fn a_tool_run_ends_on_a_failed_turn_without_running_its_calls() {
    for policy in POLICIES {
        for dialect in [
            None,
            Some(ClientDialect::ChatCompletions),
            Some(ClientDialect::Responses),
            Some(ClientDialect::Messages),
        ] {
            let case = format!("{dialect:?} {policy:?}");
            let calls = Arc::new(AtomicUsize::new(0));
            let request = || {
                let request = RunRequest::new(MODEL, "Where?").options(counted_tool(&calls));
                match dialect {
                    Some(dialect) => request.client_dialect_id(dialect),
                    None => request,
                }
            };
            let options = RequestOptions::default().fidelity(policy);
            for content in [
                json!([call_block()]),
                json!([{"type":"text","text":"Partial."}]),
            ] {
                let text_only = content[0]["type"] == "text";
                let replied = fixture(vec![buffered(content)]);
                let router = replied.router.with_options(options.clone());
                let result = tokedex::run_tools(&router, request()).await;
                if text_only {
                    let result = result.unwrap();
                    assert!(json!(result.final_response).to_string().contains(FAILED));
                    assert!(!json!(result.messages).to_string().contains("Partial."));
                } else {
                    assert_refused(result.err(), &case);
                }
                assert_metered_once(
                    &replied,
                    &case,
                    text_only && matches!(dialect, Some(ClientDialect::Responses)),
                );
            }
            for blocks in [
                vec![completed(0), interrupted(1)],
                vec![text(0), interrupted(1)],
                vec![text(0)],
            ] {
                let text_only = blocks.len() == 1;
                let served = fixture(vec![streamed(blocks, FAILED)]);
                let router = served.router.with_options(options.clone());
                let events: Vec<_> = tokedex::stream_tools(&router, request()).collect().await;
                if text_only {
                    let Some(RunEvent::RunCompleted { result }) = events.last() else {
                        panic!("{case}: {events:?}")
                    };
                    assert!(json!(result.final_response).to_string().contains(FAILED));
                } else {
                    assert_run_failed(&events, &case);
                }
                assert_metered_once(
                    &served,
                    &case,
                    text_only && matches!(dialect, Some(ClientDialect::Responses)),
                );
            }
            assert_eq!(calls.load(Ordering::SeqCst), 0, "{case}");
        }
    }
}

#[tokio::test]
async fn a_caller_routed_tool_run_ends_on_a_failed_turn_without_trying_another_route() {
    use tokedex_core::router::{Route, RouterConfig, create_router};
    for streaming in [false, true] {
        let case = format!("streaming={streaming}");
        let upstream = Arc::new(Upstream {
            replies: Mutex::new(VecDeque::from([if streaming {
                streamed(vec![completed(0), interrupted(1)], FAILED)
            } else {
                buffered(json!([call_block()]))
            }])),
            ..Default::default()
        });
        let route = || {
            let mut options = tokedex_anthropic::AnthropicOptions::new("fixture-key");
            options.transport = Some(upstream.clone());
            options.max_output_tokens = Some(64);
            Route {
                deployment_id: None,
                provider: Arc::new(tokedex_anthropic::anthropic(options).unwrap()),
                model: "fixture-upstream".into(),
                tags: None,
            }
        };
        let router = create_router(RouterConfig {
            routes: vec![route(), route()],
            ..Default::default()
        })
        .unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let options = counted_tool(&calls);
        if streaming {
            let events: Vec<_> = tokedex_core::run_stream::run_stream(
                &router,
                "Where?",
                options,
                Default::default(),
            )
            .collect()
            .await;
            assert_run_failed(&events, &case);
        } else {
            let error = tokedex_core::run::run(&router, "Where?", options, Default::default())
                .await
                .unwrap_err();
            assert_eq!(
                json!(error.to_data())["issues"],
                issues(),
                "{case}: {error}"
            );
        }
        assert_eq!(upstream.sent.lock().unwrap().len(), 1, "{case}");
        assert_eq!(calls.load(Ordering::SeqCst), 0, "{case}");
    }
}
