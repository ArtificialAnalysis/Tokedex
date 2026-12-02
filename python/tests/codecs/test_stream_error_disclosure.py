"""The per-dialect SSE SELF-FRAMERS are a client-facing disclosure
surface, and they are NOT covered by the gateway's HTTP error envelope.

The Anthropic and Responses codecs frame their own terminal error on an in-stream
raise (``event: error`` / ``response.failed``) and return cleanly, so the
gateway's ``on_error`` hook never fires for them. Those two ``except`` blocks used
to publish ``str(err)`` verbatim. That is reachable: a mid-stream failure raises
out of ``core.stream`` into the encode loop, and it is NOT limited to our own
transport text — ``providers/openai`` raises a *Provider* error for a malformed
mid-stream SSE frame (``_malformed_error(..., in_stream=True)``).

The status is already committed (200) by the time these fire, so this frame is the
ONLY channel left — there is no HTTP status to fall back on.

Mirrors the TypeScript ``codecs/src/stream-error-disclosure.test.ts``.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterable, AsyncIterator, Callable
from typing import cast

import pytest

from tokedex.codecs.anthropic.encode import encode_stream as encode_anthropic_stream
from tokedex.codecs.responses.encode import encode_stream as encode_responses_stream
from tokedex.core.codec import EncodeMeta
from tokedex.core.errors import (
    ConfigurationError,
    ConfigurationErrorData,
    NetworkError,
    NetworkErrorData,
    ProviderError,
    ProviderErrorData,
)
from tokedex.core.types import ChatDelta

SENTINEL = "SENTINEL-PROVIDER-7b1e4d05"

_META = EncodeMeta(id="msg_x", model="fast", created=1_700_000_000)


async def _committed_then_throw(err: BaseException) -> AsyncIterator[ChatDelta]:
    """Commit one delta (so the status is committed) and then raise."""
    yield ChatDelta(text="partial")
    raise err


async def _collect(stream: AsyncIterable[str]) -> str:
    return "".join([frame async for frame in stream])


# The three classes of mid-stream failure that can reach these framers.
_CASES = [
    pytest.param(
        ProviderError(
            ProviderErrorData(
                subkind="ServerError",
                provider="openai",
                model="gpt-4o-mini",
                # Exactly what providers/openai builds for a malformed SSE frame.
                # Python's JSONDecodeError does not echo input, but V8's
                # SyntaxError quotes its first ~10 bytes — so the TS sibling of
                # this path really did republish raw upstream bytes.
                message=(
                    "openai stream: upstream returned malformed JSON in SSE data: "
                    f"Unexpected token 'S', \"{SENTINEL}\"... is not valid JSON"
                ),
            )
        ),
        "upstream provider request failed: openai returned ServerError for model gpt-4o-mini",
        id="provider-malformed-midstream",
    ),
    pytest.param(
        NetworkError(
            NetworkErrorData(
                subkind="Other",
                provider="openai",
                model="gpt-4o-mini",
                message=f"connect failed to https://user:{SENTINEL}@up.test/v1/chat/completions",
            )
        ),
        "upstream network failure: Other",
        id="network-credential-bearing-base-url",
    ),
    pytest.param(
        TypeError(f"'NoneType' object has no attribute '{SENTINEL}'"),
        "stream failed: internal error",
        id="unknown-internal-encoder-bug",
    ),
]


@pytest.mark.parametrize(("err", "expected"), _CASES)
async def test_anthropic_self_framer_classifies(err: BaseException, expected: str) -> None:
    out = await _collect(encode_anthropic_stream(_committed_then_throw(err), _META))

    assert "partial" in out, "the committed delta still ships"
    assert "event: error" in out, "the terminal error frame is still emitted"
    assert SENTINEL not in out, f"raw error text reached the client: {out}"

    body = json.loads(out.split("event: error\ndata: ")[1].split("\n\n")[0])
    assert body["error"]["message"] == expected, "the classified message is published"
    # Dialect vocabulary is preserved — clients switch on this.
    assert body["type"] == "error"
    assert body["error"]["type"] == "api_error"


@pytest.mark.parametrize(("err", "expected"), _CASES)
async def test_responses_self_framer_classifies(err: BaseException, expected: str) -> None:
    out = await _collect(encode_responses_stream(_committed_then_throw(err), _META))

    assert "response.failed" in out, "the terminal frame is still emitted"
    assert SENTINEL not in out, f"raw error text reached the client: {out}"

    failed = next(
        json.loads(line[len("data: ") :])
        for line in out.split("\n")
        if line.startswith("data: ") and '"response.failed"' in line
    )
    assert failed["error"]["message"] == expected, "the classified message is published"
    # Dialect vocabulary is preserved.
    assert failed["error"]["code"] == "stream_error"


async def test_configuration_message_stays_verbatim_in_both_framers() -> None:
    """Configuration prose is authored by us and names the env-var BINDING an
    operator must fix — dropping it would destroy the only actionable signal."""
    binding = "openai: env var OPENAI_API_KEY is not set"

    for encode in (encode_anthropic_stream, encode_responses_stream):
        err = ConfigurationError(ConfigurationErrorData(subkind="InvalidConfig", message=binding))
        out = await _collect(encode(_committed_then_throw(err), _META))
        assert binding in out, "the env-var BINDING must survive"
        assert SENTINEL not in out


# ── the REAL end-to-end chain: upstream prose → provider → codec framer ──────
async def test_anthropic_mid_stream_error_event_prose_never_reaches_the_client() -> None:
    """The decisive case. A real Anthropic upstream can send a mid-stream
    ``event: error`` whose payload is the provider's own freeform message — the
    exact field that carries ``Incorrect API key provided: sk-...``.

    The chain is: upstream error event → ``AnthropicStreamError(<upstream
    message>)`` (chunk_extractor) → ``ServerError(message=f"anthropic stream:
    {detail}")`` (provider client) → post-first-byte raise → the codec
    self-framer. Every hop preserves the upstream text verbatim, so before this
    fix the provider's prose was published to the caller in-band.

    This asserts BOTH halves: that the prose really does reach the framer's input
    (so the test cannot silently stop exercising the path), and that it does not
    survive the framer's output.
    """
    import httpx2

    from tokedex.core.provider import CancelToken, RequestContext
    from tokedex.core.types import ChatRequest, UserMessage
    from tokedex.providers.anthropic import anthropic

    body = (
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m1",'
        '"type":"message","role":"assistant","model":"claude-3-5-haiku-20241022",'
        '"content":[],"stop_reason":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n'
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,'
        '"content_block":{"type":"text","text":""}}\n\n'
        "event: content_block_delta\n"
        'data: {"type":"content_block_delta","index":0,'
        '"delta":{"type":"text_delta","text":"partial"}}\n\n'
        "event: error\n"
        'data: {"type":"error","error":{"type":"authentication_error",'
        f'"message":"Incorrect API key provided: {SENTINEL}"}}}}\n\n'
    )

    def handler(_req: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            200, headers={"content-type": "text/event-stream"}, content=body.encode()
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http:
        provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=http)
        request = ChatRequest(model="claude-3-5-haiku-latest", messages=[UserMessage(content="Hi")])

        # Half 1 — the upstream prose DOES reach the framer's input.
        raised: BaseException | None = None

        # `stream` is an OPTIONAL capability, deliberately absent from the
        # `Provider` protocol, so it is reached via getattr (as the provider
        # tests do) rather than a direct attribute access.
        stream_fn = cast(
            "Callable[[ChatRequest, RequestContext], AsyncIterator[ChatDelta]]",
            provider.stream,  # type: ignore[attr-defined]
        )

        async def deltas() -> AsyncIterator[ChatDelta]:
            nonlocal raised
            try:
                async for d in stream_fn(request, RequestContext(cancel=CancelToken())):
                    yield d
            except Exception as err:  # noqa: BLE001 - captured for the assertion below
                raised = err
                raise

        out = await _collect(encode_anthropic_stream(deltas(), _META))

    assert raised is not None, "the mid-stream error event raised"
    # LAYER 2 NOW ACTS FIRST. This assertion used to be a PRECONDITION reading
    # `SENTINEL in str(raised)` — the provider error carried the prose, and layer 1
    # (the framer) was the only thing stopping it. Layer 2 was later added at this
    # construction site, which DROPS the upstream detail, so the credential is gone
    # one layer earlier. The guard firing when that landed is the guard working:
    # it detected that the path it was exercising had changed shape.
    #
    # Layer 1 is still proved INDEPENDENTLY by the parametrized `_CASES` tests
    # above, which hand the framer a ProviderError whose message carries the
    # sentinel directly. Both layers therefore remain under test on their own.
    assert SENTINEL not in str(raised), "layer 2 drops the upstream detail at construction"

    # Half 2 — it does NOT survive the framer.
    assert "partial" in out, "the committed delta still ships"
    assert SENTINEL not in out, f"the provider key leaked into the SSE error frame: {out}"
    assert "Incorrect API key provided" not in out, "upstream prose was republished in-band"
    body_json = json.loads(out.split("event: error\ndata: ")[1].split("\n\n")[0])
    assert body_json["error"]["message"] == (
        "upstream provider request failed: anthropic returned Authentication "
        "for model claude-3-5-haiku-latest"
    )


async def test_qa_p25_repro_committed_stream_then_error_event_quoting_the_key() -> None:
    """QA's mid-stream reproduction, pinned verbatim.

    This is the case that disproved the bound the team had accepted ("the
    provider's freeform body cannot reach post-first-byte, because auth
    rejections are always pre-first-byte"). QA's upstream returns HTTP 200,
    COMMITS the stream (message_start + content_block_start + a real delta), and
    only THEN sends ``event: error`` quoting the credential. Anthropic's SSE
    protocol has exactly that event type, so this is realistic.

    THE COMMITTED DELTA IS LOad-BEARING: without ≥1 delta before the error the
    stream is never committed, the failure takes the HTTP path instead, and the
    test passes vacuously. That is precisely why this shipped past everyone.

    GUARD SHAPE 1 — a non-secret-shaped marker planted at a DROP site, asserted
    to VANISH. (The "GUARD SHAPE n" label names one of four deliberately
    non-uniform guard shapes and adds no assertion.)

    ``MARKER`` is a NON-key-shaped token in the same upstream prose. Asserting it
    is absent proves we DROP THE PROSE rather than scrub something key-shaped out
    of it — a redaction scheme would let the marker through.

    Its OPPOSITE number is GUARD SHAPE 2 in
    ``tests/providers/test_credential_scrub.py``, where a token of the same kind
    must SURVIVE because that site REDACTS rather than drops. The contradiction
    is the design: making the two agree would erase the distinction between the
    two mechanisms, and no test can assert "do not harmonise these".
    """
    import httpx2

    from tokedex.core.provider import CancelToken, RequestContext
    from tokedex.core.types import ChatRequest, UserMessage
    from tokedex.providers.anthropic import anthropic

    key = "SENTINEL-K3-DEADBEEF33"
    marker = "MARKER-zzz9"
    body = (
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m1",'
        '"type":"message","role":"assistant","model":"claude-3-5-haiku-20241022",'
        '"content":[],"stop_reason":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n'
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,'
        '"content_block":{"type":"text","text":""}}\n\n'
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,'
        '"delta":{"type":"text_delta","text":"partial"}}\n\n'
        'event: error\ndata: {"type":"error","error":{"type":"authentication_error",'
        f'"message":"Incorrect API key provided: {key}. {marker}."}}}}\n\n'
    )

    def handler(_req: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            200, headers={"content-type": "text/event-stream"}, content=body.encode()
        )

    for encode in (encode_anthropic_stream, encode_responses_stream):
        raised: BaseException | None = None
        async with httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http:
            provider = anthropic(max_output_tokens=4096, api_key="sk-ant-test", http_client=http)
            request = ChatRequest(
                model="claude-3-5-haiku-latest", messages=[UserMessage(content="Hi")]
            )
            stream_fn = cast(
                "Callable[[ChatRequest, RequestContext], AsyncIterator[ChatDelta]]",
                provider.stream,  # type: ignore[attr-defined]
            )

            async def deltas() -> AsyncIterator[ChatDelta]:
                nonlocal raised
                try:
                    async for d in stream_fn(request, RequestContext(cancel=CancelToken())):
                        yield d
                except Exception as err:  # noqa: BLE001 - captured for the assertion below
                    raised = err
                    raise

            out = await _collect(encode(deltas(), _META))

        # PRECONDITIONS — without these the test can pass for the wrong reason.
        assert "partial" in out, "the stream must be COMMITTED before the error event"
        # Was: `key in str(raised)` — a PRECONDITION asserting the credential rode
        # the error object, back when layer 1 was sole defence here. Layer 2
        # now drops the upstream detail at construction, so it is gone earlier.
        # Kept as an explicit assertion rather than deleted: it pins WHICH layer
        # removes it, so a regression in layer 2 fails here rather than silently
        # shifting the whole burden onto layer 1 with every test still green.
        assert raised is not None
        assert key not in str(raised), "layer 2 drops the upstream detail at construction"

        # The disclosure itself.
        assert key not in out, f"the provider key reached the client: {out}"
        assert marker not in out, (
            "a non-key token from the same upstream prose survived — that means we "
            "are scrubbing key-shaped text, not dropping the prose"
        )
        assert "Incorrect API key provided" not in out
