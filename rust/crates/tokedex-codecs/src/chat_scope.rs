//! Native Chat passthrough ownership, shared by encoding and input admission.
use serde_json::{Map, Value};
use std::sync::Arc;
use tokedex_core::{
    canonical_execution::{CanonicalClient, ChatProjection},
    errors::RouterError,
};

const CHAT: &str = "openai.chat-completions";

/// Raw provider fields, with where the caller put them and the name they go by there.
pub(crate) type Bag<'a> = (&'static str, &'a str, &'a Map<String, Value>);

/// The raw provider fields beside the canonical request, in the order they are sent.
pub(crate) fn bags<'a>(request: &'a Value, dialect: &'a str, host: &'a str) -> Vec<Bag<'a>> {
    let extension = crate::request_fields::raw_namespace(dialect);
    option_names(request, dialect, host)
        .into_iter()
        .map(|name| {
            let fields = &request["providerOptions"]["other"][name];
            ("providerOptions.other", name, fields)
        })
        // A Chat host is sent no raw field from there: each is refused by name.
        .chain(
            (dialect != CHAT).then(|| ("extensions", extension, &request["extensions"][extension])),
        )
        .filter_map(|(location, name, fields)| Some((location, name, fields.as_object()?)))
        .collect()
}

/// Refuse the raw controls a Group admits by their canonical fields, which these would bypass.
pub fn refuse_raw_chat_controls(request: &Value, host: &str) -> Result<(), RouterError> {
    let mut issues = Vec::new();
    let extension = request["extensions"]["openai.chat"]
        .as_object()
        .map(|fields| ("extensions", "openai.chat", fields));
    for (location, name, values) in bags(request, CHAT, host).into_iter().chain(extension) {
        for field in [
            "tools",
            "tool_choice",
            "parallel_tool_calls",
            "response_format",
        ] {
            if values.contains_key(field) {
                issues.push(tokedex_core::ir::unsupported(
                    &format!("$.{location}[{name:?}][{field:?}]"),
                    "raw control the Group admits by its canonical field",
                    None,
                ));
            }
        }
    }
    if issues.is_empty() {
        return Ok(());
    }
    Err(tokedex_core::errors::FidelityError::new(
        issues,
        tokedex_core::errors::FidelityPhase::Request,
    )
    .into())
}

/// Whose raw options a host reads: those under its own name, and those of the API it serves.
fn option_names<'a>(request: &Value, dialect: &str, host: &'a str) -> Vec<&'a str> {
    match dialect {
        CHAT => vec![chat_bag_namespace(request, host)],
        "anthropic.messages" => vec!["anthropic"],
        "google.generate-content" if host != "google" => vec!["google", host],
        _ => vec![host],
    }
}

/// The namespace of the one Chat bag the projection spreads: the host's own, else openai's.
pub(crate) fn chat_bag_namespace<'a>(request: &Value, host: &'a str) -> &'a str {
    if request
        .pointer("/providerOptions/other")
        .and_then(|v| v.get(host))
        .is_some_and(|v| !v.is_null())
    {
        host
    } else {
        "openai"
    }
}

pub(crate) fn winning<'a>(
    request: &'a Value,
    dialect: &'a str,
    host: &'a str,
    field: &str,
) -> Option<(String, &'a Value)> {
    bags(request, dialect, host)
        .into_iter()
        .rev()
        .find_map(|(location, name, values)| {
            let value = values.get(field)?;
            Some((format!("$.{location}[{name:?}][{field:?}]"), value))
        })
}

pub(crate) fn sent_request(request: &Value, dialect: &str, host: &str) -> Value {
    let replaced_chat = dialect == "openai.chat-completions"
        && winning(request, dialect, host, "messages").is_some();
    let replaced_contents = dialect == "google.generate-content"
        && winning(request, dialect, host, "contents").is_some();
    let replaced_system = dialect == "google.generate-content"
        && winning(request, dialect, host, "systemInstruction").is_some();
    let mut sent = request.clone();
    for (root, role) in [("input", "user"), ("instructions", "developer")] {
        let keep = |item: &Value| {
            let system = item["type"] == "message"
                && matches!(item["role"].as_str(), Some("system" | "developer"));
            !(replaced_chat || (system && replaced_system) || (!system && replaced_contents))
        };
        if let Some(items) = request[root].as_array() {
            sent[root] = Value::Array(items.iter().filter(|item| keep(item)).cloned().collect());
        } else if request[root].is_string()
            && !keep(&serde_json::json!({"type":"message", "role":role}))
        {
            if root == "input" {
                sent[root] = serde_json::json!([]);
            } else {
                sent.as_object_mut().expect("request").remove(root);
            }
        }
    }
    sent
}

