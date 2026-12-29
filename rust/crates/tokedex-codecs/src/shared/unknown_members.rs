//! The members inside what a model said that no client is sent.
//!
//! Providers add members to their answers over time. No client is sent one that Tokedex does not
//! read, because it may say what the operator pays. One inside what the model said could be
//! content, so the fidelity report names it. One anywhere else, such as in the usage, is left out
//! without a word. A member that is known to hold content, and that Tokedex cannot deliver, is a
//! loss.
//!
//! The places are those of TypeScript's `shared/unknown-members.ts`.

use serde_json::{Map, Value, json};

/// Where a canonical response keeps the paths, for the fidelity report alone.
pub const EXTENSION: &str = "tokedex.answer";

/// A place inside what the model said, and the members read there. Names are separated by spaces.
#[derive(Clone, Copy)]
pub(crate) struct Place {
    /// Its path from the answer or from one stream event. `[*]` is every entry of a list.
    at: &'static str,
    /// Its path in the finished answer, which a stream event can name otherwise.
    target: &'static str,
    known: &'static str,
    /// Members that hold content no answer of ours has a place for.
    undelivered: &'static str,
    /// The types read member by member, where one of another type is kept whole.
    types: &'static str,
}

const fn place(at: &'static str, target: &'static str, known: &'static str) -> Place {
    Place {
        at,
        target,
        known,
        undelivered: "",
        types: "",
    }
}

const fn chat(message: &'static str, undelivered: &'static str) -> [Place; 10] {
    const CHUNK: &str = "type text thinking signature closed";
    const INNER: &str = "type text";
    const CALL: &str = "index id type function extra_content";
    const FUNCTION: &str = "name arguments";
    const MESSAGE: &str = "choices[*].message";
    const CONTENT: &str = "choices[*].message.content[*]";
    const THINKING: &str = "choices[*].message.content[*].thinking[*]";
    const CALLS: &str = "choices[*].message.tool_calls[*]";
    const FUNCTIONS: &str = "choices[*].message.tool_calls[*].function";
    let whole = Place {
        undelivered,
        ..place(MESSAGE, MESSAGE, message)
    };
    [
        whole,
        place(CONTENT, CONTENT, CHUNK),
        place(THINKING, THINKING, INNER),
        place(CALLS, CALLS, CALL),
        place(FUNCTIONS, FUNCTIONS, FUNCTION),
        Place {
            at: "choices[*].delta",
            ..whole
        },
        place("choices[*].delta.content[*]", CONTENT, CHUNK),
        place("choices[*].delta.content[*].thinking[*]", THINKING, INNER),
        place("choices[*].delta.tool_calls[*]", CALLS, CALL),
        place(
            "choices[*].delta.tool_calls[*].function",
            FUNCTIONS,
            FUNCTION,
        ),
    ]
}

// `channel` labels the text beside it as reasoning or answer, which the member that holds the text
// says already.
pub(crate) const CHAT: [Place; 10] = chat(
    "role content refusal reasoning reasoning_content tool_calls channel",
    "annotations audio function_call",
);
/// For a host whose own search says what it did beside the message.
pub(crate) const CHAT_SEARCH: [Place; 10] = chat(
    "role content refusal reasoning reasoning_content tool_calls channel annotations server_tool_calls",
    "audio function_call",
);

const MESSAGES_BLOCK: Place = Place {
    types: "text thinking redacted_thinking tool_use",
    // `caller` says that the model made the call itself: no request this API takes lets code make
    // one.
    ..place(
        "content[*]",
        "content[*]",
        "type text citations thinking signature data id name input caller",
    )
};
pub(crate) const MESSAGES: [Place; 3] = [
    MESSAGES_BLOCK,
    Place {
        at: "content_block",
        ..MESSAGES_BLOCK
    },
    place(
        "delta",
        "content[*]",
        "type text thinking signature partial_json citation",
    ),
];

