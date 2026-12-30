//! Fields the router has no name for, and raw ones the target API has no place for. It can't tell
//! what one asks for, so it never leaves one out without a word.
//!
//! A Responses host is sent what a Responses caller added. Everywhere else the place decides. In a
//! setting, such as a tool or the output format, the field may ask for a capability, so it is
//! refused. In the conversation it is far more often a client's own label, or a provider's field
//! echoed back: best effort sends the message without it and names it in the report, and strict
//! refuses. The TypeScript reference is `codecs/src/shared/unknown-fields.ts`.
use crate::request_fields::unsent_raw_fields;
use crate::request_issues::RESPONSES;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use tokedex_core::ir::{Fidelity, FidelityIssue, unsupported};

pub(crate) const FEATURE: &str = "input.unknown_field";
/// The one path a compiled degradation decision can name.
const PATH: &str = "$.input";
const NAME: &str = "unknown field";
/// Where the Chat decoder lists the unknown fields of a conversation: no target takes one, so it
/// keeps only their paths.
pub(crate) const LISTED: &str = "tokedex.unknown-fields";
/// Codex labels its requests with this field, which asks the model nothing.
const LABEL: &str = "client_metadata";
/// A report travels in a header, so it names each kind of place once and few names.
const MAX_NAMED: usize = 16;

/// The distinct paths of unknown fields, as found. Every position is left open, so a field on each
/// message is one entry.
#[derive(Default)]
pub(crate) struct Paths {
    seen: BTreeSet<String>,
    found: Vec<String>,
}

impl Paths {
    /// Adds the field `name` of the place `owner`, whose positions are written `[*]`.
    pub(crate) fn add(&mut self, owner: &str, name: &str) {
        let plain = (1..=64).contains(&name.len())
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_.$-".contains(&byte));
        self.insert(format!("{owner}.{}", if plain { name } else { "?" }));
    }

    fn insert(&mut self, path: String) {
        if self.seen.insert(path.clone()) {
            self.found.push(path);
        }
    }

    pub(crate) fn found(self) -> Vec<String> {
        self.found
    }
}

/// The raw Responses fields at a place. One set to null asks for nothing.
fn raw_fields(node: &Value) -> impl Iterator<Item = &String> {
    node.pointer("/extensions/openai.responses")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(_, value)| !value.is_null())
        .map(|(name, _)| name)
}

/// The refusal of each unknown field in a setting, for a target that speaks another API.
pub(crate) fn setting_issues(request: &Value, target: &str) -> Vec<FidelityIssue> {
    let mut places = vec![
        (request, "$".to_owned()),
        (&request["text"], "$.text".into()),
        (&request["reasoning"], "$.reasoning".into()),
    ];
    // The other APIs leave out or refuse the whole cache hint. Claude is sent its own form of it.
    if target == crate::item_status::target("anthropic.messages").0 {
        places.push((&request["promptCache"], "$.promptCache".into()));
    }
    for (index, tool) in request["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        // The other kinds of tool have checks of their own.
        if matches!(tool["type"].as_str(), Some("function" | "custom")) {
            places.push((tool, format!("$.tools[{index}]")));
        }
    }
    places
        .into_iter()
        .flat_map(|(node, path)| raw_fields(node).map(move |name| (path.clone(), name)))
        .filter(|(path, name)| !(path == "$" && *name == LABEL))
        .map(|(path, name)| {
            unsupported(
                &format!("{path}.extensions.{RESPONSES}.{name}"),
                &format!("raw Responses field {name}"),
                Some(&format!(
                    "Only the Responses API is sent this field. {target} has none for it."
                )),
            )
        })
        .collect()
}

/// The refusal of a raw field put where nothing reads it, or of one that contradicts the call.
pub(crate) fn unread_issues(request: &Value, dialect: &str) -> Vec<FidelityIssue> {
    // The settings whose own fields each API is sent one by one, so that no raw field of theirs
    // is. An option of another provider is refused whole.
    let places: &[&str] = match dialect {
        RESPONSES => &["providerOptions", "providerOptions.openai"],
        "anthropic.messages" => &["providerOptions", "providerOptions.anthropic"],
        "openai.chat-completions" => &["providerOptions", "providerOptions.openai"],
        "google.generate-content" => &["providerOptions", "providerOptions.google"],
        _ => &[],
    };
    let asks = |place: &str| {
        let holder = place.split('.').fold(request, |node, key| &node[key]);
        let spaces = holder["extensions"].as_object();
        spaces
            .into_iter()
            .flatten()
            .filter_map(|(_, fields)| fields.as_object())
            .any(|fields| fields.values().any(|value| !value.is_null()))
    };
    let mut issues: Vec<_> = places
        .iter()
        .filter(|place| asks(place))
        .map(|place| {
            unsupported(
                &format!("$.{place}.extensions"),
                "raw fields nothing reads",
                Some("Raw fields are sent only from the `extensions` of the request itself, or of an item, a tool or a setting the API takes them on."),
            )
        })
        .collect();
    match dialect {
        RESPONSES | "anthropic.messages"
            if request["extensions"][dialect].get("stream").is_some() =>
        {
            issues.push(unsupported(
                &format!("$.extensions.{dialect}.stream"),
                "raw stream field",
                Some(CALL_SETS_DELIVERY),
            ));
        }
        "openai.chat-completions" => {
            let raw = request["extensions"]["openai.chat"].as_object();
            for (name, _) in raw
                .into_iter()
                .flatten()
                .filter(|(_, value)| !value.is_null())
            {
                issues.push(unsupported(
                    &format!("$.extensions.openai.chat.{name}"),
                    &format!("raw Chat Completions field {name}"),
                    Some("A Chat Completions host is sent the raw fields in `providerOptions.other`, under its provider's name."),
                ));
            }
        }
        "google.generate-content" => issues.extend(gemini_part_issues(request)),
        _ => {}
    }
    issues
}

