"""Message names and the instructions role on the way to a Chat Completions host.

The TypeScript reference is ``codecs/src/openai-chat/provider-canonical.hosts.test.ts``
("Chat message names"). Each message keeps its name, instructions sent as ``system`` included,
and two names in one assistant group are refused. ``tests/providers/test_message_names.py``
covers the targets that take no name.
"""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import CHAT, RESPONSES, encode_request
from tokedex.codecs.public import responses_public_item
from tokedex.core.ir import FidelityError

Json = dict[str, Any]

DEPLOYMENT: Json = {
    "providerId": "fixture-host",
    "upstreamModelId": "host-model",
    "operation": {"providerDialectId": CHAT},
}
NAMED: list[Json] = [
    {"type": "message", "role": "developer", "name": "lead", "content": "Use the tools."},
    {"type": "message", "role": "user", "name": "ana", "content": "Hi"},
    {
        "type": "message",
        "role": "assistant",
        "assistantMessageId": "a1",
        "name": "helper",
        "content": [{"type": "output_text", "text": "Hel", "annotations": []}],
    },
    {
        "type": "message",
        "role": "assistant",
        "assistantMessageId": "a1",
        "name": "helper",
        "content": [{"type": "output_text", "text": "lo", "annotations": []}],
    },
]


def _messages(items: list[Json], host: Json | None = None) -> list[Json]:
    request: Json = {"model": "host-model", "instructions": "Be brief.", "input": items}
    return encode_request(request, DEPLOYMENT, load_provider_facts(), chat_host=host)["messages"]


@pytest.mark.parametrize("instructions_role", [None, "system"])
def test_each_message_keeps_its_name(instructions_role: str | None) -> None:
    host = (
        None
        if instructions_role is None
        else {"providerId": "fixture-host", "instructionsRole": instructions_role}
    )
    role = instructions_role or "developer"
    assert _messages(NAMED, host) == [
        {"role": role, "content": "Be brief."},
        {"role": role, "content": "Use the tools.", "name": "lead"},
        {"role": "user", "content": "Hi", "name": "ana"},
        {"role": "assistant", "content": "Hello", "name": "helper"},
    ]


def test_two_names_in_one_assistant_group_are_refused() -> None:
    with pytest.raises(FidelityError) as raised:
        _messages([*NAMED[:3], {**NAMED[3], "name": "other"}])
    assert [(issue.path, issue.feature) for issue in raised.value.issues] == [
        ("$.input[3].name", "conflicting assistant names in one group")
    ]


def test_a_responses_request_to_another_gateway_keeps_its_names() -> None:
    deployment = {**DEPLOYMENT, "operation": {"providerDialectId": RESPONSES}}
    request: Json = {"model": "host-model", "input": NAMED}
    facts = load_provider_facts()
    forwarded = encode_request(
        request, deployment, facts, public_responses_replay=responses_public_item
    )
    assert [item["name"] for item in forwarded["input"]] == [item["name"] for item in NAMED]
    sent = encode_request(request, deployment, facts, fidelity="best_effort")
    assert [item for item in sent["input"] if "name" in item] == []
