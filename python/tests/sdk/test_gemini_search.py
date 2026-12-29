"""Direct Responses search uses only a reviewed Gemini translation."""

import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import omit_installed_router_rows

from tokedex import AsyncRouter
from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.codecs.canonical import GOOGLE, RESPONSES, decode_response
from tokedex.core.ir import FidelityDecision, FidelityError
from tokedex.sdk._native_request_types import ResponseRequestTools

Json = dict[str, Any]
SEARCH = {"type": "web_search"}
CACHED = {**SEARCH, "external_web_access": False}
QUERY = "RFC 9110"
URL = "https://example.org/rfc"
PAIR = {"id": "first", "toolType": "GOOGLE_SEARCH_WEB"}
CALL = {"toolCall": {**PAIR, "args": {"queries": [QUERY]}}, "thoughtSignature": "private"}
RESULT = {"toolResponse": {**PAIR, "response": {"search_suggestions": "<div>private</div>"}}}
GROUNDING = {
    "groundingChunks": [
        {"web": {"uri": "javascript:void(0)"}},
        {"web": {"uri": URL, "title": "RFC"}},
    ],
    "groundingSupports": [
        {
            "segment": {"startIndex": 5, "endIndex": 9, "text": "HTTP"},
            "groundingChunkIndices": [0, 1],
        },
        {"segment": {"endIndex": 4, "text": "fake"}, "groundingChunkIndices": [1]},
    ],
}


def _frame(*parts: Json, terminal: bool = False) -> Json:
    candidate: Json = {"content": {"role": "model", "parts": list(parts)}}
    if terminal:
        candidate.update(finishReason="STOP", groundingMetadata=GROUNDING)
    return {"candidates": [candidate]}


@pytest.fixture(scope="module")
def route() -> tuple[str, str]:
    authority = load_runtime()["compiled"]
    deployments = {d["deploymentId"]: d for d in authority["deployments"]}
    for group in authority["deploymentGroups"]:
        if len(group["operations"]) != 1:
            continue
        operation = single_wire_operation(group)
        if (
            group["enabled"]
            and group.get("addressable", True)
            and group["clientDialectId"] == RESPONSES
            and operation["providerDialectId"] == GOOGLE
            and {"translate-hosted-web-search", "translate-cached-web-search"}
            <= {
                decision["degradationId"]
                for decision in operation["fidelityAdmission"]["degradationDecisions"]
            }
        ):
            deployment = deployments[group["deploymentIds"][0]]
            if deployment["providerId"] == "google":
                return group["publicModelId"], deployment["credentialResolverRef"]["reference"]
    raise AssertionError("Expected an installed Responses route with both search translations")


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("variant", ["cached", "plain", "live", "preview"])
async def test_direct_search_discloses_translation_and_projects_grounding(
    route: tuple[str, str], streaming: bool, variant: str
) -> None:
    model, credential = route
    sent: list[Json] = []
    decisions: list[FidelityDecision] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        assert decisions
        sent.append(json.loads(request.content))
        if not streaming:
            return httpx2.Response(
                200, json=_frame(CALL, RESULT, {"text": "😀 HTTP"}, terminal=True)
            )
        frames = [_frame(part) for part in (CALL, RESULT, {"text": "😀 "}, {"text": "HTTP"})]
        frames.append(_frame(terminal=True))
        return httpx2.Response(
            200,
            text="".join(f"data: {json.dumps(frame)}\n\n" for frame in frames),
            headers={"content-type": "text/event-stream"},
        )

    tools: ResponseRequestTools
    if variant == "cached":
        tools = [{"type": "web_search", "external_web_access": False}]
    elif variant == "live":
        tools = [{"type": "web_search", "external_web_access": True}]
    elif variant == "plain":
        tools = [{"type": "web_search"}]
    else:
        tools = [{"type": "web_search_preview"}]
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(credentials={credential: "fixture"}, http_client=http) as router,
    ):
        if streaming:
            async with router.responses.stream(
                model=model,
                input="Look up RFC 9110.",
                tools=tools,
                fidelity="best_effort",
                on_fidelity_decision=decisions.append,
                include=["web_search_call.action.sources"],
            ) as source:
                events = [
                    event.model_dump(by_alias=True, exclude_unset=True) async for event in source
                ]
            assert events[-1]["type"] == "response.completed"
            wire = events[-1]["response"]
            kinds = [entry["type"] for entry in events]
            assert kinds.index("response.output_text.annotation.added") < kinds.index(
                "response.output_text.done"
            )
            assert [
                entry["item"] for entry in events if entry["type"] == "response.output_item.done"
            ] == wire["output"]
        else:
            answer = await router.responses.create(
                model=model,
                input="Look up RFC 9110.",
                tools=tools,
                fidelity="best_effort",
                on_fidelity_decision=decisions.append,
            )
            assert answer.x_tokedex_fidelity_v1_ is not None
            assert (
                answer.x_tokedex_fidelity_v1_.degradations[0].code
                == decisions[0].degradations[0].code
            )
            wire = answer.model_dump(by_alias=True, exclude_unset=True)
    assert len(sent) == 1
    assert sent[0]["tools"] == [{"googleSearch": {}}]
    assert sent[0]["toolConfig"] == {"includeServerSideToolInvocations": True}
    (loss,) = decisions[0].degradations
    assert loss.path == "$.tools"
    assert loss.code == (
        "provider.degradation.responses.cached_search_as_live_search"
        if variant == "cached"
        else "provider.degradation.hosted_web_search_translated"
    )
    if variant == "cached":
        assert loss.target == "live_search"
        assert "public web" in loss.reason and "fees" in loss.reason
    call, message = wire["output"]
    assert call["type"] == "web_search_call" and call["status"] == "completed"
    assert call["action"] == {
        "type": "search",
        "query": QUERY,
        "queries": [QUERY],
        "sources": [{"type": "url", "url": URL}],
    }
    text = message["content"][0]
    assert text["text"] == "😀 HTTP"
    assert text["annotations"] == [
        {"type": "url_citation", "url": URL, "title": "RFC", "start_index": 3, "end_index": 7}
    ]
    assert "private" not in json.dumps(wire)


