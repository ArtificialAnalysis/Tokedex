"""Provider contract harness tests (port of ``run-provider-contract.test.ts``).

The unit under test is the dispatch decision: :func:`validate_fixtures` (a
declared capability with a missing fixtures group must fail BEFORE any assertion
runs) and the :func:`run_provider_contract` flow (probe → validate → dispatch).
The per-capability runner bodies are now real (they drive a provider through an
``httpx2.MockTransport``); the end-to-end "dispatch reaches the runners and they
pass" proof rides the real OpenAI fixtures in
``tests/providers/openai/test_contract.py``.
"""

from __future__ import annotations

import httpx2
import pytest

from tokedex.conformance import (
    BaseFixtures,
    ContractFixtureError,
    ContractFixtures,
    ExpectedError,
    NegativeCase,
    ProviderFactory,
    RecordedResponse,
    StreamingFixtures,
    run_provider_contract,
    validate_fixtures,
)


class _StubProvider:
    def __init__(self, name: str, capabilities: frozenset[str]) -> None:
        self.name = name
        self.capabilities = capabilities


def _make_stub(caps: set[str]) -> ProviderFactory:
    frozen = frozenset(caps)

    def factory(_client: httpx2.AsyncClient) -> _StubProvider:
        return _StubProvider("stub", frozen)

    return factory


def _stub_base() -> BaseFixtures:
    def negative(case: str, status: int, subkind: str) -> NegativeCase:
        return NegativeCase(
            case=case,
            response=RecordedResponse(status=status, body={}),
            expected=ExpectedError(
                kind="Provider",
                subkind=subkind,
                status_code=status if case != "contextOverflow" else None,
            ),
        )

    return BaseFixtures(
        basic_request={"model": "stub", "messages": [{"role": "user", "content": "hi"}]},
        basic_native_request={"model": "stub"},
        basic_native_response={"id": "1", "model": "stub"},
        basic_expected_response={},
        auth401=negative("auth401", 401, "Authentication"),
        rate_limit_429=negative("rateLimit429", 429, "RateLimit"),
        context_overflow=negative("contextOverflow", 400, "ContextWindowExceeded"),
    )


def _base_only_fixtures(caps: set[str]) -> ContractFixtures:
    return ContractFixtures(name="stub", make_provider=_make_stub(caps), base=_stub_base())


# ── validate_fixtures: declared capability ⇒ fixtures present ─────────────────

# (capability string on the wire, ContractFixtures field name)
SINGLE_CAP_CASES = [
    ("vision", "vision"),
    ("streaming", "streaming"),
    ("structuredOutput", "structured_output"),
    ("multipleSystemMessages", "multiple_system_messages"),
    ("parallelToolCalls", "parallel_tool_calls"),
    ("reasoning", "reasoning"),
    ("cacheControlHints", "cache_control_hints"),
]


@pytest.mark.parametrize(("capability", "fixtures_key"), SINGLE_CAP_CASES)
def test_declared_capability_without_fixtures_is_rejected(
    capability: str, fixtures_key: str
) -> None:
    fixtures = _base_only_fixtures({capability})
    with pytest.raises(ContractFixtureError) as exc:
        validate_fixtures(fixtures, {capability})
    message = str(exc.value)
    assert capability in message
    assert f"ContractFixtures.{fixtures_key} is missing" in message


def test_tool_streaming_requires_both_tool_calling_and_streaming() -> None:
    base_only = _base_only_fixtures(set())

    # ToolCalling alone does NOT require tool_streaming fixtures.
    validate_fixtures(base_only, {"toolCalling"})

    # ToolCalling + Streaming, with the streaming group present but
    # tool_streaming missing → the tool_streaming gate fires.
    with_streaming = ContractFixtures(
        name="stub",
        make_provider=_make_stub(set()),
        base=_stub_base(),
        streaming=StreamingFixtures(
            basic_request={"model": "stub", "messages": []},
            basic_streaming_sse_body="",
            mid_stream_error_sse_body="",
        ),
    )
    with pytest.raises(ContractFixtureError) as exc:
        validate_fixtures(with_streaming, {"toolCalling", "streaming"})
    assert "ContractFixtures.tool_streaming is missing" in str(exc.value)


def test_fixtures_for_an_undeclared_capability_are_silently_allowed() -> None:
    # Full openai fixtures + an empty capability set: nothing is required.
    fixtures = ContractFixtures.from_vectors("openai", _make_stub(set()))
    validate_fixtures(fixtures, set())  # must not raise


