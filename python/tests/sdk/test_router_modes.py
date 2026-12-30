from __future__ import annotations

import asyncio
import gzip
import json
import os
import re
from collections.abc import Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from typing import Any, Literal, TypedDict

import httpx2
import pytest
from pydantic import SecretStr
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex import AsyncRouter, AsyncRouterOptions, ProviderNotServedError, Router, run_tools
from tokedex.catalogue import load_runtime, single_wire_operation
from tokedex.engine import native_batch
from tokedex.engine.batch_key import load_batch_secret
from tokedex.sdk.batch import BatchCallOptions, BatchClientError, BatchFileResult, BatchItem

Json = dict[str, Any]


def test_gateway_model_detail_requests_the_selected_client_api() -> None:
    model = "invented-maker/fixture-model"
    dialect = "openai.responses"

    def reply(request: httpx2.Request) -> httpx2.Response:
        assert request.method == "GET"
        assert request.url.raw_path == (
            b"/prefix/v1/models/invented-maker%2Ffixture-model?client_dialect_id=openai.responses"
        )
        return httpx2.Response(
            200, json={"id": model, "object": "model", "client_dialect_id": dialect}
        )

    with (
        httpx2.Client(transport=httpx2.MockTransport(reply)) as http,
        Router(
            base_url="http://127.0.0.1/prefix", api_key="fixture-key", http_client=http
        ) as router,
    ):
        row = router.models.retrieve(model, client_dialect_id=dialect)
    assert (row.id, row.client_dialect_id) == (model, dialect)


def _address(provider_id: str, operation: str) -> tuple[str, Json]:
    authority = load_runtime()["compiled"]
    deployments = {d["deploymentId"]: d for d in authority["deployments"]}
    for group in authority["deploymentGroups"]:
        if (
            not group["enabled"]
            or not group["discovery"]["listed"]
            or group["clientDialectId"] != operation
        ):
            continue
        for key in group["deploymentIds"]:
            d = deployments[key]
            if (
                d["enabled"]
                and d["providerId"] == provider_id
                and d.get("nativeBatch", {}).get("status") == "supported"
                and any(
                    o["operationId"] == single_wire_operation(group)["operationId"]
                    and o["providerDialectId"] == operation
                    for o in d["operations"]
                )
            ):
                return group["publicModelId"], d
    raise AssertionError("Expected a reviewed native Batch route")


async def test_embedded_batch_preflights_search_in_every_item_before_upload() -> None:
    model, deployment = _address("anthropic", "anthropic.messages")
    sent: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request.url.path)
        return httpx2.Response(200, json={"id": "batch_fixture", "processing_status": "ended"})

    body: Json = {"max_tokens": 10, "messages": [{"role": "user", "content": "hi"}]}
    search = {"type": "web_search_20250305", "name": "web_search"}
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(
            credentials={deployment["credentialResolverRef"]["reference"]: "fixture-key"},
            batch_receipt_secret="fixture-batch-receipt",
            http_client=http,
        ) as router,
    ):
        with pytest.raises(BatchClientError, match="Choose a compatible model") as error:
            await router.batches.create(
                model=model,
                operation="messages",
                items=[
                    BatchItem(custom_id="first", body=body),
                    BatchItem(custom_id="last", body={**body, "tools": [search]}),
                ],
            )
        assert (error.value.status, error.value.code) == (422, "unsupported")
    assert not sent


