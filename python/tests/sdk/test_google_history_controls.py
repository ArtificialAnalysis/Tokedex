"""Google history errors retain codec order before unsigned-call admission."""

from typing import Any

import pytest

from tokedex.catalogue import load_provider_facts
from tokedex.codecs.canonical import encode_request
from tokedex.core.ir import FidelityError


@pytest.mark.parametrize("policy", ["strict", "best_effort"])
@pytest.mark.parametrize(
    ("case", "path", "feature"),
    [
        ("empty-signature", "$.input[1].providerState", "Google thought-signature replay"),
        ("malformed", "$.input[1].arguments", "malformed/non-finite function arguments"),
        ("non-object", "$.input[1].arguments", "non-object function arguments"),
        ("named-user", "$.input[0]", "named user message"),
        ("named-assistant", "$.input[0]", "named assistant message"),
    ],
)
def test_google_history_controls(policy: str, case: str, path: str, feature: str) -> None:
    message: dict[str, Any] = {"type": "message", "role": "user", "content": "Continue."}
    call: dict[str, Any] = {
        "type": "function_call",
        "id": "fc_fixture",
        "assistantMessageId": "assistant",
        "callId": "fixture-call",
        "callIdSource": "router",
        "name": "lookup",
        "arguments": "{}",
    }
    if case == "empty-signature":
        call["providerState"] = [
            {"type": "google.thought_signature", "signature": "", "encoding": "base64"}
        ]
    elif case in {"malformed", "non-object"}:
        call["arguments"] = "{" if case == "malformed" else "[]"
    else:
        message["role"] = case.removeprefix("named-")
        message["name"] = "fixture-name"
        if message["role"] == "assistant":
            message["assistantMessageId"] = "assistant-named"
    with pytest.raises(FidelityError) as caught:
        encode_request(
            {"model": "fixture-model", "input": [message, call]},
            {
                "upstreamModelId": "fixture-model",
                "operation": {"providerDialectId": "google.generate-content"},
            },
            load_provider_facts(),
            fidelity=policy,
        )
    issue = caught.value.issues[0]
    assert issue.path == path
    assert issue.feature == feature
    if case == "empty-signature":
        assert issue.code == "provider.fidelity.google.thought_signature_replay"
        assert issue.reason == "the replay state is not a valid Google thoughtSignature carrier"
        assert issue.related_paths == ["$.input[1].assistantMessageId", "$.input[1].id"]
