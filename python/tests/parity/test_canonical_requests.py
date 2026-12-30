"""Every field of the SDK's own request type, through the engine and each provider client.

Each request in ``conformance/parity/canonical-requests.v1.json`` sends the provider
what the TypeScript SDK sent, tells the caller the same, or is refused at the same
path. A row that ``differs`` for Python is a recorded difference, and must still differ.

A request named in ``answers`` takes two turns. The provider answers the first, whole or
as a stream, and the row is about the second, which sends the SDK's own output back.
"""

from __future__ import annotations

import base64
import json
import re
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any, cast

import httpx2
import pytest

from tokedex.core import ResponseCallOptions, Route, create_router, respond, stream_response
from tokedex.core.ir import (
    CanonicalResponseRequest,
    FidelityDecision,
    FidelityError,
    OutputItem,
)
from tokedex.engine.runtime import CallOptions, CompiledEngine, ContinuationOptions
from tokedex.providers.anthropic import anthropic
from tokedex.providers.cohere import cohere
from tokedex.providers.google import google
from tokedex.providers.openai import openai
from tokedex.providers.openai_compatible import openai_compatible, xai

from . import test_parity as parity

FILE = cast(dict[str, Any], parity.read_json(parity.CORPUS / "canonical-requests.v1.json"))
KEY = "fixture-key"
OUTCOME = ("sent", "headers", "told", "refused", "crashed", "unasked", "unanswered")
HEADERS = [
    name
    for name in cast(Any, parity.RULES)["upstreamRequest"]["headerValues"]
    if name != "content-type"
]


def service_account() -> str:
    key = base64.b64encode((parity.ROOT / FILE["signingKey"]).read_bytes()).decode()
    return json.dumps(
        {
            "type": "service_account",
            "client_email": "robot@fixture.invalid",
            "private_key_id": "fixture",
            "private_key": f"-----BEGIN PRIVATE KEY-----\n{key}\n-----END PRIVATE KEY-----",
        }
    )


CREDENTIALS = {
    **FILE["credentials"],
    **{name: service_account() for name in FILE["serviceAccounts"]},
}


def provider_client(cell: dict[str, Any], http_client: httpx2.AsyncClient) -> Any:
    client = cell["client"]
    common: dict[str, Any] = {
        "api_key": KEY,
        "http_client": http_client,
        "input_modalities": ["image", "file", "audio", "video"],
    }
    api = "responses" if cell["api"] == "openai.responses" else "chat_completions"
    match client["factory"]:
        case "cohere":
            return cohere(**common)
        case "openai":
            return openai(**common, api=api)
        case "xai":
            return xai(**common, api=api)
        case "anthropic":
            return anthropic(**common)
        case "google":
            return google(**common)
        case _:
            return openai_compatible(
                **common,
                name=cell["provider"],
                base_url=client["baseUrl"],
                reviewed_host=client.get("reviewedHost"),
            )


# The items of the answer, or None when a stream ends without one.
Send = Callable[[dict[str, Any], Any, bool], Awaitable[list[OutputItem] | None]]


@asynccontextmanager
async def opened(
    cell: dict[str, Any], client: httpx2.AsyncClient, report: Callable[[FidelityDecision], None]
) -> AsyncGenerator[Send]:
    """Sends requests through the engine, or through the cell's provider client alone."""
    if "client" in cell:
        core = create_router(
            routes=[Route(provider=provider_client(cell, client), model=cell["model"])]
        )

        async def alone(
            request: dict[str, Any], policy: Any, streamed: bool
        ) -> list[OutputItem] | None:
            canonical = CanonicalResponseRequest.model_validate(request)
            options = ResponseCallOptions(fidelity=policy, admit_fidelity=report)
            if not streamed:
                result = await respond(core, canonical, options)
                return result.responses[0].output
            output = None
            async for view in stream_response(core, canonical, options):
                if view.event.type == "response.completed" and view.event.response is not None:
                    output = view.event.response.output
            return output

        yield alone
        return
    engine = CompiledEngine(
        credentials=CREDENTIALS,
        authority=parity.authority(FILE["authority"]),
        http_client=client,
        now=lambda: 1_767_312_000,
        continuation=ContinuationOptions(owner_key=FILE["ownerKey"]),
    )

    async def served(
        request: dict[str, Any], policy: Any, streamed: bool
    ) -> list[OutputItem] | None:
        options = CallOptions(fidelity=policy, on_fidelity_decision=report)
        if not streamed:
            return (await engine.create(request, options)).output
        output = None
        async for event in engine.stream(request, options):
            if event.type == "response.completed" and event.response is not None:
                output = event.response.output
        return output

    try:
        yield served
    finally:
        await engine.close()


