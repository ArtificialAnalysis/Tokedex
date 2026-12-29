"""Validated, packaged provider authority shared with the TypeScript runtime.

The compact catalogue references reviewed registry entries. Hydration restores
the compiler's document before checking its seal; no provider facts are inferred
from model names at runtime.
"""

from __future__ import annotations

import copy
import hashlib
import json
import math
import re
from collections.abc import Callable
from functools import lru_cache
from importlib.resources import files
from importlib.resources.abc import Traversable
from pathlib import Path
from typing import Any, TypeGuard, cast

from tokedex.catalogue.model_metadata import validate_prices

Json = dict[str, Any]


def runtime_assets() -> Traversable:
    """Use checkout authority for source installs and bundled authority in distributions."""
    packaged = files("tokedex.catalogue").joinpath("_assets")
    if packaged.is_dir():
        return packaged
    module = Path(__file__).resolve()
    # Match the source layout, not an arbitrary nearby repository. A wheel's
    # site-packages installation must never pick up a neighbour's catalogue.
    if (
        tuple(module.parts[-5:]) == ("python", "src", "tokedex", "catalogue", "__init__.py")
        and not (module.parents[3] / "PKG-INFO").is_file()
        and (module.parents[4] / "rust/Cargo.toml").is_file()
    ):
        return module.parents[4] / "typescript/catalogue/sdk-runtime"
    return packaged


def is_object(value: Any) -> TypeGuard[Json]:
    return isinstance(value, dict) and all(
        isinstance(key, str) for key in cast(dict[Any, Any], value)
    )


def is_array(value: Any) -> TypeGuard[list[Any]]:
    return isinstance(value, list)


_SURROGATE = re.compile("[\ud800-\udfff]")


def _json_string(value: str) -> str:
    if value.isascii() or _SURROGATE.search(value) is None:
        return json.dumps(value, ensure_ascii=False)
    # JSON text may contain escaped lone surrogates; JavaScript preserves them
    # as escapes, while valid pairs encode as their Unicode scalar.
    value = value.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")
    encoded = json.dumps(value, ensure_ascii=False)
    return "".join(
        f"\\u{ord(char):04x}" if 0xD800 <= ord(char) <= 0xDFFF else char for char in encoded
    )


def _json_number(value: int | float) -> str:
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("canonical JSON requires finite numbers")
    if number == 0:
        return "0"
    mantissa, _, exponent = repr(number).lower().partition("e")
    sign = "-" if mantissa.startswith("-") else ""
    mantissa = mantissa.lstrip("-")
    integer, _, fraction = mantissa.partition(".")
    digits = (integer + fraction).rstrip("0")
    decimal = len(integer) + (int(exponent) if exponent else 0)
    # repr's leading zero before a fractional decimal point is not significant.
    leading = len(digits) - len(digits.lstrip("0"))
    digits = digits.lstrip("0")
    decimal -= leading
    if 0 < decimal <= 21:
        text = digits[:decimal] + (
            "." + digits[decimal:] if decimal < len(digits) else "0" * (decimal - len(digits))
        )
    elif -6 < decimal <= 0:
        text = "0." + "0" * -decimal + digits
    else:
        power = decimal - 1
        text = digits[0] + ("." + digits[1:] if len(digits) > 1 else "")
        text += "e" + ("+" if power >= 0 else "-") + str(abs(power))
    return sign + text


