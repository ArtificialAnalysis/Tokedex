import copy
import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

import tokedex.catalogue as catalogue
from tokedex.catalogue import (
    canonical_json,
    content_digest,
    deployment_operation,
    load_provider_facts,
    load_runtime,
    read_runtime,
)
from tokedex.engine.runtime import CompiledEngine

Json = dict[str, Any]


def _packaged_json(name: str) -> Json:
    return json.loads(catalogue.runtime_assets().joinpath(name).read_text())


def _reseal(document: Json) -> None:
    domain = document["schemaVersion"]
    document["revision"] = content_digest(domain + "/revision", document["revisionInputs"])
    unsigned = {key: value for key, value in document.items() if key != "contentDigest"}
    document["contentDigest"] = content_digest(domain + "/content", unsigned)


def _clear_loader_caches() -> None:
    getattr(catalogue, "_installed_runtime_json").cache_clear()
    getattr(catalogue, "_installed_facts").cache_clear()


@pytest.fixture
def packaged_assets(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[tuple[Json, Json, Path]]:
    runtime = _packaged_json("runtime.v1.json")
    facts = _packaged_json("provider-facts.v1.json")
    generated = tmp_path / "generated"
    generated.mkdir()
    (generated / "runtime.v1.json").write_text(json.dumps(runtime))
    (generated / "provider-facts.v1.json").write_text(json.dumps(facts))

    def package_files() -> Path:
        return generated

    _clear_loader_caches()
    monkeypatch.setattr(catalogue, "runtime_assets", package_files)
    try:
        yield runtime, facts, generated
    finally:
        _clear_loader_caches()


def test_ecmascript_canonical_bytes_cover_number_thresholds_and_utf16_keys() -> None:
    assert (
        canonical_json({"\ue000": 1.0, "\U00010000": -0.0, "small": 0.000001, "large": 1e21})
        == '{"large":1e+21,"small":0.000001,"𐀀":0,"":1}'
    )
    assert canonical_json([1e-7, 1e20, 9007199254740993, 333333333.33333329]) == (
        "[1e-7,100000000000000000000,9007199254740992,333333333.3333333]"
    )
    assert canonical_json("\ud800") == '"\\ud800"'
    assert canonical_json("\ud800\udc00") == '"𐀀"'
    assert content_digest("one", {"value": 1}) != content_digest("two", {"value": 1})
    with pytest.raises(ValueError, match="finite"):
        canonical_json(float("nan"))
    assert load_runtime()["schemaVersion"] == "compiled-catalogue-runtime.v1"


def test_runtime_metadata_is_optional_and_hydration_does_not_mutate_the_caller() -> None:
    raw = _packaged_json("runtime.v1.json")
    del raw["modelMetadata"]
    original = copy.deepcopy(raw)

    runtime = read_runtime(raw)

    assert "modelMetadata" not in runtime
    assert "closure" not in runtime["compiled"]
    assert "closure" in raw["compiled"]
    runtime["compiled"]["callerMutation"] = True
    assert raw == original


def test_a_deployment_with_two_operations_is_refused() -> None:
    raw = _packaged_json("runtime.v1.json")
    operations = raw["compiled"]["deployments"][0]["operations"]
    operations.append({**copy.deepcopy(operations[0]), "operationId": "responses"})

    with pytest.raises(ValueError, match="has 2 operations; it serves exactly one"):
        read_runtime(raw)


def test_a_groups_wire_slices_serve_exactly_its_members_in_its_routing_order() -> None:
    raw = _packaged_json("runtime.v1.json")
    groups = raw["compiled"]["deploymentGroups"]
    assert groups
    compiled = read_runtime(raw)["compiled"]
    dialects = {
        row["deploymentId"]: deployment_operation(row)["providerDialectId"]
        for row in compiled["deployments"]
    }
    hydrated = compiled["deploymentGroups"]
    for group, served in zip(groups, hydrated, strict=True):
        assert all("deploymentIds" not in wire for wire in group["operations"])
        assert [wire["providerDialectId"] for wire in served["operations"]] == list(
            dict.fromkeys(dialects[key] for key in group["deploymentIds"])
        )
        assert served["deploymentIds"] == group["deploymentIds"]
        assert len(set(served["deploymentIds"])) == len(served["deploymentIds"]) > 0


@pytest.mark.parametrize("fault", ["omits", "repeats", "names an outsider", "reverses", "empty"])
def test_a_slice_that_does_not_serve_each_member_once_is_refused(fault: str) -> None:
    raw = _packaged_json("runtime.v1.json")
    compiled = raw["compiled"]
    group = next(group for group in compiled["deploymentGroups"] if len(group["deploymentIds"]) > 1)
    members: list[str] = group["deploymentIds"]
    outsider = next(
        deployment["deploymentId"]
        for deployment in compiled["deployments"]
        if deployment["deploymentId"] not in members
    )
    group["operations"][0]["deploymentIds"] = {
        "omits": members[1:],
        "repeats": [*members[:-1], members[0]],
        "names an outsider": [*members[:-1], outsider],
        "reverses": members[::-1],
        "empty": [],
    }[fault]
    with pytest.raises(ValueError, match="wire slice without deploymentIds"):
        read_runtime(raw)


@pytest.mark.parametrize("fault", ["empty", "duplicate", "distinct"])
def test_hydrated_deployment_requires_one_operation(fault: str) -> None:
    compiled = load_runtime()["compiled"]
    operations = compiled["deployments"][0]["operations"]
    if fault == "empty":
        operations.clear()
    else:
        second = copy.deepcopy(operations[0])
        if fault == "distinct":
            second["operationId"] += ".other"
        operations.append(second)
    _reseal(compiled)
    with pytest.raises(
        ValueError, match=f"has {len(operations)} operations; it serves exactly one"
    ):
        CompiledEngine(authority=compiled)


@pytest.mark.parametrize("hydrated", [False, True])
@pytest.mark.parametrize("fault", ["empty", "duplicate", "unknown", "zero", "two", "reversed"])
def test_group_members_and_slice_count_are_checked(hydrated: bool, fault: str) -> None:
    raw = _packaged_json("runtime.v1.json")
    compiled = (read_runtime(raw) if hydrated else raw)["compiled"]
    group = next(group for group in compiled["deploymentGroups"] if len(group["deploymentIds"]) > 1)
    ids = group["deploymentIds"]
    message = "authority repeats or omits a Group member"
    if fault == "zero":
        group["operations"] = []
        message = "compiled Group has no wire slice"
    elif fault == "two":
        group["operations"].append(copy.deepcopy(group["operations"][0]))
        message = "has 2 wire slices for .*; each member is served from exactly one"
        if hydrated:
            message = "operation tuple is not derived from its members"
    elif fault == "reversed":
        group["operations"][0]["deploymentIds"] = ids[::-1]
        message = "wire slice without deploymentIds"
    else:
        group["deploymentIds"] = {"empty": [], "duplicate": [*ids, ids[0]], "unknown": ["?"]}[fault]
    with pytest.raises(ValueError, match=message):
        if hydrated:
            _reseal(compiled)
            CompiledEngine(authority=compiled)
        else:
            read_runtime(raw)


def test_runtime_rejects_resealed_metadata_from_another_projection() -> None:
    raw = _packaged_json("runtime.v1.json")
    metadata = raw["modelMetadata"]
    metadata["revisionInputs"]["projectionDigest"] = content_digest(
        "fixture.projection", {"source": "another selector"}
    )
    _reseal(metadata)

    with pytest.raises(ValueError, match="model metadata projection digest"):
        read_runtime(raw)


def test_provider_facts_reject_a_resealed_link_to_another_runtime(
    packaged_assets: tuple[Json, Json, Path],
) -> None:
    _, facts, generated = packaged_assets
    facts["revisionInputs"]["runtimeDigest"] = content_digest(
        "compiled-catalogue-runtime.v1", {"source": "another runtime"}
    )
    _reseal(facts)
    (generated / "provider-facts.v1.json").write_text(json.dumps(facts))

    with pytest.raises(ValueError, match="provider facts runtime digest"):
        load_provider_facts()


def test_a_swapped_runtime_is_loaded_once_the_loader_caches_are_cleared(
    packaged_assets: tuple[Json, Json, Path],
) -> None:
    raw, _, generated = packaged_assets
    assert "modelMetadata" in load_runtime()
    del raw["modelMetadata"]
    (generated / "runtime.v1.json").write_text(json.dumps(raw))

    _clear_loader_caches()

    assert "modelMetadata" not in load_runtime()


def test_packaged_facts_bind_raw_runtime_and_loaders_cache_independent_copies(
    packaged_assets: tuple[Json, Json, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    raw, _, _ = packaged_assets
    runtime = load_runtime()
    facts = load_provider_facts()
    expected = facts["revisionInputs"]["runtimeDigest"]
    assert expected == content_digest("compiled-catalogue-runtime.v1", raw)
    assert expected != content_digest("compiled-catalogue-runtime.v1", runtime)

    def no_more_reads() -> Path:
        raise AssertionError("a populated loader cache must not read its assets again")

    monkeypatch.setattr(catalogue, "runtime_assets", no_more_reads)
    runtime["compiled"]["revisionInputs"]["selectorDigest"] = "caller mutation"
    facts["revisionInputs"]["runtimeDigest"] = "caller mutation"
    assert load_runtime()["compiled"]["revisionInputs"] == raw["compiled"]["revisionInputs"]
    assert load_provider_facts()["revisionInputs"]["runtimeDigest"] == expected