def refusal(error: BaseException) -> dict[str, Any]:
    """Where a refusal says the request is wrong, by the path every canonical error names."""
    at: BaseException | None = error
    while at is not None:
        if isinstance(at, FidelityError):
            return {"refused": sorted({issue.path for issue in at.issues})}
        named = re.match(r"(\$\S*): ", str(at))
        if named:
            return {"refused": [named[1]]}
        if type(at) in (TypeError, KeyError, AttributeError, IndexError, AssertionError):
            return {"crashed": True}
        at = at.__cause__
    return {"refused": []}


class Upstream:
    """Keeps what each request sent, and refuses every one that has no answer waiting."""

    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []
        self.answers: list[httpx2.Response] = []

    async def answer(self, request: httpx2.Request) -> httpx2.Response:
        if request.url.host == "oauth2.googleapis.com":
            token = {"access_token": "fixture", "expires_in": 3600, "token_type": "Bearer"}
            return httpx2.Response(200, json=token)
        carried = {name: request.headers[name] for name in HEADERS if name in request.headers}
        body = json.loads(await request.aread())
        self.sent.append({"sent": body, **({"headers": carried} if carried else {})})
        if self.answers:
            return self.answers.pop()
        error = {"message": "stop", "type": "invalid_request_error"}
        return httpx2.Response(400, json={"error": error})


def answered(answer: dict[str, Any], stream: bool) -> httpx2.Response:
    """A provider's answer, whole or as the stream its API sends."""
    if not stream:
        return httpx2.Response(200, json=answer["body"])
    said = answer["stream"]
    framed = not isinstance(said, str)
    kind = "application/vnd.amazon.eventstream" if framed else "text/event-stream"
    content = base64.b64decode(said["base64"]) if framed else said.encode()
    return httpx2.Response(200, headers={"content-type": kind}, content=content)


def addressed(cell: dict[str, Any], row: dict[str, Any], policies: dict[str, str]) -> Any:
    """The row's request, sent to the cell's model and naming its provider."""
    fields = json.dumps(FILE["requests"][row["request"]])
    fields = fields.replace('"$provider"', json.dumps(cell["provider"]))
    fidelity = {"fidelity": policies["request"]} if "request" in policies else {}
    return {"model": cell["model"], **json.loads(fields), **fidelity}


@pytest.mark.parametrize("name", FILE["cells"])
async def test_every_request_is_sent_reported_or_refused_as_typescript_does(name: str) -> None:
    cell = FILE["cells"][name]
    upstream = Upstream()
    told: set[str] = set()

    def report(decision: FidelityDecision) -> None:
        losses = (*decision.degradations, *(decision.issues or ()))
        told.update(f"{loss.path} {loss.code}" for loss in losses)

    async def observe(
        send: Send,
        request: dict[str, Any],
        policy: str | None,
        stream: bool,
        answer: dict[str, Any] | None,
    ) -> Any:
        upstream.sent.clear()
        if answer is not None:
            upstream.answers = [answered(answer, stream)]
            try:
                output = await send(request, policy, stream)
            except Exception:  # noqa: BLE001 - only whether the caller got the answer matters
                output = None
            upstream.answers.clear()
            if not upstream.sent:
                return {"unasked": True}
            if output is None:
                return {"unanswered": True}
            upstream.sent.clear()
            # A caller answers only the calls it was given.
            given = {item.get("callId") for item in output} | {None}
            then = [item for item in answer["then"] if item.get("callId") in given]
            request = {**request, "input": [*request["input"], *output, *then]}
        told.clear()
        try:
            await send(request, policy, stream)
        except Exception as error:  # noqa: BLE001 - every refusal is compared
            if not upstream.sent:
                return refusal(error)
        if len(upstream.sent) != 1:
            return {"requests": list(upstream.sent)}
        return {**upstream.sent[0], **({"told": sorted(told)} if told else {})}

    different: list[str] = []
    transport = httpx2.MockTransport(upstream.answer)
    async with (
        httpx2.AsyncClient(transport=transport, follow_redirects=False, timeout=None) as client,
        opened(cell, client, report) as send,
    ):
        for row in cell["rows"]:
            instead = row.get("differs", {}).get("python")
            for run in row["runs"]:
                policies = dict(part.split("=") for part in run.split() if "=" in part)
                stream = run.endswith("stream")
                request = addressed(cell, row, policies)
                observed = await observe(
                    send, request, policies.get("call"), stream, FILE["answers"].get(row["request"])
                )
                expected = {key: row[key] for key in OUTCOME if key in row}
                if stream and "sent" in expected:
                    expected["sent"] = {**cell["stream"], **expected["sent"]}
                same = observed == expected
                if expected.get("refused") == []:
                    # TypeScript's refusal names no path, so there is none to compare.
                    same = "refused" in observed
                # A listed difference must still differ, and in the way it is listed.
                if same if instead is None else not same and instead in observed:
                    continue
                shown = {"request": row["request"], "run": run, "listed": instead}
                different.append(json.dumps({**shown, "sdk": observed, "typescript": expected}))
    assert different == [], "\n".join(different)
