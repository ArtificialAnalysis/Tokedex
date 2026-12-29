"""A field that asks for what leaving it out gives is read as left out, by every client API.

The TypeScript reference is ``codecs/src/shared/inert-fields.test.ts``.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from typing import Any, NamedTuple

import pytest

from tokedex.codecs.canonical import CHAT, MESSAGES
from tokedex.codecs.openai_chat.decode_request import decode_request
from tokedex.codecs.public import (
    admit_native_messages,
    chat_completions_request,
    messages_request,
    native_messages_body,
    native_messages_controls,
    responses_request,
)
from tokedex.core.ir import FidelityError, request_dict

Json = dict[str, Any]
HISTORY: list[Json] = [{"role": "user", "content": "Hi"}]
EPHEMERAL = {"type": "ephemeral"}


def _read_messages(body: Json) -> Json:
    """What another protocol is asked for."""
    request = messages_request(body)
    admit_native_messages(request, {"operation": {"providerDialectId": CHAT}})
    assert native_messages_controls(request).cache_controls == ()
    return request_dict(request)


class Api(NamedTuple):
    base: Json
    read: Callable[[Json], Json]
    inert: list[Json]
    #: What still reaches a provider, and what is still refused.
    kept: list[Json]
    refused: list[Json]


APIS = {
    "chat": Api(
        {"model": "m", "messages": HISTORY},
        chat_completions_request,
        [
            {"audio": None},
            {"frequency_penalty": 0},
            {"frequency_penalty": 0.0},
            {"frequency_penalty": None},
            {"logit_bias": {}},
            {"logit_bias": None},
            {"metadata": {}},
            {"modalities": ["text"]},
            {"n": 1},
            {"n": 1.0},
            {"n": None},
            {"prediction": None},
            {"presence_penalty": 0},
            {"presence_penalty": None},
            {"safety_identifier": None},
            {"service_tier": "auto"},
            {"stop": None},
            {"store": False},
            {"store": None},
            {"user": None},
            {"verbosity": None},
        ],
        [],
        [
            {"frequency_penalty": 0.5},
            {"frequency_penalty": False},
            {"logit_bias": {"50256": -100}},
            {"modalities": ["text", "audio"]},
            {"n": 2},
            {"n": True},
            {"service_tier": "flex"},
            {"store": True},
            {"store": 0},
        ],
    ),
    "responses": Api(
        {"model": "m", "input": "Hi"},
        responses_request,
        [
            {"background": False},
            {"background": None},
            {"context_management": []},
            {"include": []},
            {"include": None},
            {"metadata": {}},
            {"modalities": ["text"]},
            {"moderation": None},
            {"prompt_cache_key": None},
            {"prompt_cache_retention": None},
            {"reasoning": None},
            {"reasoning": {}},
            {"reasoning": {"effort": None, "summary": None}},
            {"safety_identifier": None},
            {"service_tier": "auto"},
        ],
        [
            {"background": True},
            {"metadata": {"tag": "a"}},
            {"prompt_cache_key": "stable"},
            {"reasoning": {"effort": "low"}},
            {"service_tier": "flex"},
            # OpenAI stores a response unless told not to.
            {"store": False},
        ],
        [],
    ),
    "messages": Api(
        {"model": "m", "max_tokens": 64, "messages": HISTORY},
        _read_messages,
        [
            {"cache_control": None},
            {"container": None},
            {"context_management": None},
            {"context_management": {"edits": []}},
            {"fallback_credit_token": None},
            {"fallbacks": []},
            {"fallbacks": None},
            {"inference_geo": None},
            {"mcp_servers": []},
            {"metadata": {}},
            {"metadata": None},
            {"service_tier": "auto"},
            {"speed": "standard"},
            {"speed": None},
            {"tools": []},
            {"top_k": None},
        ],
        [{"metadata": {"user_id": "a"}}],
        [
            {"container": "c"},
            {"fallbacks": "default"},
            {"service_tier": "standard_only"},
            {"speed": "fast"},
            {"top_k": 5},
        ],
    ),
}


def _stable(request: Json) -> str:
    """The request without the ids made up while reading it."""
    return re.sub(r"[0-9a-f]{32}", "id", repr(request))


@pytest.mark.parametrize("name", APIS)
def test_a_field_that_asks_for_nothing_is_read_as_left_out(name: str) -> None:
    api = APIS[name]
    for fields in api.inert:
        assert _stable(api.read({**api.base, **fields})) == _stable(api.read(api.base)), fields


@pytest.mark.parametrize("name", APIS)
def test_a_field_that_asks_for_something_is_kept_or_refused(name: str) -> None:
    api = APIS[name]
    for fields in api.kept:
        read = api.read({**api.base, **fields})
        assert _stable(read) != _stable(api.read(api.base)), fields
    for fields in api.refused:
        with pytest.raises((FidelityError, ValueError)):
            api.read({**api.base, **fields})


def test_a_null_reasoning_member_leaves_the_others() -> None:
    read = responses_request(
        {"model": "m", "input": "Hi", "reasoning": {"effort": "low", "summary": None}}
    )
    assert read["reasoning"] == {"effort": "low"}


def _picture(**fields: Any) -> Json:
    picture = {"url": "https://example.com/a.png", **fields}
    return {
        "messages": [{"role": "user", "content": [{"type": "image_url", "image_url": picture}]}]
    }


def _format(**fields: Any) -> Json:
    schema = {"name": "answer", "schema": {"type": "object"}, **fields}
    return {"response_format": {"type": "json_schema", "json_schema": schema}}


def _tool(**fields: Any) -> Json:
    return {"tools": [{"type": "function", "function": {"name": "lookup", **fields}}]}


@pytest.mark.parametrize(
    ("fields", "nulls"),
    [
        (_picture, {"detail": None}),
        (_format, {"description": None, "strict": None}),
        (_tool, {"description": None, "strict": None}),
    ],
)
def test_a_null_inside_a_chat_part_format_or_tool_asks_for_nothing(
    fields: Callable[..., Json], nulls: Json
) -> None:
    body = {"model": "m", "messages": HISTORY}
    read = chat_completions_request({**body, **fields(**nulls)})
    assert _stable(read) == _stable(chat_completions_request({**body, **fields()}))


def test_the_flat_chat_decoder_keeps_the_body_as_sent() -> None:
    sent = {"model": "m", "messages": HISTORY, "n": 1, "stop": None, "user": "u"}
    decoded = decode_request(sent)
    assert decoded.provider_params == {"user": "u"}
    assert decoded.request.stop_sequences is None
    assert decoded.raw_request == sent


def _marked(**marker: Any) -> Json:
    """A Messages body with ``marker`` on every block and tool that takes a cache mark."""
    return {
        "model": "m",
        "max_tokens": 64,
        "system": [{"type": "text", "text": "Be brief.", **marker}],
        "tools": [{"name": "lookup", "input_schema": {"type": "object"}, **marker}],
        "messages": [
            {"role": "user", "content": [{"type": "text", "text": "Hi", **marker}]},
            {
                "role": "assistant",
                "content": [
                    {"type": "text", "text": "Looking.", **marker},
                    {
                        "type": "tool_use",
                        "id": "toolu_1",
                        "name": "lookup",
                        "input": {"cache_control": None},
                        **marker,
                    },
                ],
            },
            {
                "role": "user",
                "content": [
                    {
                        "type": "tool_result",
                        "tool_use_id": "toolu_1",
                        "content": [{"type": "text", "text": "found", **marker}],
                        **marker,
                    }
                ],
            },
        ],
    }


def test_a_null_cache_mark_asks_for_no_cache() -> None:
    read = _read_messages(_marked(cache_control=None))
    assert _stable(read) == _stable(_read_messages(_marked()))
    assert '{"cache_control":null}' in str(read), "a tool argument is the caller's own"
    marked = native_messages_controls(messages_request(_marked(cache_control=EPHEMERAL)))
    assert len(marked.cache_controls) == 7


def test_eager_input_streaming_is_refused_only_when_asked_for() -> None:
    def body(eager: bool) -> Json:
        tool = {
            "name": "lookup",
            "input_schema": {"type": "object"},
            "eager_input_streaming": eager,
        }
        return {"model": "m", "max_tokens": 64, "messages": HISTORY, "tools": [tool]}

    _read_messages(body(False))
    with pytest.raises(FidelityError) as refused:
        _read_messages(body(True))
    assert [issue.path for issue in refused.value.issues] == ["$.tools[0].eager_input_streaming"]


def test_a_messages_provider_gets_the_fields_as_sent() -> None:
    sent = _marked(cache_control=None)
    for fields in APIS["messages"].inert:
        sent.update({key: value for key, value in fields.items() if key != "tools"})
    request = messages_request(sent)
    provider: Json = {
        "upstreamModelId": "m",
        "operation": {"providerDialectId": MESSAGES},
    }
    admit_native_messages(request, provider)
    assert native_messages_body(request, request_dict(request), provider, {}, stream=False) == sent


def test_a_group_default_effort_reaches_a_request_whose_fallbacks_ask_for_nothing() -> None:
    sent = {**APIS["messages"].base, "fallbacks": None, "fallback_credit_token": None}
    request = messages_request(sent)
    provider: Json = {"upstreamModelId": "m", "operation": {"providerDialectId": MESSAGES}}
    admitted = {**request_dict(request), "reasoning": {"effort": "low"}}
    assert native_messages_body(request, admitted, provider, {}, stream=False) == {
        **sent,
        "output_config": {"effort": "low"},
    }