async def test_responses_batch_inspects_direct_and_configured_tool_lists() -> None:
    model, deployment = _address("openai", "openai.responses")
    sent: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request.url.path)
        if request.url.path.endswith("/files"):
            return httpx2.Response(200, json={"id": "fixture-file"})
        return httpx2.Response(200, json={"id": "fixture-batch", "status": "validating"})

    search = [{"type": "web_search", "external_web_access": False}]
    nested: Json = {
        "type": "namespace",
        "name": "research",
        "tools": search,
        "config": {"tools": []},
    }
    declarations: list[Json] = [
        {"tools": [{"type": "namespace", "tools": search}]},
        {"tools": [{"type": "namespace", "config": {"tools": search}}]},
        {"tools": [nested]},
        {"tools": [{"type": "namespace", "tools": [], "config": {"tools": search}}]},
        {"tools": [{"type": "tool_search", "config": {"tools": search}}]},
        {"tools": [{"type": "deferred", "tools": search}]},
        {"tool_choice": {"type": "allowed_tools", "tools": search, "config": {"tools": []}}},
        {"tool_choice": {"type": "allowed_tools", "tools": [], "config": {"tools": search}}},
        {"input": [{"type": "additional_tools", "tools": [nested]}]},
        {"instructions": [{"type": "tool_search_output", "tools": [nested]}]},
    ]
    plain = BatchItem(custom_id="first", body={"input": "hi"})
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(
            credentials={deployment["credentialResolverRef"]["reference"]: "fixture-key"},
            batch_receipt_secret="fixture-batch-receipt",
            http_client=http,
        ) as router,
    ):
        for declaration in declarations:
            last = BatchItem(custom_id="last", body={"input": "hi", **declaration})
            with pytest.raises(BatchClientError, match="Choose a compatible model") as error:
                await router.batches.create(model=model, operation="responses", items=[plain, last])
            assert (error.value.status, error.value.code) == (422, "unsupported"), declaration
        assert not sent

        # Client function names and schema examples are never hosted declarations.
        local = {"type": "function", "name": "web_search", "parameters": {"examples": search}}
        tools: list[Json] = [
            {"type": "tool_search"},
            {"type": "namespace", "config": {"name": "local", "tools": [local]}},
        ]
        item = BatchItem(custom_id="client", body={"input": "hi", "tools": tools})
        await router.batches.create(model=model, operation="responses", items=[plain, item])
        assert sent == ["/v1/files", "/v1/batches"]


async def test_embedded_batch_create_inherits_and_can_override_router_provider_pin() -> None:
    model, deployment = _address("anthropic", "anthropic.messages")
    sent: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        sent.append(request.url.path)
        assert request.url.host == "api.anthropic.com"
        return httpx2.Response(200, json={"id": "batch_fixture", "processing_status": "ended"})

    items = [
        BatchItem(
            custom_id="fixture",
            body={"max_tokens": 10, "messages": [{"role": "user", "content": "hi"}]},
        )
    ]
    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http,
        AsyncRouter(
            providers=["fireworks"],
            credentials={deployment["credentialResolverRef"]["reference"]: "fixture-key"},
            batch_receipt_secret="fixture-batch-receipt",
            http_client=http,
        ) as router,
    ):
        for options in (None, BatchCallOptions()):
            with pytest.raises(ProviderNotServedError) as refused:
                await router.batches.create(
                    model=model, operation="messages", items=items, options=options
                )
            assert refused.value.requested == ("fireworks",)
            assert refused.value.providers == (deployment["providerId"],)
        with pytest.raises(ValueError, match="must name at least one provider"):
            await router.batches.create(
                model=model,
                operation="messages",
                items=items,
                options=BatchCallOptions(providers=[]),
            )
        assert sent == []

        job = await router.batches.create(
            model=model,
            operation="messages",
            items=items,
            options=BatchCallOptions(providers=[deployment["providerId"]]),
        )
        assert sent == ["/v1/messages/batches"]

        await router.batches.retrieve(job.id)
    assert sent == ["/v1/messages/batches", "/v1/messages/batches/batch_fixture"]