const fn responses(item: &'static str, content: &'static str, summary: &'static str) -> [Place; 3] {
    [
        Place {
            types: "message reasoning function_call function_call_output custom_tool_call \
                    custom_tool_call_output file_search_call web_search_call computer_call \
                    computer_call_output code_interpreter_call image_generation_call mcp_call \
                    mcp_list_tools mcp_approval_request mcp_approval_response local_shell_call \
                    local_shell_call_output shell_call shell_call_output apply_patch_call \
                    apply_patch_call_output tool_search_call tool_search_output additional_tools \
                    compaction context_compaction program program_output",
            ..place(
                item,
                "output[*]",
                "type id status role phase content summary encrypted_content created_by caller \
                 call_id name namespace arguments input output is_error queries results action \
                 actions pending_safety_checks acknowledged_safety_checks container_id code \
                 outputs result server_label error tools approval_request_id approve reason \
                 environment max_output_length operation execution fingerprint",
            )
        },
        place(content, "output[*].content[*]", RESPONSES_PART),
        place(summary, "output[*].summary[*]", "type text"),
    ]
}
const RESPONSES_PART: &str = "type text annotations logprobs refusal id data transcript expires_at";
const BUFFERED: [Place; 3] = responses("output[*]", "output[*].content[*]", "output[*].summary[*]");
const TERMINAL: [Place; 3] = responses(
    "response.output[*]",
    "response.output[*].content[*]",
    "response.output[*].summary[*]",
);
const ITEM: [Place; 3] = responses("item", "item.content[*]", "item.summary[*]");
pub(crate) const RESPONSES: [Place; 10] = [
    BUFFERED[0],
    BUFFERED[1],
    BUFFERED[2],
    TERMINAL[0],
    TERMINAL[1],
    TERMINAL[2],
    ITEM[0],
    ITEM[1],
    ITEM[2],
    place("part", "output[*].content[*]", RESPONSES_PART),
];
/// An event that names the item it adds to.
pub(crate) const RESPONSES_DELTA: [Place; 1] = [place(
    "",
    "output[*]",
    "type sequence_number response_id item_id output_index content_index summary_index \
     annotation_index item part annotation delta text refusal logprobs obfuscation name call_id \
     arguments input code",
)];

pub(crate) const COHERE: [Place; 8] = {
    const MESSAGE: &str = "role content tool_plan tool_calls citations";
    const CONTENT: &str = "type text thinking";
    const CALL: &str = "id type function";
    const FUNCTION: &str = "name arguments";
    [
        place("message", "message", MESSAGE),
        place("delta.message", "message", MESSAGE),
        place("message.content[*]", "message.content[*]", CONTENT),
        place("delta.message.content", "message.content[*]", CONTENT),
        place("message.tool_calls[*]", "message.tool_calls[*]", CALL),
        place("delta.message.tool_calls", "message.tool_calls[*]", CALL),
        place(
            "message.tool_calls[*].function",
            "message.tool_calls[*].function",
            FUNCTION,
        ),
        place(
            "delta.message.tool_calls.function",
            "message.tool_calls[*].function",
            FUNCTION,
        ),
    ]
};

pub(crate) const CONVERSE: [Place; 5] = {
    const CALL: &str = "toolUseId name input type";
    const CALLS: &str = "output.message.content[*].toolUse";
    const REASONING: &str = "output.message.content[*].reasoningContent.reasoningText";
    [
        place("output.message", "output.message", "role content"),
        place(CALLS, CALLS, CALL),
        place("start.toolUse", CALLS, CALL),
        place("delta.toolUse", CALLS, CALL),
        place(REASONING, REASONING, "text signature"),
    ]
};

pub(crate) const GEMINI: [Place; 1] = [place(
    "candidates[*].content",
    "candidates[*].content",
    "role parts",
)];

/// Null, an empty text and an empty list or object say nothing, as leaving it out does.
fn says_nothing(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::String(text) => text.is_empty(),
        Value::Array(entries) => entries.is_empty(),
        Value::Object(members) => members.is_empty(),
        _ => false,
    }
}

