#!/usr/bin/env python3
"""Stage the shared SDK authority before cargo package or cargo publish."""

import json
from pathlib import Path
import shutil

ROOT = Path(__file__).resolve().parents[2]
SHARED_CATALOGUE = ROOT / "typescript/catalogue/sdk-runtime"
REQUIRED_ASSETS = ("runtime.v1.json", "provider-facts.v1.json", "canonical-ir.v1.json")
ROUTER_ASSET = "resolved-routers.v1.json"


def catalogue_assets() -> tuple[str, ...]:
    inputs = json.loads((SHARED_CATALOGUE / "provider-facts.v1.json").read_bytes())["revisionInputs"]
    bindings = ("resolvedRoutersDigest" in inputs, "catalogueRevision" in inputs)
    if bindings[0] != bindings[1] or (not any(bindings) and (SHARED_CATALOGUE / ROUTER_ASSET).exists()):
        raise ValueError("inconsistent shared SDK catalogue router binding")
    names = (*REQUIRED_ASSETS, ROUTER_ASSET) if all(bindings) else REQUIRED_ASSETS
    for name in names:
        if not (SHARED_CATALOGUE / name).is_file():
            raise FileNotFoundError(f"missing shared SDK catalogue asset: {SHARED_CATALOGUE / name}")
    return names


def stage_catalogue() -> tuple[str, ...]:
    destination = ROOT / "rust/crates/tokedex-catalogue/packaged"
    names = catalogue_assets()
    destination.mkdir(parents=True, exist_ok=True)
    if ROUTER_ASSET not in names:
        (destination / ROUTER_ASSET).unlink(missing_ok=True)
    for name in names:
        shutil.copyfile(SHARED_CATALOGUE / name, destination / name)
    return names


if __name__ == "__main__":
    stage_catalogue()
