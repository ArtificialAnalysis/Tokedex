//! The items and stream events of a Responses answer, read member by member.
//!
//! The canonical schema says which members each has. Each one takes our name for
//! it, and what only the provider or the caller defines, such as a shell action or
//! a schema, keeps its own spelling.
use crate::canonical::unsupported;
use crate::public_wire::{responses_image_source, responses_input_part, responses_read_tool};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::OnceLock;
use tokedex_catalogue::Catalogue;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::create_canonical_id;

/// Members Tokedex adds to an item, which no provider sends.
const OURS: &[&str] = &[
    "argumentsMalformed",
    "assistantMessageId",
    "callIdSource",
    "extensions",
    "idSource",
    "promptCacheBreakpoint",
    "providerState",
];
const RUNNING: &[&str] = &[
    "in_progress",
    "searching",
    "interpreting",
    "generating",
    "calling",
];
/// A hosted call opens with what identifies it. The rest arrives when it is known.
const IDENTITIES: &[&str] = &[
    "id",
    "type",
    "status",
    "callId",
    "serverLabel",
    "name",
    "execution",
];

pub(crate) fn wire_name(name: &str) -> String {
    name.chars()
        .flat_map(|c| {
            c.is_ascii_uppercase()
                .then_some('_')
                .into_iter()
                .chain([c.to_ascii_lowercase()])
        })
        .collect()
}

fn root() -> &'static Value {
    &Catalogue::canonical_ir().expect("installed canonical schema")["jsonSchema"]
}

/// The shapes a value may have, with every choice between choices opened up.
fn branches(schema: &'static Value) -> Vec<&'static Value> {
    if let Some(reference) = schema["$ref"].as_str() {
        let target = root().pointer(reference.trim_start_matches('#'));
        return branches(target.expect("a definition of the canonical schema"));
    }
    match schema["oneOf"]
        .as_array()
        .or_else(|| schema["anyOf"].as_array())
    {
        Some(choices) => choices.iter().flat_map(branches).collect(),
        None => vec![schema],
    }
}

fn describes(schema: &Value, value: &Value) -> bool {
    if value.is_array() {
        return schema["type"] == "array";
    }
    schema["type"] == "object"
        && schema["properties"]
            .as_object()
            .into_iter()
            .flatten()
            .all(|(name, member)| member.get("const").is_none_or(|only| value[name] == *only))
}

fn items() -> &'static BTreeMap<&'static str, Vec<&'static Value>> {
    static ITEMS: OnceLock<BTreeMap<&'static str, Vec<&'static Value>>> = OnceLock::new();
    ITEMS.get_or_init(|| {
        let mut found: BTreeMap<_, Vec<_>> = BTreeMap::new();
        for schema in branches(&root()["$defs"]["OutputItemSchema"]) {
            let kind = schema["properties"]["type"]["const"].as_str();
            found
                .entry(kind.expect("an item type"))
                .or_default()
                .push(schema);
        }
        found
    })
}

/// The members of each stream event, by the event's type.
pub(crate) fn response_events() -> &'static BTreeMap<&'static str, &'static Value> {
    static EVENTS: OnceLock<BTreeMap<&'static str, &'static Value>> = OnceLock::new();
    EVENTS.get_or_init(|| {
        branches(&root()["$defs"]["CanonicalStreamEventSchema"])
            .into_iter()
            .flat_map(|schema| {
                let kind = &schema["properties"]["type"];
                let kinds = kind["enum"].as_array().into_iter().flatten();
                kinds
                    .chain(kind.get("const"))
                    .filter_map(Value::as_str)
                    .map(move |kind| (kind, &schema["properties"]))
            })
            .collect()
    })
}

/// The item's own members, which for some depend on whose turn it is in.
fn item_schema(item: &Value) -> Option<&'static Value> {
    let choices = items().get(item["type"].as_str()?)?;
    let role = choices.iter().find(|schema| {
        schema["properties"]["role"]["enum"]
            .as_array()
            .is_some_and(|roles| roles.contains(&item["role"]))
    });
    role.or(choices.last()).copied()
}

fn requires(schema: &Value, name: &str) -> bool {
    schema["required"]
        .as_array()
        .is_some_and(|names| names.iter().any(|each| each == name))
}

pub(crate) fn known_output_type(kind: &str) -> bool {
    items().contains_key(kind)
}

/// Whether the item is part of an assistant message. A tool's result isn't.
pub(crate) fn in_assistant_message(item: &Value) -> bool {
    item_schema(item).is_some_and(|schema| {
        schema["properties"].get("assistantMessageId").is_some()
            && !(item["type"] == "tool_search_output" && item["execution"] != "server")
    })
}

/// Whether an optional member says nothing: a null or a word the item has no meaning for.
fn absent(value: &Value, member: &'static Value) -> bool {
    let choices = branches(member);
    match value {
        Value::Null => choices.iter().all(|choice| choice["type"] != "null"),
        Value::String(_) => choices.iter().all(|choice| {
            choice["enum"]
                .as_array()
                .is_some_and(|words| !words.contains(value))
        }),
        _ => false,
    }
}

/// What a provider sent, with each member the schema has under our name for it.
fn read_members(value: &Value, schema: &'static Value) -> Value {
    let Some(schema) = branches(schema)
        .into_iter()
        .find(|schema| describes(schema, value))
    else {
        return value.clone();
    };
    if let (Some(values), Some(each)) = (value.as_array(), schema.get("items")) {
        return Value::Array(
            values
                .iter()
                .map(|value| read_members(value, each))
                .collect(),
        );
    }
    let (Some(fields), Some(members)) = (value.as_object(), schema["properties"].as_object())
    else {
        return value.clone();
    };
    let read = members.iter().filter_map(|(name, member)| {
        let value = fields.get(&wire_name(name))?;
        (!OURS.contains(&name.as_str()) && (requires(schema, name) || !absent(value, member)))
            .then(|| (name.clone(), read_members(value, member)))
    });
    Value::Object(read.collect::<Map<_, _>>())
}

