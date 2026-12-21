from __future__ import annotations

from typing import Any

import pytest

from tokedex.core.errors import ProviderErrorData
from tokedex.core.ir import CanonicalStreamEvent
from tokedex.engine import runtime


def test_pre_commit_stream_error_follows_the_attempting_members_wire(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The same rate_limit_error code is a documented rate limit only on Messages.
    slices = {
        "chat-member": {"providerDialectId": "openai.chat-completions"},
        "messages-member": {"providerDialectId": "anthropic.messages"},
    }
    seen: list[str] = []

    def member_slice(group: dict[str, Any], deployment_id: str) -> dict[str, Any]:
        assert deployment_id in group["deploymentIds"]
        seen.append(deployment_id)
        return slices[deployment_id]

    monkeypatch.setattr(runtime, "member_slice", member_slice)
    group = {
        "groupId": "g",
        "deploymentIds": list(slices),
        "operations": [{"providerDialectId": "openai.chat-completions"}],
    }
    event = CanonicalStreamEvent.model_validate(
        {
            "type": "error",
            "sequenceNumber": 0,
            "responseId": "resp_member",
            "error": {"code": "rate_limit_error", "message": "provider response failed"},
        }
    )
    subkinds: list[str] = []
    for member in slices:
        data = runtime._pre_commit_stream_error(  # pyright: ignore[reportPrivateUsage]
            event, {"deploymentId": member, "providerId": "p", "upstreamModelId": "m"}, group
        ).data
        assert isinstance(data, ProviderErrorData)
        subkinds.append(data.subkind)
    assert subkinds == ["ServerError", "RateLimit"]
    assert seen == ["chat-member", "messages-member"]
