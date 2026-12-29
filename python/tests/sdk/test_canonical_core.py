"""Current public caller-routed contracts, independent of compiled host routing."""

from __future__ import annotations

import json

import httpx2
import pytest

import tokedex.core
import tokedex.core.ir
import tokedex.providers.anthropic
import tokedex.providers.openai
from tokedex.core import Route, create_router
from tokedex.core.errors import AuthenticationError, ProviderErrorData, upstream_error_body
from tokedex.core.factories.console_observer import console_observer
from tokedex.core.provider import CancelToken
from tokedex.sdk import AsyncRouter, RouterCustomModel


async def test_google_prompt_refusal_stream_preserves_valid_invocation_metadata() -> None:
    from tokedex.core import stream_response
    from tokedex.core.ir import ModelStreamEventSchema
    from tokedex.providers.google import google

    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content="data: "
            + json.dumps(
                {"promptFeedback": {"blockReason": "SAFETY"}, "responseId": "google_fixture"}
            )
            + "\n\n",
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = google(api_key="fixture", http_client=client)
        router = create_router(routes=[Route(provider=provider, model="fixture")])
        events = [
            event async for event in stream_response(router, {"model": "caller", "input": "hi"})
        ]
    assert len(sent) == len(events) == 1
    wire = events[0].model_dump(by_alias=True, exclude_unset=True)
    ModelStreamEventSchema.parse(wire)
    assert "invocation" not in wire
    assert wire["event"]["type"] == "invocation.completed"
    result = wire["event"]["result"]
    assert result["responses"] == result["coordinates"] == []
    assert result["extensions"] == {"google.gemini": {"promptFeedback": {"blockReason": "SAFETY"}}}
    assert result["invocation"]["providerInvocationId"] == "google_fixture"
    assert result["invocation"]["fidelity"]["policy"] == "best_effort"


async def test_preaborted_call_never_dispatches() -> None:
    token = CancelToken()
    token.abort()

    def unexpected(request: httpx2.Request) -> httpx2.Response:
        raise AssertionError("an aborted request must not dispatch")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client:
        async with AsyncRouter(
            credentials={},
            http_client=client,
            custom_models=[RouterCustomModel("fixture", "http://127.0.0.1:9")],
        ) as router:
            with pytest.raises(Exception) as caught:
                await router.chat.completions.create(
                    model="fixture", messages=[{"role": "user", "content": "hi"}], cancel=token
                )
            assert getattr(getattr(caught.value, "data", None), "subkind", None) == "Abort"


def test_error_capture_and_console_do_not_disclose_credentials() -> None:
    secret = "fixture-secret-credential"
    body = json.dumps({"error": {"message": "rejected " + secret, secret: "denied"}})
    captured = upstream_error_body(401, body, [secret])
    assert secret not in json.dumps(captured)
    assert "[redacted]" in captured["body"]
    lines: list[str] = []
    observe = console_observer(log=lines.append)
    error = AuthenticationError(
        ProviderErrorData(
            subkind="Authentication", provider="fixture", model="fixture", message=secret
        )
    )
    observe(
        {
            "stage": "error",
            "providerName": "host\nforged-line",
            "model": "fixture",
            "error": error.data.model_dump(by_alias=True),
        }
    )
    assert len(lines) == 1 and "\n" not in lines[0] and secret not in lines[0]


def test_public_error_utilities_bound_diagnostics_and_preserve_typed_failures() -> None:
    from tokedex.core.errors import DocumentInputErrorData, StructuredOutputErrorData

    secret = "obvious-fixture-credential"
    error = tokedex.core.AuthenticationError(
        ProviderErrorData(
            subkind="Authentication", provider="fixture", model="invented", message=secret
        )
    )
    data = tokedex.core.extract_router_error_data(error)
    assert data is not None and data.kind == "Provider"
    assert tokedex.core.extract_router_error_data(ValueError(secret)) is None
    assert tokedex.core.is_credential_fault(error.data)
    assert secret not in tokedex.core.client_safe_error_message(error)
    assert tokedex.core.redact_secrets(f"{secret}-{secret}", [secret]) == "[redacted]-[redacted]"
    assert tokedex.core.redact_secrets_in_value({secret: [f"quoted {secret}"]}, [secret]) == {
        "[redacted]": ["quoted [redacted]"]
    }
    bounded = tokedex.core.upstream_error_body(
        500, "x" * (tokedex.core.UPSTREAM_ERROR_BODY_MAX_CHARS + 1)
    )
    assert len(bounded["body"]) == tokedex.core.UPSTREAM_ERROR_BODY_MAX_CHARS
    message = "x" * (tokedex.core.UPSTREAM_ERROR_MESSAGE_MAX_CHARS + 1)
    bounded_message = tokedex.core.upstream_error_body(
        500, json.dumps({"error": {"message": message}})
    )
    assert len(bounded_message["message"]) == tokedex.core.UPSTREAM_ERROR_MESSAGE_MAX_CHARS
    document = DocumentInputErrorData(
        reason="unreachable", message=secret, path="$.input[0].content[0]", status_code=404
    )
    public = tokedex.core.document_input_public_message(document)
    assert "$.input[0].content[0]" in public and "404" in public and secret not in public
    assert secret not in tokedex.core.document_input_public_message(
        document.model_copy(update={"path": secret})
    )
    structured = tokedex.core.materialize_router_error(
        StructuredOutputErrorData(subkind="InvalidJson", message="model returned invalid JSON")
    )
    assert isinstance(structured, tokedex.core.StructuredOutputError)
    assert set(tokedex.core.REASONING_EFFORTS) == {
        "none",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
    }


