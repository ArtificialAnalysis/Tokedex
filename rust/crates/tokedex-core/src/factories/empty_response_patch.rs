//! `empty_response_patch()` — a pre-submit [`Hook`] that swaps a placeholder
//! string into messages whose content is an empty/whitespace string.
//!
//! Port of `core/src/factories/empty-response-patch.ts`. The TS factory returns
//! a `PreSubmitHook` closure; the Rust analog returns an [`EmptyResponsePatch`]
//! value that implements the single-trait [`Hook`] (overriding only
//! [`Hook::on_pre_submit`]).
//!
//! Some providers 400 when a message has empty/whitespace content; swap in
//! a placeholder string.

use async_trait::async_trait;

use crate::errors::RouterError;
use crate::hooks::{Hook, HookCtx};
use crate::types::{ChatRequest, Message, MessageContent};

/// Which empty messages to patch.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum EmptyResponsePatchMode {
    /// Patch empty messages, but leave an empty assistant turn that carries tool
    /// calls untouched (the default). Per-provider quirks — e.g. "empty content
    /// with tool calls is fine on Anthropic, broken on OpenAI" — stay out of this
    /// generic factory.
    #[default]
    EmptyWithoutTools,
    /// Patch every empty message, even an assistant turn that carries tool calls.
    EmptyAlways,
}

/// Options for [`empty_response_patch`].
#[derive(Clone, Debug, Default)]
pub struct EmptyResponsePatchOptions {
    /// Which empty messages to patch. Defaults to
    /// [`EmptyResponsePatchMode::EmptyWithoutTools`].
    pub mode: Option<EmptyResponsePatchMode>,
    /// The placeholder string substituted for blank content. Defaults to
    /// `"(no text)"`.
    pub placeholder: Option<String>,
}

/// A pre-submit [`Hook`] that rewrites blank-string message content to a
/// placeholder. Build it with [`empty_response_patch`].
#[derive(Clone, Debug)]
pub struct EmptyResponsePatch {
    mode: EmptyResponsePatchMode,
    placeholder: String,
}

/// Build an [`EmptyResponsePatch`] hook from its options.
///
/// Mirrors the TS `emptyResponsePatch(opts)` factory: resolves the defaults
/// (`mode = empty_without_tools`, `placeholder = "(no text)"`) and returns a
/// [`Hook`] whose `on_pre_submit` swaps the placeholder into any message whose
/// content is an empty/whitespace string.
#[must_use]
pub fn empty_response_patch(opts: EmptyResponsePatchOptions) -> EmptyResponsePatch {
    EmptyResponsePatch {
        mode: opts.mode.unwrap_or_default(),
        placeholder: opts.placeholder.unwrap_or_else(|| "(no text)".to_owned()),
    }
}

#[async_trait]
impl Hook for EmptyResponsePatch {
    async fn on_pre_submit(
        &self,
        mut req: ChatRequest,
        _ctx: &HookCtx,
    ) -> Result<ChatRequest, RouterError> {
        // `ctx` is intentionally unused: the generic factory has no per-provider
        // quirks to consult on this path (the provider's own
        // `patch_empty_content` strategy method is applied elsewhere).
        let messages = std::mem::take(&mut req.messages);
        req.messages = patch_messages(messages, self.mode, &self.placeholder);
        Ok(req)
    }
}

/// Map [`maybe_patch`] over every message. (The TS keeps array identity when
/// nothing changes — a JS allocation micro-opt; owning the `Vec` here makes that
/// moot, the result is identical.)
fn patch_messages(
    messages: Vec<Message>,
    mode: EmptyResponsePatchMode,
    placeholder: &str,
) -> Vec<Message> {
    messages
        .into_iter()
        .map(|message| maybe_patch(message, mode, placeholder))
        .collect()
}

/// Patch one message iff it has blank-string content (subject to `mode`).
fn maybe_patch(message: Message, mode: EmptyResponsePatchMode, placeholder: &str) -> Message {
    // Tool result messages can legitimately carry empty content ("no rows",
    // void-return functions, success ack with no payload). Never patch.
    if matches!(message, Message::Tool { .. }) {
        return message;
    }
    if !is_blank_string_content(&message) {
        return message;
    }
    if mode == EmptyResponsePatchMode::EmptyWithoutTools && has_tool_calls(&message) {
        return message;
    }
    with_content(message, placeholder)
}

