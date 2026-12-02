"""Static dictionary contracts for stored continuation identities and leases.

Fields keep their shared wire spelling. Runtime refinements and bounds live in
``_ir_continuation``; these types describe the validated records.
"""

from __future__ import annotations

from typing import Literal, NotRequired, TypeAlias

from typing_extensions import TypedDict


class ProviderContinuationTarget(TypedDict):
    """The provider deployment and model that own a continuation."""

    originDeploymentId: str
    providerProfileId: str
    provider: str
    continuationDomain: str
    model: str


class _ToolCallKey(TypedDict):
    type: Literal["tool_call"]
    callId: str


class _ProviderHandleKey(TypedDict):
    type: Literal["provider_handle"]
    provider: str
    handle: str


ContinuationLookupKey: TypeAlias = _ToolCallKey | _ProviderHandleKey


class ContinuationLookupReference(TypedDict):
    """A pending continuation key and the input path that carries it."""

    key: ContinuationLookupKey
    path: str


class _GoogleReplayState(TypedDict):
    type: Literal["google.thought_signature"]
    signature: str
    encoding: Literal["base64"]


class _ToolCallReplay(TypedDict):
    type: Literal["function_call"]
    callId: str
    name: str
    arguments: str
    providerState: list[_GoogleReplayState]


class _NativeWitnessBlock(TypedDict):
    lookupHandle: str
    segmentTarget: ProviderContinuationTarget
    blockDigest: str
    echoPrefixDigest: str


class _NativeWitness(TypedDict):
    version: Literal[1]
    dispatchTarget: ProviderContinuationTarget
    authorityDigest: str
    accountDigest: str
    blocks: list[_NativeWitnessBlock]


class ProviderContinuationLease(TypedDict):
    """A stored continuation with lookup keys, owner, replay data and expiry."""

    schemaVersion: Literal[1]
    leaseId: str
    ownerKey: str
    publicModelGroup: str
    target: ProviderContinuationTarget
    reason: Literal["client_tool_calls", "provider_pause", "provider_continuation_handle"]
    keys: list[ContinuationLookupKey]
    replayItems: NotRequired[list[_ToolCallReplay]]
    nativeWitness: NotRequired[_NativeWitness]
    createdAt: float
    expiresAt: float
