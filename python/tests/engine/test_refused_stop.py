"""Stop sequences on a member whose route refuses them, on an invented authority.

The route's ``stopSequencesRefused`` fact says the upstream refuses them, so the engine
never sends them there and cuts the answer at them itself, under either fidelity policy.
The TypeScript reference is the engine's ``compiled-groups.test.ts`` case for the same
behavior.
"""

from __future__ import annotations

import json
from typing import Any

import httpx2
import pytest
from tests.engine.support import install_invented_providers

from tokedex import AsyncRouter
from tokedex.core.ir import FidelityPolicy

Json = dict[str, Any]
MODEL = "invented/refuses-stop"


def completion(text: str) -> Json:
    return {
        "id": "fixture",
        "object": "chat.completion",
        "created": 0,
        "model": "refuser-1",
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": text},
                "finish_reason": "stop",
            }
        ],
        "usage": {"prompt_tokens": 1, "completion_tokens": 5, "total_tokens": 6},
    }


async def test_stop_sequences_are_applied_by_the_engine_on_a_refusing_member_under_either_policy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    generic = install_invented_providers(monkeypatch, {MODEL: [("refuser-1", "alpha")]})
    for operation in generic["deployments"][0]["operations"]:
        operation["stopSequencesRefused"] = True
    bodies: list[Json] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        bodies.append(json.loads(request.content))
        return httpx2.Response(200, json=completion("one two </block> three"))

    router = AsyncRouter(
        credentials={"OPENAI_API_KEY": "fixture-key"},
        http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(respond)),
    )
    policies: tuple[FidelityPolicy, ...] = ("strict", "best_effort")
    for fidelity in policies:
        answer = await router.chat.completions.create(
            model=MODEL,
            messages=[{"role": "user", "content": "Count"}],
            stop=["</block>"],
            fidelity=fidelity,
        )
        assert answer.choices[0].message.content == "one two "
        assert answer.choices[0].finish_reason == "stop"
    await router.close()
    assert len(bodies) == 2
    assert all("stop" not in sent for sent in bodies)
