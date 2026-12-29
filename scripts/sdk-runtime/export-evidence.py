#!/usr/bin/env python3
"""Execute a bounded union of the public export inventory's native behavior proofs.

The inventory is a source index, not a passing receipt. This runner resolves real
test identities and records only tests which the language runner actually passed.
Complete language suites remain independent required checks.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time
import tomllib
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[2]

# These public reference suites cover canonical semantics and the SDK's Batch,
# provider and telemetry boundaries; they do not invoke a gateway or dashboard.
TS_FILES = [
    "packages/core/src/errors.test.ts",
    "packages/core/src/upstream-error-body.test.ts",
    "packages/core/src/ir/ir.test.ts",
    "packages/core/src/ir/schemas.test.ts",
    "packages/core/src/ir/fidelity.test.ts",
    "packages/core/src/ir/usage.test.ts",
    "packages/core/src/ir/continuation.test.ts",
    "packages/core/src/ir/native-witness.test.ts",
    "packages/core/src/ir/native-request-preservation.test.ts",
    "packages/core/src/ir/request-bounds.test.ts",
    "packages/core/src/ir/stream-accumulator.hardening.test.ts",
    "packages/core/src/responses.session.test.ts",
    "packages/core/src/structured.test.ts",
    "packages/core/src/tools.test.ts",
    "packages/core/src/run-stream.test.ts",
    "packages/codecs/src/openai-chat/decode-request.test.ts",
    "packages/sdk/src/batch.test.ts",
    "packages/sdk/src/compiled-router.test.ts",
    "packages/sdk/src/gateway.test.ts",
    "packages/engine/src/compiled-client-routing.test.ts",
    "packages/sdk/src/native-resources.test.ts",
    "packages/sdk/src/provider-deadlines.test.ts",
    "packages/sdk/src/provider-pin.test.ts",
    "packages/engine/src/compiled-responses-input.test.ts",
    "packages/providers/openai/src/contract.test.ts",
    "packages/providers/anthropic/src/contract.test.ts",
    "packages/providers/anthropic/src/error-safety.test.ts",
    "packages/providers/anthropic/src/client.error-fidelity.test.ts",
    "packages/providers/google/src/contract.test.ts",
    "packages/providers/openai-compatible/src/contract.test.ts",
    "packages/providers/openai-compatible/src/deadline.test.ts",
    "packages/telemetry/src/telemetry.e2e.test.ts",
]


def select_proofs(inventory: dict, language: str) -> dict[tuple[str, str], set[str]]:
    candidates: dict[tuple[str, str], set[str]] = defaultdict(set)
    required = set()
    for entry in inventory["exports"]:
        identifier = f"{entry['surface']}.{entry['typescript']}"
        required.add(identifier)
        for proof in entry[language]["behavioralEvidence"]:
            candidates[(proof["path"], proof["test"])].add(identifier)
    for family in inventory.get("optionContracts", []):
        for variant in family["variants"]:
            if "deferred" in variant[language]:
                if "behavioralEvidence" in variant[language]:
                    raise ValueError(
                        "deferred and native evidence are mutually exclusive"
                    )
                continue
            identifier = f"options.{family['id']}/{variant['id']}"
            required.add(identifier)
            for proof in variant[language]["behavioralEvidence"]:
                candidates[(proof["path"], proof["test"])].add(identifier)
    selected = {}
    while required:
        proof = max(
            sorted(candidates), key=lambda item: len(candidates[item] & required)
        )
        covered = candidates[proof] & required
        if not covered:
            raise ValueError(
                f"{language}: no executable evidence for {sorted(required)}"
            )
        selected[proof] = candidates[proof]
        required -= covered
    # Symbol proofs may overlap; listed option proofs exercise distinct fields.
    for family in inventory.get("optionContracts", []):
        for variant in family["variants"]:
            if "deferred" in variant[language]:
                continue
            identifier = f"options.{family['id']}/{variant['id']}"
            for proof in variant[language]["behavioralEvidence"]:
                selected.setdefault((proof["path"], proof["test"]), set()).add(
                    identifier
                )
    return selected


def command(arguments: list[str], cwd: Path, environment: dict[str, str]) -> str:
    process = subprocess.run(
        arguments, cwd=cwd, env=environment, text=True, capture_output=True, check=False
    )
    if process.returncode:
        raise RuntimeError(
            f"{arguments[:5]} exited {process.returncode}:\n"
            + (process.stdout + process.stderr)[-16000:]
        )
    return process.stdout


def passed_xml(path: Path) -> list[str]:
    suites = ET.parse(path).getroot()
    tests = list(suites.iter("testcase"))
    if not tests:
        raise ValueError("test runner reported no executed tests")
    for test in tests:
        if any(
            test.find(status) is not None for status in ("failure", "error", "skipped")
        ):
            raise ValueError(f"non-passing public proof: {test.attrib}")
    return [f"{test.get('classname', '')}::{test.get('name', '')}" for test in tests]


def python_proofs(selected: dict, temporary: Path, environment: dict[str, str]) -> dict:
    xml = temporary / "python.xml"
    nodes = [f"{Path(path).relative_to('python')}::{name}" for path, name in selected]
    # The inventory explicitly selects these proofs, including any marked manual.
    command(
        ["uv", "run", "pytest", "-q", "-m", "", *nodes, f"--junitxml={xml}"],
        ROOT / "python",
        environment,
    )
    executed = passed_xml(xml)
    covered = []
    for path, name in selected:
        qualified = (
            Path(path)
            .relative_to("python")
            .with_suffix("")
            .as_posix()
            .replace("/", ".")
        )
        expected = f"{qualified}::{name}"
        matches = [
            test
            for test in executed
            if test == expected or test.startswith(expected + "[")
        ]
        if not matches:
            raise ValueError(f"pytest did not execute {expected}")
        covered.append(
            {
                "path": path,
                "test": name,
                "executed": matches,
                "exports": sorted(selected[(path, name)]),
            }
        )
    return {"executed": executed, "proofs": covered}


def aggregate_integration_proofs(
    paths: list[str], cache: Path
) -> tuple[Path, dict[str, str]]:
    """Include existing public integration modules; never copy or rewrite test bodies."""
    workspace = tomllib.loads((ROOT / "rust/Cargo.toml").read_text())
    sdk = tomllib.loads((ROOT / "rust/crates/tokedex/Cargo.toml").read_text())
    dependencies = {}
    for name, specification in {
        **sdk["dependencies"],
        **sdk["dev-dependencies"],
        "tokedex": {"workspace": True},
    }.items():
        specification = dict(specification)
        assert specification.pop("workspace", False), (
            f"review non-workspace proof dependency {name}"
        )
        inherited = workspace["workspace"]["dependencies"][name]
        inherited = (
            {"version": inherited} if isinstance(inherited, str) else dict(inherited)
        )
        if "path" in inherited:
            inherited["path"] = str((ROOT / "rust" / inherited["path"]).resolve())
        if "features" in specification:
            specification["features"] = sorted(
                set(inherited.get("features", [])) | set(specification["features"])
            )
        dependencies[name] = {**inherited, **specification}
    lines = [
        "[package]",
        'name = "tokedex-public-proof"',
        'version = "0.0.0"',
        'edition = "2024"',
        'rust-version = "1.88"',
        "[workspace]",
        'resolver = "2"',
        "[features]",
        'default = ["provider-http"]',
        "provider-http = []",
        "[lib]",
        'path = "proofs.rs"',
        "[dependencies]",
    ]
    for name, specification in sorted(dependencies.items()):
        fields = ", ".join(
            f"{key} = {json.dumps(value)}" for key, value in specification.items()
        )
        lines.append(f"{name} = {{ {fields} }}")
    modules = {path: f"proof_{index}" for index, path in enumerate(sorted(paths))}
    source = (
        "\n".join(
            f"#[path = {json.dumps(str(ROOT / path))}]\nmod {module};"
            for path, module in modules.items()
        )
        + "\n"
    )
    manifest_bytes = ("\n".join(lines) + "\n").encode()
    lock_bytes = (ROOT / "rust/Cargo.lock").read_bytes()
    # A random manifest path changes Cargo's package identity on every run.
    # Reuse only build artifacts; every selected test still executes below.
    key = hashlib.sha256(
        manifest_bytes + b"\0" + source.encode() + b"\0" + lock_bytes
    ).hexdigest()
    # Cargo shares target artifacts by target identity across these local manifests.
    manifest_bytes = manifest_bytes.replace(
        b"[lib]\n", f'[lib]\nname = "tokedex_public_proof_{key}"\n'.encode()
    )
    manifest = cache / key / "Cargo.toml"
    manifest.parent.mkdir(parents=True, exist_ok=True)
    for path, content in [
        (manifest, manifest_bytes),
        (manifest.parent / "proofs.rs", source.encode()),
    ]:
        if not path.exists() or path.read_bytes() != content:
            with tempfile.NamedTemporaryFile(
                dir=manifest.parent, delete=False
            ) as pending:
                pending.write(content)
                pending_path = Path(pending.name)
            pending_path.replace(path)
    lock = manifest.parent / "Cargo.lock"
    if not lock.exists():
        with tempfile.NamedTemporaryFile(dir=manifest.parent, delete=False) as pending:
            pending.write(lock_bytes)
            pending_path = Path(pending.name)
        try:
            # Do not replace a concurrent Cargo process's resolved lockfile.
            os.link(pending_path, lock)
        except FileExistsError:
            pass
        finally:
            pending_path.unlink()
    assert_original_dependency_lock(manifest)
    return manifest, modules


def assert_original_dependency_lock(manifest: Path) -> None:
    original = tomllib.loads((ROOT / "rust/Cargo.lock").read_text())["package"]
    resolved = tomllib.loads((manifest.parent / "Cargo.lock").read_text())["package"]
    pinned = {
        (package["name"], package["version"], package.get("source")): package
        for package in original
    }

    def dependencies(package: dict, graph: list[dict]) -> set[tuple]:
        resolved = set()
        for dependency in package.get("dependencies", []):
            parts = dependency.split()
            matches = [
                item
                for item in graph
                if item["name"] == parts[0]
                and (len(parts) == 1 or item["version"] == parts[1])
            ]
            if len(matches) != 1:
                raise ValueError(f"ambiguous public proof dependency: {dependency}")
            target = matches[0]
            resolved.add((target["name"], target["version"], target.get("source")))
        return resolved

    for package in resolved:
        if package["name"] == "tokedex-public-proof":
            continue
        key = (package["name"], package["version"], package.get("source"))
        expected = pinned.get(key)
        if (
            expected is None
            or {k: v for k, v in expected.items() if k != "dependencies"}
            != {k: v for k, v in package.items() if k != "dependencies"}
            or not dependencies(package, resolved) <= dependencies(expected, original)
        ):
            raise ValueError(
                f"public proof dependency differs from workspace lock: {key}"
            )


def rust_proof_plan(selected: dict, environment: dict[str, str]) -> tuple:
    target_dir = Path(
        environment.get("CARGO_TARGET_DIR", str(ROOT / "rust/target"))
    ).resolve()
    targets = defaultdict(dict)
    for (path, name), exports in selected.items():
        source = ROOT / path
        crate = source.parent
        while not (crate / "Cargo.toml").is_file():
            if crate == ROOT:
                raise ValueError(f"not a Rust test: {path}")
            crate = crate.parent
        package = tomllib.loads((crate / "Cargo.toml").read_text())["package"]["name"]
        relative = source.relative_to(crate)
        target = ("test", source.stem) if relative.parts[0] == "tests" else ("lib", "")
        targets[(package, *target)][(path, name)] = exports
    integrations = {
        proof: exports
        for (_, kind, _), proofs in targets.items()
        if kind == "test"
        for proof, exports in proofs.items()
    }
    targets = {key: proofs for key, proofs in targets.items() if key[1] != "test"}
    modules = {}
    manifest = None
    if integrations:
        manifest, modules = aggregate_integration_proofs(
            sorted({path for path, _ in integrations}), target_dir / "sdk-public-proof"
        )
        targets[("tokedex-public-proof", "aggregate", "")] = integrations
    return target_dir, targets, manifest, modules


def file_sha256(path: Path) -> str:
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def rust_proof_cache_identity(
    selected: dict, environment: dict[str, str], plan: tuple | None = None
) -> dict:
    """Bind build products to content, not a claimed revision or Cargo timestamps."""
    target_dir, _, manifest, _ = plan or rust_proof_plan(selected, environment)
    files = {}
    artifacts = {
        target_dir.resolve(),
        (ROOT / "rust/target").resolve(),
        (ROOT / "rust/scripts/__pycache__").resolve(),
    }
    for directory in (
        ROOT / "rust",
        ROOT / "conformance",
        ROOT / "typescript/catalogue/sdk-runtime",
    ):
        for current, directories, names in os.walk(directory):
            directories[:] = sorted(
                name
                for name in directories
                if (Path(current) / name).resolve() not in artifacts
            )
            for name in sorted(names):
                path = Path(current) / name
                files[str(path.relative_to(ROOT))] = file_sha256(path)
    runner = ROOT / "scripts/sdk-runtime/export-evidence.py"
    if runner.is_file():
        files[str(runner.relative_to(ROOT))] = file_sha256(runner)
    configs = {}
    build_cwd = ROOT / "rust"
    cargo_home = Path(environment.get("CARGO_HOME", str(Path.home() / ".cargo")))
    if not cargo_home.is_absolute():
        cargo_home = build_cwd / cargo_home
    for directory in dict.fromkeys(
        [*(parent / ".cargo" for parent in (build_cwd, *build_cwd.parents)), cargo_home]
    ):
        for name in ("config", "config.toml"):
            path = directory / name
            configs[str(path)] = file_sha256(path) if path.is_file() else None
    build_names = {
        "RUSTFLAGS",
        "CARGO_ENCODED_RUSTFLAGS",
        "RUSTDOCFLAGS",
        "RUSTUP_TOOLCHAIN",
        "RUSTC",
        "RUSTC_WRAPPER",
        "RUSTC_WORKSPACE_WRAPPER",
        "CARGO_BUILD_TARGET",
        "CARGO_INCREMENTAL",
        "CC",
        "CXX",
        "AR",
        "LD",
        "CFLAGS",
        "CPPFLAGS",
        "CXXFLAGS",
        "LDFLAGS",
        "SOURCE_DATE_EPOCH",
        "RUNNER_OS",
        "RUNNER_ARCH",
        "ImageOS",
        "ImageVersion",
        "ImageArchitecture",
    }
    build_names.update(
        name
        for name in environment
        if name.startswith(("CARGO_PROFILE_", "CARGO_TARGET_", "CARGO_BUILD_RUSTC"))
    )
    # Hash values rather than echoing user-configured flags or configuration.
    flags = {
        name: hashlib.sha256(environment[name].encode()).hexdigest()
        for name in sorted(build_names)
        if name in environment
    }
    cargo = shutil.which("cargo") or str(Path.home() / ".cargo/bin/cargo")
    rustc = (
        environment.get("RUSTC")
        or shutil.which("rustc")
        or str(Path.home() / ".cargo/bin/rustc")
    )
    inputs = {
        "version": "sdk-rust-proof-build.v1",
        "checkout": str(ROOT.resolve()),
        "targetDirectory": str(target_dir),
        "files": files,
        "cargoConfiguration": configs,
        "buildEnvironment": flags,
        "toolchain": {
            "rustc": command([rustc, "-vV"], ROOT / "rust", environment),
            "cargo": command([cargo, "-V"], ROOT / "rust", environment),
        },
        "platform": {
            "system": platform.system(),
            "machine": platform.machine(),
            "release": platform.release(),
            "libc": list(platform.libc_ver()),
        },
        "profile": {"allFeatures": True, "target": "test", "selection": "--lib"},
        "selection": [
            [path, test, sorted(exports)]
            for (path, test), exports in sorted(selected.items())
        ],
        "aggregate": None
        if manifest is None
        else {
            "path": str(manifest),
            "manifest": manifest.read_text(),
            "modules": (manifest.parent / "proofs.rs").read_text(),
        },
    }
    encoded = json.dumps(inputs, sort_keys=True, separators=(",", ":")).encode()
    return {"key": hashlib.sha256(encoded).hexdigest(), "inputs": inputs}


def resolve_rust_proofs(
    binary: str, proofs: dict, kind: str, modules: dict, environment: dict[str, str]
) -> tuple:
    available = [
        line.removesuffix(": test")
        for line in command([binary, "--list"], ROOT, environment).splitlines()
        if line.endswith(": test")
    ]
    resolved = {}
    for path, test in proofs:
        matches = [
            item
            for item in available
            if (kind != "aggregate" or item.startswith(modules[path] + "::"))
            and (item == test or item.endswith("::" + test))
        ]
        if len(matches) != 1:
            raise ValueError(f"{path}: expected one public proof {test}, got {matches}")
        resolved[(path, test)] = matches[0]
    return available, resolved


def rust_proofs(selected: dict, temporary: Path, environment: dict[str, str]) -> dict:
    plan = rust_proof_plan(selected, environment)
    target_dir, targets, manifest, modules = plan
    cache = None
    identity = None
    identity_seconds = 0.0
    cached = {"targets": {}}
    if environment.get("TOKEDEX_SDK_RUST_PROOF_CACHE"):
        identity_started = time.monotonic()
        identity = rust_proof_cache_identity(selected, environment, plan)
        identity_seconds = time.monotonic() - identity_started
        cache = Path(environment["TOKEDEX_SDK_RUST_PROOF_CACHE"]).resolve()
        if cache.is_relative_to(ROOT / "rust") or cache.is_relative_to(target_dir):
            raise ValueError(
                "public proof build cache must be outside Rust source and build trees"
            )
        cache = cache / identity["key"]
        cache.mkdir(parents=True, exist_ok=True)
        try:
            value = json.loads((cache / "manifest.json").read_text())
            if (
                isinstance(value, dict)
                and isinstance(value.get("targets"), dict)
                and value.get("key") == identity["key"]
                and value.get("inputs") == identity["inputs"]
            ):
                cached = value
        except (OSError, ValueError):
            pass
    cargo = shutil.which("cargo") or str(Path.home() / ".cargo/bin/cargo")
    executed = []
    covered = []
    timings = []
    for (package, kind, name), proofs in sorted(targets.items()):
        label = f"{package}/{kind}/{name or 'lib'}"
        binary = None
        cache_hit = False
        cache_started = time.monotonic()
        if cache is not None:
            entry = cached.get("targets", {}).get(label, {})
            filename = entry.get("file", "") if isinstance(entry, dict) else ""
            if isinstance(filename, str) and re.fullmatch(
                r"[a-f0-9]{64}\.test", filename
            ):
                path = cache / filename
                try:
                    if (
                        path.is_file()
                        and not path.is_symlink()
                        and file_sha256(path) == entry.get("sha256")
                    ):
                        available, resolved = resolve_rust_proofs(
                            str(path), proofs, kind, modules, environment
                        )
                        binary = str(path)
                        cache_hit = True
                except (OSError, RuntimeError, ValueError):
                    pass
        cache_seconds = time.monotonic() - cache_started
        print(
            f"rust public proofs {label}: {'cache hit' if cache_hit else 'build'} ({len(proofs)} selected)",
            flush=True,
        )
        selection = ["--lib"]
        if kind == "aggregate":
            assert manifest is not None
            selection += [
                "--manifest-path",
                str(manifest),
                "--target-dir",
                str(target_dir),
                "--offline",
            ]
        started = time.monotonic()
        output = (
            ""
            if cache_hit
            else command(
                [
                    cargo,
                    "test",
                    "-p",
                    package,
                    "--all-features",
                    *selection,
                    "--no-run",
                    "--message-format=json",
                ],
                ROOT / "rust",
                environment,
            )
        )
        build_seconds = 0.0 if cache_hit else time.monotonic() - started
        print(f"rust public proofs {label}: built in {build_seconds:.2f}s", flush=True)
        if kind == "aggregate":
            assert manifest is not None
            assert_original_dependency_lock(manifest)
        list_seconds = cache_seconds if cache_hit else 0.0
        if not cache_hit:
            binaries = []
            for line in output.splitlines():
                artifact = json.loads(line)
                if (
                    artifact.get("reason") == "compiler-artifact"
                    and artifact.get("executable")
                    and artifact.get("profile", {}).get("test")
                ):
                    binaries.append(artifact["executable"])
            if len(binaries) != 1:
                raise ValueError(
                    f"{label}: expected one test executable, got {binaries}"
                )
            binary = binaries[0]
            started = time.monotonic()
            available, resolved = resolve_rust_proofs(
                binary, proofs, kind, modules, environment
            )
            list_seconds = time.monotonic() - started
            if cache is not None:
                filename = hashlib.sha256(label.encode()).hexdigest() + ".test"
                with tempfile.NamedTemporaryFile(dir=cache, delete=False) as pending:
                    pending_path = Path(pending.name)
                shutil.copyfile(binary, pending_path)
                pending_path.chmod(0o700)
                pending_path.replace(cache / filename)
                cached["targets"][label] = {
                    "file": filename,
                    "sha256": file_sha256(cache / filename),
                }
                cached.update(identity)
                with tempfile.NamedTemporaryFile(
                    mode="w", dir=cache, delete=False
                ) as pending:
                    json.dump(cached, pending, sort_keys=True)
                    pending_path = Path(pending.name)
                pending_path.replace(cache / "manifest.json")
        assert binary is not None
        print(
            f"rust public proofs {label}: resolved {len(resolved)}/{len(available)} "
            f"tests in {list_seconds:.2f}s",
            flush=True,
        )
        started = time.monotonic()
        output = command(
            [binary, "--exact", "--test-threads=1", *resolved.values()],
            ROOT,
            environment,
        )
        test_seconds = time.monotonic() - started
        passed = re.findall(r"^test (.+) \.\.\. ok$", output, re.MULTILINE)
        if sorted(passed) != sorted(resolved.values()):
            raise ValueError(
                f"{package}: ignored, missing or extra public proof: {output[-8000:]}"
            )
        executed.extend(f"{package}/{kind}/{name}::{test}" for test in passed)
        timings.append(
            {
                "package": package,
                "kind": kind,
                "name": name,
                "selectedTests": len(resolved),
                "availableTests": len(available),
                "buildSeconds": build_seconds,
                "listSeconds": list_seconds,
                "testSeconds": test_seconds,
                "buildCacheHit": cache_hit,
                "cacheSeconds": cache_seconds,
                "executableSha256": file_sha256(Path(binary)),
            }
        )
        print(
            f"rust public proofs {label}: passed {len(passed)} tests "
            f"in {test_seconds:.2f}s",
            flush=True,
        )
        for (path, test), actual in resolved.items():
            covered.append(
                {
                    "path": path,
                    "test": test,
                    "executed": [f"{package}/{kind}/{name}::{actual}"],
                    "exports": sorted(proofs[(path, test)]),
                }
            )
    return {
        "executed": executed,
        "proofs": covered,
        "targets": timings,
        "buildCache": {
            "enabled": cache is not None,
            "key": None if identity is None else identity["key"],
            "identitySeconds": identity_seconds,
        },
    }


def names_test(executed: str, title: str) -> bool:
    """True when an executed test is the one titled: Vitest names a case by its
    describe path and title joined with ' > ', or by its title alone."""
    name = executed.rsplit("::", 1)[-1]
    return name == title or name.endswith(f" > {title}")


def typescript_proofs(temporary: Path, environment: dict[str, str]) -> dict:
    # Use JUnit as the actual result protocol, independent of a console reporter.
    environment = {**environment}
    environment.pop("NODE_OPTIONS", None)
    typescript = ROOT / "typescript"
    xml = temporary / "typescript-vitest.xml"
    command(
        [
            "pnpm",
            "exec",
            "vitest",
            "run",
            "--reporter=junit",
            f"--outputFile={xml}",
            *TS_FILES,
        ],
        typescript,
        environment,
    )
    executed = passed_xml(xml)
    inventory = json.loads(
        (ROOT / "conformance/sdk-runtime/export-contract.v1.json").read_text()
    )
    option_proofs = []
    for family in inventory.get("optionContracts", []):
        for variant in family["variants"]:
            for proof in variant.get("typescript", {}).get("behavioralEvidence", []):
                path = str(Path(proof["path"]).relative_to("typescript"))
                matches = [test for test in executed if names_test(test, proof["test"])]
                if path not in TS_FILES or not matches:
                    raise ValueError(
                        f"TypeScript runner did not execute {proof['path']}::{proof['test']}"
                    )
                option_proofs.append(
                    {
                        **proof,
                        "executed": matches,
                        "variant": f"{family['id']}/{variant['id']}",
                    }
                )
    return {"executed": executed, "files": TS_FILES, "optionProofs": option_proofs}


def timed_proofs(function, *arguments) -> dict:
    started = time.monotonic()
    try:
        result = {"passed": True, **function(*arguments)}
    except Exception as error:
        result = {"passed": False, "error": str(error)}
    result["seconds"] = time.monotonic() - started
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--rust-cache-key", action="store_true")
    arguments = parser.parse_args()
    inventory = json.loads(
        (ROOT / "conformance/sdk-runtime/export-contract.v1.json").read_text()
    )
    environment = dict(os.environ)
    if arguments.rust_cache_key:
        print(
            rust_proof_cache_identity(select_proofs(inventory, "rust"), environment)[
                "key"
            ]
        )
        return 0
    if arguments.output is None:
        parser.error("--output is required when executing public proofs")
    arguments.output.unlink(missing_ok=True)
    started = time.monotonic()
    result = {
        "schemaVersion": "sdk-export-evidence.v1",
        "passed": False,
        "languages": {},
    }
    with tempfile.TemporaryDirectory(prefix="sdk-export-evidence-") as directory:
        temporary = Path(directory)
        # Start the longest build first; the CLI reserves two other CPU lanes
        # for independent tooling proofs. Every selected test still executes.
        with ThreadPoolExecutor(max_workers=2) as pool:
            tasks = {
                "rust": pool.submit(
                    timed_proofs,
                    rust_proofs,
                    select_proofs(inventory, "rust"),
                    temporary,
                    environment,
                ),
                "python": pool.submit(
                    timed_proofs,
                    python_proofs,
                    select_proofs(inventory, "python"),
                    temporary,
                    environment,
                ),
                "typescript": pool.submit(
                    timed_proofs, typescript_proofs, temporary, environment
                ),
            }
            for language, task in tasks.items():
                result["languages"][language] = task.result()
                print(
                    f"{language} public export evidence: "
                    f"{result['languages'][language]['passed']} "
                    f"in {result['languages'][language]['seconds']:.2f}s",
                    flush=True,
                )
                if not result["languages"][language]["passed"]:
                    print(
                        result["languages"][language]["error"],
                        file=sys.stderr,
                        flush=True,
                    )
    result["passed"] = all(item["passed"] for item in result["languages"].values())
    result["seconds"] = time.monotonic() - started
    arguments.output.write_text(json.dumps(result, indent=2) + "\n")
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
