"""Cross-dialect wire spelling for the provider-neutral ``ToolCall.signature``.

Core IR carries an opaque per-call signature a provider requires back on replay
(today only Google/Gemini signs tool calls; a Gemini thinking model 400s on a
turn-2 replay that dropped it).

The OpenAI-flavored dialects (openai-chat, responses) spell it
``extra_content.google.thought_signature`` — the exact path Gemini's own
OpenAI-compatibility layer uses, so OpenAI-SDK clients
already written against Gemini-compat echo it back verbatim with no client
changes. The Anthropic dialect does NOT use this shape: it reuses its native
``signature`` precedent (``thinking.signature``) as an optional ``signature``
field on ``tool_use`` blocks instead. That dialect still shares the presence
rule below via :func:`normalize_tool_call_signature`, so "does this call carry a
signature" has exactly ONE answer everywhere.

PRESENCE RULE (normative, all dialects, both directions): a signature exists iff
it is a NON-EMPTY string. ``None``, ``""``, and any non-string all mean absent —
nothing is emitted (the wire stays byte-identical to a no-signature call) and
nothing is read back onto the IR. ``""`` is deliberately NOT a distinguishable
"empty signature": no provider mints one, and treating it as present would let a
blank key leak onto the wire where a strict validator can reject it.

TRIPWIRE — the wire key is google-branded but the IR field is neutral. If a
SECOND provider ever signs tool calls, its signatures would still round-trip
correctly (the value is opaque end-to-end) but would be mislabeled ``google`` on
this wire. That is the trigger to generalize: namespace ``extra_content`` per
provider (e.g. a small core-keyed registry mapping provider → wire namespace)
rather than adding another provider-branded branch here. Until then, this module
is the ONLY place the google spelling lives — every codec touchpoint in every
dialect goes through the functions below.

WHY THIS LIVES IN codecs/shared AND NOT THE GOOGLE PROVIDER PACKAGE (asked and
settled at review): the dependency direction forbids it. Codecs run PRE-ROUTING
— request decode can only key off wire shape, before any provider is chosen —
so codecs cannot import providers. A provider-owned home would require runtime
registration, making decode behavior depend on registration order. The cost of
the branded key sitting here is also unusually low: the value is opaque
end-to-end, so even a mislabeled second provider's signature would still
round-trip correctly — the tripwire above triggers a refactor for honesty, not
for correctness.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, cast

__all__ = [
    "extract_tool_call_signature",
    "normalize_tool_call_signature",
    "read_tool_call_signature",
    "tool_call_signature_extra",
    "tool_call_signature_field",
]


def _as_map(value: Any) -> Mapping[str, Any] | None:
    """Narrow ``Any`` to a string-keyed mapping, else ``None``."""
    return cast("Mapping[str, Any]", value) if isinstance(value, Mapping) else None


def normalize_tool_call_signature(value: Any) -> str | None:
    """The single presence rule (see PRESENCE RULE above).

    Every emit site and the Anthropic ingress read run through this; the
    OpenAI-family reads reach it via :func:`extract_tool_call_signature`.
    """
    return value if isinstance(value, str) and value != "" else None


def tool_call_signature_extra(signature: str) -> dict[str, Any]:
    """Build the ``extra_content`` carrier for a known-present signature."""
    return {"google": {"thought_signature": signature}}


def tool_call_signature_field(signature: str | None) -> dict[str, Any]:
    """Conditional-spread fragment for an OpenAI-family wire tool-call /
    ``function_call`` object.

    Returns ``{}`` when the signature is absent by the presence rule, so the key
    is invisible on the wire (byte-identical to a call that never had one).
    """
    normalized = normalize_tool_call_signature(signature)
    if normalized is None:
        return {}
    return {"extra_content": tool_call_signature_extra(normalized)}


def extract_tool_call_signature(extra_content: Any) -> str | None:
    """Read a signature off an OpenAI-family ``extra_content`` VALUE (not the
    enclosing tool call — pass ``raw.get("extra_content")``).

    Returns ``None`` for any shape that does not carry a non-empty string
    signature.
    """
    extension = _as_map(extra_content)
    if extension is None:
        return None
    google = _as_map(extension.get("google"))
    if google is None:
        return None
    return normalize_tool_call_signature(google.get("thought_signature"))


def read_tool_call_signature(raw_tool_call: Any) -> str | None:
    """Read a signature off a whole raw wire tool-call object.

    Convenience wrapper over :func:`extract_tool_call_signature` for call sites
    that hold the enclosing tool call rather than its ``extra_content`` value.
    Identical semantics — it is the same one presence rule, not a second one.

    ``extra_content`` is the ONE ingress carrier. This deliberately does NOT
    accept a ``provider_specific_fields`` alias: TypeScript (canon) and Rust
    read only ``extra_content``, so honouring the alias here would make the same
    request body yield a different provider egress depending on which runtime
    served it — and it was inconsistent even within Python, since the responses
    dialect never honoured it. Pinned by
    ``tests/codecs/openai_chat/test_thought_signature.py``.
    """
    tool_call = _as_map(raw_tool_call)
    if tool_call is None:
        return None
    return extract_tool_call_signature(tool_call.get("extra_content"))
