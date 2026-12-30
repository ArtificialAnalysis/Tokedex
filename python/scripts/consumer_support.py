"""Shared fixture transport and capture for separate SDK and internal consumers."""

from __future__ import annotations

import asyncio
import base64
import email.utils
import json
import re
import sys
import time
from collections.abc import AsyncIterator
from dataclasses import asdict, is_dataclass
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import patch

import httpx2
from pydantic import BaseModel

from tokedex.core import (
    CancelToken,
    ProviderError,
    ProviderErrorData,
    tool,
)
from tokedex.core.errors import is_credential_fault
from tokedex.core.ir import FidelityDecision
from tokedex.core.tools import ToolDef
from tokedex.engine.runtime import CallOptions
from tokedex.engine.runtime import CustomModel as RouterCustomModel
from tokedex.sdk.wire import WireModel

RETRY_HINT_MAX_MS = 3_600_000
_IMF_FIXDATE = re.compile(
    r"(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)"
    r" \d{4} \d{2}:\d{2}:\d{2} GMT"
)


def _bounded(ms: float) -> int | None:
    return min(round(ms), RETRY_HINT_MAX_MS) if ms >= 0 else None


def retry_after_ms(value: str | None, now: float | None = None) -> int | None:
    """A Retry-After header (delay seconds, or an HTTP date) in ms, bounded; else None."""
    if value is None:
        return None
    text = value.strip()
    if re.fullmatch(r"\d{1,7}", text):
        return _bounded(int(text) * 1_000)
    if _IMF_FIXDATE.fullmatch(text):
        at = email.utils.parsedate_to_datetime(text).timestamp()
        return _bounded(max(0.0, at - (time.time() if now is None else now)) * 1_000)
    return None


def retry_info_ms(text: Any) -> int | None:
    """Google's ``google.rpc.RetryInfo.retryDelay`` (``"37s"``) in an error body, in ms."""
    if not isinstance(text, str):
        return None
    try:
        body: Any = json.loads(text)
    except ValueError:
        return None
    entries = cast("list[Any]", body) if isinstance(body, list) else [body]
    for entry in entries:
        error: Any = cast("dict[str, Any]", entry).get("error") if isinstance(entry, dict) else None
        details: Any = None
        if isinstance(error, dict):
            details = cast("dict[str, Any]", error).get("details")
        for detail in cast("list[Any]", details) if isinstance(details, list) else []:
            if not isinstance(detail, dict):
                continue
            fields = cast("dict[str, Any]", detail)
            kind = fields.get("@type")
            delay = fields.get("retryDelay")
            matched = (
                re.fullmatch(r"(\d{1,7}(?:\.\d{1,9})?)s", delay) if isinstance(delay, str) else None
            )
            if isinstance(kind, str) and kind.endswith("google.rpc.RetryInfo") and matched:
                return _bounded(float(matched.group(1)) * 1_000)
    return None


def native_call_id(value: Any) -> str | None:
    """Find the first native tool identity in a buffered result or event transcript."""
    if isinstance(value, dict):
        node = cast(dict[str, Any], value)
        if node.get("type") in ("function_call", "custom_tool_call") and isinstance(
            node.get("call_id"), str
        ):
            return node["call_id"]
        if node.get("type") == "tool_use" and isinstance(node.get("id"), str):
            return node["id"]
        for call in node.get("tool_calls", []):
            if isinstance(call.get("id"), str):
                return call["id"]
        children = list(node.values())
    elif isinstance(value, list):
        children = cast(list[Any], value)
    else:
        return None
    return next((found for child in children if (found := native_call_id(child))), None)


class Answer(BaseModel):
    ready: bool


class Lookup(BaseModel):
    key: str