async def test_direct_search_refuses_unrepresentable_controls_before_dispatch(
    route: tuple[str, str],
) -> None:
    model, credential = route
    sent: list[Json] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json=_frame({"text": "no search"}, terminal=True))

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(credentials={credential: "fixture"}, http_client=http) as router,
    ):
        base: Json = {"model": model, "input": "hi", "tools": [SEARCH], "fidelity": "best_effort"}
        refused: list[Json] = [
            {"fidelity": "strict"},
            {"fidelity": "strict", "tools": [CACHED]},
            {"tools": [SEARCH, CACHED]},
            {"tools": [{**SEARCH, "external_web_access": True, "search_context_size": "high"}]},
            {"tools": [{**SEARCH, "external_web_access": None}]},
            {"tools": [{**CACHED, "filters": {"allowed_domains": ["example.org"]}}]},
            {"tools": [{**SEARCH, "user_location": {"type": "approximate"}}]},
            {"tool_choice": "none"},
            {"tool_choice": "required"},
            {"tool_choice": SEARCH},
            {"max_tool_calls": 1},
        ]
        for case in refused:
            with pytest.raises(FidelityError, match="Choose a compatible model"):
                await router.responses.create(**{**base, **case})
        assert not sent
        answer = await router.responses.create(
            model=model,
            input="hi",
            tools=[
                {"type": "function", "name": "run", "parameters": {"type": "object"}},
                {"type": "web_search"},
            ],
            fidelity="best_effort",
            tool_choice="auto",
        )
    assert sent[0]["tools"] == [
        {"functionDeclarations": [{"name": "run", "parametersJsonSchema": {"type": "object"}}]},
        {"googleSearch": {}},
    ]
    assert sent[0]["toolConfig"] == {
        "includeServerSideToolInvocations": True,
        "functionCallingConfig": {"mode": "AUTO"},
    }
    assert [item.type for item in answer.output] == ["message"]


@pytest.mark.parametrize("missing", ["group", "member", "ceiling"])
async def test_cached_translation_needs_group_and_member_approval(
    route: tuple[str, str], missing: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    model, credential = route
    runtime = load_runtime()
    authority = runtime["compiled"]
    group = next(
        g
        for g in authority["deploymentGroups"]
        if g["publicModelId"] == model and g["clientDialectId"] == RESPONSES
    )
    identifier = "translate-cached-web-search"
    if missing == "ceiling":
        group["projectionContract"]["fidelityCeiling"]["allowedDegradationIds"].remove(identifier)
    else:
        members = [
            op
            for d in authority["deployments"]
            if d["deploymentId"] in group["deploymentIds"]
            for op in d["operations"]
            if op["operationId"] == single_wire_operation(group)["operationId"]
        ]
        for operation in members if missing == "member" else [single_wire_operation(group)]:
            admission = operation["fidelityAdmission"]
            admission["degradationDecisions"] = [
                rule
                for rule in admission["degradationDecisions"]
                if rule["degradationId"] != identifier
            ]
    monkeypatch.setattr("tokedex.engine.runtime.load_runtime", lambda: runtime)
    omit_installed_router_rows(monkeypatch)

    def unexpected(request: httpx2.Request) -> httpx2.Response:
        pytest.fail("No search may be sent without both approvals")

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as http,
        AsyncRouter(credentials={credential: "fixture"}, http_client=http) as router,
    ):
        with pytest.raises(FidelityError, match="Choose a compatible model"):
            await router.responses.create(
                model=model,
                input="hi",
                tools=[{"type": "web_search", "external_web_access": False}],
                fidelity="best_effort",
            )


def test_gemini_rejects_unrequested_and_unmatched_search_results() -> None:
    with pytest.raises(ValueError, match="unsupported Gemini part"):
        decode_response(_frame(CALL, RESULT, terminal=True), GOOGLE, "fixture", "model")
    for parts in (
        [CALL],
        [RESULT],
        [CALL, CALL],
        [CALL, RESULT, RESULT],
        [CALL, {"toolResponse": {**PAIR, "response": {"error": "failed"}}}],
    ):
        with pytest.raises(ValueError, match="Google Search"):
            decode_response(
                _frame(*parts, terminal=True), GOOGLE, "fixture", "model", translate_search=True
            )