/// Whether `message`'s content is a present-but-blank (whitespace-only) string.
/// Multi-part (array) content is never blank-string content.
fn is_blank_string_content(message: &Message) -> bool {
    match message {
        Message::System { content, .. } => content.trim().is_empty(),
        Message::User { content } | Message::Assistant { content, .. } => {
            matches!(content, MessageContent::Text(text) if text.trim().is_empty())
        }
        // Tool content is a string, but tool messages are filtered out before
        // this is reached; keep the arm total and non-patching.
        Message::Tool { .. } => false,
    }
}

/// Whether `message` is an assistant turn carrying at least one tool call.
fn has_tool_calls(message: &Message) -> bool {
    matches!(
        message,
        Message::Assistant { tool_calls: Some(calls), .. } if !calls.is_empty()
    )
}

/// Return `message` with its content replaced by `content`, preserving every
/// other field (an assistant turn keeps its tool calls / reasoning).
fn with_content(message: Message, content: &str) -> Message {
    match message {
        Message::System {
            prompt_cache_breakpoint,
            ..
        } => Message::System {
            prompt_cache_breakpoint,
            content: content.to_owned(),
        },
        Message::User { .. } => Message::User {
            content: MessageContent::Text(content.to_owned()),
        },
        Message::Assistant {
            refusal,
            tool_calls,
            reasoning,
            reasoning_signature,
            replay,
            ..
        } => Message::Assistant {
            refusal,
            content: MessageContent::Text(content.to_owned()),
            tool_calls,
            reasoning,
            reasoning_signature,
            replay,
        },
        // Unreachable (tool messages return early in `maybe_patch`); kept total
        // to mirror the TS exhaustive `switch`.
        Message::Tool {
            tool_call_id,
            prompt_cache_breakpoint,
            ..
        } => Message::Tool {
            tool_call_id,
            prompt_cache_breakpoint,
            content: content.to_owned().into(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{ContentPart, ToolCall};
    use serde_json::json;

    const PLACEHOLDER: &str = "(no text)";

    fn assistant(content: &str, tool_calls: Option<Vec<ToolCall>>) -> Message {
        Message::Assistant {
            refusal: None,
            content: MessageContent::Text(content.to_owned()),
            tool_calls,
            reasoning: None,
            reasoning_signature: None,
            replay: None,
        }
    }

    fn one_tool_call() -> Vec<ToolCall> {
        vec![ToolCall {
            id: "c1".into(),
            name: "f".into(),
            arguments: json!({}),
            signature: None,
        }]
    }

    fn patch(messages: Vec<Message>, mode: EmptyResponsePatchMode) -> Vec<Message> {
        patch_messages(messages, mode, PLACEHOLDER)
    }

    // ── factory defaults ────────────────────────────────────────────────────

    // ── blank detection per role ────────────────────────────────────────────

    #[test]
    fn patches_blank_system_user_and_assistant() {
        let out = patch(
            vec![
                Message::System {
                    prompt_cache_breakpoint: None,
                    content: "   ".into(),
                },
                Message::User {
                    content: MessageContent::Text("\t\n".into()),
                },
                assistant("", None),
            ],
            EmptyResponsePatchMode::EmptyWithoutTools,
        );
        assert_eq!(
            out,
            vec![
                Message::System {
                    prompt_cache_breakpoint: None,
                    content: PLACEHOLDER.into()
                },
                Message::User {
                    content: MessageContent::Text(PLACEHOLDER.into())
                },
                assistant(PLACEHOLDER, None),
            ]
        );
    }

    #[test]
    fn never_patches_blank_tool_messages() {
        let messages = vec![Message::Tool {
            prompt_cache_breakpoint: None,
            tool_call_id: "c1".into(),
            content: "   ".into(),
        }];
        let out = patch(messages.clone(), EmptyResponsePatchMode::EmptyAlways);
        assert_eq!(out, messages, "tool results may legitimately be empty");
    }

    #[test]
    fn never_patches_multi_part_content() {
        // Array (multi-part) content is not a blank *string*, so it is left as-is
        // even when its text part is empty.
        let messages = vec![Message::User {
            content: MessageContent::Parts(vec![ContentPart::Text {
                prompt_cache_breakpoint: None,
                text: String::new(),
            }]),
        }];
        let out = patch(messages.clone(), EmptyResponsePatchMode::EmptyAlways);
        assert_eq!(out, messages);
    }

    // ── mode semantics around tool calls ────────────────────────────────────

    #[test]
    fn empty_always_patches_assistant_with_tool_calls_and_keeps_calls() {
        let calls = one_tool_call();
        let out = patch(
            vec![assistant("", Some(calls.clone()))],
            EmptyResponsePatchMode::EmptyAlways,
        );
        // Content is replaced; the tool calls survive.
        assert_eq!(out, vec![assistant(PLACEHOLDER, Some(calls))]);
    }

    #[test]
    fn empty_without_tools_still_patches_assistant_with_empty_tool_call_list() {
        // `toolCalls: []` is "no tool calls" — `hasToolCalls` is false, so patch.
        let out = patch(
            vec![assistant("", Some(vec![]))],
            EmptyResponsePatchMode::EmptyWithoutTools,
        );
        assert_eq!(out, vec![assistant(PLACEHOLDER, Some(vec![]))]);
    }

    #[test]
    fn preserves_reasoning_fields_when_patching_assistant() {
        let out = patch(
            vec![Message::Assistant {
                refusal: None,
                content: MessageContent::Text(" ".into()),
                tool_calls: None,
                reasoning: Some("thinking".into()),
                reasoning_signature: Some("sig".into()),
                replay: None,
            }],
            EmptyResponsePatchMode::EmptyAlways,
        );
        assert_eq!(
            out,
            vec![Message::Assistant {
                refusal: None,
                content: MessageContent::Text(PLACEHOLDER.into()),
                tool_calls: None,
                reasoning: Some("thinking".into()),
                reasoning_signature: Some("sig".into()),
                replay: None,
            }]
        );
    }

    // ── end-to-end through the Hook trait ───────────────────────────────────

    #[tokio::test]
    async fn on_pre_submit_applies_the_patch() {
        use std::sync::Arc;

        use crate::capabilities::CapabilitySet;
        use crate::hooks::HookCtx;
        use crate::provider::{Provider, RequestContext};
        use crate::router::Route;
        use crate::types::ChatResponse;
        use tokio_util::sync::CancellationToken;

        struct StubProvider {
            caps: CapabilitySet,
        }

        #[async_trait]
        impl Provider for StubProvider {
            fn name(&self) -> &str {
                "stub"
            }
            fn capabilities(&self) -> &CapabilitySet {
                &self.caps
            }
            async fn chat(
                &self,
                _req: ChatRequest,
                _ctx: RequestContext,
            ) -> Result<ChatResponse, RouterError> {
                unreachable!("not exercised by this hook test")
            }
        }

        let provider: Arc<dyn Provider> = Arc::new(StubProvider {
            caps: CapabilitySet::new(),
        });
        let ctx = HookCtx {
            provider: Arc::clone(&provider),
            cancel: CancellationToken::new(),
            attempt: 0,
            route: Route {
                deployment_id: None,
                provider,
                model: "m".into(),
                tags: None,
            },
            route_index: Some(0),
            route_tags: None,
            tags: None,
            request_id: "req_test".into(),
        };

        let hook = empty_response_patch(EmptyResponsePatchOptions::default());
        let req = ChatRequest::builder()
            .model("m")
            .messages(vec![Message::User {
                content: MessageContent::Text("  ".into()),
            }])
            .build();

        let patched = hook.on_pre_submit(req, &ctx).await.unwrap();
        assert_eq!(
            patched.messages,
            vec![Message::User {
                content: MessageContent::Text(PLACEHOLDER.into())
            }]
        );

        // The factory output coerces into the router's `Arc<dyn Hook>` slot.
        let _erased: Arc<dyn Hook> =
            Arc::new(empty_response_patch(EmptyResponsePatchOptions::default()));
    }
}