def plain(value: Any) -> Any:
    if isinstance(value, WireModel):
        return value.model_dump(mode="json", by_alias=True, exclude_unset=True)
    if isinstance(value, BaseModel):
        serialized = value.model_dump(mode="json", by_alias=True, exclude_unset=True)
        for name, field in type(value).model_fields.items():
            if (
                name in value.model_fields_set
                or field.is_required()
                or name in {"role", "type", "kind"}
            ):
                alias = field.serialization_alias or field.alias or name
                child = getattr(value, name)
                if isinstance(child, (BaseModel, dict, list, tuple)):
                    serialized[alias] = plain(child)
                elif alias not in serialized:
                    serialized[alias] = value.model_dump(mode="json", by_alias=True)[alias]
        return serialized
    if is_dataclass(value) and not isinstance(value, type):
        return plain(asdict(value))
    if isinstance(value, dict):
        return {key: plain(child) for key, child in cast(dict[str, Any], value).items()}
    if isinstance(value, (list, tuple)):
        return [plain(child) for child in cast(list[Any] | tuple[Any, ...], value)]
    return value


class InterruptedBody(httpx2.AsyncByteStream):
    """A response body that stalls or disconnects after its first chunk."""

    def __init__(self, content: bytes, stall_at: int, stall_ms: int | None) -> None:
        self._content, self._stall_at, self._stall_ms = content, stall_at, stall_ms

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield self._content[: self._stall_at]
        if self._stall_ms is None:
            raise httpx2.ReadError("fixture body disconnected")
        await asyncio.sleep(self._stall_ms / 1000)
        yield self._content[self._stall_at :]


def _progress(phase: str, index: int) -> None:
    # The parent times only these phase changes, even if no result ever arrives.
    print(json.dumps({"transportProgress": phase, "index": index}), flush=True)


class ObservedBody(httpx2.AsyncByteStream):
    """Observe upstream reads without bypassing HTTP decoding or cleanup."""

    def __init__(self, stream: httpx2.AsyncByteStream, index: int) -> None:
        self._stream, self._index = stream, index

    async def __aiter__(self) -> AsyncIterator[bytes]:
        _progress("waiting", self._index)
        try:
            async for chunk in self._stream:
                if chunk:
                    _progress("progress", self._index)
                yield chunk
                _progress("waiting", self._index)
        except (Exception, asyncio.CancelledError):
            _progress("interrupted", self._index)
            raise
        # End the upstream wait before the client closes or decodes the body.
        _progress("complete", self._index)

    async def aclose(self) -> None:
        await self._stream.aclose()


async def consume(command: dict[str, Any], factory: Any) -> dict[str, Any]:
    if command.get("manualClock"):
        if command.get("live"):
            raise ValueError("manual clock requires recorded transport")
        clock = [0.0]
        loop = asyncio.get_running_loop()
        with (
            patch("tokedex.engine.runtime.time", SimpleNamespace(monotonic=lambda: clock[0])),
            patch.object(loop, "time", lambda: clock[0]),
        ):
            return await _consume(command, factory, clock)
    return await _consume(command, factory)


