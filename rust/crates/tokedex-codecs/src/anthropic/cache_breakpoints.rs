//! Anthropic 4-breakpoint cache placement strategy.
//!
//! Port of `codecs/src/anthropic/cache-breakpoints.ts`. Anthropic allows up to 4
//! `cache_control: { type: "ephemeral" }` breakpoints per Messages-API call; they
//! stack cumulatively (longest prefix wins), so placing them on the stable parts
//! (system prompt, early tool defs, early turns) maximizes cache hit rate.
//!
//! The strategy authors the same typed markers as caller-placed cache intent.
//! Explicit markers take precedence, and codecs alone encode the native wire.

use tokedex_core::types::{
    ChatRequest, ContentPart, Message, MessageContent, PromptCacheBreakpoint,
};

/// Allocate up to four typed cache breakpoints unless the caller placed one.
///
/// Strategy (v0.1): slot 1 = last system message; slot 2 = last tool definition
/// (caches the whole tools-array prefix); slots 3–4 = the last two *stable* user
/// messages (skipping the most recent, volatile one).
#[must_use]
pub fn apply_anthropic_cache_breakpoints(mut req: ChatRequest) -> ChatRequest {
    let explicit = req
        .tools
        .iter()
        .flatten()
        .any(|tool| tool.prompt_cache_breakpoint.is_some())
        || req.messages.iter().any(|message| match message {
            Message::System {
                prompt_cache_breakpoint,
                ..
            } => prompt_cache_breakpoint.is_some(),
            Message::Tool {
                prompt_cache_breakpoint,
                content,
                ..
            } => prompt_cache_breakpoint.is_some() || marked_content(content),
            Message::User { content } | Message::Assistant { content, .. } => {
                marked_content(content)
            }
        });
    if explicit {
        return req;
    }
    if let Some(Message::System {
        prompt_cache_breakpoint,
        ..
    }) = req
        .messages
        .iter_mut()
        .rev()
        .find(|message| matches!(message, Message::System { .. }))
    {
        *prompt_cache_breakpoint = Some(PromptCacheBreakpoint::default());
    }
    if let Some(tool) = req.tools.as_mut().and_then(|tools| tools.last_mut()) {
        tool.prompt_cache_breakpoint = Some(PromptCacheBreakpoint::default());
    }
    let users: Vec<_> = req
        .messages
        .iter()
        .enumerate()
        .filter_map(|(index, message)| matches!(message, Message::User { .. }).then_some(index))
        .collect();
    for index in users.iter().rev().skip(1).take(2) {
        if let Message::User { content } = &mut req.messages[*index] {
            mark_content(content);
        }
    }
    req
}

fn marked_content(content: &MessageContent) -> bool {
    matches!(content, MessageContent::Parts(parts) if parts.iter().any(|part| match part {
        ContentPart::Text { prompt_cache_breakpoint, .. } | ContentPart::Image { prompt_cache_breakpoint, .. } | ContentPart::File { prompt_cache_breakpoint, .. } => prompt_cache_breakpoint.is_some(),
        _ => false,
    }))
}

