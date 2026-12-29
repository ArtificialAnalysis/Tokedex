//! A refusal names everything the caller must change. A provider pin's refusal
//! recommends only providers with a key here that admit the request as sent,
//! so following it never meets that provider's own refusal; a member's
//! refusal names every setting it refuses, so removing one never meets the
//! next.
//!
//! The authorities are the parity corpus's invented catalogues. Which member
//! refuses and which admits is read from the corpus cases that pin them.
use async_trait::async_trait;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::FidelityPolicy;
use tokedex_core::provider::RequestContext;
use tokedex_core::transport::{HttpRequest, HttpResponse, HttpTransport};
use tokedex_core::types::ChatRequest;
use tokedex_engine::{CallOptions, EngineError, EngineOptions, ProviderNotServed};
mod common;
use common::FixtureEngine;

/// Counts native calls; every refusal here comes before one.
#[derive(Default)]
struct Dispatches(AtomicUsize);
#[async_trait]
impl HttpTransport for Dispatches {
    async fn send(&self, _: HttpRequest, _: RequestContext) -> Result<HttpResponse, RouterError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(HttpResponse::bytes(500, "{}"))
    }
}

fn corpus(path: &str) -> Value {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../conformance/parity");
    serde_json::from_str(&std::fs::read_to_string(root.join(path)).unwrap()).unwrap()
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
        Value::Array(items) => {
            Value::Array(items.iter().map(|item| expand(item, shared)).collect())
        }
        other => other.clone(),
    }
}

/// A corpus case's authority, its public model, its pin, and each member of
/// the model's Group as (provider, credential name).
struct Case {
    authority: Value,
    model: String,
    pin: Vec<String>,
    keyed: Vec<String>,
    members: Vec<(String, String)>,
}

