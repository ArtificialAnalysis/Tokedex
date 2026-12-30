//! Whose fault it is when a client API cannot hold a provider's answer.
//!
//! The caller is told of a limit of that API only for output the request asked for. Whatever else
//! the provider sent is the provider's doing, so the answer is an invalid provider response and
//! never the caller's mistake.
use crate::config::CallOptions;
use crate::error::invalid_response;
use crate::tool_admission::{native_google, sends_raw_tools};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeSet;
use std::sync::{Arc, OnceLock};
use tokedex_codecs::canonical::names_caller;
use tokedex_codecs::gemini_server_tools;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{
    CanonicalInput, CanonicalResponseRequest, CanonicalStreamEvent, OutputItem, StreamEvent,
    ToolDefinition,
};

const DETAIL: &str = "response holds output the request did not ask for";

/// The output one call asked for, and the provider that answered it.
pub struct RequestedOutput {
    model: String,
    declared: BTreeSet<String>,
    /// Gemini's own tools the request enables.
    gemini: Vec<&'static str>,
    audio: bool,
    compaction: bool,
    /// Raw fields enable tools of the provider's own, whose items cannot be told apart.
    raw: bool,
    provider: Arc<OnceLock<String>>,
}

impl RequestedOutput {
    /// Read the request before it is served, and hear from `options` who serves it.
    pub fn observe(request: &CanonicalResponseRequest, options: &mut CallOptions) -> Self {
        let provider = Arc::new(OnceLock::new());
        let (heard, observer) = (provider.clone(), options.on_served.take());
        options.on_served = Some(Arc::new(move |served| {
            let _ = heard.set(served.provider.clone());
            if let Some(observer) = &observer {
                observer(served);
            }
        }));
        let tools = declared(request);
        Self {
            model: request.model.clone(),
            gemini: tools
                .iter()
                .any(native_google)
                .then_some("googleSearch")
                .into_iter()
                .collect(),
            declared: tools
                .iter()
                .filter_map(|tool| tool["type"].as_str().map(str::to_owned))
                .collect(),
            audio: request
                .modalities
                .as_ref()
                .is_some_and(|kinds| kinds.iter().any(|kind| kind == "audio")),
            compaction: request
                .context_management
                .as_ref()
                .is_some_and(|edits| !edits.is_empty()),
            raw: sends_raw_tools(
                &serde_json::to_value(&request.provider_options).unwrap_or_default(),
                &serde_json::to_value(&request.extensions).unwrap_or_default(),
            ),
            provider,
        }
    }

    /// The error for an answer the client API could not hold.
    pub fn encoding_error<'a>(
        &self,
        error: RouterError,
        output: impl IntoIterator<Item = &'a OutputItem>,
    ) -> RouterError {
        self.report(error, output)
    }

    /// The error for a stream event the client API could not hold.
    pub fn event_error(&self, error: RouterError, event: &CanonicalStreamEvent) -> RouterError {
        match &event.event {
            StreamEvent::OutputItemAdded(event) | StreamEvent::OutputItemDone(event) => {
                self.report(error, [&*event.item])
            }
            StreamEvent::ContentPartAdded(event) => self.report(error, [&event.part]),
            StreamEvent::ResponseCompleted(event) | StreamEvent::ResponseIncomplete(event) => {
                self.report(error, &event.response.output)
            }
            _ => error,
        }
    }

    fn report(
        &self,
        error: RouterError,
        output: impl IntoIterator<Item = impl Serialize>,
    ) -> RouterError {
        let caller = !matches!(error, RouterError::FidelityError(_))
            || self.raw
            || output
                .into_iter()
                .all(|item| self.asked_for(&serde_json::to_value(item).unwrap_or_default()));
        if caller {
            return error;
        }
        let provider = self.provider.get().map_or("provider", String::as_str);
        let mut failure = invalid_response(
            provider,
            &self.model,
            &format!("{provider}: upstream {DETAIL}"),
        );
        if let RouterError::Provider {
            client_safe_detail, ..
        } = &mut failure
        {
            *client_safe_detail = Some(DETAIL.into());
        }
        failure
    }

    /// Whether the request asked for an item, or a part of one. Any may be answered with text,
    /// reasoning and calls to the caller's own tools.
    fn asked_for(&self, item: &Value) -> bool {
        if gemini_server_tools::is_item(item) {
            return gemini_server_tools::tool_of(item)
                .map_or(!self.gemini.is_empty(), |tool| self.gemini.contains(&tool));
        }
        let declares = |tool: &str| self.declared.contains(tool);
        match item["type"].as_str().unwrap_or_default() {
            "reasoning" | "output_text" | "refusal" | "reasoning_text" => true,
            "output_audio" => self.audio,
            "message" => item["content"]
                .as_array()
                .is_none_or(|parts| parts.iter().all(|part| self.asked_for(part))),
            // Only a tool in a namespace has its name, and only a program of the provider's own is
            // a call's caller.
            "function_call" | "custom_tool_call" => {
                (item["namespace"].is_null() || declares("namespace"))
                    && (!names_caller(item) || declares("programmatic"))
            }
            "compaction" | "context_compaction" => self.compaction,
            kind => {
                let native = (kind == "opaque" && item["dialect"] == "openai.responses")
                    .then(|| [item["nativeType"].as_str(), item["data"]["type"].as_str()]);
                native
                    .unwrap_or([Some(kind), None])
                    .into_iter()
                    .flatten()
                    .filter_map(declarations)
                    .any(|tools| tools.iter().any(|tool| declares(tool)))
            }
        }
    }
}

