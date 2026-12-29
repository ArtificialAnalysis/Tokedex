"""Every field of the SDK's own request type, through the engine and each provider client.

Each request in ``conformance/parity/canonical-requests.v1.json`` sends the provider
what the TypeScript SDK sent, tells the caller the same, or is refused at the same
path. A row that ``differs`` for Python is a recorded difference, and must still differ.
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
from tokedex.core.ir import CanonicalResponseRequest, FidelityDecision, FidelityError
from tokedex.engine.runtime import CallOptions, CompiledEngine, ContinuationOptions
from tokedex.providers.anthropic import anthropic
from tokedex.providers.cohere import cohere
from tokedex.providers.google import google
from tokedex.providers.openai import openai
from tokedex.providers.openai_compatible import openai_compatible, xai

from . import test_parity as parity

FILE = cast(dict[str, Any], parity.read_json(parity.CORPUS / "canonical-requests.v1.json"))
KEY = "fixture-key"
OUTCOME = ("sent", "headers", "told", "refused", "crashed")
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
    common: dict[str, Any] = {"api_key": KEY, "http_client": http_client}
    if client["factory"] == "cohere":
        return cohere(**common)
    common["input_modalities"] = ["image", "file", "audio", "video"]
    api = "responses" if cell["api"] == "openai.responses" else "chat_completions"
    match client["factory"]:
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


Send = Callable[[dict[str, Any], Any, bool], Awaitable[None]]


@asynccontextmanager
async def opened(
    cell: dict[str, Any], client: httpx2.AsyncClient, report: Callable[[FidelityDecision], None]
) -> AsyncGenerator[Send]:
    """Sends requests through the engine, or through the cell's provider client alone."""
    if "client" in cell:
        core = create_router(
            routes=[Route(provider=provider_client(cell, client), model=cell["model"])]
        )

        async def alone(request: dict[str, Any], policy: Any, streamed: bool) -> None:
            canonical = CanonicalResponseRequest.model_validate(request)
            options = ResponseCallOptions(fidelity=policy, admit_fidelity=report)
            if not streamed:
                await respond(core, canonical, options)
                return
            async for _event in stream_response(core, canonical, options):
                pass

        yield alone
        return
    engine = CompiledEngine(
        credentials=CREDENTIALS,
        authority=parity.authority(FILE["authority"]),
        http_client=client,
        now=lambda: 1_767_312_000,
        continuation=ContinuationOptions(owner_key=FILE["ownerKey"]),
    )

    async def served(request: dict[str, Any], policy: Any, streamed: bool) -> None:
        options = CallOptions(fidelity=policy, on_fidelity_decision=report)
        if not streamed:
            await engine.create(request, options)
            return
        async for _event in engine.stream(request, options):
            pass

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
    """Refuses every request the way a provider does, and keeps what each one sent."""

    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []

    async def answer(self, request: httpx2.Request) -> httpx2.Response:
        if request.url.host == "oauth2.googleapis.com":
            token = {"access_token": "fixture", "expires_in": 3600, "token_type": "Bearer"}
            return httpx2.Response(200, json=token)
        carried = {name: request.headers[name] for name in HEADERS if name in request.headers}
        body = json.loads(await request.aread())
        self.sent.append({"sent": body, **({"headers": carried} if carried else {})})
        error = {"message": "stop", "type": "invalid_request_error"}
        return httpx2.Response(400, json={"error": error})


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

    async def observe(send: Send, request: dict[str, Any], policy: str | None, stream: bool) -> Any:
        upstream.sent.clear()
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
                observed = await observe(send, request, policies.get("call"), stream)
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
