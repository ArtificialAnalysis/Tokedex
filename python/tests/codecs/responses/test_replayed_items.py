"""What a Responses client says inside a hosted item or tool reaches the provider unaltered."""

from __future__ import annotations

import copy
from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import encode_request
from tokedex.codecs.public import responses_request
from tokedex.core.ir import FidelityError, FidelityPolicy, request_dict

Json = dict[str, Any]
FACTS = load_provider_facts()

# Names no API defines, in every spelling a caller may have chosen, and names that are the
# API's or Tokedex's elsewhere.
OWN: Json = {
    "userName": 1,
    "user_name": 2,
    "HOME": "/",
    "fixture_fieldName": 8,
    "call_id": 3,
    "fileIds": 4,
    "extensions": {"id_source": 5},
    "idSource": 6,
    "X-Header": [{"innerName": {"deepName": True, "server_label": 7}}],
}

ITEMS: list[Json] = [
    {
        "type": "web_search_call",
        "id": "ws_1",
        "status": "completed",
        "action": {"type": "search", "query": "q", **OWN},
    },
    {
        "type": "file_search_call",
        "id": "fs_1",
        "status": "completed",
        "queries": ["q"],
        "results": [{"file_id": "file_1", "attributes": OWN}],
    },
    {
        "type": "computer_call",
        "id": "cu_1",
        "status": "completed",
        "call_id": "call_1",
        "action": OWN,
        "pending_safety_checks": [OWN],
    },
    {
        "type": "code_interpreter_call",
        "id": "ci_1",
        "status": "completed",
        "container_id": "cntr_1",
        "code": "1",
        "outputs": [OWN],
    },
    {
        "type": "mcp_list_tools",
        "id": "mcpl_1",
        "server_label": "db",
        "tools": [{"name": "find", "input_schema": {"type": "object", "properties": OWN}}],
    },
    {
        "type": "mcp_approval_response",
        "id": "mcpr_1",
        "approval_request_id": "mcpa_1",
        "approve": True,
    },
    {
        "type": "local_shell_call",
        "id": "ls_1",
        "call_id": "call_2",
        "status": "completed",
        "action": {"type": "exec", "command": ["ls"], "env": OWN},
    },
    {
        "type": "shell_call",
        "id": "sh_1",
        "call_id": "call_3",
        "status": "completed",
        "action": OWN,
        "environment": OWN,
        "caller": OWN,
        "created_by": "user_1",
    },
    {
        "type": "shell_call_output",
        "id": "sho_1",
        "call_id": "call_3",
        "status": "completed",
        "output": [OWN],
        "max_output_length": 5,
        "caller": OWN,
    },
    {
        "type": "apply_patch_call",
        "id": "ap_1",
        "call_id": "call_4",
        "status": "completed",
        "operation": OWN,
    },
    {
        "type": "tool_search_call",
        "id": "ts_1",
        "call_id": "call_5",
        "status": "completed",
        "execution": "client",
        "arguments": OWN,
    },
    {
        "type": "tool_search_output",
        "id": "tso_1",
        "call_id": "call_5",
        "status": "completed",
        "execution": "client",
        "tools": [
            {
                "type": "function",
                "name": "find",
                "parameters": {"type": "object", "properties": OWN},
            }
        ],
    },
    {
        "type": "web_search_call",
        "id": "ws_2",
        "status": "completed",
        "action": {"type": "search", "query": "q"},
        "fixture_extra": OWN,
    },
    {"type": "function_call", "call_id": "call_6", "name": "a", "arguments": "{}", "caller": OWN},
    {"type": "compaction_trigger", **OWN},
]

TOOLS: list[Json] = [
    {"type": "web_search", "search_context_size": "low", "user_location": OWN, "filters": OWN},
    {
        "type": "file_search",
        "vector_store_ids": ["vs_1"],
        "max_num_results": 3,
        "ranking_options": OWN,
        "filters": OWN,
    },
    {
        "type": "mcp",
        "server_label": "db",
        "server_url": "https://mcp.example",
        "allowed_tools": OWN,
        "require_approval": {"never": OWN},
        "fixture_extra": OWN,
    },
    {"type": "code_interpreter", "container": {"type": "auto", "file_ids": ["file_1"]}},
    {"type": "custom", "name": "patch", "format": OWN},
    {"type": "tool_search", "execution": "client", "ranking_options": OWN, "fixtureExtra": OWN},
]


def deployment(dialect: str) -> Json:
    provider = "openai" if dialect == "openai.responses" else "anthropic"
    return {
        "providerId": provider,
        "upstreamModelId": "fixture-model",
        "operation": {"providerDialectId": dialect},
    }


def to_responses(request: Json, policy: FidelityPolicy = "strict") -> Json:
    return encode_request(request, deployment("openai.responses"), FACTS, fidelity=policy)


