"""Access the calling inference key's gateway-enforced spending and rate limits."""

from __future__ import annotations

from tokedex.engine.errors import GatewayError
from tokedex.sdk._gateway import GatewayHost
from tokedex.sdk._native_resource import NativeHost
from tokedex.sdk._resources import Resource
from tokedex.sdk._streams import AsyncOwner
from tokedex.sdk._sync import SyncRuntime
from tokedex.sdk.wire import Limits


class AsyncLimitsResource(Resource):
    """Read inference-key limits on a user-managed gateway."""

    def __init__(self, host: NativeHost, owner: AsyncOwner) -> None:
        super().__init__(owner)
        self._host = host

    @Resource.owned_call
    async def retrieve(self) -> Limits:
        """Read the current budgets and rate limits applying to this key."""
        if not isinstance(self._host, GatewayHost):
            raise GatewayError(
                "NotFound", "Inference-key limits require a gateway with user management enabled"
            )
        response = await self._host.request("GET", "/v1/limits")
        return Limits.model_validate(response.json())


class LimitsResource:
    """Blocking access to inference-key limits."""

    def __init__(self, runtime: SyncRuntime, resource: AsyncLimitsResource) -> None:
        self._runtime, self._resource = runtime, resource

    def retrieve(self) -> Limits:
        """Read the current budgets and rate limits applying to this key."""
        return self._runtime.run(self._resource.retrieve())
