"""Direct native Batch driver selection, durable receipts and upstream operations."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import time
import uuid
from collections.abc import Awaitable, Callable, Generator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, cast
from urllib.parse import quote, quote_plus, urlsplit

import httpx2
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from tokedex.codecs.hosted_search import UNSUPPORTED_SEARCH, hosted_search_path
from tokedex.core._internal.json import is_object
from tokedex.core.provider import CancelToken
from tokedex.engine.batch_key import load_batch_secret
from tokedex.engine.credentials import SecretInput, secret_string
from tokedex.engine.errors import GatewayError
from tokedex.engine.provider_pin import not_served
from tokedex.engine.runtime import CompiledEngine
from tokedex.providers._async import CancelTokenTriggered, race_with_cancel

Json = dict[str, Any]
_CLEANUP_TIMEOUT_SECONDS = 5.0
_PENDING_FILE_BATCH_STATUSES = ("created", "validating", "in_progress", "finalizing", "cancelling")
OPERATIONS = {
    "chat.completions": "openai.chat-completions",
    "responses": "openai.responses",
    "messages": "anthropic.messages",
    "generateContent": "google.generate-content",
}
_FORMATS = {dialect + ".create": op for op, dialect in OPERATIONS.items()}
_INSTALLED_DRIVERS = {
    "openai-files",
    "xiaomi-files",
    "xai-files",
    "anthropic-messages",
    "google-inline",
    "fireworks-datasets",
}


def _transport_operation(deployment: Json) -> Json | None:
    transport = deployment.get("nativeBatchTransport")
    if not transport or transport["driverId"] not in _INSTALLED_DRIVERS:
        return None
    return next(
        (
            operation
            for operation in transport["operations"]
            if operation["nativeOperationId"] == deployment["operation"]["nativeOperationId"]
        ),
        None,
    )


class BatchError(Exception):
    """A classified Batch failure with its HTTP-compatible status."""

    def __init__(self, status: int, message: str, code: str | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


class _ProviderRejection(Exception):
    def __init__(self, status: int):
        self.status = status


@contextmanager
def batch_errors(*, creating: bool = False) -> Generator[None, None, None]:
    """Expose the gateway's Batch error contract after any provider-side cleanup."""
    try:
        yield
    except _ProviderRejection as error:
        if not creating and error.status == 404:
            raise BatchError(404, "The Batch job is unavailable.", "batch_not_found") from None
    except GatewayError as error:
        if error.kind == "NotFound":
            if creating:
                raise BatchError(
                    404, "The requested model is unavailable.", "model_not_found"
                ) from None
            raise BatchError(404, "The Batch job is unavailable.", "batch_not_found") from None
        if error.kind == "UnsupportedRequest":
            raise BatchError(
                400, "No available deployment supports Batch for this request.", "batch_unsupported"
            ) from None
        # A pin or an order naming no provider, as the gateway answers it.
        if error.kind == "BadRequest":
            raise BatchError(400, str(error), "invalid_request") from None
    except BatchError as error:
        if error.status != 502:
            raise
    except (httpx2.HTTPError, ValueError, KeyError, TypeError):
        pass
    else:
        return
    raise BatchError(
        502, "The Batch request could not be completed.", "batch_provider_error"
    ) from None


def _json(value: object) -> bytes:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()


def _batch_address(value: object, max_units: int) -> bool:
    # Gateway string limits use UTF-16 code units and ECMAScript whitespace.
    return (
        isinstance(value, str)
        and len(value.encode("utf-16-le", "surrogatepass")) <= 2 * max_units
        and any(not _js_whitespace(char) for char in value)
    )


def _batch_item(custom_id: object, body: object) -> bool:
    return isinstance(custom_id, str) and isinstance(body, Mapping)


def _js_whitespace(char: str) -> bool:
    return char == "\ufeff" or (char.isspace() and char not in "\x1c\x1d\x1e\x1f\x85")


def _batch_string(value: object) -> str:
    if not isinstance(value, str) or all(_js_whitespace(char) for char in value):
        raise BatchError(502, "Invalid native Batch string")
    return value


def _segment(value: str) -> str:
    if value in ("", ".", "..") or re.search(r"[/\\%\x00-\x1f\x7f]", value):
        raise BatchError(502, "Invalid native Batch resource identifier")
    return quote(value, safe="!'()*")