def sent(fields: Json, policy: FidelityPolicy) -> Json:
    """The body a Responses provider gets for what a Responses client sent."""
    body = {"model": "fixture-model", "input": "Hi", **copy.deepcopy(fields)}
    return to_responses(request_dict(responses_request(body)), policy)


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize("item", ITEMS, ids=lambda item: f"{item['type']}-{item.get('id')}")
def test_a_replayed_item_keeps_the_names_inside_it(item: Json, policy: FidelityPolicy) -> None:
    turns = [{"type": "message", "role": "user", "content": "Hi"}, item]

    assert sent({"input": turns}, policy)["input"] == turns


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize("tool", TOOLS, ids=lambda tool: tool["type"])
def test_a_tool_keeps_the_names_inside_it(tool: Json, policy: FidelityPolicy) -> None:
    assert sent({"tools": [tool]}, policy)["tools"] == [tool]


def test_an_item_goes_without_the_id_tokedex_gave_it_for_another_provider() -> None:
    action = {"type": "search", "query": "q"}
    item = {
        "type": "web_search_call",
        "assistantMessageId": "a1",
        "id": "ws_router",
        "idSource": "router",
        "status": "completed",
        "action": action,
    }

    assert to_responses({"model": "fixture-model", "input": [item]})["input"] == [
        {"type": "web_search_call", "status": "completed", "action": action}
    ]


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        ({"type": "file_id", "fileId": "file_1"}, {"file_id": "file_1"}),
        (
            {"type": "base64", "data": "AA==", "mediaType": "image/png"},
            {"image_url": "data:image/png;base64,AA=="},
        ),
    ],
)
def test_a_screenshot_goes_back_as_the_api_spells_it(source: Json, expected: Json) -> None:
    item = {
        "type": "computer_call_output",
        "callId": "call_1",
        "output": {"source": source},
        "acknowledgedSafetyChecks": [OWN],
    }

    assert to_responses({"model": "fixture-model", "input": [item]})["input"] == [
        {
            "type": "computer_call_output",
            "call_id": "call_1",
            "output": {"type": "computer_screenshot", **expected},
            "acknowledged_safety_checks": [OWN],
        }
    ]


def messages_body(**fields: Any) -> Json:
    request: Json = {"model": "fixture-model", "input": "Hi", "maxOutputTokens": 16, **fields}
    return encode_request(request, deployment("anthropic.messages"), FACTS, fidelity="best_effort")


def test_a_callers_own_messages_settings_keep_the_names_inside_them() -> None:
    schema = {"type": "object", "properties": OWN}

    body = messages_body(
        providerOptions={
            "anthropic": {"outputConfig": {"format": {"type": "json_schema", "schema": schema}}},
            "other": {"anthropic": {"fixtureOption": OWN}},
        },
        extensions={"anthropic.messages": {"fixtureExtra": OWN, "fixture_fieldName": 1}},
        contextManagement=[{"type": "fixture_edit", "clearAtLeast": OWN, "fixture_fieldName": 1}],
    )

    assert body["output_config"] == {"format": {"type": "json_schema", "schema": schema}}
    assert body["fixture_option"] == OWN
    assert body["fixture_extra"] == OWN
    assert body["fixture_fieldName"] == 1
    assert body["context_management"] == {
        "edits": [{"type": "fixture_edit", "clear_at_least": OWN, "fixture_fieldName": 1}]
    }


def test_messages_settings_the_api_defines_are_renamed_at_every_depth() -> None:
    server = {"type": "url", "name": "db", "url": "https://mcp.example"}

    body = messages_body(
        providerOptions={
            "anthropic": {
                "container": {"id": "c", "skills": [{"type": "custom", "skillId": "s"}]},
                "mcpServers": [{**server, "toolConfiguration": {"allowedTools": ["find"]}}],
            }
        }
    )

    assert body["container"] == {"id": "c", "skills": [{"type": "custom", "skill_id": "s"}]}
    assert body["mcp_servers"] == [{**server, "tool_configuration": {"allowed_tools": ["find"]}}]


@pytest.mark.parametrize(
    ("fields", "path"),
    [
        (
            {"providerOptions": {"other": {"anthropic": {"topK": 4}}}},
            "$.providerOptions.other.anthropic.top_k",
        ),
        (
            {"extensions": {"anthropic.messages": {"topK": 4}}},
            "$.extensions.anthropic.messages.top_k",
        ),
    ],
)
def test_a_native_messages_field_never_replaces_one_the_request_has(
    fields: Json, path: str
) -> None:
    with pytest.raises(FidelityError) as refused:
        messages_body(topK=3, **fields)

    assert [issue.path for issue in refused.value.issues] == [path]