/// What a request declares to get each kind of tool item that is not a function or custom call.
fn declarations(item: &str) -> Option<&'static [&'static str]> {
    Some(match item {
        "code_interpreter_call" => &["code_interpreter"],
        "image_generation_call" => &["image_generation"],
        "web_search_call" => &["web_search", "web_search_preview"],
        "file_search_call" => &["file_search"],
        "computer_call" | "computer_call_output" => &["computer", "computer_use_preview"],
        "mcp_call" | "mcp_list_tools" | "mcp_approval_request" | "mcp_approval_response" => {
            &["mcp"]
        }
        "local_shell_call" | "local_shell_call_output" => &["local_shell"],
        "shell_call" | "shell_call_output" => &["function_shell"],
        "apply_patch_call" | "apply_patch_call_output" => &["apply_patch"],
        "tool_search_call" | "tool_search_output" => &["tool_search"],
        "program" | "program_output" => &["programmatic"],
        _ => return None,
    })
}

/// Every tool the request declares, wherever its list is.
fn declared(request: &CanonicalResponseRequest) -> Vec<Value> {
    let mut listed: Vec<Value> = request
        .tools
        .as_ref()
        .into_iter()
        .flatten()
        .map(|tool: &ToolDefinition| serde_json::to_value(tool).unwrap_or_default())
        .collect();
    if let CanonicalInput::Items(items) = &request.input {
        use tokedex_core::ir::InputItemKind::{AdditionalTools, ToolSearchOutput};
        for item in items {
            if let AdditionalTools(item) | ToolSearchOutput(item) = &item.item {
                listed.extend(
                    item.fields
                        .get("tools")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .cloned(),
                );
            }
        }
    }
    listed
        .iter()
        .flat_map(|tool| {
            let members = (tool["type"] == "namespace")
                .then(|| tool.pointer("/config/tools").and_then(Value::as_array))
                .flatten();
            std::iter::once(tool).chain(members.into_iter().flatten())
        })
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokedex_core::errors::ProviderErrorSubkind;

    fn observed(fields: &Value) -> RequestedOutput {
        let mut request = json!({"model": "fixture-model", "input": "Say ready."});
        for (name, value) in fields.as_object().expect("fields") {
            request[name] = value.clone();
        }
        let request = serde_json::from_value(request).expect("request");
        RequestedOutput::observe(&request, &mut CallOptions::default())
    }
    fn unsupported() -> RouterError {
        tokedex_codecs::canonical::unsupported("$.output", "fixture")
    }
    fn reported(fields: Value, item: Value) -> RouterError {
        let item: OutputItem = serde_json::from_value(item).expect("item");
        observed(&fields).encoding_error(unsupported(), [&item])
    }
    fn providers_fault(error: &RouterError) -> bool {
        matches!(
            error,
            RouterError::Provider {
                subkind: ProviderErrorSubkind::ServerError,
                invalid_response: true,
                ..
            }
        )
    }
    fn said(part: Value) -> Value {
        json!({"type": "message", "id": "msg_1", "role": "assistant", "content": [part], "assistantMessageId": "msg_1"})
    }
    fn called(field: &str, value: Value) -> Value {
        let mut call = json!({"type": "function_call", "id": "fc_1", "callId": "call_1", "callIdSource": "provider",
            "name": "lookup", "arguments": "{}", "assistantMessageId": "msg_1"});
        call[field] = value;
        call
    }
    /// A Part one of Gemini's own tools made.
    fn gemini(kind: &str, body: Value) -> Value {
        json!({"type": "opaque", "id": "item_1", "dialect": "google.gemini", "nativeType": kind, "data": {kind: body}})
    }
    fn interpreter() -> Value {
        json!({"type": "code_interpreter_call", "id": "ci_1"})
    }
    fn opaque(dialect: &str, kind: &str) -> Value {
        json!({"type": "opaque", "id": "item_1", "dialect": dialect, "nativeType": kind, "data": {"type": kind}})
    }

    #[test]
    fn a_tool_run_nobody_asked_for_is_an_invalid_provider_response() {
        for (fields, item) in [
            (json!({}), interpreter()),
            (json!({}), opaque("anthropic.messages", "server_tool_use")),
            (json!({}), opaque("openai.responses", "mcp_list_tools")),
            (json!({"tools": [{"type": "web_search"}]}), interpreter()),
        ] {
            let error = reported(fields, item);
            assert!(providers_fault(&error), "{error:?}");
        }
    }

    /// Each kind of output is the caller's only where the request asked for that kind.
    #[test]
    fn output_is_the_callers_only_where_the_request_asked_for_its_kind() {
        let search = json!({"tools": [{"type": "web_search"}]});
        let program = json!({"type": "program", "callerId": "prog_1"});
        for (item, asked) in [
            (
                said(
                    json!({"type": "output_audio", "id": "au_1", "data": "AQID", "transcript": "Hi."}),
                ),
                json!({"modalities": ["text", "audio"]}),
            ),
            (
                json!({"type": "compaction", "id": "cmp_1", "encryptedContent": "fixture"}),
                json!({"contextManagement": [{"type": "compaction"}]}),
            ),
            (
                called("namespace", json!("workspace")),
                json!({"tools": [{"type": "namespace", "config": {"name": "workspace", "tools": []}}]}),
            ),
            (
                called("caller", program),
                json!({"tools": [{"type": "programmatic"}]}),
            ),
            (
                gemini("toolCall", json!({"toolType": "GOOGLE_SEARCH_WEB"})),
                json!({"tools": [{"type": "web_search", "extensions": {"google.generate-content": {"googleSearch": {}}}}]}),
            ),
        ] {
            let error = reported(search.clone(), item.clone());
            assert!(providers_fault(&error), "{item}: {error:?}");
            let error = reported(asked, item.clone());
            assert!(
                matches!(&error, RouterError::FidelityError(_)),
                "{item}: {error:?}"
            );
        }
        // Nothing asks for a picture in the middle of an answer, or for a run of code.
        for item in [
            said(
                json!({"type": "output_media", "modality": "image", "source": {"type": "url", "url": "https://fixture.invalid/a.png"}}),
            ),
            gemini(
                "executableCode",
                json!({"language": "PYTHON", "code": "print(1)"}),
            ),
        ] {
            assert!(providers_fault(&reported(search.clone(), item)));
        }
    }

    #[test]
    fn a_part_that_opens_in_a_stream_is_judged_as_the_whole_answer_is() {
        let event = |part: Value| -> CanonicalStreamEvent {
            serde_json::from_value(json!({"type": "response.content_part.added", "sequenceNumber": 1,
                "responseId": "resp_1", "itemId": "msg_1", "outputIndex": 0, "contentIndex": 0, "part": part}))
            .expect("event")
        };
        let request = observed(&json!({}));
        let picture = event(
            json!({"type": "output_media", "modality": "image", "source": {"type": "url", "url": "https://fixture.invalid/a.png"}}),
        );
        assert!(providers_fault(
            &request.event_error(unsupported(), &picture)
        ));
        let text = event(json!({"type": "output_text", "text": "", "annotations": []}));
        let error = request.event_error(unsupported(), &text);
        assert!(matches!(&error, RouterError::FidelityError(_)), "{error:?}");
    }

    #[test]
    fn an_answer_the_request_may_have_asked_for_keeps_its_own_error() {
        let tool = json!({"type": "code_interpreter", "container": "cntr_1"});
        let added =
            json!({"type": "additional_tools", "id": "at_1", "role": "developer", "tools": [tool]});
        let claude = opaque("anthropic.messages", "server_tool_use");
        for (fields, item) in [
            (json!({"tools": [tool]}), interpreter()),
            (json!({"input": [added]}), interpreter()),
            (
                json!({"providerOptions": {"other": {"fixture": {"tools": []}}}}),
                claude.clone(),
            ),
            (
                json!({"extensions": {"anthropic.messages": {"mcp_servers": []}}}),
                claude,
            ),
            (
                json!({}),
                json!({"type": "message", "id": "msg_1", "role": "assistant", "content": [], "assistantMessageId": "msg_1"}),
            ),
        ] {
            let error = reported(fields, item);
            assert!(matches!(&error, RouterError::FidelityError(_)), "{error:?}");
        }
    }
}