fn mark_content(content: &mut MessageContent) {
    match content {
        MessageContent::Text(text) => {
            *content = MessageContent::Parts(vec![ContentPart::Text {
                text: std::mem::take(text),
                prompt_cache_breakpoint: Some(PromptCacheBreakpoint::default()),
            }]);
        }
        MessageContent::Parts(parts) => {
            if let Some(
                ContentPart::Text {
                    prompt_cache_breakpoint,
                    ..
                }
                | ContentPart::Image {
                    prompt_cache_breakpoint,
                    ..
                }
                | ContentPart::File {
                    prompt_cache_breakpoint,
                    ..
                },
            ) = parts.last_mut()
            {
                *prompt_cache_breakpoint = Some(PromptCacheBreakpoint::default());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokedex_core::types::{ChatRequest, Message, MessageContent};

    #[derive(Debug, PartialEq, Eq)]
    enum CacheBreakpoint {
        System { index: usize },
        Tools { index: usize },
        Messages { index: usize },
    }

    fn system(text: &str) -> Message {
        Message::System {
            prompt_cache_breakpoint: None,
            content: text.into(),
        }
    }
    fn user(text: &str) -> Message {
        Message::User {
            content: MessageContent::Text(text.into()),
        }
    }
    fn assistant(text: &str) -> Message {
        Message::Assistant {
            refusal: None,
            content: MessageContent::Text(text.into()),
            tool_calls: None,
            reasoning: None,
            reasoning_signature: None,
            replay: None,
        }
    }

    fn breakpoints_of(req: &ChatRequest) -> Vec<CacheBreakpoint> {
        let mut marks = Vec::new();
        for (index, message) in req.messages.iter().enumerate() {
            if matches!(
                message,
                Message::System {
                    prompt_cache_breakpoint: Some(_),
                    ..
                }
            ) {
                marks.push(CacheBreakpoint::System { index });
            }
        }
        for (index, tool) in req.tools.iter().flatten().enumerate() {
            if tool.prompt_cache_breakpoint.is_some() {
                marks.push(CacheBreakpoint::Tools { index });
            }
        }
        for (index, message) in req.messages.iter().enumerate() {
            if matches!(message,Message::User {content} if marked_content(content)) {
                marks.push(CacheBreakpoint::Messages { index });
            }
        }
        marks
    }

    #[test]
    fn allocates_system_and_stable_users() {
        let req = ChatRequest::builder()
            .model("claude")
            .messages(vec![
                system("be terse"),
                user("u0"),
                assistant("a0"),
                user("u1"),
                assistant("a1"),
                user("u2"),
            ])
            .build();
        let out = apply_anthropic_cache_breakpoints(req);
        // system(0) + the two stable users (1, 3) — u2 (index 5, latest) skipped.
        assert_eq!(
            breakpoints_of(&out),
            vec![
                CacheBreakpoint::System { index: 0 },
                CacheBreakpoint::Messages { index: 1 },
                CacheBreakpoint::Messages { index: 3 },
            ]
        );
    }

    #[test]
    fn caps_at_four_breakpoints() {
        let req = ChatRequest::builder()
            .model("claude")
            .messages(vec![
                system("s"),
                user("u0"),
                user("u1"),
                user("u2"),
                user("u3"), // latest (volatile)
            ])
            .tools(vec![tokedex_core::tools::ToolDef::passthrough(
                "t",
                "t",
                serde_json::json!({}),
            )])
            .build();
        let bps = breakpoints_of(&apply_anthropic_cache_breakpoints(req));
        assert_eq!(bps.len(), 4);
        // system + tools + the LAST TWO stable users (u1=2, u2=3); u0(1) dropped.
        assert_eq!(
            bps,
            vec![
                CacheBreakpoint::System { index: 0 },
                CacheBreakpoint::Tools { index: 0 },
                CacheBreakpoint::Messages { index: 2 },
                CacheBreakpoint::Messages { index: 3 },
            ]
        );
    }

    #[test]
    fn merges_with_existing_anthropic_provider_options() {
        let mut po = tokedex_core::types::MetadataBag::new();
        let mut inner = serde_json::Map::new();
        inner.insert("beta".into(), json!("prompt-caching"));
        po.insert("anthropic".into(), inner);
        let req = ChatRequest::builder()
            .model("claude")
            .messages(vec![system("s"), user("u0"), user("u1")])
            .provider_options(po)
            .build();
        let out = apply_anthropic_cache_breakpoints(req);
        let anthropic = out
            .provider_options
            .as_ref()
            .unwrap()
            .get("anthropic")
            .unwrap();
        assert_eq!(anthropic.get("beta").unwrap(), &json!("prompt-caching"));
        assert_eq!(breakpoints_of(&out).len(), 2);
    }
}
