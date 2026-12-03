"""Read the resolved router projection from the installed SDK authority only."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from typing import Any

import tokedex.catalogue as catalogue
from tokedex.catalogue import (
    assert_seal,
    content_digest,
    is_array,
    is_object,
)

Json = dict[str, Any]
RESOLVED_ROUTERS_ASSET = "resolved-routers.v1.json"
_SCHEMA = "resolved-router-sidecar.v1"
_INPUT_DIGESTS = {
    "catalogueRevision",
    "configurationRevision",
    "configurationContentDigest",
    "modelMetadataContentDigest",
    "selectionFactsDigest",
    "routerStrategyRegistryDigest",
}
_UNAVAILABLE = {
    "selection-facts",
    "strategy",
    "no-candidates",
    "incompatible-groups",
    "policy",
    "ranking",
}


def _digest(value: object) -> bool:
    return isinstance(value, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", value) is not None


def load_installed_resolved_router_rows(runtime: Json, facts: Json) -> list[Json] | None:
    """Read installed router rows; None means the distribution has legacy authority."""
    source = catalogue.runtime_assets().joinpath(RESOLVED_ROUTERS_ASSET)
    inputs = facts["revisionInputs"]
    manifest_fields = {"resolvedRoutersDigest", "catalogueRevision"}
    if not manifest_fields.intersection(inputs):
        if source.is_file():
            raise ValueError("installed resolved router sidecar has no provider facts binding")
        return None
    if not all(_digest(inputs.get(key)) for key in manifest_fields):
        raise ValueError("installed resolved router provider facts binding is incomplete")
    if not source.is_file():
        raise ValueError("installed resolved router sidecar is missing")
    document = json.loads(source.read_bytes())
    if (
        not is_object(document)
        or set(document)
        != {"schemaVersion", "revisionInputs", "revision", "contentDigest", "routers"}
        or document["schemaVersion"] != _SCHEMA
        or not is_object(binding := document["revisionInputs"])
        or set(binding) != _INPUT_DIGESTS | {"resolverVersion"}
        or binding["resolverVersion"] != "catalogue-own-groups.v1"
        or not all(_digest(binding[key]) for key in _INPUT_DIGESTS)
    ):
        raise ValueError("invalid installed resolved router sidecar schema or revision inputs")
    assert_seal(document, _SCHEMA)
    if document["contentDigest"] != inputs["resolvedRoutersDigest"]:
        raise ValueError("installed resolved router sidecar differs from provider facts binding")
    compiled = runtime["compiled"]
    metadata = runtime.get("modelMetadata", {})
    expected = {
        "catalogueRevision": inputs["catalogueRevision"],
        "configurationRevision": compiled["revision"],
        "configurationContentDigest": compiled["contentDigest"],
        "modelMetadataContentDigest": metadata.get("contentDigest"),
    }
    if any(binding[key] != value for key, value in expected.items()):
        raise ValueError("installed resolved router sidecar binds a different catalogue or runtime")

    records = document["routers"]
    if not is_array(records) or not records:
        raise ValueError("installed resolved router sidecar has no router records")
    groups = {row["groupId"]: row for row in compiled["deploymentGroups"]}
    addresses = {row["publicModelId"] for row in groups.values()}
    ids = set(groups) | {
        row["modelGroupId"]
        for row in compiled.get("modelGroups", [])
        if not row["publicModelId"].startswith("aa/")
    }
    deployments = {row["deploymentId"]: row for row in compiled["deployments"]}
    variants = {
        model["modelId"]: {variant["variantId"] for variant in model["variants"]}
        for model in metadata["models"]
    }
    rows: list[Json] = []
    for record in records:
        if not is_object(record):
            raise ValueError("invalid installed resolved router record")
        common = {"id", "publicModelId", "routerDefinitionVersion", "state"}
        identifier = record.get("id")
        address = record.get("publicModelId")
        if (
            not isinstance(identifier, str)
            or not identifier
            or identifier in ids
            or not isinstance(address, str)
            or not address.startswith("aa/")
            or address in addresses
            or not _digest(record.get("routerDefinitionVersion"))
        ):
            raise ValueError("invalid or duplicate installed resolved router identity")
        ids.add(identifier)
        addresses.add(address)
        if record.get("state") == "unavailable" and set(record) == common | {"code"}:
            if isinstance(record["code"], str) and record["code"] in _UNAVAILABLE:
                continue
        if (
            record.get("state") != "resolved"
            or set(record) != common | {"row"}
            or not is_object(row := record["row"])
            or row.get("modelGroupId") != identifier
            or row.get("publicModelId") != address
        ):
            raise ValueError("invalid installed resolved router state or ModelGroup identity")
        try:
            _check_projection(row, groups, deployments, variants)
        except (KeyError, TypeError, ValueError, IndexError) as error:
            raise ValueError(
                f"invalid installed resolved router projection for {address}"
            ) from error
        rows.append(row)
    return rows


def _check_projection(
    row: Json,
    groups: Mapping[str, Json],
    deployments: Mapping[str, Json],
    variants: Mapping[str, set[str]],
) -> None:
    strategy = row["modelGroupStrategy"]
    tree = {
        key: strategy[key]
        for key in (
            "language",
            "strategy",
            "facts",
            "maximumNativeAttempts",
            "fallbackEligibleFailureClasses",
        )
    }
    maximum = row["maxRequestNativeAttempts"]
    failures = row["fallbackEligibleFailureClasses"]
    if (
        row["strategySource"] != "reviewed"
        or tree["language"] != "strategy-tree.v1"
        or strategy["strategyDigest"] != content_digest("strategy-tree.v1", tree)
        or type(maximum) is not int
        or not 1 <= maximum <= min(16, strategy["maximumNativeAttempts"])
        or len(set(failures)) != len(failures)
        or set(failures) - set(strategy["fallbackEligibleFailureClasses"])
        or type(row["enabled"]) is not bool
        or type(row["discovery"]["listed"]) is not bool
        or (row["discovery"]["listed"] and not row["enabled"])
        or row.get("candidateCoverage") != "per-dialect"
    ):
        raise ValueError("reviewed strategy or admission policy differs")

    members: list[Json] = row["models"]
    dialects: list[Json] = row["clientDialects"]
    dialect_ids = [binding["clientDialectId"] for binding in dialects]
    if not members or not dialect_ids or len(set(dialect_ids)) != len(dialect_ids):
        raise ValueError("missing or duplicate members or client dialects")
    expected: dict[str, list[Json]] = {dialect: [] for dialect in dialect_ids}
    seen_models: set[str] = set()
    seen_groups: set[str] = set()
    for model in members:
        model_id = model["modelId"]
        # Every member ranks per effort, so none pins a variant.
        if model_id in seen_models or model_id not in variants or "rankingVariantId" in model:
            raise ValueError("unknown or duplicate model, or a pinned ranking variant")
        seen_models.add(model_id)
        # A member serves the router on each client dialect where it qualifies, and on no other.
        bindings = model["deploymentGroups"]
        bound = [entry["clientDialectId"] for entry in bindings]
        if not bound or len(set(bound)) != len(bound) or not set(bound) <= expected.keys():
            raise ValueError("model does not serve the projected client dialects")
        for entry in bindings:
            group_id = entry["groupId"]
            dialect = entry["clientDialectId"]
            group = groups[group_id]
            if (
                group_id in seen_groups
                or group["canonicalModelId"] != model_id
                or group["clientDialectId"] != dialect
                or not group["enabled"]
                or group.get("addressable") is False
                or group["publicModelId"].startswith("aa/")
            ):
                raise ValueError("unadmitted candidate Group")
            seen_groups.add(group_id)
            expected[dialect].append(group)

    for binding in dialects:
        candidates = expected[binding["clientDialectId"]]
        if not candidates:
            raise ValueError("projected client dialect has no member")
        first, *rest = candidates
        ceiling = sum(group["totalNativeAttemptCeiling"] for group in candidates)
        windows = [
            deployments[deployment]["limits"].get("contextWindowTokens")
            for group in candidates
            for deployment in group["deploymentIds"]
        ]
        context = (
            min(*windows, row.get("advertisedContextWindowCeilingTokens", float("inf")))
            if windows and all(window is not None for window in windows)
            else None
        )
        if (
            binding["candidates"]
            != [
                {"groupId": group["groupId"], "modelId": group["canonicalModelId"]}
                for group in candidates
            ]
            or any(group["projectionContract"] != first["projectionContract"] for group in rest)
            or binding["capabilities"]
            != [
                cap
                for cap in first["capabilities"]
                if all(cap in group["capabilities"] for group in rest)
            ]
            or binding["totalNativeAttemptCeiling"] != ceiling
            or binding.get("contextWindowTokens") != context
            or maximum > ceiling
        ):
            raise ValueError("dialect projection differs from its candidate Groups")
