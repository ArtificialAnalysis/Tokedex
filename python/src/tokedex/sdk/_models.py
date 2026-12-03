"""Model discovery by public model and dialect."""

from __future__ import annotations

from urllib.parse import quote, urlencode

from tokedex.engine.errors import GatewayError
from tokedex.engine.native_batch import EmbeddedBatches
from tokedex.sdk._gateway import GatewayHost
from tokedex.sdk._native_resource import NativeHost
from tokedex.sdk._resources import Resource
from tokedex.sdk._streams import AsyncOwner
from tokedex.sdk._sync import SyncRuntime
from tokedex.sdk.wire import BatchCapability, ModelDetail, ModelDiscovery, ModelInfo, ModelProfile


class AsyncModelsResource(Resource):
    """Discover model and dialect addresses available to this router."""

    def __init__(
        self, host: NativeHost, owner: AsyncOwner, batches: EmbeddedBatches | None
    ) -> None:
        super().__init__(owner)
        self._host, self._batches = host, batches

    async def list(self) -> list[ModelInfo]:
        """Return the gateway's data rows or the equivalent local catalogue entries."""
        return (await self.discover()).data

    @Resource.owned_call
    async def discover(self) -> ModelDiscovery:
        """Read both the public model rows and the reviewed client profiles."""
        if isinstance(self._host, GatewayHost):
            response = await self._host.request("GET", "/v1/models")
            return ModelDiscovery.model_validate(response.json())
        assert self._batches is not None
        result: list[ModelInfo] = []
        profiles: list[ModelProfile] = []
        for model, dialect, deployments, window in self._host.model_addresses():
            if all(member.get("_custom") for member in deployments):
                result.append(
                    ModelInfo(
                        id=model, object="model", client_dialect_id=dialect, trust="unreviewed"
                    )
                )
                continue
            capabilities: dict[str, BatchCapability] = {}
            for deployment in deployments:
                raw = self._batches.capability(deployment)
                if raw is None:
                    continue
                capability = BatchCapability.model_validate(raw)
                old = capabilities.get(capability.operation)
                priority = {"supported": 2, "unverified": 1, "unsupported": 0}
                if old is None or (capability.available, priority[capability.status]) > (
                    old.available,
                    priority[old.status],
                ):
                    capabilities[capability.operation] = capability
            row = ModelInfo(
                id=model,
                object="model",
                client_dialect_id=dialect,
                native_batch=list(capabilities.values()),
                created=0,
                owned_by="tokedex",
                provider_ids=self._host.ready_provider_ids(model, dialect),
            )
            profile = ModelProfile(
                slug=model,
                display_name=model,
                description="Tokedex compiled model",
                supported_in_api=True,
                visibility="list",
                client_dialect_id=dialect,
                available=True,
                native_batch=row.native_batch,
            )
            if window is not None:
                profile.context_window = profile.max_context_window = window
                profile.auto_compact_token_limit = window * 55 // 100
                row.context_window = window
                row.max_input_tokens = window
            result.append(row)
            profiles.append(profile)
        return ModelDiscovery(object="list", data=result, models=profiles)

    @Resource.owned_call
    async def retrieve(self, model: str, *, client_dialect_id: str | None = None) -> ModelDetail:
        """Read a model and its routing, optionally for a specific client API."""
        if isinstance(self._host, GatewayHost):
            path = f"/v1/models/{quote(model, safe='')}"
            if client_dialect_id is not None:
                path += "?" + urlencode({"client_dialect_id": client_dialect_id})
            response = await self._host.request("GET", path)
            return ModelDetail.model_validate(response.json())
        rows = [row for row in (await self.discover()).data if row.id == model]
        if client_dialect_id is None:
            row = next(
                (r for r in rows if r.client_dialect_id == "openai.chat-completions"),
                next((r for r in rows if r.client_dialect_id == "openai.responses"), None),
            ) or (rows[0] if rows else None)
        else:
            row = next((r for r in rows if r.client_dialect_id == client_dialect_id), None)
        if row is None:
            raise GatewayError("ModelNotFound", "The requested model is unavailable.")
        detail = ModelDetail.model_validate(row.model_dump(exclude_unset=True))
        routing = self._host.model_routing(model, row.client_dialect_id)
        if row.trust is not None or routing is None:
            return detail
        assert self._batches is not None
        batches = self._batches

        def supported(deployment: dict[str, object]) -> bool:
            raw = batches.capability(deployment)
            return raw is not None and raw.get("status") == "supported"

        found = self._host.model_detail(model, supported)
        return ModelDetail.model_validate(
            {
                **detail.model_dump(exclude_unset=True),
                "routing": routing,
                **found,
            }
        )


class ModelsResource:
    """Blocking model discovery."""

    def __init__(self, runtime: SyncRuntime, resource: AsyncModelsResource) -> None:
        self._runtime, self._resource = runtime, resource

    def list(self) -> list[ModelInfo]:
        """Return one record for each discoverable model and dialect."""
        return self._runtime.run(self._resource.list())

    def discover(self) -> ModelDiscovery:
        """Read the complete model discovery envelope."""
        return self._runtime.run(self._resource.discover())

    def retrieve(self, model: str, *, client_dialect_id: str | None = None) -> ModelDetail:
        """Read a model and its routing, optionally for a specific client API."""
        return self._runtime.run(
            self._resource.retrieve(model, client_dialect_id=client_dialect_id)
        )