@pytest.mark.parametrize("configured", [False, True])
async def test_embedded_job_reopens_only_under_original_owner_and_reads_provider_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, configured: bool
) -> None:
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path))
    monkeypatch.delenv("TOKEDEX_BATCH_RECEIPT_SECRET", raising=False)
    model, deployment = _address("anthropic", "anthropic.messages")
    calls: list[str] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        assert request.headers["x-api-key"] == "example-provider-key"
        assert request.url.host == "api.anthropic.com"
        calls.append(request.url.path)
        if request.url.path == "/v1/messages/batches":
            assert json.loads(request.content)["requests"] == [
                {
                    "custom_id": "example",
                    "params": {
                        "model": deployment["upstreamModelId"],
                        "max_tokens": 10,
                        "messages": [{"role": "user", "content": "hi"}],
                    },
                }
            ]
            return httpx2.Response(
                200, json={"id": "batch_one", "processing_status": "in_progress"}
            )
        if request.url.path.endswith("/results"):
            return httpx2.Response(
                200,
                headers={"content-encoding": "gzip", "content-type": "application/octet-stream"},
                stream=httpx2.ByteStream(gzip.compress(b'{"custom_id":"example"}\n')),
            )
        return httpx2.Response(200, json={"id": "batch_one", "processing_status": "ended"})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as client:
        options = AsyncRouterOptions(
            http_client=client,
            credentials={deployment["credentialResolverRef"]["reference"]: "example-provider-key"},
            batch_receipt_secret=SecretStr("obvious-receipt-fixture") if configured else None,
        )
        async with AsyncRouter(options) as first:
            assert await first.models.list()
            assert not (tmp_path / "tokedex").exists()
            with pytest.raises(BatchClientError, match="independent"):
                await first.batches.create(
                    model=model,
                    operation="messages",
                    items=[BatchItem(custom_id="invalid", body={"stream": True})],
                )
            job = await first.batches.create(
                model=model,
                operation="messages",
                items=[
                    BatchItem(
                        custom_id="example",
                        body={
                            "model": "ignored",
                            "max_tokens": 10,
                            "messages": [{"role": "user", "content": "hi"}],
                        },
                    )
                ],
            )
            assert job.native["id"] == "batch_one" and job.id != "batch_one"
        async with AsyncRouter(replace(options, batch_owner_key="other")) as other:
            with pytest.raises(BatchClientError, match="unavailable"):
                await other.batches.cancel(job.id)
        if configured:
            async with AsyncRouter(
                replace(options, batch_receipt_secret="another-receipt-fixture")
            ) as other_key:
                with pytest.raises(BatchClientError, match="unavailable"):
                    await other_key.batches.retrieve(job.id)
        async with AsyncRouter(options) as reopened:
            assert (await reopened.batches.retrieve(job.id)).native["processing_status"] == "ended"
            with pytest.raises(BatchClientError) as missing:
                await reopened.batches.results(job.id, file="errors")
            assert (missing.value.status, missing.value.code, str(missing.value)) == (
                404,
                "batch_file_unavailable",
                "The requested Batch result file is unavailable.",
            )
            file = await reopened.batches.results(job.id)
            assert isinstance(file, BatchFileResult)
            assert not file.response.is_stream_consumed
            assert "content-encoding" not in file.response.headers
            assert await file.response.aread() == b'{"custom_id":"example"}\n'
        assert calls == [
            "/v1/messages/batches",
            "/v1/messages/batches/batch_one",
            "/v1/messages/batches/batch_one/results",
        ]


@pytest.mark.parametrize("upstream_status", [404, 429])
async def test_batch_submission_classifies_provider_rejection(upstream_status: int) -> None:
    model, deployment = _address("anthropic", "anthropic.messages")
    transport = httpx2.MockTransport(lambda _: httpx2.Response(upstream_status))
    async with httpx2.AsyncClient(transport=transport) as http:
        async with AsyncRouter(
            http_client=http,
            credentials={deployment["credentialResolverRef"]["reference"]: "obvious-fixture"},
            batch_receipt_secret="obvious-receipt-fixture",
        ) as router:
            with pytest.raises(BatchClientError) as failure:
                await router.batches.create(
                    model=model, operation="messages", items=[BatchItem(custom_id="one", body={})]
                )
    assert (failure.value.status, failure.value.code, str(failure.value)) == (
        502,
        "batch_provider_error",
        "The Batch request could not be completed.",
    )