fn placed<'a>(value: &'a Value, path: &str) -> Vec<&'a Map<String, Value>> {
    let mut found = vec![value];
    for step in path.split('.').filter(|step| !step.is_empty()) {
        found = match step.strip_suffix("[*]") {
            Some(name) => found
                .into_iter()
                .filter_map(|entry| entry[name].as_array())
                .flatten()
                .collect(),
            None => found.into_iter().map(|entry| &entry[step]).collect(),
        };
    }
    found.into_iter().filter_map(Value::as_object).collect()
}

fn names(list: &str, name: &str) -> bool {
    list.split(' ').any(|known| known == name)
}

/// Collects the paths of the members inside what the model said that no client is sent.
#[derive(Default)]
pub(crate) struct UnknownMembers {
    unknown: Vec<String>,
    undelivered: Vec<String>,
}

impl UnknownMembers {
    /// Note those that `answer`, a whole answer or one stream event, holds in `places`.
    pub(crate) fn note(&mut self, answer: &Value, places: &[Place]) {
        for place in places {
            for members in placed(answer, place.at) {
                let kind = members.get("type").and_then(Value::as_str).unwrap_or("");
                if place.types.is_empty() || names(place.types, kind) {
                    self.note_members(members, place.known, place.undelivered, place.target);
                }
            }
        }
    }

    fn note_members(
        &mut self,
        members: &Map<String, Value>,
        known: &str,
        undelivered: &str,
        path: &str,
    ) {
        for (name, member) in members {
            if names(known, name) || says_nothing(member) {
                continue;
            }
            let found = if names(undelivered, name) {
                &mut self.undelivered
            } else {
                &mut self.unknown
            };
            let path = format!("$.{path}.{name}");
            if !found.contains(&path) {
                found.push(path);
            }
        }
    }

    /// `members` without those not known, which are noted.
    pub(crate) fn leave_out(
        &mut self,
        members: &Map<String, Value>,
        known: &str,
        path: &str,
    ) -> Map<String, Value> {
        self.note_members(members, known, "", path);
        members
            .iter()
            .filter(|(name, _)| names(known, name))
            .map(|(name, member)| (name.clone(), member.clone()))
            .collect()
    }

    /// Keep the paths on a finished canonical response, for the fidelity report.
    pub(crate) fn extend(&self, response: &mut Value) {
        let mut paths = Map::new();
        for (kind, found) in [
            ("unknown_members", &self.unknown),
            ("undelivered_content", &self.undelivered),
        ] {
            if !found.is_empty() {
                paths.insert(kind.into(), json!(found));
            }
        }
        if !paths.is_empty() {
            response["extensions"][EXTENSION] = Value::Object(paths);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notes_only_members_inside_what_the_model_said_that_say_something() {
        let mut found = UnknownMembers::default();
        found.note(
            &json!({"cost": 1, "choices": [{"timings": {"ms": 1}, "message": {
                "role": "assistant", "content": "ready", "mystery": "x", "blank": "", "none": null,
                "audio": {"data": "AA=="}, "annotations": [],
                "tool_calls": [{"id": "c", "function": {"name": "n", "hint": 1}}],
            }}]}),
            &CHAT,
        );
        let mut response = json!({});
        found.extend(&mut response);
        assert_eq!(
            response["extensions"][EXTENSION],
            json!({
                "unknown_members": [
                    "$.choices[*].message.mystery",
                    "$.choices[*].message.tool_calls[*].function.hint",
                ],
                "undelivered_content": ["$.choices[*].message.audio"],
            })
        );
    }

    #[test]
    fn names_a_streamed_member_by_its_place_in_the_finished_answer() {
        let mut found = UnknownMembers::default();
        found.note(
            &json!({"type": "content_block_delta", "delta": {"type": "text_delta", "hint": 1}}),
            &MESSAGES,
        );
        // A block of a type that is kept whole keeps its members too.
        found.note(
            &json!({"content_block": {"type": "server_tool_use", "hint": 1}}),
            &MESSAGES,
        );
        let mut response = json!({});
        found.extend(&mut response);
        assert_eq!(
            response["extensions"][EXTENSION],
            json!({"unknown_members": ["$.content[*].hint"]})
        );
    }
}