/// A citation as we name it, or the provider's own when it is of a kind we have no type for.
fn annotation(raw: &Value) -> Value {
    let or = |name: &str, missing: Value| raw.get(name).cloned().unwrap_or(missing);
    match raw["type"].as_str() {
        Some("url_citation") => {
            json!({"type":"url_citation","url":raw["url"],"title":or("title",json!("")),"startIndex":or("start_index",json!(0)),"endIndex":or("end_index",json!(0))})
        }
        Some("file_citation") => {
            json!({"type":"file_citation","fileId":raw["file_id"],"filename":or("filename",json!("")),"index":or("index",json!(0))})
        }
        _ => json!({"type":"provider_citation","dialect":"openai.responses","citation":raw}),
    }
}

/// Name what a text part cites as we do.
fn read_annotations(part: &mut Value, raw: &Value) {
    if part["type"] == "output_text" {
        let annotations = raw["annotations"].as_array().into_iter().flatten();
        part["annotations"] = annotations.map(annotation).collect();
    }
}

/// The assistant message an item belongs to. A tool's result closes the message
/// before it, so what follows `results` of them is a later message.
pub(crate) fn assistant_message_after(id: &str, results: usize) -> String {
    if results == 0 {
        id.to_owned()
    } else {
        format!("{id}_{results}")
    }
}

/// Whether a hosted call has yet to say what it does, so only its own fields can show it.
pub(crate) fn opening_call(raw: &Value, partial: bool) -> bool {
    let running = raw["status"]
        .as_str()
        .is_none_or(|status| RUNNING.contains(&status));
    let Some([schema]) = raw["type"]
        .as_str()
        .and_then(|kind| items().get(kind))
        .map(Vec::as_slice)
    else {
        return false;
    };
    partial
        && running
        && requires(schema, "assistantMessageId")
        && !["callIdSource", "content", "encryptedContent"]
            .iter()
            .any(|name| requires(schema, name))
        && schema["required"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .any(|name| {
                !IDENTITIES.contains(&name)
                    && !OURS.contains(&name)
                    && raw.get(wire_name(name)).is_none()
            })
}

/// One item of a Responses answer. Its text parts still need their logprobs read.
pub(crate) fn read_item(raw: &Value) -> Result<Value, RouterError> {
    let schema = item_schema(raw).ok_or_else(|| unsupported("$.output", "unknown item type"))?;
    let mut item = read_members(raw, schema);
    if schema["properties"]["role"].get("const").is_some() {
        item["role"] = json!("assistant");
    }
    // What an item says when it leaves out a member it has to have.
    for (name, empty) in [
        ("arguments", json!("")),
        ("content", json!([])),
        ("input", json!("")),
        ("maxOutputLength", Value::Null),
        ("pendingSafetyChecks", json!([])),
        ("summary", json!([])),
    ] {
        if requires(schema, name) && raw["type"] != "tool_search_call" && item[name].is_null() {
            item[name] = empty;
        }
    }
    if item.get("id").is_none() {
        item["id"] = json!(create_canonical_id(if raw["type"] == "reasoning" {
            "reasoning"
        } else {
            "item"
        }));
    }
    if let Some(parts) = item.get_mut("content").and_then(Value::as_array_mut) {
        for (part, raw) in parts
            .iter_mut()
            .zip(raw["content"].as_array().into_iter().flatten())
        {
            read_annotations(part, raw);
        }
    }
    match raw["type"].as_str() {
        // OpenAI gives this result one ID, which is its call's.
        Some("local_shell_call_output") if item.get("callId").is_none() => {
            item["callId"] = item["id"].clone();
        }
        Some("computer_call_output") => {
            item["output"] = json!({"source": responses_image_source(&raw["output"])?});
        }
        Some("function_call_output" | "custom_tool_call_output") => {
            if let Some(parts) = raw["output"].as_array() {
                let parts = parts.iter().map(responses_input_part);
                item["output"] = Value::Array(parts.collect::<Result<_, _>>()?);
            }
        }
        Some("tool_search_output" | "additional_tools") => {
            let tools = raw["tools"].as_array().into_iter().flatten();
            item["tools"] = Value::Array(tools.map(responses_read_tool).collect::<Result<_, _>>()?);
        }
        _ => {}
    }
    Ok(item)
}

/// A stream event's own members. An item or a whole response in it is still the provider's.
pub(crate) fn read_event(raw: &Value, members: &'static Value) -> Value {
    let names = members
        .as_object()
        .into_iter()
        .flat_map(|names| names.keys());
    // Padding hides the length of a stream's deltas and says nothing.
    let mut event: Map<_, _> = names
        .filter(|name| *name != "obfuscation")
        .filter_map(|name| Some((name.clone(), raw.get(wire_name(name))?.clone())))
        .collect();
    if let Some(raw) = raw.get("part") {
        let mut part = read_members(raw, &members["part"]);
        read_annotations(&mut part, raw);
        event.insert("part".into(), part);
    }
    if members.get("value").is_some()
        && let Some(said) = ["arguments", "input", "code"]
            .iter()
            .find_map(|name| raw.get(*name))
    {
        event.insert("value".into(), said.clone());
    }
    Value::Object(event)
}