async def test_rejected_batch_returns_while_input_file_cleanup_is_still_pending(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(native_batch, "_CLEANUP_TIMEOUT_SECONDS", 0.02)
    finish_delete = asyncio.Event()
    deleted = asyncio.Event()
    model, deployment = _address("openai", "openai.responses")

    async def upstream(request: httpx2.Request) -> httpx2.Response:
        if request.method == "DELETE":
            try:
                await finish_delete.wait()
            except asyncio.CancelledError:
                # Model a transport that finishes its pending request after cancellation.
                await finish_delete.wait()
            deleted.set()
            return httpx2.Response(204)
        if request.url.path.endswith("/files"):
            return httpx2.Response(200, json={"id": "fixture-file"})
        return httpx2.Response(422)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(upstream)) as http:
        async with AsyncRouter(
            http_client=http,
            credentials={deployment["credentialResolverRef"]["reference"]: "obvious-fixture"},
            batch_receipt_secret="obvious-receipt-fixture",
        ) as router:
            try:
                async with asyncio.timeout(HANG_LIMIT_SECONDS):
                    with pytest.raises(BatchClientError) as failure:
                        await router.batches.create(
                            model=model,
                            operation="responses",
                            items=[BatchItem(custom_id="one", body={})],
                        )
                assert (failure.value.status, failure.value.code) == (502, "batch_provider_error")
                assert not deleted.is_set()
            finally:
                finish_delete.set()
            await asyncio.wait_for(deleted.wait(), timeout=HANG_LIMIT_SECONDS)


def test_gateway_gemini_uses_url_model_and_helpers_use_discovered_protocol() -> None:
    calls: list[str] = []
    model = "project/model.v1.2"
    response = {
        "candidates": [
            {
                "content": {"role": "model", "parts": [{"text": '{"value":2}'}]},
                "finishReason": "STOP",
                "index": 0,
            }
        ],
        "responseId": "provider-result",
    }

    def gateway(request: httpx2.Request) -> httpx2.Response:
        path = request.url.raw_path.decode()
        calls.append(path)
        assert request.url.host == "gateway.invalid" and "cookie" not in request.headers
        if path == "/prefix/v1/models":
            assert request.headers["authorization"] == "Bearer gateway-key"
            return httpx2.Response(
                200,
                json={
                    "object": "list",
                    "models": [],
                    "data": [
                        {
                            "id": model,
                            "client_dialect_id": "google.generate-content",
                            "native_batch": [],
                        }
                    ],
                },
            )
        assert (
            request.headers["x-goog-api-key"] == "gateway-key"
            and "authorization" not in request.headers
        )
        body = json.loads(request.content)
        assert "model" not in body and "stream" not in body and "contents" in body
        if ":streamGenerateContent" in path:
            return httpx2.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=f"data: {json.dumps(response)}\n\n",
            )
        return httpx2.Response(200, json=response)

    with (
        httpx2.Client(
            transport=httpx2.MockTransport(gateway), cookies={"private": "cookie"}
        ) as client,
        Router(
            base_url="https://gateway.invalid/prefix/", api_key="gateway-key", http_client=client
        ) as router,
    ):
        assert router.models.list()[0].id == model
        with router.generate_content.stream(
            model=model, contents=[{"parts": [{"text": "hi"}]}]
        ) as packets:
            assert [packet.responseId for packet in packets] == ["provider-result"]
        answer = run_tools(router, "answer", model=model, tools=[])
        assert answer.final_response.text == '{"value":2}'
    assert calls == [
        "/prefix/v1/models",
        "/prefix/v1/models/project%2Fmodel.v1.2:streamGenerateContent?alt=sse",
        "/prefix/v1/models",
        "/prefix/v1/models/project%2Fmodel.v1.2:generateContent",
    ]


class _FidelityControls(TypedDict, total=False):
    fidelity: Literal["strict", "best_effort"]
    extra_headers: dict[str, str]