def _origin(deployment: Json, origin: str, xiaomi: str | None) -> str | None:
    policy = deployment["nativeBatchTransport"]["originPolicy"]
    if is_object(policy):
        if origin != deployment["providerApiOrigin"] or xiaomi is None:
            return None
        before, _, after = policy["regionalHostTemplate"].partition("{region}")
        prefix = f"https://{before}"
        if not xiaomi.startswith(prefix) or not xiaomi.endswith(after):
            return None
        region = xiaomi[len(prefix) : -len(after)]
        return xiaomi if re.fullmatch(r"[a-z0-9-]+", region) else None
    url = urlsplit(origin)
    if policy in {"root", "fireworks-management"} and (
        url.path in ("", "/")
        or policy == "fireworks-management"
        and url.path == urlsplit(cast(str, deployment["providerApiOrigin"])).path
    ):
        return f"{url.scheme}://{url.netloc}"
    return None


class EmbeddedBatches:
    """Resolve reviewed native drivers independently of real-time health and retries."""

    def __init__(
        self,
        engine: CompiledEngine,
        secret: SecretInput | None,
        owner: str,
        fireworks: str | None = None,
        xiaomi: str | None = None,
    ):
        if not owner.strip():
            raise ValueError("batch_owner_key must be nonempty")
        self.engine = engine
        self._secret = secret_string(secret) if secret is not None else None
        self._key: AESGCM | None = None
        self.context = _json(["tokedex/sdk-batch/v1", engine.authority["tenantId"], owner])
        self.fireworks = fireworks
        self.xiaomi = xiaomi

    async def _receipt_key(self) -> AESGCM:
        if self._key is None:
            secret = (
                self._secret.get_secret_value()
                if self._secret is not None
                else os.getenv("TOKEDEX_BATCH_RECEIPT_SECRET")
            )
            if secret is None:
                try:
                    secret = await asyncio.to_thread(load_batch_secret)
                except (OSError, ValueError, KeyError, RuntimeError):
                    raise BatchError(
                        503, "Embedded Batch receipt key storage is unavailable"
                    ) from None
            if not secret:
                raise BatchError(503, "Embedded Batch receipt secret must be nonempty")
            self._key = AESGCM(
                hashlib.sha256(b"tokedex/http-batch/receipt-key/v1\0" + secret.encode()).digest()
            )
        return self._key

    def capability(self, deployment: Json) -> Json | None:
        fmt = _FORMATS.get(deployment["operation"].get("nativeOperationId"))
        if not fmt:
            return None
        status = deployment.get("nativeBatch", {}).get("status", "unverified")
        transport = deployment.get("nativeBatchTransport", {})
        reason = None
        if not deployment["enabled"]:
            reason = "disabled"
        elif status != "supported":
            reason = status
        elif (
            deployment.get("wireModelId", deployment["upstreamModelId"])
            != deployment["upstreamModelId"]
        ):
            reason = "wire-binding-unavailable"
        elif _transport_operation(deployment) is None or (
            transport.get("driverId") == "fireworks-datasets"
            and not re.fullmatch(r"[a-zA-Z0-9_-]+", self.fireworks or "")
        ):
            reason = "batch-configuration-unavailable"
        elif not self.engine.deployment_ready(deployment):
            reason = "credentials-unavailable"
        elif not _origin(deployment, self.engine.deployment_origin(deployment)[0], self.xiaomi):
            reason = "batch-configuration-unavailable"
        return {
            "operation": fmt,
            "status": status,
            "available": reason is None,
            **({"unavailableReason": reason} if reason else {}),
        }

    async def _target(
        self,
        address: Json,
        operation: str,
        cancel: CancelToken | None,
        locator: Json | None = None,
        *,
        pin: tuple[str, ...] | None = None,
        order: tuple[str, ...] | None = None,
    ) -> tuple[Driver, Json]:
        # The job goes to the first deployment, in the caller's order, that can run it.
        for deployment in self.engine.address_deployments(
            address["publicModelId"], address["clientDialectId"], pin=pin, order=order
        ):
            if locator and deployment["deploymentId"] != locator["deploymentId"]:
                continue
            capability = self.capability(deployment)
            if (
                not capability
                or not capability["available"]
                or capability["operation"] != operation
            ):
                continue
            chosen = self.engine.principal_used(deployment)
            endpoint, slot_headers, _, _, _ = await self.engine.deployment_connection(
                deployment, {}, cancel
            )
            transport = deployment["nativeBatchTransport"]
            origin = _origin(deployment, endpoint, self.xiaomi)
            if not origin:
                continue
            native = deployment["operation"]
            driver = transport["driverId"]
            selected = _transport_operation(deployment)
            assert selected is not None
            file_path = selected.get("fileRequestPath")
            account = self.fireworks if driver == "fireworks-datasets" else None
            identity = [
                deployment[key]
                for key in (
                    "deploymentId",
                    "providerId",
                    "providerApiId",
                    "providerTenantId",
                    "credentialResolverRef",
                    "upstreamModelId",
                )
            ]
            identity.extend(
                [
                    native["nativeOperationId"],
                    native["authProfileId"],
                    origin,
                    sorted(slot_headers.items()),
                    account,
                ]
            )
            binding = hashlib.sha256(_json(identity)).hexdigest()
            if locator and binding != locator["binding"]:
                continue
            return Driver(
                self.engine.http_client,
                origin,
                self._authorizer(deployment, chosen, cancel),
                driver,
                transport["basePath"],
                deployment["upstreamModelId"],
                file_path,
                cancel,
                account,
            ), {
                "address": address,
                "operation": operation,
                "deploymentId": deployment["deploymentId"],
                "binding": binding,
            }
        if locator:
            raise BatchError(404, "The Batch job is unavailable.", "batch_not_found")
        if pin is not None:
            # A pin that leaves out every provider able to run this Batch is refused as the
            # pin, naming them, not as a model without Batch.
            capable = [
                deployment["providerId"]
                for deployment in self.engine.address_deployments(
                    address["publicModelId"], address["clientDialectId"]
                )
                if (capability := self.capability(deployment)) is not None
                and capability["available"]
                and capability["operation"] == operation
            ]
            if capable:
                raise not_served(pin, capable, "unservable")
        raise BatchError(
            400, "No available deployment supports Batch for this request.", "batch_unsupported"
        )

    async def submit(
        self,
        model: str,
        operation: str,
        dialect: str | None,
        items: Sequence[tuple[str, Mapping[str, object]]],
        cancel: CancelToken | None,
        pin: tuple[str, ...] | None = None,
        order: tuple[str, ...] | None = None,
    ) -> tuple[str, Json]:
        if (
            not _batch_address(model, 512)
            or (dialect is not None and not _batch_address(dialect, 128))
            or operation not in OPERATIONS
            or any(not _batch_item(key, body) for key, body in items)
        ):
            raise BatchError(
                400,
                "Batch requires a model, native operation, and items with customId and body.",
                "invalid_request",
            )
        if not items:
            raise BatchError(400, "Native Batch requires at least one item", "invalid_request")
        rows: dict[str, Json] = {}
        for custom_id, item in items:
            if all(_js_whitespace(char) for char in custom_id) or custom_id in rows:
                raise BatchError(
                    400, "Native Batch requires unique nonempty custom IDs", "invalid_request"
                )
            body: Json = json.loads(_json(dict(item)))
            # No Batch operation has a reviewed hosted-search binding. Check the
            # whole submission before opening the receipt store or uploading a file.
            if hosted_search_path(body) is not None:
                raise BatchError(422, UNSUPPORTED_SEARCH, "unsupported")
            if (
                body.get("stream", False) is not False
                or body.get("background", False) is not False
                or body.keys()
                & {"fallbacks", "models", "provider", "previous_response_id", "conversation"}
            ):
                raise BatchError(
                    400,
                    "Native Batch items must be independent non-streaming requests",
                    "invalid_request",
                )
            body.pop("model", None)
            rows[custom_id] = body
        address = {
            "tenantId": self.engine.authority["tenantId"],
            "clientDialectId": OPERATIONS[operation] if dialect is None else dialect,
            "publicModelId": model,
        }
        key = await self._receipt_key()
        driver, locator = await self._target(
            address, operation, cancel, pin=pin, order=self.engine.provider_order_for(model, order)
        )
        upstream, result = await driver.submit(rows)
        driver.path(upstream)
        locator["upstreamId"] = upstream
        nonce = os.urandom(12)
        sealed = key.encrypt(
            nonce,
            _json({"expiresAt": int(time.time() * 1000) + 30 * 86400000, "locator": locator}),
            self.context,
        )
        return base64.urlsafe_b64encode(nonce + sealed).rstrip(b"=").decode(), result

    def _authorizer(
        self, deployment: Json, chosen: bool, cancel: CancelToken | None
    ) -> Callable[[], Awaitable[dict[str, str]]]:
        # Each upstream request is authorized on its own, with the credential method the job
        # was bound to: a principal set or removed since then refuses rather than switching.
        async def authorize() -> dict[str, str]:
            if self.engine.principal_used(deployment) != chosen:
                raise GatewayError("Configuration", "Request authorization is unavailable")
            _, _, headers, _, _ = await self.engine.deployment_connection(deployment, {}, cancel)
            if self.engine.principal_used(deployment) != chosen:
                raise GatewayError("Configuration", "Request authorization is unavailable")
            return headers

        return authorize

    async def reopen(self, identifier: str, cancel: CancelToken | None) -> tuple[Driver, str]:
        try:
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,8192}", identifier):
                raise ValueError
            raw = base64.b64decode(
                identifier + "=" * (-len(identifier) % 4), altchars=b"-_", validate=True
            )
            key = await self._receipt_key()
            value = json.loads(key.decrypt(raw[:12], raw[12:], self.context))
            if value["expiresAt"] <= time.time() * 1000:
                raise ValueError
            locator = value["locator"]
        except (InvalidTag, ValueError, TypeError, KeyError):
            raise BatchError(404, "The Batch job is unavailable.", "batch_not_found") from None
        driver, _ = await self._target(locator["address"], locator["operation"], cancel, locator)
        return driver, locator["upstreamId"]


