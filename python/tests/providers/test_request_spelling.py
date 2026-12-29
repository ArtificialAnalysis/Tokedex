"""A setting reaches each provider API in the form that API reads."""

from __future__ import annotations

from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs import cohere
from tokedex.codecs.canonical import CHAT, GOOGLE, MESSAGES, RESPONSES, encode_request
from tokedex.core.ir import CanonicalResponseRequest, FidelityError, FidelityPolicy
from tokedex.providers.request_analysis import RequestAnalysis

Json = dict[str, Any]

PROVIDERS = {CHAT: "fixture-host", RESPONSES: "openai", MESSAGES: "anthropic", GOOGLE: "google"}
FUNCTION: Json = {"type": "function", "name": "lookup", "parameters": {"type": "object"}}


def _encode(
    dialect: str,
    provider: str | None = None,
    fidelity: FidelityPolicy = "best_effort",
    **fields: Any,
) -> Json:
    deployment = {
        "providerId": provider or PROVIDERS[dialect],
        "upstreamModelId": "target",
        "operation": {"providerDialectId": dialect},
    }
    request = {"model": "target", "maxOutputTokens": 64, "input": "Hi", **fields}
    return encode_request(request, deployment, load_provider_facts(), fidelity=fidelity)


def _refused(dialect: str, **fields: Any) -> list[str]:
    with pytest.raises(FidelityError) as raised:
        _encode(dialect, **fields)
    return [issue.path for issue in raised.value.issues]


def test_one_stop_sequence_is_sent_as_a_list_where_the_api_takes_only_a_list() -> None:
    assert _encode(MESSAGES, stop="END")["stop_sequences"] == ["END"]
    assert _encode(GOOGLE, stop="END")["generationConfig"]["stopSequences"] == ["END"]


@pytest.mark.parametrize("dialect", [CHAT, MESSAGES, GOOGLE])
def test_an_output_format_of_null_asks_for_nothing(dialect: str) -> None:
    assert _encode(dialect, text={"format": None}) == _encode(dialect)


@pytest.mark.parametrize("dialect", [CHAT, GOOGLE])
@pytest.mark.parametrize(
    "output_format",
    [{"type": "grammar", "syntax": "lark", "definition": 'start: "a"'}, {"type": "python"}],
    ids=["grammar", "python"],
)
def test_an_output_format_the_api_lacks_is_refused(dialect: str, output_format: Json) -> None:
    assert _refused(dialect, text={"format": output_format}) == ["$.text.format"]


def test_mcp_servers_keep_the_name_messages_gives_them() -> None:
    servers = [{"type": "url", "name": "docs", "url": "https://mcp.example.com"}]
    body = _encode(MESSAGES, providerOptions={"anthropic": {"mcpServers": servers}})
    assert body["mcp_servers"] == servers
    assert "mcpServers" not in body


def test_gemini_is_asked_for_the_thoughts_of_a_model_told_to_think() -> None:
    thinking = _encode(GOOGLE, reasoning={"budgetTokens": 32})["generationConfig"]["thinkingConfig"]
    assert thinking == {"thinkingBudget": 32, "includeThoughts": True}


def test_gemini_is_told_to_make_one_call_at_a_time() -> None:
    body = _encode(GOOGLE, tools=[FUNCTION], parallelToolCalls=False)
    assert "at most one function" in str(body["systemInstruction"])


def test_a_level_gemini_has_no_name_for_is_refused() -> None:
    assert _refused(GOOGLE, reasoning={"effort": "none"}) == ["$.reasoning.effort"]


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
def test_gemini_leaves_out_reasoning_anthropic_signed_and_says_so(policy: FidelityPolicy) -> None:
    history: list[Json] = [
        {"type": "message", "role": "user", "content": "Go."},
        {
            "type": "reasoning",
            "assistantMessageId": "a1",
            "content": [{"type": "reasoning_text", "text": "A thought."}],
            "summary": [],
            "providerState": [{"type": "anthropic.thinking", "signature": "signature-fixture"}],
        },
        {"type": "message", "role": "user", "content": "Go on."},
    ]
    analysis = RequestAnalysis(name="google", dialect=GOOGLE, input_modalities=[])
    report = analysis.analyze_request(
        CanonicalResponseRequest.model_validate({"model": "target", "input": history}), policy
    )
    if policy == "strict":
        assert report["decision"] is None
        return
    (dropped,) = report["decision"]["degradations"]
    assert dropped["code"] == "provider.degradation.google.foreign_reasoning_state_dropped"
    assert "A thought." not in str(_encode(GOOGLE, input=history))


def test_a_replayed_screenshot_is_sent_as_responses_spells_it() -> None:
    screenshot = {
        "type": "computer_call_output",
        "callId": "call_1",
        "output": {"source": {"type": "file_id", "fileId": "file_1"}},
    }
    (sent,) = _encode(RESPONSES, input=[screenshot])["input"]
    assert sent["output"] == {"type": "computer_screenshot", "file_id": "file_1"}
    # xAI has no computer tool, and says so by name.
    with pytest.raises(FidelityError) as raised:
        _encode(RESPONSES, "xai", input=[screenshot])
    assert [issue.path for issue in raised.value.issues] == ["$.input[0]"]


def test_a_failed_tool_result_says_so_on_cohere() -> None:
    request: Json = {
        "model": "target",
        "tools": [FUNCTION],
        "input": [
            {"type": "message", "role": "user", "content": "Go."},
            {
                "type": "function_call",
                "assistantMessageId": "a1",
                "callId": "call_1",
                "callIdSource": "provider",
                "name": "lookup",
                "arguments": "{}",
            },
            {
                "type": "function_call_output",
                "callId": "call_1",
                "output": "not found",
                "isError": True,
            },
        ],
    }
    result = cohere.encode(request, stream=False)["messages"][-1]
    assert result["content"] == [{"type": "text", "text": "Error: not found"}]
    notes = [issue.path for issue in cohere.analyze_report(request, "strict")["issues"]]
    assert notes == ["$.input[2].isError"]