def canonical_json(value: Any) -> str:
    """Canonical semantic JSON with ECMAScript numbers and UTF-16 key ordering."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return _json_string(value)
    if isinstance(value, int | float):
        return _json_number(value)
    if is_array(value):
        return "[" + ",".join(canonical_json(child) for child in value) + "]"
    if is_object(value):
        keys = sorted(value, key=lambda key: key.encode("utf-16-be", "surrogatepass"))
        return (
            "{"
            + ",".join(_json_string(key) + ":" + canonical_json(value[key]) for key in keys)
            + "}"
        )
    raise ValueError("canonical JSON requires JSON values and string object keys")


def content_digest(domain: str, value: Any) -> str:
    encoded = f"aa-router-provider-configuration\0{domain}\0{canonical_json(value)}"
    return "sha256:" + hashlib.sha256(encoded.encode()).hexdigest()


def assert_seal(document: Json, domain: str | None = None) -> None:
    checked_domain: str = domain or document["schemaVersion"]
    domain = checked_domain
    if document.get("revision") != content_digest(domain + "/revision", document["revisionInputs"]):
        raise ValueError(f"{domain} revision does not match its revision inputs")
    unsigned = {key: value for key, value in document.items() if key != "contentDigest"}
    if document.get("contentDigest") != content_digest(domain + "/content", unsigned):
        raise ValueError(f"{domain} content digest does not match its canonical content")


def _index(values: list[Json], field: str, version: str | None = None) -> dict[str, Json]:
    result: dict[str, Json] = {}
    for value in values:
        key = value[field] + ("\0" + value[version] if version else "")
        if key in result:
            raise ValueError(f"catalogue repeats {field}: {key}")
        result[key] = value
    return result


def single_wire_operation(group: Json) -> Json:
    """The one wire slice of a Group that has only one. A Group with more is refused here
    rather than read as its first slice: use member_slice once a member is known."""
    operations = group.get("operations")
    count = len(operations) if is_array(operations) else 0
    if not is_array(operations) or count != 1:
        raise ValueError(
            f"Deployment Group {group['groupId']} has {count} wire slices; "
            "it is served from exactly one"
        )
    (operation,) = operations
    if not is_object(operation) or "deploymentIds" in operation:
        raise ValueError("expected a wire slice without deploymentIds")
    return operation


def group_slices(group: Json) -> list[Json]:
    """A Group's wire slices, checked before any is read: at least one, none naming members."""
    operations = group.get("operations")
    if not is_array(operations) or not operations:
        raise ValueError("compiled Group has no wire slice")
    if any(not is_object(wire) or "deploymentIds" in wire for wire in operations):
        raise ValueError("expected a wire slice without deploymentIds")
    return cast(list[Json], operations)


def member_slice(group: Json, deployment: Json) -> Json:
    """The wire slice that serves one of the Group's members. A Group has at most one slice
    per provider dialect, so the member's own dialect names it."""
    members = group.get("deploymentIds")
    identifier = deployment["deploymentId"]
    if not is_array(members) or identifier not in members:
        raise ValueError(
            f"Deployment {identifier} is not a member of Deployment Group {group['groupId']}"
        )
    dialect = deployment_operation(deployment)["providerDialectId"]
    slices = [slice for slice in group["operations"] if slice["providerDialectId"] == dialect]
    if len(slices) != 1:
        raise ValueError(
            f"Deployment Group {group['groupId']} has {len(slices)} wire slices for {dialect}; "
            "each member is served from exactly one"
        )
    return cast(Json, slices[0])


def deployment_operation(deployment: Json) -> Json:
    """A deployment's one operation. The compiler refuses a deployment with more."""
    operations = deployment.get("operations")
    count = len(operations) if is_array(operations) else 0
    if not is_array(operations) or count != 1:
        raise ValueError(
            f"Deployment {deployment['deploymentId']} has {count} operations; it serves exactly one"
        )
    (operation,) = operations
    if not is_object(operation):
        raise ValueError("expected a deployment operation")
    return operation


def group_member_ids(group: Json, deployments: dict[str, Json]) -> list[str]:
    members = group.get("deploymentIds")
    if (
        not is_array(members)
        or not members
        or any(not isinstance(key, str) or key not in deployments for key in members)
        or len(set(members)) != len(members)
    ):
        raise ValueError("authority repeats or omits a Group member")
    return members


def _active_decisions(operation: Json) -> list[Json]:
    return operation["fidelityAdmission"]["degradationDecisions"]


def _retained_approvals(operation: Json) -> list[Json]:
    return operation.get("reviewedDegradationApprovals", [])