def test_complete_fixtures_pass_for_the_full_openai_capability_set() -> None:
    fixtures = ContractFixtures.from_vectors("openai", _make_stub(set()))
    caps = {
        "streaming",
        "toolCalling",
        "parallelToolCalls",
        "structuredOutput",
        "vision",
        "reasoning",
        "multipleSystemMessages",
    }
    validate_fixtures(fixtures, caps)  # must not raise


# ── from_vectors builds groups per the provider manifest ─────────────────────


def test_from_vectors_populates_base_and_present_groups_for_openai() -> None:
    fixtures = ContractFixtures.from_vectors("openai", _make_stub(set()))
    assert fixtures.name == "openai"
    assert fixtures.base.model_in_wire_body is True
    assert fixtures.base.wire_messages_key == "messages"
    assert fixtures.base.auth401.response.status == 401
    assert fixtures.base.auth401.expected.subkind == "Authentication"
    assert fixtures.base.rate_limit_429.response.status == 429
    assert fixtures.base.rate_limit_429.expected.retry_after_ms == 5000
    # openai exports these suites...
    assert fixtures.vision is not None
    assert fixtures.streaming is not None
    assert fixtures.tool_streaming is not None
    assert fixtures.structured_output is not None
    assert fixtures.multiple_system_messages is not None
    assert fixtures.parallel_tool_calls is not None
    assert fixtures.reasoning is not None
    # ...but NOT cache-control (anthropic-only).
    assert fixtures.cache_control_hints is None


def test_from_vectors_respects_per_provider_manifests() -> None:
    anthropic = ContractFixtures.from_vectors("anthropic", _make_stub(set()))
    assert anthropic.cache_control_hints is not None

    google = ContractFixtures.from_vectors("google", _make_stub(set()))
    assert google.multiple_system_messages is None
    assert google.parallel_tool_calls is None
    assert google.cache_control_hints is None

    local = ContractFixtures.from_vectors("local-llm", _make_stub(set()))
    assert local.reasoning is None
    assert local.multiple_system_messages is None
    assert local.cache_control_hints is None


def test_from_vectors_loads_the_suites_with_no_capability_flag() -> None:
    # tool-result-images, tool-call-signature and video run whenever the
    # provider's manifest lists them.
    for provider in ("openai", "local-llm", "anthropic"):
        fixtures = ContractFixtures.from_vectors(provider, _make_stub(set()))
        assert fixtures.tool_result_images is not None and fixtures.tool_result_images.cases
        assert fixtures.tool_call_signature is None
        assert fixtures.video is None
    google = ContractFixtures.from_vectors("google", _make_stub(set()))
    assert google.tool_result_images is not None
    assert google.tool_result_images.base64_wire_marker is not None
    assert google.tool_call_signature is not None
    assert google.video is not None and len(google.video.cases) == 2


async def test_tool_result_images_runner_fails_a_provider_that_sends_the_wrong_wire() -> None:
    from tokedex.conformance.contract import run_tool_result_images
    from tokedex.providers.openai.client import openai

    fixtures = ContractFixtures.from_vectors("anthropic", _make_stub(set()))
    assert fixtures.tool_result_images is not None
    openai_base = ContractFixtures.from_vectors("openai", _make_stub(set())).base
    # An OpenAI Chat body is not the Anthropic wire the anthropic cases pin.
    with pytest.raises(AssertionError):
        await run_tool_result_images(
            "openai-as-anthropic",
            lambda client: openai(
                api="chat_completions",
                api_key="sk-contract",
                http_client=client,
                input_modalities=["image"],
            ),
            fixtures.tool_result_images,
            openai_base.basic_native_response,
        )


# ── run_provider_contract: probe → validate → dispatch ───────────────────────


async def test_run_provider_contract_validates_before_running_any_runner() -> None:
    # Declares "vision" but supplies no vision fixtures: must fail at validation,
    # NOT reach the (stubbed) base runner.
    fixtures = _base_only_fixtures({"vision"})
    with pytest.raises(ContractFixtureError) as exc:
        await run_provider_contract(fixtures)
    assert "vision" in str(exc.value)


async def test_run_provider_contract_drives_a_real_provider_end_to_end() -> None:
    # The harness probes capabilities, validates fixtures, and dispatches the
    # capability-gated runners against the real OpenAI provider (wired to an
    # httpx2.MockTransport via the vectors) — proving probe → validate → dispatch
    # → runners all execute and pass for a genuine provider.
    from tokedex.providers.openai.contract_fixtures import openai_contract_fixtures

    await run_provider_contract(openai_contract_fixtures())
