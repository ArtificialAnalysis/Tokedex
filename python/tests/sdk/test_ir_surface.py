"""Canonical execution remains an integrator API, outside the native SDK facade."""

import importlib.util

from tokedex import AsyncRouter, Router
from tokedex.core.ir import CanonicalResponseRequest


def test_canonical_sdk_namespace_is_removed() -> None:
    assert importlib.util.find_spec("tokedex.sdk.ir") is None
    assert importlib.util.find_spec("tokedex.sdk.inputs") is None
    assert CanonicalResponseRequest(model="fixture", input="hello").model == "fixture"


async def test_clients_offer_native_generation_resources_only() -> None:
    async with AsyncRouter(credentials={}) as asynchronous:
        with Router(credentials={}) as synchronous:
            for router in (asynchronous, synchronous):
                assert not hasattr(router, "canonical")
                assert not hasattr(router.chat, "create")
                assert not hasattr(router.chat, "stream")
                assert not hasattr(router.chat, "stream_text")
                assert callable(router.responses.create)
                assert callable(router.messages.create)
                assert callable(router.messages.count_tokens)
                assert callable(router.chat.completions.create)