def hydrate_compiled(section: Json, registries: Json) -> Json:
    """Resolve only references present in the reviewed registry; reject omissions."""
    source = copy.deepcopy(section)
    if "closure" not in source:
        return source
    closure = source.pop("closure")
    behavior = registries["behaviorContract"]
    behaviors = _index(behavior["behaviorContracts"], "behaviorContractId")
    domains = _index(behavior["parameterDomains"], "parameterDomainId")
    projections = _index(
        registries["projectionContract"]["contracts"],
        "projectionContractId",
        "projectionContractVersion",
    )
    routing = _index(
        registries["routingStrategy"]["strategies"], "routingStrategyId", "routingStrategyVersion"
    )
    strategies = _index(
        registries.get("modelGroupStrategy", {}).get("strategies", []), "id", "version"
    )
    manifests = _index(registries["adapter"]["manifests"], "adapterId", "adapterVersion")

    def lookup(index: dict[str, Json], ref: Json, name: str) -> Json:
        return copy.deepcopy(index[ref[name + "Id"] + "\0" + ref[name + "Version"]])

    def strategy(ref: Json) -> Json:
        if "language" in ref:
            return ref
        entry = lookup(strategies, ref, "modelGroupStrategy")
        entry["modelGroupStrategyId"] = entry.pop("id")
        entry["modelGroupStrategyVersion"] = entry.pop("version")
        entry["strategyDigest"] = ref["strategyDigest"]
        return entry

    def approvals(operation: Json, deployment: Json, members: list[Json] | None = None) -> Json:
        operation = copy.deepcopy(operation)
        manifest = lookup(manifests, deployment["adapterManifestRef"], "adapter")
        if manifest["trustedImplementationId"] != deployment["trustedImplementationId"]:
            raise ValueError("compiled adapter implementation differs from its manifest")
        native = next(
            item
            for item in manifest["operations"]
            if item["operationId"] == operation["operationId"]
        )

        def resolve(ref: list[str]) -> Json:
            degradation, dialect, carrier = ref
            rule = next(
                item for item in native["degradationRules"] if item["degradationId"] == degradation
            )
            if not any(
                item["clientDialectId"] == dialect and item["reportCarrierId"] == carrier
                for item in native["reportCarriers"]
            ):
                raise ValueError("compiled degradation names an unreviewed report carrier")
            return {**rule, "clientDialectId": dialect, "reportCarrierId": carrier}

        def declared(ref: list[str], rows: Callable[[Json], list[Json]]) -> Json:
            # A Group's decisions are the union of its members', so each resolves against the
            # members that declare it, the default-eligible one first, as the compiler merges them.
            key = tuple(ref)
            candidates = [
                decision
                for member in members or []
                for member_operation in member["operations"]
                if member_operation["operationId"] == operation["operationId"]
                for decision in rows(member_operation)
                if (
                    decision["degradationId"],
                    decision["clientDialectId"],
                    decision["reportCarrierId"],
                )
                == key
            ]
            chosen = next(
                (
                    decision
                    for decision in candidates
                    if decision.get("defaultEligible") is not False
                ),
                candidates[0] if candidates else None,
            )
            return copy.deepcopy(chosen) if chosen is not None else resolve(ref)

        admission = operation["fidelityAdmission"]
        admission["degradationDecisions"] = [
            declared(ref, _active_decisions) if members is not None else resolve(ref)
            for ref in admission["degradationDecisions"]
        ]
        if "reviewedDegradationApprovalRefs" in operation:
            operation["reviewedDegradationApprovals"] = [
                declared(ref, _retained_approvals) if members is not None else resolve(ref)
                for ref in operation.pop("reviewedDegradationApprovalRefs")
            ]
        return operation

    for deployment in source["deployments"]:
        operation = deployment_operation(deployment)
        deployment["operations"] = [approvals(operation, deployment)]
    deployments = _index(source["deployments"], "deploymentId")
    for group in source["deploymentGroups"]:
        group["projectionContract"] = lookup(
            projections, group.pop("projectionContractRef"), "projectionContract"
        )
        group["routingStrategy"] = lookup(
            routing, group.pop("routingStrategyRef"), "routingStrategy"
        )
        slices = group_slices(group)
        served = [
            (deployments[key], member_slice(group, deployments[key]))
            for key in group_member_ids(group, deployments)
        ]
        hydrated: list[Json] = []
        for operation in slices:
            members = [member for member, wire in served if wire is operation]
            if not members:
                raise ValueError("compiled wire slice serves no member")
            hydrated.append(approvals(operation, members[0], members))
        group["operations"] = hydrated
    for group in source.get("modelGroups", []):
        if "modelGroupStrategyRef" in group:
            group["modelGroupStrategy"] = strategy(group.pop("modelGroupStrategyRef"))
    source["behaviorContractDefinitions"] = [
        behaviors[key] for key in closure["behaviorContractIds"]
    ]
    source["parameterDomainDefinitions"] = [domains[key] for key in closure["parameterDomainIds"]]
    source["projectionContracts"] = [
        lookup(projections, ref, "projectionContract") for ref in closure["projectionContracts"]
    ]
    source["routingStrategies"] = [
        lookup(routing, ref, "routingStrategy") for ref in closure["routingStrategies"]
    ]
    if "modelGroupStrategies" in closure:
        source["modelGroupStrategies"] = [strategy(ref) for ref in closure["modelGroupStrategies"]]
    return source