fn without_bags(request: &Value, dialect: &str, host: &str) -> Value {
    let mut clean = request.clone();
    if let Some(other) = clean
        .pointer_mut("/providerOptions/other")
        .and_then(Value::as_object_mut)
    {
        if dialect == CHAT {
            other.clear();
        }
        for name in option_names(request, dialect, host) {
            other.remove(name);
        }
    }
    if dialect != CHAT
        && let Some(extensions) = clean.get_mut("extensions").and_then(Value::as_object_mut)
    {
        extensions.remove(crate::request_fields::raw_namespace(dialect));
    }
    clean
}

pub(crate) fn projection(client: &CanonicalClient, dialect: &str, host: &str) -> ChatProjection {
    let encode = client.encode.clone();
    let analyze = client.analyze.clone();
    let dialect = dialect.to_owned();
    let host = host.to_owned();
    let encoded_dialect = dialect.clone();
    let encoded_host = host.clone();
    let analysis_dialect = dialect.clone();
    let analysis_host = host.clone();
    let defaults_dialect = dialect.clone();
    let defaults_host = host.clone();
    ChatProjection {
        encode: Arc::new(move |request| {
            let effective = sent_request(request, &encoded_dialect, &encoded_host);
            let mut body = encode(&without_bags(&effective, &encoded_dialect, &encoded_host))?;
            for (_, _, values) in bags(request, &encoded_dialect, &encoded_host) {
                for (key, value) in values {
                    body[key] = value.clone();
                }
            }
            Ok(body)
        }),
        analyze: analyze.map(|analyze| {
            Arc::new(move |request: &Value| {
                analyze(&without_bags(
                    &sent_request(request, &analysis_dialect, &analysis_host),
                    &analysis_dialect,
                    &analysis_host,
                ))
            }) as tokedex_core::canonical_execution::RequestAnalysis
        }),
        prepare: Arc::new(move |request| Ok(sent_request(request, &dialect, &host))),
        native_defaults: Arc::new(move |request, defaults| {
            with_defaults(request, &defaults_dialect, &defaults_host, defaults)
        }),
    }
}

pub(crate) fn with_defaults(
    request: &Value,
    dialect: &str,
    host: &str,
    defaults: &Map<String, Value>,
) -> Result<Value, RouterError> {
    let mut request = request.clone();
    let namespace = if dialect == "google.generate-content" {
        "google"
    } else {
        host
    };
    let mut values = defaults.clone();
    let typed_namespace = if dialect == "google.generate-content" {
        "google"
    } else {
        "openai"
    };
    if let Some(typed) = request
        .get("providerOptions")
        .and_then(|options| options.get(typed_namespace))
        .and_then(Value::as_object)
    {
        for key in typed.keys() {
            let key = if dialect == "google.generate-content" {
                key.clone()
            } else {
                let mut wire = String::new();
                for character in key.chars() {
                    if character.is_uppercase() {
                        wire.push('_');
                        wire.extend(character.to_lowercase());
                    } else {
                        wire.push(character);
                    }
                }
                wire
            };
            values.remove(&key);
        }
    }
    let existing = bags(&request, dialect, host)
        .into_iter()
        .find(|(location, _, _)| *location == "providerOptions.other");
    // The caller's own fields keep the name the caller gave them, so a refusal can say it.
    let namespace = existing.map_or(namespace, |(_, name, _)| name).to_owned();
    if let Some((_, _, existing)) = existing {
        values.extend(existing.clone());
    }
    if !values.is_empty() {
        request["providerOptions"]["other"][namespace] = Value::Object(values);
    }
    Ok(request)
}