/// Whether a raw `stream` asks for the answer in another way than the call does. The client sends
/// the call's own.
pub(crate) fn contradicts_the_call(request: &Value, stream: &Value) -> bool {
    !stream.is_null() && stream.as_bool() != Some(request["stream"] == true)
}

/// A raw `stream` among the residual options that contradicts the call. Best effort serves the
/// request without it. One in the request's `extensions` is refused.
pub(crate) fn overridden_stream_issues(
    request: &Value,
    dialect: &str,
    host: &str,
) -> Vec<FidelityIssue> {
    let family = match dialect {
        "openai.chat-completions" => "openai",
        "anthropic.messages" => "anthropic",
        _ => return Vec::new(),
    };
    crate::chat_scope::bags(request, dialect, host)
        .into_iter()
        .filter(|(location, _, fields)| {
            *location == "providerOptions.other"
                && fields
                    .get("stream")
                    .is_some_and(|stream| contradicts_the_call(request, stream))
        })
        .map(|(location, name, _)| {
            let mut issue = unsupported(
                &format!("$.{location}.{name}.stream"),
                "raw stream field",
                Some(CALL_SETS_DELIVERY),
            );
            if request["fidelity"] == "best_effort" {
                issue.code = Some(format!("provider.{family}.raw_stream_omitted"));
                issue.fidelity = Fidelity::LosslessTransform;
            }
            issue
        })
        .collect()
}

const CALL_SETS_DELIVERY: &str = "The call sets how the answer is delivered: use the streaming method, or `stream` on the request.";

/// The refusal of a raw field on an attachment that has no reviewed meaning on Gemini's Part.
fn gemini_part_issues(request: &Value) -> Vec<FidelityIssue> {
    let mut issues = Vec::new();
    for (item, path) in crate::pathed_items::pathed_items(request) {
        for list in ["content", "output"] {
            for (index, part) in item[list].as_array().into_iter().flatten().enumerate() {
                let video = part["type"] == "input_video";
                if !video
                    && !matches!(
                        part["type"].as_str(),
                        Some("input_image" | "input_file" | "input_audio")
                    )
                {
                    continue;
                }
                let raw = part["extensions"]["google.gemini"].as_object();
                if let Some((name, _)) = raw.into_iter().flatten().find(|(name, _)| {
                    *name != "mediaResolution" && (*name != "videoMetadata" || !video)
                }) {
                    issues.push(unsupported(
                        &format!("{path}.{list}[{index}].extensions.google.gemini.{name}"),
                        if video {
                            "Gemini video part field"
                        } else {
                            "Gemini media part field"
                        },
                        None,
                    ));
                }
            }
        }
    }
    issues
}

/// The issue for the unknown fields of the conversation this target is not sent. A raw field in the
/// API's own name that it has no place for is one of them.
pub(crate) fn conversation_issue(
    request: &Value,
    code: &str,
    target: &str,
    dialect: &str,
) -> Option<FidelityIssue> {
    let mut paths = Paths::default();
    for path in request["extensions"][LISTED]["paths"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        paths.insert(path.into());
    }
    for field in ["instructions", "input"] {
        if dialect == RESPONSES {
            break;
        }
        let own = format!("$.{field}[*]");
        for item in request[field].as_array().into_iter().flatten() {
            let parts: &[&str] = match item["type"].as_str() {
                Some("message") => &["content"],
                Some("reasoning") => &["content", "summary"],
                Some("function_call_output" | "custom_tool_call_output") => &["output"],
                Some("function_call" | "custom_tool_call") => &[],
                _ => continue,
            };
            let mut note = |place: &str, node: &Value, path: &str| {
                let kind = node["type"].as_str().unwrap_or_default();
                // An item's status has a note of its own.
                for name in raw_fields(node)
                    .filter(|name| *name != "status")
                    .chain(unsent_raw_fields(dialect, place, node, kind))
                {
                    paths.add(path, name);
                }
            };
            note("item", item, &own);
            for part_field in parts {
                for part in item[*part_field].as_array().into_iter().flatten() {
                    note("part", part, &format!("{own}.{part_field}[*]"));
                }
            }
        }
    }
    let mut named = paths.found();
    if named.is_empty() {
        return None;
    }
    let more = match named.len().saturating_sub(MAX_NAMED) {
        0 => String::new(),
        more => format!(" and {more} more"),
    };
    named.truncate(MAX_NAMED);
    let reason = format!("{target} has no field for {}{more}.", named.join(", "));
    Some(FidelityIssue {
        code: Some(code.into()),
        related_paths: Some(named),
        ..unsupported(PATH, NAME, Some(&reason))
    })
}

/// [`conversation_issue`] for a dialect whose profile the catalogue carries.
pub(crate) fn dialect_issue(request: &Value, dialect: &str) -> Option<FidelityIssue> {
    let (target, family) = crate::item_status::target(dialect);
    conversation_issue(
        request,
        &format!("provider.degradation.{family}.unknown_field_omitted"),
        if dialect == RESPONSES {
            "The Responses API"
        } else {
            target
        },
        dialect,
    )
}

pub(crate) fn degradation(code: &str, target: &str) -> Value {
    json!({
        "code": code,
        "when": {"all": [FEATURE]},
        "path": PATH,
        "namesRelatedPaths": true,
        "feature": NAME,
        "action": "omit",
        "semantic": "operational",
        "source": FEATURE,
        "target": "provider_default",
        "reason": format!("{target} has no field for this, so the conversation is sent without it.")
    })
}
