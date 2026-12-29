//! Whose fault it is when a client API cannot hold a provider's answer.
//!
//! A tool run nobody asked for is the provider's doing, so it is an invalid provider response and
//! never the caller's mistake. Any other loss keeps its own error.
use crate::config::CallOptions;
use crate::error::invalid_response;
use serde_json::Value;
use std::collections::BTreeSet;
use std::sync::{Arc, OnceLock};
use tokedex_core::errors::RouterError;
use tokedex_core::ir::{
    CanonicalInput, CanonicalResponseRequest, CanonicalStreamEvent, JsonObject, OutputItem,
    StreamEvent, ToolDefinition,
};

const DETAIL: &str = "response holds a tool run the request did not ask for";

/// The tools one call asked for, and the provider that answered it.
pub struct RequestedTools {
    model: String,
    declared: BTreeSet<String>,
    /// Raw fields enable tools of the provider's own, whose items cannot be told apart.
    raw: bool,
    provider: Arc<OnceLock<String>>,
}

impl RequestedTools {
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
        Self {
            model: request.model.clone(),
            declared: declared(request),
            raw: sends_raw_tools(request),
            provider,
        }
    }

    /// The error for an answer the client API could not hold.
    pub fn encoding_error<'a>(
        &self,
        error: RouterError,
        output: impl IntoIterator<Item = &'a OutputItem>,
    ) -> RouterError {
        let theirs = matches!(error, RouterError::FidelityError(_))
            && !self.raw
            && output.into_iter().any(|item| self.unrequested(item));
        if !theirs {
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

    /// The error for a stream event the client API could not hold.
    pub fn event_error(&self, error: RouterError, event: &CanonicalStreamEvent) -> RouterError {
        match &event.event {
            StreamEvent::OutputItemAdded(event) | StreamEvent::OutputItemDone(event) => {
                self.encoding_error(error, [&*event.item])
            }
            StreamEvent::ResponseCompleted(event) | StreamEvent::ResponseIncomplete(event) => {
                self.encoding_error(error, &event.response.output)
            }
            _ => error,
        }
    }

    fn unrequested(&self, item: &OutputItem) -> bool {
        let item = serde_json::to_value(item).unwrap_or_default();
        let native = item["nativeType"].as_str();
        let kinds = match (item["type"].as_str(), item["dialect"].as_str()) {
            // Claude's hosted tools have no canonical declaration: only raw fields enable them.
            (Some("opaque"), Some("anthropic.messages")) => {
                return native.is_some_and(|kind| {
                    kind.ends_with("_tool_use") || kind.ends_with("_tool_result")
                });
            }
            (Some("opaque"), _) => [native, item["data"]["type"].as_str()],
            (kind, _) => [kind, None],
        };
        let families: Vec<_> = kinds
            .into_iter()
            .flatten()
            .filter_map(declarations)
            .collect();
        !families.is_empty()
            && !families
                .iter()
                .any(|family| family.iter().any(|tool| self.declared.contains(*tool)))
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

/// The type of every tool the request declares, wherever its list is.
fn declared(request: &CanonicalResponseRequest) -> BTreeSet<String> {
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
        .filter_map(|tool| tool["type"].as_str().map(str::to_owned))
        .collect()
}

fn sends_raw_tools(request: &CanonicalResponseRequest) -> bool {
    let names_tools =
        |bag: &JsonObject| bag.contains_key("tools") || bag.contains_key("mcp_servers");
    let options = request.provider_options.as_ref();
    let other = options
        .and_then(|options| options.get("other"))
        .and_then(Value::as_object);
    let servers =
        options.and_then(|options| options.get("anthropic")?.get("mcpServers")?.as_array());
    servers.is_some_and(|servers| !servers.is_empty())
        || other.is_some_and(|bags| bags.values().filter_map(Value::as_object).any(names_tools))
        || request
            .extensions
            .as_ref()
            .is_some_and(|bags| bags.values().any(names_tools))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokedex_core::errors::ProviderErrorSubkind;

    fn reported(fields: Value, item: Value) -> RouterError {
        let mut request = json!({"model": "fixture-model", "input": "Say ready."});
        for (name, value) in fields.as_object().expect("fields") {
            request[name] = value.clone();
        }
        let request = serde_json::from_value(request).expect("request");
        let tools = RequestedTools::observe(&request, &mut CallOptions::default());
        let item: OutputItem = serde_json::from_value(item).expect("item");
        tools.encoding_error(
            tokedex_codecs::canonical::unsupported("$.output", "fixture"),
            [&item],
        )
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
            assert!(
                matches!(
                    &error,
                    RouterError::Provider {
                        subkind: ProviderErrorSubkind::ServerError,
                        invalid_response: true,
                        ..
                    }
                ),
                "{error:?}"
            );
        }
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