@dataclass
class Driver:
    """One account-bound native Batch API with no dispatch retries."""

    client: httpx2.AsyncClient
    origin: str
    authorize: Callable[[], Awaitable[dict[str, str]]]
    driver_id: str
    base: str
    model: str
    file_path: str | None
    cancel: CancelToken | None
    account: str | None

    async def send(
        self,
        method: str,
        path: str,
        *,
        body: Json | None = None,
        file: bytes | None = None,
        stream: bool = False,
    ) -> httpx2.Response:
        if self.cancel and self.cancel.aborted:
            raise asyncio.CancelledError("Batch request cancelled")

        async def send() -> httpx2.Response:
            # Authorized right before dispatch, in the task that sends it.
            headers = {
                key: value
                for key, value in (await self.authorize()).items()
                if key.lower() != "content-type"
            }
            request = httpx2.Request(
                method,
                self.origin + path,
                headers=headers,
                json=body,
                files={"file": ("requests.jsonl", file, "application/jsonl")}
                if file is not None
                else None,
                data={"purpose": "batch"}
                if file is not None and self.driver_id not in ("fireworks-datasets", "xai-files")
                else None,
            )
            response = await self.client.send(
                request, stream=True, auth=None, follow_redirects=False
            )
            if not response.is_success:
                # The status is definitive even when the provider's diagnostic body breaks.
                try:
                    await response.aclose()
                except Exception:
                    pass
                raise _ProviderRejection(response.status_code)
            if not stream:
                try:
                    await response.aread()
                finally:
                    await response.aclose()
            return response

        try:
            return (
                await race_with_cancel(
                    send(), self.cancel, cleanup_abandoned=lambda response: response.aclose()
                )
                if self.cancel
                else await send()
            )
        except CancelTokenTriggered:
            raise asyncio.CancelledError("Batch request cancelled") from None

    async def record(
        self, method: str, path: str, body: Json | None = None, *, file: bytes | None = None
    ) -> Json:
        response = await self.send(method, path, body=body, file=file)
        data = json.loads(response.content.decode("utf-8-sig", errors="replace"))
        if not isinstance(data, dict):
            raise BatchError(502, "Invalid native Batch response")
        return cast(Json, data)

    async def cleanup(self, path: str, error: _ProviderRejection) -> None:
        if error.status not in {400, 401, 403, 404, 405, 413, 415, 422}:
            return

        async def delete_input() -> None:
            try:
                response = await self.send("DELETE", path, stream=True)
                await response.aclose()
            except Exception:
                # Cleanup failure must preserve the original submission error.
                pass

        cleanup = asyncio.create_task(delete_input())
        try:
            await asyncio.wait({cleanup}, timeout=_CLEANUP_TIMEOUT_SECONDS)
        finally:
            # A caller-supplied transport can ignore cancellation and finish later.
            cleanup.cancel()

    async def submit(self, rows: dict[str, Json]) -> tuple[str, Json]:
        if self.driver_id == "anthropic-messages":
            if any(not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", identifier) for identifier in rows):
                raise BatchError(400, "Invalid Anthropic Batch custom ID", "invalid_request")
            data = await self.record(
                "POST",
                self.base + "/messages/batches",
                {
                    "requests": [
                        {"custom_id": identifier, "params": {**body, "model": self.model}}
                        for identifier, body in rows.items()
                    ]
                },
            )
            return data["id"], data
        if self.driver_id == "google-inline":
            requests = [
                {"request": body, "metadata": {"key": identifier}}
                for identifier, body in rows.items()
            ]
            data = await self.record(
                "POST",
                f"{self.base}/models/{_segment(self.model.removeprefix('models/'))}:batchGenerateContent",
                {
                    "batch": {
                        "displayName": "tokedex-batch",
                        "inputConfig": {"requests": {"requests": requests}},
                    }
                },
            )
            return data["name"], data
        if self.driver_id == "fireworks-datasets":
            if not re.fullmatch(
                r"accounts/[a-zA-Z0-9_-]+/models/[a-zA-Z0-9_.-]+", self.model
            ) or any(
                isinstance(row.get("messages"), list)
                == isinstance(row.get("prompt_token_ids"), list)
                for row in rows.values()
            ):
                raise BatchError(
                    400, "Invalid Fireworks Batch model or dataset row", "invalid_request"
                )
            account = f"accounts/{self.account}"
            job = f"tokedex-{uuid.uuid4()}"
            path = f"{self.base}/{account}/datasets"
            upload = b"".join(
                _json({"custom_id": identifier, "body": body}) + b"\n"
                for identifier, body in rows.items()
            )
            await self.send(
                "POST",
                path,
                body={
                    "datasetId": job + "-input",
                    "dataset": {"userUploaded": {}, "exampleCount": str(len(rows))},
                },
            )
            try:
                await self.send("POST", f"{path}/{job}-input:upload", file=upload)
                data = await self.record(
                    "POST",
                    f"{self.base}/{account}/batchInferenceJobs?batchInferenceJobId={job}",
                    {
                        "model": self.model,
                        "inputDatasetId": f"{account}/datasets/{job}-input",
                        "outputDatasetId": f"{account}/datasets/{job}-output",
                    },
                )
            except _ProviderRejection as e:
                await self.cleanup(f"{path}/{job}-input", e)
                raise
            if data.get("name") != f"{account}/batchInferenceJobs/{job}":
                raise BatchError(502, "Unexpected Fireworks Batch name")
            return data["name"], data
        endpoint = self.file_path
        assert endpoint is not None
        upload = b"".join(
            _json(
                {
                    "custom_id": identifier,
                    "method": "POST",
                    "url": endpoint,
                    "body": {**body, "model": self.model},
                }
            )
            + b"\n"
            for identifier, body in rows.items()
        )
        file_id = _batch_string(
            (await self.record("POST", self.base + "/files", file=upload))["id"]
        )
        segment = _segment(file_id)
        create = (
            {"name": "tokedex", "input_file_id": file_id}
            if self.driver_id == "xai-files"
            else {"input_file_id": file_id, "endpoint": endpoint, "completion_window": "24h"}
        )
        if self.driver_id == "xiaomi-files":
            create["name"] = "tokedex"
        try:
            data = await self.record("POST", self.base + "/batches", create)
        except _ProviderRejection as e:
            if self.driver_id != "xiaomi-files":
                await self.cleanup(f"{self.base}/files/{segment}", e)
            raise
        return data["batch_id" if self.driver_id == "xai-files" else "id"], data

    def path(self, identifier: str) -> str:
        _batch_string(identifier)
        prefix = (
            "batches/"
            if self.driver_id == "google-inline"
            else f"accounts/{self.account}/batchInferenceJobs/"
            if self.driver_id == "fireworks-datasets"
            else ""
        )
        if not identifier.startswith(prefix):
            raise BatchError(502, "Invalid provider Batch name")
        relative = _segment(identifier[len(prefix) :])
        collection = (
            self.base + "/batches/"
            if self.driver_id == "google-inline"
            else self.base + "/" + prefix
            if self.driver_id == "fireworks-datasets"
            else self.base + "/messages/batches/"
            if self.driver_id == "anthropic-messages"
            else self.base + "/batches/"
        )
        return collection + relative

    async def job(self, identifier: str, *, cancel: bool) -> Json:
        path = self.path(identifier)
        if not cancel:
            return await self.record("GET", path)
        if self.driver_id == "fireworks-datasets":
            raise BatchError(
                501,
                "The provider does not support cancelling this Batch job.",
                "batch_cancel_unavailable",
            )
        if self.driver_id == "google-inline":
            response = await self.send("POST", path + ":cancel", body={}, stream=True)
            await response.aclose()
            return {}
        return await self.record(
            "POST", path + (":cancel" if self.driver_id == "xai-files" else "/cancel")
        )

    async def results(self, identifier: str, file: str | None) -> Json | httpx2.Response:
        path = self.path(identifier)
        if self.driver_id == "anthropic-messages":
            if file == "errors":
                raise BatchError(
                    404, "The requested Batch result file is unavailable.", "batch_file_unavailable"
                )
            return await self.send("GET", path + "/results", stream=True)
        elif self.driver_id == "google-inline":
            response = (await self.record("GET", path)).get("response")
            nested = (
                cast(Json, response).get("inlinedResponses") if isinstance(response, dict) else None
            )
            data = cast(Json, nested).get("inlinedResponses") if isinstance(nested, dict) else None
            if isinstance(data, list):
                return {"kind": "inline", "data": data}
        elif self.driver_id == "xai-files":
            results: list[Any] = []
            tokens: set[str] = set()
            query = "?limit=100"
            while True:
                page = await self.record("GET", path + "/results" + query)
                if not isinstance(page.get("results"), list):
                    raise BatchError(502, "Invalid xAI Batch page")
                results.extend(page["results"])
                token = page.get("pagination_token")
                if token is None or token == "":
                    return {"kind": "inline", "data": results}
                token = _batch_string(token)
                if token in tokens:
                    raise BatchError(502, "Invalid xAI pagination token")
                tokens.add(token)
                query = "?limit=100&pagination_token=" + quote_plus(token, safe="*").replace(
                    "~", "%7E"
                )
        elif self.driver_id == "fireworks-datasets":
            job = _segment(identifier.rsplit("/", 1)[-1])
            links = (
                await self.record(
                    "GET",
                    f"{self.base}/accounts/{self.account}/datasets/{job}-output:getDownloadEndpoint",
                )
            ).get("filenameToSignedUrls")
            if isinstance(links, dict) and links:
                for url in cast(dict[str, Any], links).values():
                    if (
                        not isinstance(url, str)
                        or (parsed := urlsplit(url)).scheme != "https"
                        or not parsed.hostname
                        or parsed.username is not None
                        or parsed.password is not None
                    ):
                        raise BatchError(502, "Invalid native Batch download URL")
                return {"kind": "downloads", "urls": links}
        else:
            job = await self.record("GET", path)
            file_id = job.get("error_file_id" if file == "errors" else "output_file_id")
            if file_id is not None:
                return await self.send(
                    "GET",
                    f"{self.base}/files/{_segment(_batch_string(file_id))}/content",
                    stream=True,
                )
            if job.get("status") not in _PENDING_FILE_BATCH_STATUSES:
                raise BatchError(
                    404, "The requested Batch result file is unavailable.", "batch_file_unavailable"
                )
        raise BatchError(409, "Batch results are unavailable.", "batch_results_unavailable")
