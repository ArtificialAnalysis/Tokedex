"""Package shared conformance vectors and SDK runtime authority."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


class CustomBuildHook(BuildHookInterface):
    def initialize(self, version: str, build_data: dict[str, Any]) -> None:
        if self.target_name not in {"sdist", "wheel"}:
            return

        root = Path(self.root)
        packaged = root / "src" / "tokedex" / "conformance" / "_vectors"
        if not packaged.is_dir():
            shared = root.parent / "conformance" / "vectors"
            if not shared.is_dir():
                raise FileNotFoundError(
                    f"shared conformance vectors are required to build tokedex (expected {shared})"
                )

            destination = (
                "src/tokedex/conformance/_vectors"
                if self.target_name == "sdist"
                else "tokedex/conformance/_vectors"
            )
            build_data["force_include"][str(shared)] = destination

        # An sdist is self-contained. In a checkout, always use the shared
        # authority, even if assets from an earlier build have been staged.
        shared = root.parent / "typescript/catalogue/sdk-runtime"
        source = (
            shared
            if not (root / "PKG-INFO").is_file()
            and root.name == "python"
            and (root / "src/tokedex/catalogue/__init__.py").is_file()
            and (root.parent / "rust/Cargo.toml").is_file()
            else root / "src/tokedex/catalogue/_assets"
        )
        destination = (
            "src/tokedex/catalogue/_assets"
            if self.target_name == "sdist"
            else "tokedex/catalogue/_assets"
        )
        for name in (
            "runtime.v1.json",
            "provider-facts.v1.json",
            "canonical-ir.v1.json",
        ):
            asset = source / name
            if not asset.is_file():
                raise FileNotFoundError(
                    f"SDK catalogue asset is required to build tokedex: {asset}"
                )
            build_data["force_include"][str(asset)] = f"{destination}/{name}"

        inputs = json.loads((source / "provider-facts.v1.json").read_bytes())["revisionInputs"]
        router_asset = source / "resolved-routers.v1.json"
        has_digest, has_revision = "resolvedRoutersDigest" in inputs, "catalogueRevision" in inputs
        if has_digest != has_revision or has_digest != router_asset.is_file():
            raise ValueError("SDK catalogue asset is required with its provider facts binding")
        if has_digest:
            build_data["force_include"][str(router_asset)] = f"{destination}/{router_asset.name}"
