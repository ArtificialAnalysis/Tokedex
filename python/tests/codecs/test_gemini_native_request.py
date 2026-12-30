"""Native Gemini requests send what Google's SDK sends, or refuse it by name."""

from __future__ import annotations

import re
from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import encode_request
from tokedex.codecs.gemini import decode_request
from tokedex.core.ir import FidelityError

Json = dict[str, Any]
DEPLOYMENT = {
    "upstreamModelId": "fixture-model",
    "operation": {
        "providerDialectId": "google.generate-content",
        "requestContractId": "google.generate-content.request.v2",
    },
}
SCHEMA = {
    "type": "OBJECT",
    "properties": {"answer": {"type": "STRING", "nullable": True}},
    "propertyOrdering": ["answer"],
}
JSON_SCHEMA = {
    "type": "object",
    "properties": {"answer": {"type": "string"}},
    "required": ["answer"],
}
SAFETY = [{"category": "HARM_CATEGORY_HARASSMENT", "threshold": "BLOCK_ONLY_HIGH"}]
SAMPLING = {
    "temperature": 0.4,
    "topP": 0.9,
    "topK": 32,
    "seed": 7,
    "presencePenalty": 0.5,
    "frequencyPenalty": -0.25,
    "maxOutputTokens": 256,
    "responseLogprobs": True,
    "logprobs": 3,
}


def decode(**fields: Any) -> Json:
    body = {"contents": [{"role": "user", "parts": [{"text": "Hi"}]}], **fields}
    return decode_request(body, "fixture-model", False, True)


def wire(request: Json) -> Json:
    return encode_request(request, DEPLOYMENT, load_provider_facts())


def test_controls_with_a_canonical_home_take_it() -> None:
    typed = decode(
        generationConfig={
            **SAMPLING,
            "responseMimeType": "application/json",
            "responseJsonSchema": JSON_SCHEMA,
        },
        safetySettings=SAFETY,
    )
    assert {key: typed[key] for key in ("topK", "seed", "presencePenalty", "frequencyPenalty")} == {
        "topK": 32,
        "seed": 7,
        "presencePenalty": 0.5,
        "frequencyPenalty": -0.25,
    }
    assert typed["logprobs"] == {"enabled": True, "topLogprobs": 3}
    assert typed["text"] == {
        "format": {"type": "json_schema", "name": "response", "schema": JSON_SCHEMA}
    }
    assert typed["providerOptions"] == {"google": {"safetySettings": SAFETY}}
    open_api = decode(
        generationConfig={"responseMimeType": "application/json", "responseSchema": SCHEMA}
    )
    assert open_api["text"] == {"format": {"type": "json_object"}}
    assert open_api["extensions"] == {"google.gemini.generation-config": {"responseSchema": SCHEMA}}


def test_forced_call_limited_to_several_functions_and_part_media_resolution() -> None:
    image = {
        "inlineData": {"mimeType": "image/png", "data": "AA=="},
        "mediaResolution": {"level": "MEDIA_RESOLUTION_HIGH"},
    }
    request = decode(
        contents=[{"parts": [{"text": "Look"}, image]}],
        tools=[{"functionDeclarations": [{"name": "weather"}, {"name": "time"}, {"name": "news"}]}],
        toolConfig={
            "functionCallingConfig": {"mode": "ANY", "allowedFunctionNames": ["weather", "time"]}
        },
    )
    assert request["toolChoice"] == {
        "type": "allowed_tools",
        "mode": "required",
        "tools": [{"type": "function", "name": "weather"}, {"type": "function", "name": "time"}],
    }
    body = wire(request)
    assert body["toolConfig"] == {
        "functionCallingConfig": {"mode": "ANY", "allowedFunctionNames": ["weather", "time"]}
    }
    assert body["contents"][0]["parts"][1] == image
    video = {
        "fileData": {"fileUri": "gs://fixture/clip.mp4", "mimeType": "video/mp4"},
        "videoMetadata": {"fps": 1},
        "mediaResolution": {"level": "MEDIA_RESOLUTION_LOW"},
    }
    assert wire(decode(contents=[{"parts": [video]}]))["contents"][0]["parts"][0] == video


