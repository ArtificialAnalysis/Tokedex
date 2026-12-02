//! Native Chat passthrough ownership, shared by encoding and input admission.
use serde_json::{Map, Value};
use std::sync::Arc;
use tokedex_core::{
    canonical_execution::{CanonicalClient, ChatProjection},
    errors::RouterError,
};

pub(crate) fn bags<'a>(
    request: &'a Value,
    dialect: &str,
    host: &str,
) -> Vec<(String, &'a Map<String, Value>)> {
    let mut result = Vec::new();
    let other = request.pointer("/providerOptions/other");
    let mut add = |location: &str, namespace: &str, value: Option<&'a Value>| {
        if let Some(values) = value.and_then(Value::as_object) {
            result.push((
                format!(
                    "$.{location}[{}]",
                    serde_json::to_string(namespace).expect("namespace")
                ),
                values,
            ));
        }
    };
    match dialect {
        "google.generate-content" => {
            add(
                "providerOptions.other",
                "google",
                other.and_then(|v| v.get("google")),
            );
            add(
                "extensions",
                "google.gemini",
                request.pointer("/extensions/google.gemini"),
            );
        }
        "openai.chat-completions" => {
            let namespace = chat_bag_namespace(request, host);
            add(
                "providerOptions.other",
                namespace,
                other.and_then(|v| v.get(namespace)),
            );
        }
        _ => {}
    }
    result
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
    dialect: &str,
    host: &str,
    field: &str,
) -> Option<(String, &'a Value)> {
    bags(request, dialect, host)
        .into_iter()
        .rev()
        .find_map(|(path, values)| {
            values.get(field).map(|value| {
                (
                    format!("{path}[{}]", serde_json::to_string(field).expect("field")),
                    value,
                )
            })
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

fn without_bags(request: &Value, dialect: &str) -> Value {
    let mut clean = request.clone();
    if let Some(other) = clean
        .pointer_mut("/providerOptions/other")
        .and_then(Value::as_object_mut)
    {
        match dialect {
            "openai.chat-completions" => other.clear(),
            "google.generate-content" => {
                other.remove("google");
            }
            _ => {}
        }
    }
    if dialect == "google.generate-content"
        && let Some(extensions) = clean.get_mut("extensions").and_then(Value::as_object_mut)
    {
        extensions.remove("google.gemini");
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
            let mut body = encode(&without_bags(&effective, &encoded_dialect))?;
            for (_, values) in bags(request, &encoded_dialect, &encoded_host) {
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
    if let Some(existing) = bags(&request, dialect, host)
        .into_iter()
        .next()
        .map(|(_, values)| values)
    {
        values.extend(existing.clone());
    }
    if !values.is_empty() {
        request["providerOptions"]["other"][namespace] = Value::Object(values);
    }
    Ok(request)
}
