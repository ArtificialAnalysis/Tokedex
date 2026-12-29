"""Bounded continuation records and provider-affinity leases with absolute TTLs."""

from __future__ import annotations

import asyncio
import copy
import time
from collections.abc import Callable
from dataclasses import asdict, dataclass
from typing import Any, Protocol

from tokedex.catalogue import canonical_json
from tokedex.core.provider import CancelToken
from tokedex.engine.errors import GatewayError, ResponseContinuationBoundsError

Json = dict[str, Any]


MAX_RESPONSE_CONTINUATION_RECORD_BYTES = 1_500_000
MAX_BUFFERED_STREAM_BYTES = 8 * MAX_RESPONSE_CONTINUATION_RECORD_BYTES


def exceeds_response_record(value: Any) -> bool:
    return len(canonical_json(value).encode()) > MAX_RESPONSE_CONTINUATION_RECORD_BYTES


def bounded_response_record_bytes(value: Any) -> int:
    size = len(canonical_json(value).encode())
    if size > MAX_RESPONSE_CONTINUATION_RECORD_BYTES:
        raise ResponseContinuationBoundsError()
    return size


@dataclass(frozen=True)
class StoredContinuation:
    response_id: str
    owner_key: str
    revision: str
    model: str
    history: list[Json]
    deployment_id: str
    provider_response_id: str | None
    account_digest: str
    operation_id: str
    expires_at: float
    tool_custody: Json | None = None
    serving_group_id: str | None = None
    wire_bytes: int | None = None


class ReservableResponseContinuationStore(Protocol):
    async def get(self, owner: str, response_id: str) -> StoredContinuation | None: ...
    async def reserve(
        self, owner: str, response_id: str, token: str, expires_at: float
    ) -> None: ...
    async def renew(self, owner: str, response_id: str, token: str, expires_at: float) -> None: ...
    async def release(self, owner: str, response_id: str, token: str) -> None: ...
    async def commit(self, record: StoredContinuation) -> None: ...