async def _consume(
    command: dict[str, Any], factory: Any, clock: list[float] | None = None
) -> dict[str, Any]:
    requests: list[dict[str, Any]] = []
    pending: dict[httpx2.Request, int] = {}
    observe_transport = command.get("transportProgress") is True
    lifecycle: list[dict[str, Any]] = []
    decisions: list[dict[str, Any]] = []
    answer_losses: list[dict[str, Any]] = []
    admissions: list[dict[str, Any]] = []
    served: list[dict[str, Any]] = []
    tool_executions = 0
    fixtures = iter(command.get("fixtures", []))

    def observe_answer(report: FidelityDecision) -> None:
        for loss in report.degradations:
            if loss.code.startswith("provider.degradation.answer."):
                answer_losses.append(
                    {"code": loss.code, "action": loss.action, "target": loss.target}
                )

    def observe(event: dict[str, Any]) -> None:
        recorded = {
            key: event[key]
            for key in (
                "protocol",
                "stage",
                "providerName",
                "model",
                "attempt",
                "routeIndex",
                "deploymentId",
            )
            if key in event
        }
        if "error" in event:
            error = plain(event["error"])
            recorded["error"] = {key: error[key] for key in ("kind", "subkind") if key in error}
            if error.get("kind") == "Provider" and re.search(
                r"\binsufficient[ _-]+balance\b", str(error.get("message", "")), re.IGNORECASE
            ):
                recorded["error"]["insufficientBalance"] = True
        lifecycle.append(recorded)

    async def record(request: httpx2.Request) -> None:
        media_type = request.headers.get("content-type", "").partition(";")[0].lower()
        body = await request.aread() if media_type == "application/json" else b""
        fields = ["anthropic-beta", "content-type"]
        if not command.get("live"):
            fields.extend(("x-session-affinity", "x-grok-conv-id"))
        index = pending[request] = len(requests)
        requests.append(
            {
                "method": request.method,
                "url": str(request.url),
                "body": json.loads(body) if body else None,
                "headerNames": sorted(request.headers),
                "headers": {key: request.headers[key] for key in fields if key in request.headers},
            }
        )
        if observe_transport:
            _progress("dispatch", index)

    async def response_record(response: httpx2.Response) -> None:
        if requests:
            index = pending.pop(response.request)
            if observe_transport:
                _progress("response", index)
            recorded = requests[index]
            recorded["status"] = response.status_code
            recorded["requestId"] = response.headers.get(
                "x-request-id", response.headers.get("request-id")
            )
            # How long a refusing provider asked to wait, for live-cell.mjs retryDelay:
            # only a parsed, bounded number, never the header's text, and no body read.
            retry_hint_ms = retry_after_ms(response.headers.get("retry-after"))
            if retry_hint_ms is not None:
                recorded["retryHintMs"] = retry_hint_ms
            if command.get("captureNativeResponse") is True:
                captured: dict[str, Any] = {
                    "status": response.status_code,
                    "headers": {
                        name: response.headers[name]
                        for name in ("content-type", "x-request-id", "request-id")
                        if name in response.headers
                    },
                    "text": "",
                    "complete": False,
                }
                recorded["nativeResponse"] = captured
                # aread caches the decoded bytes for the SDK. A preloaded
                # fixture has already consumed its stream before this hook.
                preloaded = response.is_stream_consumed
                if observe_transport and not preloaded:
                    assert isinstance(response.stream, httpx2.AsyncByteStream)
                    response.stream = ObservedBody(response.stream, index)
                content = await response.aread()
                if observe_transport and preloaded:
                    if content:
                        _progress("progress", index)
                    _progress("complete", index)
                if len(content) > 16 * 1024 * 1024:
                    raise RuntimeError("native capture exceeds byte limit")
                if "application/vnd.amazon.eventstream" in response.headers.get("content-type", ""):
                    captured["base64"] = base64.b64encode(content).decode("ascii")
                else:
                    captured["text"] = content.decode("utf8")
                captured["complete"] = True

    async def dispatch(request: httpx2.Request) -> httpx2.Response:
        try:
            fixture = next(fixtures)
        except StopIteration:
            raise AssertionError("offline SDK driver refuses unrecorded network egress") from None
        if "wallDelayMs" in fixture:
            time.sleep(fixture["wallDelayMs"] / 1000)
        if "delayMs" in fixture:
            await asyncio.sleep(fixture["delayMs"] / 1000)
        options: dict[str, Any] = {
            "status_code": fixture.get("status", 200),
            "headers": fixture.get("headers", {}),
        }
        if "base64" in fixture:
            options["content"] = base64.b64decode(fixture["base64"], validate=True)
        elif "json" in fixture:
            options["json"] = fixture["json"]
        elif (boundary := fixture.get("disconnectAtByte", fixture.get("stallAtByte"))) is not None:
            options["stream"] = InterruptedBody(
                fixture["text"].encode(), boundary, fixture.get("stallMs")
            )
        else:
            options["text"] = fixture.get("text", "")
        return httpx2.Response(**options)

    gateway = command.get("gateway")

    async def route(request: httpx2.Request) -> httpx2.Response:
        if gateway and request.url.copy_with(path="/", query=None, fragment=None) == httpx2.URL(
            gateway["baseUrl"]
        ).copy_with(path="/", query=None, fragment=None):
            if request.url.host not in {"127.0.0.1", "localhost", "::1"}:
                raise AssertionError("offline gateway fixtures require a loopback listener")
            return await loopback.handle_async_request(request)
        return await dispatch(request)

    async with (
        httpx2.AsyncHTTPTransport() as loopback,
        httpx2.AsyncClient(
            transport=None if command.get("live") else httpx2.MockTransport(route),
            event_hooks={"request": [record], "response": [response_record]},
            follow_redirects=False,
            timeout=command.get("timeoutMs", 120_000) / 1000,
        ) as client,
    ):
        custom_models = [
            RouterCustomModel(
                model=row["model"],
                base_url=row["baseUrl"],
                upstream_model=row.get("upstreamModel"),
                api_key=row.get("apiKey"),
                listed=row.get("listed", True),
                protocol=row.get("protocol", "openai.chat-completions"),
                messages=(
                    {
                        "api_version": row["messages"]["apiVersion"],
                        "max_output_tokens": row["messages"]["maxOutputTokens"],
                    }
                    if row.get("messages") is not None
                    else None
                ),
            )
            for row in command.get("customModels", [])
        ]
        session = factory(command, client, custom_models, observe)
        previous: str | None = None
        previous_call: str | None = None
        previous_call_item: dict[str, Any] | None = None
        transcript: list[dict[str, Any]] = []
        previous_native_call: str | None = None

        async def invoke(step: dict[str, Any]) -> Any:
            nonlocal previous, previous_call, previous_call_item, transcript, tool_executions
            nonlocal previous_native_call
            cancel = CancelToken()
            if step.get("cancel", command.get("cancel")):
                cancel.abort()
            admission = step.get("admission", command.get("admission"))

            async def admit(offered: FidelityDecision) -> FidelityDecision | None:
                assert admission is not None
                observation = {"decision": plain(offered), "dispatches": len(requests)}
                admissions.append(observation)
                mode = admission["mode"]
                if mode == "async-accept":
                    await asyncio.sleep(admission.get("delayMs", 5) / 1000)
                    observation["dispatchesBeforeResolve"] = len(requests)
                if mode == "veto" and len(admissions) >= admission.get("vetoAt", 1):
                    if admission.get("retryableVeto"):
                        raise ProviderError(
                            ProviderErrorData(
                                subkind="ServiceUnavailable",
                                provider="fixture-provider",
                                model="fixture-model",
                                message="fixture admission veto",
                            )
                        )
                    raise RuntimeError("fixture admission veto")
                if mode == "raise-strict":
                    return offered.model_copy(update={"policy": "strict"})
                if mode == "weaken":
                    return offered.model_copy(update={"policy": "best_effort"})
                if mode == "erase-losses":
                    return offered.model_copy(
                        update={"degradations": [], "issues": [], "fidelity": "native"}
                    )
                if mode == "mutate":
                    offered.degradations.clear()
                if mode == "restated":
                    return FidelityDecision.model_validate(dict(reversed(plain(offered).items())))
                return None

            pin = step.get("providers", command.get("providers"))
            order = step.get("providerOrder", command.get("providerOrder"))
            call_options = CallOptions(
                providers=None if pin is None else tuple(pin),
                provider_order=None if order is None else tuple(order),
                on_served=lambda value: served.append(
                    {
                        "provider": value.provider,
                        "upstreamModel": value.upstream_model,
                        "deployment": value.deployment,
                    }
                ),
                fidelity=step.get("fidelity", command.get("fidelity")),
                cancel=cancel,
                timeout_ms=step.get("timeoutMs", command.get("timeoutMs")),
                on_fidelity_decision=(
                    (lambda decision: decisions.append(plain(decision)))
                    if step.get("observeFidelity", command.get("observeFidelity"))
                    else None
                ),
                on_response_projection_report=observe_answer
                if command.get("observeAnswer")
                else None,
                admit_fidelity=admit if admission is not None else None,
            )
            operation = step["operation"]

            def substitute(value: Any) -> Any:
                if isinstance(value, str) and value == "$nativeCallId":
                    return previous_native_call
                if isinstance(value, str) and value == "$callId":
                    return previous_call
                if isinstance(value, str) and value == "$unsignedCall":
                    return previous_call_item
                if isinstance(value, dict):
                    return {
                        key: substitute(child) for key, child in cast(dict[str, Any], value).items()
                    }
                if isinstance(value, list):
                    return [substitute(child) for child in cast(list[Any], value)]
                return value

            input = substitute(dict(step.get("input", {})))
            if input.get("previousResponseId") == "$previous":
                input["previousResponseId"] = previous
            if input.get("previous_response_id") == "$previous":
                input["previous_response_id"] = previous
            if isinstance(input.get("input"), list):
                input["input"] = [
                    part
                    for item in input["input"]
                    for part in (transcript if item == "$transcript" else [item])
                ]

            def lookup_tool() -> ToolDef:
                async def execute_lookup(_: Lookup) -> str:
                    nonlocal tool_executions
                    tool_executions += 1
                    if clock is not None:
                        clock[0] += input.get("toolDelayMs", 0) / 1000
                    else:
                        await asyncio.sleep(input.get("toolDelayMs", 0) / 1000)
                    return "fixture answer"

                return tool(
                    "lookup",
                    "Look up one fixture key.",
                    parameters=Lookup,
                    execute=execute_lookup,
                )

            if input.get("tools") == "$lookup":
                input["tools"] = [lookup_tool()]
            result = await session.invoke(
                operation,
                input,
                call_options,
                lookup_tool,
                step.get("nativeHeaders", command.get("nativeHeaders")),
                step.get("promptCacheScope", command.get("promptCacheScope")),
            )
            result = plain(result)
            previous_native_call = native_call_id(result) or previous_native_call
            if isinstance(result, dict):
                document = cast(dict[str, Any], result)
                if command.get("coreProvider") and document.get("responses"):
                    document = cast(dict[str, Any], document["responses"][0])
                if isinstance(document.get("id"), str):
                    previous = document["id"]
                    transcript = document.get("output", [])
            if isinstance(result, list):
                for event in cast(list[Any], result):
                    if not isinstance(event, dict):
                        continue
                    envelope = cast(dict[str, Any], event)
                    canonical_event = envelope.get("event", envelope)
                    response = canonical_event.get("response")
                    if isinstance(response, dict):
                        response = cast(dict[str, Any], response)
                        previous = response.get("id", previous)
                        transcript = response.get("output", transcript)
            for item in transcript:
                if item.get("type") == "function_call":
                    previous_call = item.get("callId", previous_call)
                    previous_call_item = {
                        key: value for key, value in item.items() if key != "providerState"
                    }
            return cast(Any, result)

        async def capture(step: dict[str, Any]) -> dict[str, Any]:
            try:
                if "calls" in step:
                    result = [await invoke(call) for call in step["calls"]]
                else:
                    result = await invoke(step)
                return {
                    "ok": True,
                    "result": result,
                    "requests": requests,
                    "lifecycle": lifecycle,
                    "decisions": decisions,
                    "admissions": admissions,
                    "toolExecutions": tool_executions,
                    "served": served,
                    **({"answerLosses": answer_losses} if command.get("observeAnswer") else {}),
                }
            except Exception as error:
                projection = getattr(error, "response_projection_report", None)
                code = getattr(error, "code", None)
                status = getattr(error, "status", None)
                if isinstance(error, httpx2.HTTPStatusError):
                    status = error.response.status_code
                    try:
                        wire = error.response.json()
                    except ValueError:
                        wire = None
                    if isinstance(wire, dict):
                        body = cast(dict[str, Any], wire)
                        projection = body.get("x-tokedex-fidelity-v1", projection)
                        detail = body.get("error", body)
                        if isinstance(detail, dict):
                            code = cast(dict[str, Any], detail).get("code", code)
                data = getattr(error, "data", None)
                retry_after = getattr(data, "retry_after_ms", None)
                # Google's RetryInfo, from the upstream body the SDK already read within its bound.
                upstream = getattr(data, "upstream", None)
                retry_hint = retry_info_ms(
                    cast("dict[str, Any]", upstream).get("body")
                    if isinstance(upstream, dict)
                    else None
                )
                # The provider's own message, as every SDK keeps it, whatever str(error) says.
                upstream_message = (
                    cast("dict[str, Any]", upstream).get("message")
                    if isinstance(upstream, dict)
                    else None
                )
                return {
                    "ok": False,
                    "error": {
                        "kind": getattr(error, "kind", getattr(data, "kind", type(error).__name__)),
                        **(
                            {"subkind": getattr(data, "subkind")}
                            if hasattr(data, "subkind")
                            else {}
                        ),
                        **({"code": code} if code is not None else {}),
                        **({"status": status} if status is not None else {}),
                        "message": str(error),
                        **(
                            {"upstreamMessage": upstream_message}
                            if isinstance(upstream_message, str)
                            else {}
                        ),
                        **(
                            {"projectionReport": plain(projection)}
                            if projection is not None
                            else {}
                        ),
                        **(
                            {
                                "isCredentialFault": is_credential_fault(data),
                                **{
                                    alias: getattr(data, name)
                                    for name, alias in (
                                        ("credential_fault", "credentialFault"),
                                        ("client_safe_detail", "clientSafeDetail"),
                                    )
                                    if getattr(data, name, None) is not None
                                },
                            }
                            if data is not None and getattr(data, "kind", None) == "Provider"
                            else {}
                        ),
                        **({"retryAfterMs": retry_after} if retry_after is not None else {}),
                        **({"retryHintMs": retry_hint} if retry_hint is not None else {}),
                        **{
                            name: plain(getattr(error, name))
                            for name in ("phase", "issues")
                            if hasattr(error, name)
                        },
                    },
                    "requests": requests,
                    "lifecycle": lifecycle,
                    "decisions": decisions,
                    "admissions": admissions,
                    "toolExecutions": tool_executions,
                }

        try:
            if "independentCalls" in command:
                outputs: list[dict[str, Any]] = []
                for step in command["independentCalls"]:
                    requests, lifecycle, decisions, admissions = [], [], [], []
                    answer_losses = []
                    tool_executions = 0
                    previous, previous_call, previous_call_item, transcript = None, None, None, []
                    outputs.append(await capture(step))
                return {"ok": True, "independentOutputs": outputs}
            return await capture(command)
        finally:
            await session.close()


async def main(factory: Any) -> None:
    # One process can qualify many isolated Routers while reusing the validated
    # schema/catalogue caches. Every line is a complete independent command.
    for line in sys.stdin:
        if not line.strip():
            continue
        result: dict[str, Any]
        try:
            command = json.loads(line)
            result = await consume(command, factory)
        except Exception as error:
            result = {
                "ok": False,
                "error": {"kind": type(error).__name__, "message": str(error)},
                "requests": [],
                "lifecycle": [],
            }
        print(json.dumps(result, ensure_ascii=False, separators=(",", ":")), flush=True)