async def test_public_chat_lane_and_admission_veto_preserve_the_dispatch_boundary() -> None:
    from tokedex.core.types import ChatRequest, UserMessage

    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            200,
            json={
                "id": "native",
                "model": "upstream",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "ready"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = tokedex.providers.openai.openai(
            api_key="obvious-fixture-key", http_client=client
        )
        router = tokedex.core.create_router(
            routes=[tokedex.core.Route(provider=provider, model="upstream")]
        )
        lane = tokedex.core.chat_lane(router)
        assert tokedex.core.chat_lane(lane) is lane
        await lane.chat(
            ChatRequest(model="public-alias", messages=[UserMessage(content="hello")]), None
        )
        assert len(sent) == 1 and json.loads(sent[0].content)["model"] == "upstream"
        decision = tokedex.core.admit_provider_request(
            provider, {"model": "upstream", "input": "hello"}
        )
        assert decision.policy == "best_effort" and decision.provider_profile_id

        def veto(value: tokedex.core.ir.FidelityDecision) -> None:
            raise tokedex.core.FidelityAdmissionVeto(value)

        with pytest.raises(tokedex.core.FidelityAdmissionVeto) as error:
            await tokedex.core.respond(
                router,
                {"model": "public-alias", "input": "hello"},
                tokedex.core.ResponseCallOptions(admit_fidelity=veto),
            )
        assert error.value.vetoed.provider_profile_id == decision.provider_profile_id
        assert len(sent) == 1


@pytest.mark.parametrize(
    ("error_type", "expected"),
    [
        ("authentication_error", "Authentication"),
        ("not_authentication_error_fixture", "ServerError"),
    ],
)
async def test_stream_error_authentication_requires_a_documented_category(
    error_type: str, expected: str
) -> None:
    from tokedex.core import ProviderError, RetryPolicy, stream_response
    from tokedex.providers.anthropic import anthropic

    sent: list[httpx2.Request] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content="event: error\ndata: "
            + json.dumps({"type": "error", "error": {"type": error_type, "message": "refused"}})
            + "\n\n",
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = anthropic(api_key="obvious-fixture-key", http_client=client)
        router = create_router(
            routes=[Route(provider=provider, model="invented-fixture")],
            retries=RetryPolicy(max_attempts=1),
        )
        seen: list[object] = []
        with pytest.raises(ProviderError) as caught:
            async for event in stream_response(
                router, {"model": "caller", "input": "hello", "maxOutputTokens": 1024}
            ):
                seen.append(event)
    assert len(sent) == 1
    assert caught.value.data.subkind == expected
    assert bool(caught.value.data.credential_fault) is (expected == "Authentication")
    # Before anything reached the caller, the error event is raised, never yielded.
    assert seen == []


@pytest.mark.parametrize("path", ["provider-events", "responses", "provider-chat", "chat"])
async def test_anthropic_stream_errors_preserve_the_public_error_channel(path: str) -> None:

    sent: list[httpx2.Request] = []
    seen: list[object] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content='event: error\ndata: {"type":"error","error":'
            '{"type":"invalid_request_error","message":"prompt is too long"}}\n\n',
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        provider = tokedex.providers.anthropic.anthropic(
            api_key="obvious-fixture-key", http_client=client
        )
        router = tokedex.core.create_router(
            routes=[tokedex.core.Route(provider=provider, model="invented-fixture")],
            retries=tokedex.core.RetryPolicy(max_attempts=1),
        )
        canonical = tokedex.core.ir.CanonicalResponseRequest(
            model="invented-fixture", input="hello", max_output_tokens=1024
        )
        flat = tokedex.core.ChatRequest(
            model="invented-fixture",
            messages=[tokedex.core.UserMessage(content="hello")],
            max_output_tokens=1024,
        )
        context = tokedex.core.RequestContext(cancel=tokedex.core.CancelToken())
        if path == "provider-events":
            callback = getattr(provider, "stream_events")
            async for event in callback(canonical, context):
                seen.append(event)
        else:
            if path == "responses":
                iterator = tokedex.core.stream_response(router, canonical)
            elif path == "provider-chat":
                iterator = getattr(provider, "stream")(flat, context)
            else:
                iterator = tokedex.core.stream(router, flat)
            with pytest.raises(tokedex.core.ProviderError) as caught:
                async for event in iterator:
                    seen.append(event)
            assert caught.value.data.subkind == (
                "ServerError" if path == "responses" else "ContextWindowExceeded"
            )
            if path == "responses":
                assert caught.value.data.provider_code == "invalid_request_error"
                assert caught.value.data.invalid_response is None
        assert len(sent) == 1
    # A provider's own stream keeps the error event; a router raises it before any commit.
    if path == "provider-events":
        assert len(seen) == 1
        event = seen[0]
        assert isinstance(event, tokedex.core.ir.ModelStreamEvent)
        wire = event.model_dump(by_alias=True, exclude_unset=True)
        tokedex.core.ir.ModelStreamEventSchema.parse(wire)
        assert wire["event"]["type"] == "error"
        assert wire["event"]["error"] == {
            "code": "invalid_request_error",
            "message": "anthropic: provider response failed",
        }
    else:
        assert seen == []