@pytest.mark.parametrize(
    ("options", "expected"),
    [
        ({}, None),
        ({"fidelity": "strict"}, "strict"),
        ({"fidelity": "best_effort"}, "best_effort"),
        ({"extra_headers": {"X-Tokedex-Fidelity-Policy": "strict"}}, "strict"),
        ({"extra_headers": {"X-Tokedex-Fidelity-Policy": "best_effort"}}, "best_effort"),
        (
            {"fidelity": "strict", "extra_headers": {"X-Tokedex-Fidelity-Policy": "best_effort"}},
            "strict",
        ),
        (
            {"fidelity": "best_effort", "extra_headers": {"X-Tokedex-Fidelity-Policy": "strict"}},
            "strict",
        ),
    ],
)
def test_gateway_native_calls_forward_the_strictest_explicit_fidelity_policy(
    options: _FidelityControls, expected: str | None
) -> None:
    sent: list[str | None] = []

    def reject(request: httpx2.Request) -> httpx2.Response:
        sent.append(request.headers.get("x-tokedex-fidelity-policy"))
        return httpx2.Response(422, json={"error": {"message": "fixture refusal"}})

    with (
        httpx2.Client(transport=httpx2.MockTransport(reject)) as client,
        Router(
            base_url="https://gateway.invalid", api_key="fixture-key", http_client=client
        ) as router,
    ):
        with pytest.raises(httpx2.HTTPStatusError):
            router.responses.create(model="fixture", input="check", **options)
        with (
            pytest.raises(httpx2.HTTPStatusError),
            router.responses.stream(model="fixture", input="check", **options) as responses,
        ):
            list(responses)
        with pytest.raises(httpx2.HTTPStatusError):
            router.chat.completions.create(model="fixture", messages=[], **options)
        with (
            pytest.raises(httpx2.HTTPStatusError),
            router.chat.completions.stream(model="fixture", messages=[], **options) as chat,
        ):
            list(chat)
        with pytest.raises(httpx2.HTTPStatusError):
            router.messages.create(model="fixture", messages=[], max_tokens=8, **options)
        with (
            pytest.raises(httpx2.HTTPStatusError),
            router.messages.stream(model="fixture", messages=[], max_tokens=8, **options) as turn,
        ):
            list(turn)
    # Omission delegates the default to the gateway. Neither per-call control can relax strict.
    assert sent == [expected] * 6


def test_gateway_http_error_preserves_status_and_redacts_credential() -> None:
    reports: list[Mapping[str, str]] = []

    def reject(request: httpx2.Request) -> httpx2.Response:
        assert request.headers["authorization"] == "Bearer a/b"
        assert request.headers["x-tokedex-fidelity-policy"] == "strict"
        assert "cookie" not in request.headers
        assert request.headers["x-tokedex-trace"] == "false"
        assert request.headers["x-tokedex-project-id"] == "project"
        assert request.headers["x-opencode-session"] == "ses_fixture"
        assert request.headers["x-grok-session-id"] == "grok_fixture"
        assert request.headers["x-vibe-session-id"] == "vibe_fixture"
        assert request.headers["x-mirror-session-id"] == "mirror_fixture"
        return httpx2.Response(
            403,
            json={"error": {"message": "refused a%2Fb"}},
            headers={
                "x-request-id": "request-1",
                "x-should-retry": "false",
                "set-cookie": "private",
                "x-tokedex-strategy": "a%2Fb",
            },
        )

    with (
        httpx2.Client(transport=httpx2.MockTransport(reject)) as client,
        Router(
            base_url="https://gateway.invalid",
            api_key=SecretStr("a/b"),
            http_client=client,
            default_headers={
                "X-Tokedex-Trace": "true",
                "X-Tokedex-Project-Id": "project",
                "Cookie": "ignored",
            },
            on_response_headers=reports.append,
        ) as router,
        pytest.raises(httpx2.HTTPStatusError) as failure,
    ):
        router.responses.create(
            model="fixture",
            input="hello",
            fidelity="strict",
            extra_headers={
                "X-TOKEDEX-TRACE": "false",
                "X-OpenCode-Session": "ses_fixture",
                "X-Grok-Session-Id": "grok_fixture",
                "X-Vibe-Session-Id": "vibe_fixture",
                "X-Mirror-Session-Id": "mirror_fixture",
                "Authorization": "ignored",
                "cookie": "ignored",
                "x-tokedex-fidelity-policy": "best_effort",
            },
        )
    assert reports == [{"x-request-id": "request-1", "x-should-retry": "false"}]
    assert failure.value.response.status_code == 403
    assert failure.value.response.headers["x-request-id"] == "request-1"
    assert "x-tokedex-strategy" not in failure.value.response.headers
    assert "a%2Fb" not in str(failure.value) and "a/b" not in str(failure.value)
    assert "a%2Fb" not in failure.value.response.text


