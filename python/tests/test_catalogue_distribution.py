"""Exercise native packaging without network access or provider credentials."""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path

import pytest

import tokedex.catalogue as catalogue

ASSETS = (
    "runtime.v1.json",
    "provider-facts.v1.json",
    "canonical-ir.v1.json",
    "resolved-routers.v1.json",
)
PYTHON = Path(__file__).resolve().parents[1]


def build(root: Path, target: str) -> Path:
    subprocess.run(
        [sys.executable, "-m", "hatchling", "build", "-t", target],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
    )
    return next((root / "dist").glob("*.whl" if target == "wheel" else "*.tar.gz"))


@pytest.mark.parametrize("installed_layout", ["python/site-packages", "python/src"])
def test_wheel_and_sdist_bundle_shared_assets_and_ignore_adjacent_authority(
    tmp_path: Path, installed_layout: str
) -> None:
    repo = tmp_path / "repository"
    root = repo / "python"
    package = root / "src/tokedex/catalogue"
    package.mkdir(parents=True)
    for source in (PYTHON / "src/tokedex/catalogue").glob("*.py"):
        shutil.copyfile(source, package / source.name)
    (package.parent / "__init__.py").write_text("")
    shutil.copyfile(PYTHON / "hatch_build.py", root / "hatch_build.py")
    (root / "pyproject.toml").write_text(
        '[project]\nname="tokedex"\nversion="0.0.0"\n'
        '[tool.hatch.build.targets.wheel]\npackages=["src/tokedex"]\n'
        '[tool.hatch.build.targets.sdist]\ninclude=["/src", "/hatch_build.py"]\n'
        '[tool.hatch.build.hooks.custom]\npath="hatch_build.py"\n'
    )
    # Already-packaged vectors used to return from the hook before catalogue inclusion.
    vectors = package.parent / "conformance/_vectors"
    vectors.mkdir(parents=True)
    (vectors / "index.json").write_text('{"fixture":true}')
    (repo / "rust").mkdir()
    (repo / "rust/Cargo.toml").write_text("[workspace]\n")
    shared = repo / "typescript/catalogue/sdk-runtime"
    shared.mkdir(parents=True)
    expected = {name: json.dumps({"fixture": name}).encode() for name in ASSETS}
    expected["provider-facts.v1.json"] = json.dumps(
        {"revisionInputs": {"resolvedRoutersDigest": "fixture", "catalogueRevision": "fixture"}}
    ).encode()
    (package / "_assets").mkdir()
    for name, value in expected.items():
        (shared / name).write_bytes(value)
        (package / "_assets" / name).write_text("stale staged asset")

    wheel = build(root, "wheel")
    sdist = build(root, "sdist")
    with zipfile.ZipFile(wheel) as archive:
        for name, value in expected.items():
            assert archive.read(f"tokedex/catalogue/_assets/{name}") == value
        assert archive.read("tokedex/conformance/_vectors/index.json") == b'{"fixture":true}'

    isolated = tmp_path / "isolated"
    isolated.mkdir()
    with tarfile.open(sdist) as archive:
        archive.extractall(isolated, filter="data")
    extracted = next(isolated.iterdir())
    assert (extracted / "PKG-INFO").is_file()
    (isolated / "rust").mkdir()
    (isolated / "rust/Cargo.toml").write_text("[workspace]\n")
    # A vendored sdist must ignore missing and conflicting neighbouring authority.
    rebuilt = build(extracted, "wheel")
    with zipfile.ZipFile(rebuilt) as archive:
        for name, value in expected.items():
            assert archive.read(f"tokedex/catalogue/_assets/{name}") == value
    adjacent_sdist = isolated / "typescript/catalogue/sdk-runtime"
    adjacent_sdist.mkdir(parents=True)
    for name in ASSETS:
        (adjacent_sdist / name).write_text("wrong adjacent repository")
    # Even an extraction directory named python is a distribution, not a checkout.
    extracted = extracted.rename(isolated / "python")
    rebuilt = build(extracted, "wheel")
    installed = tmp_path / "installation" / installed_layout
    installed.mkdir(parents=True)
    with zipfile.ZipFile(rebuilt) as archive:
        archive.extractall(installed)
        for name, value in expected.items():
            assert archive.read(f"tokedex/catalogue/_assets/{name}") == value
    # Even a wheel installed into a checkout-shaped python/src owns its bundled assets.
    (installed.parent.parent / "rust").mkdir()
    (installed.parent.parent / "rust/Cargo.toml").write_text("[workspace]\n")
    adjacent = installed.parent.parent / "typescript/catalogue/sdk-runtime"
    for conflicting in (False, True):
        if conflicting:
            adjacent.mkdir(parents=True)
            for name in ASSETS:
                (adjacent / name).write_text("wrong adjacent repository")
        for import_root in (extracted / "src", installed):
            output = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    "-c",
                    "import sys; sys.path.insert(0, sys.argv[1]); "
                    "from tokedex.catalogue import runtime_assets; "
                    "print(runtime_assets().joinpath('runtime.v1.json').read_text())",
                    str(import_root),
                ],
                check=True,
                capture_output=True,
                text=True,
            )
            assert output.stdout.strip().encode() == expected["runtime.v1.json"]
    (shared / "resolved-routers.v1.json").unlink()
    with pytest.raises(subprocess.CalledProcessError) as missing_shared:
        build(root, "wheel")
    assert "SDK catalogue asset is required" in missing_shared.value.stderr
    (extracted / "src/tokedex/catalogue/_assets/resolved-routers.v1.json").unlink()
    with pytest.raises(subprocess.CalledProcessError) as missing_packaged:
        build(extracted, "wheel")
    assert "SDK catalogue asset is required" in missing_packaged.value.stderr


def test_editable_catalogue_resolves_shared_repository_authority() -> None:
    assert Path(str(catalogue.runtime_assets())) == (
        PYTHON.parent / "typescript/catalogue/sdk-runtime"
    )