fn case(id: &str) -> Case {
    let case = corpus(&format!("cases/{id}.json"));
    let packed = corpus("authorities.v1.json");
    let authority = expand(
        &packed["authorities"][case["authority"].as_str().unwrap()],
        &packed["shared"],
    );
    let step = &case["steps"][0];
    let model = step["body"]["model"].as_str().unwrap().to_owned();
    let deployment = |id: &Value| {
        authority["deployments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|deployment| &deployment["deploymentId"] == id)
            .unwrap()
            .clone()
    };
    let members = authority["deploymentGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|group| group["publicModelId"] == model.as_str())
        .unwrap()["deploymentIds"]
        .as_array()
        .unwrap()
        .iter()
        .map(deployment)
        .map(|deployment| {
            (
                deployment["providerId"].as_str().unwrap().to_owned(),
                deployment["credentialResolverRef"]["reference"]
                    .as_str()
                    .unwrap()
                    .to_owned(),
            )
        })
        .collect();
    let strings = |value: &Value| -> Vec<String> {
        value
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item.as_str().unwrap().to_owned())
            .collect()
    };
    Case {
        model,
        pin: strings(&step["providers"]),
        keyed: case["credentials"]
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect(),
        members,
        authority,
    }
}

impl Case {
    /// The provider of the member whose credential `keys` holds.
    fn provider_keyed_by(&self, key: &str) -> String {
        self.members
            .iter()
            .find(|(_, credential)| credential == key)
            .unwrap()
            .0
            .clone()
    }

    fn engine(&self, keys: &[String]) -> (FixtureEngine, Arc<Dispatches>) {
        let keys = keys.to_vec();
        let dispatches = Arc::new(Dispatches::default());
        let engine = FixtureEngine::new(EngineOptions {
            authority: Some(self.authority.clone()),
            credentials: Some(Arc::new(move |name| {
                keys.iter()
                    .any(|key| key == name)
                    .then(|| "obvious-offline-fixture-key".to_owned())
            })),
            transport: Some(dispatches.clone()),
            ..Default::default()
        })
        .unwrap();
        (engine, dispatches)
    }

    /// One call on the case's model, pinned to `pin`, with a function tool
    /// and the given request controls.
    async fn call(
        &self,
        engine: &FixtureEngine,
        pin: &[String],
        fidelity: Option<FidelityPolicy>,
        controls: Value,
    ) -> EngineError {
        let mut request = json!({
            "model": self.model,
            "maxOutputTokens": 64,
            "messages": [{"role":"user","content":"Call lookup."}],
            "tools": [{"name":"lookup","description":"Look up a key.","parameters":{"type":"object","properties":{"key":{"type":"string"}},"required":["key"],"additionalProperties":false}}],
        });
        for (field, value) in controls.as_object().unwrap() {
            request[field] = value.clone();
        }
        engine
            .with_options(CallOptions {
                providers: Some(pin.to_vec()),
                fidelity,
                ..Default::default()
            })
            .chat_create(serde_json::from_value::<ChatRequest>(request).unwrap())
            .await
            .expect_err("refused before dispatch")
    }
}

fn not_served(error: EngineError) -> ProviderNotServed {
    match error {
        EngineError::ProviderNotServed(refused) => refused,
        other => panic!("expected ProviderNotServed, got {other:?}"),
    }
}

/// The paths a member's fidelity refusal names, in order.
fn refused_paths(error: &EngineError) -> Vec<String> {
    match error {
        EngineError::Router(error) => match error.as_ref() {
            RouterError::FidelityError(error) => error
                .issues
                .iter()
                .map(|issue| issue.path.clone())
                .collect(),
            other => panic!("expected a fidelity refusal, got {other:?}"),
        },
        other => panic!("expected a fidelity refusal, got {other:?}"),
    }
}

const NO_KEY_PIN: &str =
    "routing/a-pin-to-a-member-without-a-key-recommends-no-provider-that-refuses-the-request";
const EVERY_SETTING: &str =
    "forced-choice-effort/strict-create-on-the-member-names-every-setting-it-refuses";

#[tokio::test]
async fn the_ready_sibling_explains_why_a_group_cannot_serve_the_request() {
    let case = case(NO_KEY_PIN);
    // The first host refuses a forced choice. Only the second has a key,
    // and it accepts a forced choice but cannot honor adaptive thinking.
    let (provider, key) = &case.members[1];
    assert_eq!(&case.pin[0], provider);
    let (engine, dispatches) = case.engine(std::slice::from_ref(key));
    let providers = case
        .members
        .iter()
        .map(|(id, _)| id.clone())
        .collect::<Vec<_>>();
    let refusal = case
        .call(
            &engine,
            &providers,
            Some(FidelityPolicy::Strict),
            json!({"toolChoice":"required","reasoning":{"mode":"adaptive"}}),
        )
        .await;
    assert_eq!(refused_paths(&refusal), ["$.reasoning.mode"]);
    assert_eq!(dispatches.0.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_pin_to_a_provider_without_a_key_recommends_none_that_refuses_the_request_as_sent() {
    let case = case(NO_KEY_PIN);
    // The only keyed member refuses a forced tool choice; the pinned one has no key.
    let refusing = case.provider_keyed_by(&case.keyed[0]);
    assert!(!case.pin.contains(&refusing));
    let (engine, dispatches) = case.engine(&case.keyed);

    let forced = not_served(
        case.call(&engine, &case.pin, None, json!({"toolChoice":"required"}))
            .await,
    );
    assert_eq!(forced.requested, case.pin);
    assert!(forced.providers.is_empty(), "{forced:?}");
    assert!(
        forced
            .message
            .contains("Providers that can serve it here: none. The providers configured here refuse it as sent: "),
        "{}",
        forced.message
    );
    assert!(
        forced.message.contains("$.toolChoice"),
        "{}",
        forced.message
    );

    // A request that provider admits recommends it, and says nothing more.
    let free = not_served(case.call(&engine, &case.pin, None, json!({})).await);
    assert_eq!(free.providers, std::slice::from_ref(&refusing));
    assert!(
        free.message
            .ends_with(&format!("Providers that can serve it here: {refusing}.")),
        "{}",
        free.message
    );
    assert_eq!(dispatches.0.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_pin_refusal_recommends_only_the_keyed_providers_that_admit_the_request() {
    let case = case(NO_KEY_PIN);
    let refusing = case.provider_keyed_by(&case.keyed[0]);
    let admitting = case.pin[0].clone();
    // Every member has a key; the pin names a provider of this catalogue
    // that does not serve the model.
    let keys: Vec<String> = case
        .members
        .iter()
        .map(|(_, credential)| credential.clone())
        .collect();
    let elsewhere = case.authority["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|deployment| deployment["providerId"].as_str())
        .find(|provider| case.members.iter().all(|(member, _)| member != provider))
        .unwrap()
        .to_owned();
    let pin = vec![elsewhere];
    let (engine, dispatches) = case.engine(&keys);

    let forced = not_served(
        case.call(&engine, &pin, None, json!({"toolChoice":"required"}))
            .await,
    );
    assert_eq!(forced.providers, std::slice::from_ref(&admitting));
    assert!(
        !forced.message.contains("refuse it as sent"),
        "{}",
        forced.message
    );

    let mut both = vec![admitting, refusing];
    both.sort();
    let free = not_served(case.call(&engine, &pin, None, json!({})).await);
    assert_eq!(free.providers, both);
    assert_eq!(dispatches.0.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_member_refusal_names_every_setting_it_refuses() {
    let case = case(EVERY_SETTING);
    let (engine, dispatches) = case.engine(&case.keyed);
    let strict = Some(FidelityPolicy::Strict);
    let reasoning = json!({"effort":"high"});

    // Two refused settings: parallel_tool_calls: false, and reasoning with a forced choice.
    let both = case
        .call(
            &engine,
            &case.pin,
            strict,
            json!({"toolChoice":"required","parallelToolCalls":false,"reasoning":reasoning}),
        )
        .await;
    assert_eq!(
        refused_paths(&both),
        ["$.parallelToolCalls", "$.reasoning.effort"]
    );
    assert!(both.to_string().contains("$.parallelToolCalls"), "{both}");

    // Following that refusal on either setting meets no other.
    let effort = case
        .call(
            &engine,
            &case.pin,
            strict,
            json!({"toolChoice":"required","reasoning":reasoning}),
        )
        .await;
    assert_eq!(refused_paths(&effort), ["$.reasoning.effort"]);
    let parallel = case
        .call(
            &engine,
            &case.pin,
            strict,
            json!({"parallelToolCalls":false,"reasoning":reasoning}),
        )
        .await;
    assert_eq!(refused_paths(&parallel), ["$.parallelToolCalls"]);
    assert_eq!(dispatches.0.load(Ordering::SeqCst), 0);
}
