"""The wording that relocates a tool result's attachments on OpenAI Chat.

Port of ``codecs/src/openai-chat/tool-attachments.ts``. A Chat Completions
``role:"tool"`` message takes text only, and OpenAI drops an image sent there
without saying so. A tool result's images therefore follow the run of tool
messages in one user message, under a label naming the call that returned them;
a user message between two tool messages would break validators that want every
call of a turn answered first. The tool message keeps its text and says where
the rest went, unless text follows an attachment: that result goes to the user
message whole, in order.
"""

from __future__ import annotations

from typing import Literal

__all__ = [
    "ToolAttachmentNoun",
    "tool_attachment_label",
    "tool_attachment_noun",
    "tool_content_end",
    "tool_message_text",
]

#: ``image`` when a result returned only images, which keeps the long-standing
#: wording; ``content part`` when the whole result moved.
ToolAttachmentNoun = Literal["image", "attachment", "content part"]


def tool_attachment_noun(images: bool) -> ToolAttachmentNoun:
    return "image" if images else "attachment"


def tool_message_text(text: str, count: int, noun: ToolAttachmentNoun) -> str:
    """The tool message's text, followed by where its attachments went."""
    placeholder = f"[tool returned {count} {noun}(s); see the following user message]"
    return placeholder if text == "" else f"{text}\n{placeholder}"


def tool_content_end(call_id: str) -> str:
    """The text that ends a call's whole result in the user message, so text the
    caller sends after it is not read as the tool's."""
    return f"End of content returned by tool call {call_id}."


def tool_attachment_label(call_id: str, noun: ToolAttachmentNoun) -> str:
    """The text that leads a call's attachments in the user message."""
    if noun == "content part":
        return f"Content returned by tool call {call_id}, in order:"
    return f"{'Images' if noun == 'image' else 'Attachments'} returned by tool call {call_id}:"