class InMemoryResponseContinuationStore:
    def __init__(
        self,
        *,
        now: Callable[[], float] = time.time,
        max_entries: int = 65_536,
        max_entries_per_owner: int = 4_096,
        max_bytes: int = 1 << 30,
        max_bytes_per_owner: int | None = None,
    ) -> None:
        if max_bytes_per_owner is None:
            max_bytes_per_owner = min(64 << 20, max_bytes // 4)
        if min(max_entries, max_entries_per_owner, max_bytes, max_bytes_per_owner) < 1:
            raise ValueError("continuation limits must be positive")
        self._now = now
        self._max_entries = max_entries
        self._max_entries_per_owner = max_entries_per_owner
        self._max_bytes = max_bytes
        self._max_bytes_per_owner = max_bytes_per_owner
        self._records: dict[tuple[str, str], tuple[StoredContinuation, int]] = {}
        self._reservations: dict[tuple[str, str], tuple[str, float]] = {}

    async def get(self, owner: str, response_id: str) -> StoredContinuation | None:
        key = (owner, response_id)
        entry = self._records.get(key)
        if entry is None:
            return None
        if entry[0].expires_at <= self._now():
            del self._records[key]
            return None
        return copy.deepcopy(entry[0])

    def _prune(self) -> None:
        now = self._now()
        self._records = {k: v for k, v in self._records.items() if v[0].expires_at > now}
        self._reservations = {k: v for k, v in self._reservations.items() if v[1] > now}

    def _claim(self, key: tuple[str, str], size: int) -> None:
        usage = {k: entry[1] for k, entry in self._records.items() if k != key}
        for k in self._reservations:
            if k != key:
                usage.setdefault(k, MAX_RESPONSE_CONTINUATION_RECORD_BYTES)
        owned = [n for k, n in usage.items() if k[0] == key[0]]
        excess_count = 1 + max(
            len(usage) - self._max_entries, len(owned) - self._max_entries_per_owner
        )
        excess_bytes = size + max(
            sum(usage.values()) - self._max_bytes, sum(owned) - self._max_bytes_per_owner
        )
        if excess_count <= 0 and excess_bytes <= 0:
            return
        # Stage evictions so a write blocked by other owners never deletes live records.
        evictions: list[tuple[str, str]] = []
        for k, (_, n) in sorted(self._records.items(), key=lambda entry: entry[1][0].expires_at):
            if k == key or k[0] != key[0] or k in self._reservations:
                continue
            evictions.append(k)
            excess_bytes -= n
            if len(evictions) >= excess_count and excess_bytes <= 0:
                for old_key in evictions:
                    del self._records[old_key]
                return
        raise GatewayError("Unavailable", "continuation custody capacity is exhausted")

    async def reserve(self, owner: str, response_id: str, token: str, expires_at: float) -> None:
        self._prune()
        key = (owner, response_id)
        if key not in self._records:
            self._claim(key, MAX_RESPONSE_CONTINUATION_RECORD_BYTES)
        held = self._reservations.get(key)
        if held is not None and held[1] > self._now() and held[0] != token:
            raise GatewayError("Conflict", "this stored response is already being continued")
        self._reservations[key] = (token, expires_at)

    async def release(self, owner: str, response_id: str, token: str) -> None:
        key = (owner, response_id)
        if self._reservations.get(key, (None,))[0] == token:
            self._reservations.pop(key, None)

    async def renew(self, owner: str, response_id: str, token: str, expires_at: float) -> None:
        key = (owner, response_id)
        if self._reservations.get(key, (None,))[0] != token:
            raise GatewayError("Conflict", "stored response reservation was lost")
        self._reservations[key] = (token, expires_at)

    async def commit(self, record: StoredContinuation) -> None:
        self._prune()
        key = (record.owner_key, record.response_id)
        if key in self._records and self._records[key][0].tool_custody is not None:
            raise GatewayError("Conflict", "public tool custody records are immutable")
        size = record.wire_bytes or bounded_response_record_bytes(asdict(record))
        self._claim(key, size)
        self._records.pop(key, None)
        self._records[key] = (copy.deepcopy(record), size)


class ResponseReservation:
    """Keep one active turn exclusive; abort its own transport if ownership is lost."""

    def __init__(
        self,
        store: ReservableResponseContinuationStore,
        owner: str,
        response_id: str,
        token: str,
        lease_seconds: float,
        now: Callable[[], float],
        caller: CancelToken | None,
    ) -> None:
        self.cancel = CancelToken()
        self._store, self._owner, self._response_id, self._token = store, owner, response_id, token
        self._lease_seconds, self._now = lease_seconds, now
        self._error: GatewayError | None = None
        self._closed = False
        self._tasks = [asyncio.create_task(self._renew())]
        if caller is not None:
            if caller.aborted:
                self.cancel.abort()
            else:
                self._tasks.append(asyncio.create_task(self._watch(caller)))

    async def _watch(self, caller: CancelToken) -> None:
        await caller.wait()
        self.cancel.abort()

    async def _renew(self) -> None:
        interval = self._lease_seconds / 3
        try:
            while True:
                await asyncio.sleep(interval)
                async with asyncio.timeout(interval):
                    await self._store.renew(
                        self._owner,
                        self._response_id,
                        self._token,
                        self._now() + self._lease_seconds,
                    )
        except asyncio.CancelledError:
            raise
        except Exception as error:
            self._error = (
                error
                if isinstance(error, GatewayError)
                else GatewayError("Unavailable", "stored response reservation could not be renewed")
            )
            self.cancel.abort()

    def check(self) -> None:
        if self._error is not None:
            raise self._error

    async def release(self) -> None:
        if self._closed:
            return
        self._closed = True
        for task in self._tasks:
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        try:
            await self._store.release(self._owner, self._response_id, self._token)
        finally:
            if self._error is not None:
                raise self._error


def create_in_memory_response_continuation_store(
    **options: Any,
) -> InMemoryResponseContinuationStore:
    return InMemoryResponseContinuationStore(**options)


__all__ = [
    "StoredContinuation",
    "ReservableResponseContinuationStore",
    "InMemoryResponseContinuationStore",
    "create_in_memory_response_continuation_store",
]