def read_runtime(value: Json) -> Json:
    """Validate sealed sections and their sibling references before publication."""
    if value.get("schemaVersion") != "compiled-catalogue-runtime.v1":
        raise ValueError("expected compiled-catalogue-runtime.v1")
    runtime = copy.deepcopy(value)
    for section in runtime["registries"].values():
        assert_seal(section)
    compiled = hydrate_compiled(runtime["compiled"], runtime["registries"])
    assert_seal(compiled)
    inputs = compiled["revisionInputs"]
    for registry, field in [
        ("adapter", "adapterRegistryDigest"),
        ("projectionContract", "projectionContractRegistryDigest"),
        ("routingStrategy", "routingStrategyRegistryDigest"),
        ("modelGroupStrategy", "modelGroupStrategyRegistryDigest"),
    ]:
        if field in inputs and inputs[field] != runtime["registries"][registry]["contentDigest"]:
            raise ValueError(f"compiled {field} differs from installed registry")
    binding = inputs["behaviorContractRegistry"]
    installed = runtime["registries"]["behaviorContract"]
    if any(binding[key] != installed[key] for key in ("revision", "contentDigest")):
        raise ValueError("compiled behavior registry differs from installed registry")
    if "modelMetadata" in runtime:
        metadata = runtime["modelMetadata"]
        assert_seal(metadata)
        validate_prices(metadata)
        if metadata["revisionInputs"]["projectionDigest"] != inputs["selectorDigest"]:
            raise ValueError("model metadata projection digest differs from compiled selector")
    runtime["compiled"] = compiled
    return runtime


@lru_cache(maxsize=1)
def _installed_runtime_json() -> str:
    raw = json.loads(runtime_assets().joinpath("runtime.v1.json").read_text())
    return json.dumps(read_runtime(raw))


def load_runtime() -> Json:
    """Return an independent authority: callers cannot modify the installed cache."""
    # The validated runtime is plain JSON, so parsing its text gives an independent copy.
    return cast(Json, json.loads(_installed_runtime_json()))


@lru_cache(maxsize=1)
def _installed_facts() -> Json:
    facts: Json = json.loads(runtime_assets().joinpath("provider-facts.v1.json").read_text())
    assert_seal(facts)
    raw = json.loads(runtime_assets().joinpath("runtime.v1.json").read_text())
    if facts["revisionInputs"]["runtimeDigest"] != content_digest(
        "compiled-catalogue-runtime.v1", raw
    ):
        raise ValueError("provider facts runtime digest differs from packaged runtime")
    return facts


def load_provider_facts() -> Json:
    return copy.deepcopy(_installed_facts())


__all__ = [
    "assert_seal",
    "canonical_json",
    "content_digest",
    "hydrate_compiled",
    "load_provider_facts",
    "load_runtime",
    "read_runtime",
]