@pytest.mark.parametrize("streamed", [False, True])
def test_gateway_exposes_dialect_error_body(streamed: bool) -> None:
    detail = {"code": "unsupported", "message": "Invalid message", "param": "input[0]"}
    body = (
        {"type": "error", **detail}
        if streamed
        else {"error": {**detail, "type": "invalid_request_error"}}
    )

    def reject(_: httpx2.Request) -> httpx2.Response:
        if streamed:
            return httpx2.Response(
                200,
                text=f"event: error\ndata: {json.dumps(body)}\n\n",
                headers={"content-type": "text/event-stream"},
            )
        return httpx2.Response(422, json=body)

    with (
        httpx2.Client(transport=httpx2.MockTransport(reject)) as client,
        Router(
            base_url="https://gateway.invalid",
            api_key="fixture-key",
            http_client=client,
        ) as router,
        pytest.raises(httpx2.HTTPStatusError, match="Invalid message") as exc,
    ):
        if streamed:
            with router.responses.stream(model="fixture", input="hi") as stream:
                list(stream)
        else:
            router.responses.create(model="fixture", input="hi")
    assert exc.value.response.status_code == (200 if streamed else 422)
    assert exc.value.response.json() == body


async def test_gateway_call_deadline_overrides_borrowed_http_timeout_for_body_and_stream() -> None:
    seen: list[float] = []

    def upstream(request: httpx2.Request) -> httpx2.Response:
        seen.append(request.extensions["timeout"]["read"])
        if request.url.path.endswith("/count_tokens"):
            return httpx2.Response(200, json={"input_tokens": 2})
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text='event: message_stop\ndata: {"type":"message_stop"}\n\n',
        )

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(upstream), timeout=0.1) as http,
        AsyncRouter(
            base_url="https://gateway.invalid", api_key="fixture-key", http_client=http
        ) as router,
    ):
        await router.messages.count_tokens(model="fixture", messages=[])
        await router.messages.count_tokens(model="fixture", messages=[], timeout_ms=20_000)
        async with router.messages.stream(
            model="fixture", messages=[], timeout_ms=20_000
        ) as stream:
            assert [event.type async for event in stream] == ["message_stop"]
    assert seen == [0.1, 20.0, 20.0]


def test_lazy_batch_key_is_private_and_racing_writers_read_one_secret(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path))
    with ThreadPoolExecutor(max_workers=8) as workers:
        futures = [workers.submit(load_batch_secret) for _ in range(16)]
        keys = {future.result() for future in futures}
    (key,) = keys
    path = tmp_path / "tokedex" / "batch-receipt.key"
    assert re.fullmatch("[0-9a-f]{64}", key)
    assert path.read_bytes() == key.encode() + b"\n"
    assert list(path.parent.iterdir()) == [path]
    if os.name == "posix":
        assert path.stat().st_mode & 0o777 == 0o600
        assert path.parent.stat().st_mode & 0o777 == 0o700


@pytest.mark.parametrize(
    "unsafe",
    ["corrupt", "symlink", "permissions", "root_symlink", "root_writable", "relative_root"],
)
async def test_unsafe_key_refuses_batch_before_provider_dispatch(
    unsafe: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path))
    monkeypatch.delenv("TOKEDEX_BATCH_RECEIPT_SECRET", raising=False)
    path = tmp_path / "tokedex" / "batch-receipt.key"
    path.parent.mkdir(mode=0o700)
    if unsafe == "symlink":
        target = tmp_path / "target"
        target.write_bytes(b"a" * 64 + b"\n")
        path.symlink_to(target)
    else:
        if unsafe == "permissions" and os.name != "posix":
            pytest.skip("POSIX permission bits")
        path.write_bytes(b"corrupt" if unsafe == "corrupt" else b"a" * 64 + b"\n")
        path.chmod(0o644 if unsafe == "permissions" else 0o600)

    if unsafe == "root_symlink":
        alias = tmp_path / "state-alias"
        alias.symlink_to(tmp_path, target_is_directory=True)
        monkeypatch.setenv("XDG_STATE_HOME", str(alias))
    elif unsafe == "root_writable":
        if os.name != "posix":
            pytest.skip("POSIX permission bits")
        tmp_path.chmod(0o777)
    elif unsafe == "relative_root":
        monkeypatch.setenv("XDG_STATE_HOME", "relative-batch-state")

    def unexpected(_: httpx2.Request) -> httpx2.Response:
        pytest.fail("Receipt persistence failed before any provider operation")

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(unexpected)) as client,
        AsyncRouter(credentials={}, http_client=client) as router,
    ):
        with pytest.raises(BatchClientError, match="storage is unavailable") as cause:
            await router.batches.create(
                model="fixture", operation="messages", items=[BatchItem(custom_id="one", body={})]
            )
        assert cause.value.status == 503