@pytest.mark.parametrize(
    ("fields", "message"),
    [
        (
            {
                "generationConfig": {
                    "responseMimeType": "application/json",
                    "responseSchema": {},
                    "responseJsonSchema": {},
                }
            },
            "mutually exclusive",
        ),
        (
            {"generationConfig": {"responseJsonSchema": {"type": "object"}}},
            "needs a responseMimeType",
        ),
        ({"generationConfig": {"responseModalities": ["TEXT", "TEXT"]}}, "returns text only"),
        ({"generationConfig": {"responseModalities": ["IMAGE"]}}, "constraint"),
        ({"generationConfig": {"mediaResolution": "HIGH"}}, "constraint"),
        ({"generationConfig": {"seed": 1.5}}, "seed must be an integer"),
        ({"generationConfig": {"topK": 2.5}}, "topK must be an integer"),
        ({"generationConfig": {"logprobs": 1.5}}, "logprobs must be an integer"),
        ({"generationConfig": {"logprobs": 3}}, "logprobs needs responseLogprobs: true"),
        (
            {"generationConfig": {"responseLogprobs": False, "logprobs": 3}},
            "logprobs needs responseLogprobs: true",
        ),
        ({"generationConfig": {"speechConfig": {}}}, "constraint"),
        ({"safetySettings": {"category": "HARM_CATEGORY_HARASSMENT"}}, "constraint"),
        (
            {
                "safetySettings": [
                    {
                        "category": "HARM_CATEGORY_HARASSMENT",
                        "threshold": "BLOCK_NONE",
                        "method": "SEVERITY",
                    }
                ]
            },
            "constraint",
        ),
        ({"cachedContent": "cachedContents/one"}, "constraint"),
        (
            {
                "tools": [{"functionDeclarations": [{"name": "a"}]}],
                "toolConfig": {
                    "functionCallingConfig": {"mode": "AUTO", "allowedFunctionNames": ["a"]}
                },
            },
            "unsupported tool mode",
        ),
        (
            {
                "tools": [{"functionDeclarations": [{"name": "a"}]}],
                "toolConfig": {
                    "functionCallingConfig": {"mode": "ANY", "allowedFunctionNames": ["a", ""]}
                },
            },
            "non-empty strings",
        ),
        (
            {
                "contents": [
                    {
                        "parts": [
                            {
                                "inlineData": {"mimeType": "image/png", "data": "AA=="},
                                "mediaResolution": {"level": "LOW"},
                            }
                        ]
                    }
                ]
            },
            "constraint",
        ),
    ],
)
def test_refuses_what_gemini_or_this_router_cannot_take(fields: Json, message: str) -> None:
    with pytest.raises(ValueError, match=re.escape(message)):
        decode(**fields)


def test_an_extra_field_the_request_already_sets_is_refused() -> None:
    request = decode(
        generationConfig={"responseMimeType": "application/json", "responseSchema": SCHEMA}
    )
    request["extensions"]["google.gemini.generation-config"]["responseMimeType"] = "text/plain"
    with pytest.raises(FidelityError) as caught:
        wire(request)
    assert caught.value.issues[0].path == (
        '$.extensions["google.gemini.generation-config"].responseMimeType'
    )


@pytest.mark.parametrize(
    "part",
    [
        {"executableCode": {"language": "PYTHON", "code": ""}, "thoughtSignature": "c2lnbmVk"},
        {"codeExecutionResult": {"outcome": "OUTCOME_OK", "output": "1", "id": "run_1"}},
        {"toolCall": {"toolType": "GOOGLE_SEARCH_WEB", "args": {"queries": ["rain"]}}},
        {"toolResponse": {"toolType": "NEW_TOOL", "response": {}}},
    ],
)
def test_a_part_of_geminis_own_tools_goes_back_as_it_came(part: Json) -> None:
    held = {"type": "opaque", "dialect": "google.gemini", "nativeType": next(iter(part))}
    turn = {"type": "message", "role": "user", "content": "Hi"}
    item = {**held, "id": "item_1", "assistantMessageId": "a1", "data": part}
    request = {"model": "fixture-model", "input": [turn, item, turn]}
    assert wire(request)["contents"][1] == {"role": "model", "parts": [part]}


SERVER_TOOL_PARTS: list[Json] = [
    {"executableCode": {"language": "PYTHON", "code": ""}, "thoughtSignature": "c2lnbmVk"},
    {"codeExecutionResult": {"outcome": "OUTCOME_OK", "output": "1", "id": "run_1"}},
    {"toolCall": {"toolType": "GOOGLE_SEARCH_WEB", "args": {"queries": ["rain"]}}},
    {"toolResponse": {"toolType": "NEW_TOOL", "response": {}}},
]


@pytest.mark.parametrize("part", SERVER_TOOL_PARTS)
def test_a_gemini_caller_sends_a_part_of_geminis_own_tools_back(part: Json) -> None:
    turns = [{"role": "user", "parts": [{"text": "Hi"}]}, {"role": "model", "parts": [part]}]
    request = decode(contents=[*turns, turns[0]])
    assert wire(request)["contents"][1] == turns[1]


@pytest.mark.parametrize(
    "part",
    [
        {"executableCode": {"language": "PYTHON"}},
        {"codeExecutionResult": {"outcome": ""}},
        {"toolCall": {"toolType": "GOOGLE_SEARCH_WEB", "args": "rain"}},
        {"toolResponse": {"toolType": "NEW_TOOL", "unknown": 1}},
    ],
)
def test_a_part_gemini_could_not_have_written_is_refused(part: Json) -> None:
    with pytest.raises(ValueError, match=r"Gemini|contents"):
        decode(contents=[{"role": "model", "parts": [part]}])