async def test_embedded_gemini_blocked_stream_reports_one_completed_invocation() -> None:
    model, deployment = _address("google", "google.generate-content")
    events: list[Json] = []

    def provider(_: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text='data: {"promptFeedback":{"blockReason":"SAFETY"}}\n\n',
        )

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(provider)) as client,
        AsyncRouter(
            credentials={deployment["credentialResolverRef"]["reference"]: "example-key"},
            http_client=client,
            observer=events.append,
        ) as router,
    ):
        async with router.generate_content.stream(
            model=model, contents=[{"parts": [{"text": "hi"}]}]
        ) as stream:
            packets = [
                packet.model_dump(by_alias=True, exclude_unset=True) async for packet in stream
            ]
    assert packets[-1]["promptFeedback"]["blockReason"] == "SAFETY"
    assert [event["stage"] for event in events][-2:] == ["stream-end", "completion"]
    assert events[-1]["result"]["responses"] == []
    assert (
        events[-1]["result"]["extensions"]["google.gemini"]["promptFeedback"]["blockReason"]
        == "SAFETY"
    )


@pytest.mark.parametrize("client_type", [Router, AsyncRouter])
@pytest.mark.parametrize(
    "options",
    [
        {"base_url": "https://gateway.invalid"},
        {"api_key": "fixture"},
        {"base_url": "https://gateway.invalid", "api_key": "fixture", "custom_models": []},
    ],
)
def test_constructor_refuses_ambiguous_mode(client_type: type, options: Json) -> None:
    with pytest.raises(TypeError, match="gateway mode"):
        client_type(**options)


@pytest.mark.parametrize(("finish_second", "accepted"), [(True, True), (False, False)])
def test_gateway_gemini_stream_finishes_each_observed_candidate(
    finish_second: bool, accepted: bool
) -> None:
    frames = [
        {"candidates": [{"index": i, "content": {"parts": [{"text": str(i)}]}} for i in (3, 7)]},
        {"candidates": [{"index": 3, "finishReason": "STOP"}]},
    ]
    if finish_second:
        frames.append({"candidates": [{"index": 7, "finishReason": "STOP"}]})
    with (
        httpx2.Client(
            transport=httpx2.MockTransport(
                lambda _: httpx2.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    text="".join(f"data: {json.dumps(frame)}\n\n" for frame in frames),
                )
            )
        ) as client,
        Router(base_url="https://gateway.invalid", api_key="fixture", http_client=client) as router,
        router.generate_content.stream(
            model="fixture", contents=[{"parts": [{"text": "hi"}]}]
        ) as stream,
    ):
        if accepted:
            assert len(list(stream)) == len(frames)
        else:
            with pytest.raises(ValueError, match="before its terminal"):
                list(stream)


@pytest.mark.parametrize(
    ("part", "expected"),
    [
        (
            {"inlineData": {"mimeType": "image/png"}},
            {"inlineData": {"mimeType": "image/png", "data": ""}},
        ),
        (
            {"inlineData": {"mimeType": None, "data": None}},
            {"inlineData": {"mimeType": "application/octet-stream", "data": ""}},
        ),
        (
            {"fileData": {"data": "irrelevant", "fileUri": "gs://public-fixture/file"}},
            {
                "fileData": {
                    "mimeType": "application/octet-stream",
                    "fileUri": "gs://public-fixture/file",
                }
            },
        ),
    ],
)
def test_gemini_output_media_uses_its_native_carrier(part: Json, expected: Json) -> None:
    from tokedex.codecs.canonical import GOOGLE, decode_invocation
    from tokedex.codecs.gemini import encode_invocation

    raw = {"candidates": [{"index": 0, "finishReason": "STOP", "content": {"parts": [part]}}]}
    response = encode_invocation(decode_invocation(raw, GOOGLE, "google", "example"))
    assert response["candidates"][0]["content"]["parts"] == [expected]
