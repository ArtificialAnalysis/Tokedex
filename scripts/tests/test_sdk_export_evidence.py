from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).parents[1] / "sdk-runtime/export-evidence.py"
SPEC = importlib.util.spec_from_file_location("sdk_export_evidence", SOURCE)
assert SPEC is not None and SPEC.loader is not None
EVIDENCE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(EVIDENCE)


def tiny_rust_workspace(root: Path) -> tuple[dict[str, str], tuple[str, str]]:
    crate = root / "rust/crates/tokedex"
    (crate / "src").mkdir(parents=True)
    (crate / "tests").mkdir()
    (root / "rust/Cargo.toml").write_text(
        '[workspace]\nmembers = ["crates/tokedex"]\nresolver = "2"\n'
        "[workspace.dependencies]\ntokedex = "
        '{ path = "crates/tokedex", version = "0.1.0" }\n'
    )
    (crate / "Cargo.toml").write_text(
        '[package]\nname = "tokedex"\nversion = "0.1.0"\n'
        'edition = "2024"\n[dependencies]\n[dev-dependencies]\n'
    )
    schema = root / "typescript/catalogue/sdk-runtime/canonical-ir.v1.json"
    schema.parent.mkdir(parents=True)
    schema.write_text('{"revision":1}')
    for name in ("runtime.v1.json", "provider-facts.v1.json"):
        (schema.parent / name).write_text("{}")
    (crate / "build.rs").write_text(
        """use std::{env, fs, path::PathBuf};
fn main() {
    let source = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap())
        .join("../../../typescript/catalogue/sdk-runtime");
    println!("cargo:rerun-if-changed={}", source.display());
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    for name in ["runtime.v1.json", "provider-facts.v1.json", "canonical-ir.v1.json"] {
        fs::copy(source.join(name), output.join(name)).unwrap();
    }
}
"""
    )
    inventory = root / "conformance/sdk-runtime/export-contract.v1.json"
    inventory.parent.mkdir(parents=True)
    inventory.write_text('{"exports":[],"optionContracts":[]}')
    runner = root / "scripts/sdk-runtime/export-evidence.py"
    runner.parent.mkdir(parents=True)
    runner.write_bytes(SOURCE.read_bytes())
    (crate / "src/lib.rs").write_text(
        "pub const SCHEMA: &str = include_str!("
        'concat!(env!("OUT_DIR"), "/canonical-ir.v1.json"));\n'
        'pub const NESTED_SOURCE: &str = include_str!("target/nested.rs");\n'
        '#[test] fn schema_uses_own_build_output() { assert!(SCHEMA.contains("revision")); }\n'
    )
    (crate / "src/target").mkdir()
    (crate / "src/target/nested.rs").write_text("pub const VALUE: u8 = 1;\n")
    (root / "rust/Cargo.lock").write_text(
        'version = 4\n[[package]]\nname = "tokedex"\nversion = "0.1.0"\n'
    )
    state = root / "test-state"
    state.mkdir()
    for name in ("alpha", "beta"):
        (crate / f"tests/{name}.rs").write_text(
            f"#[test] fn {name}() {{\n"
            ' let state = std::env::var("AA_ROUTER_TEST_PROOF_STATE").unwrap();\n'
            " let state = std::path::Path::new(&state);\n"
            " use std::io::Write;\n"
            " let mut file = std::fs::OpenOptions::new().create(true).append(true)\n"
            '  .open(state.join("executions")).unwrap();\n'
            f' writeln!(file, "{name}:{{}}", tokedex::SCHEMA).unwrap();\n'
            ' assert!(!state.join("fail").exists(), "runtime proof failure");\n'
            "}\n"
        )
    return (
        {
            **os.environ,
            "CARGO_TARGET_DIR": str(root / "target"),
            "TOKEDEX_SDK_RUST_PROOF_CACHE": str(root / "proof-cache"),
            "AA_ROUTER_TEST_PROOF_STATE": str(state),
        },
        ("rust/crates/tokedex/tests/alpha.rs", "alpha"),
    )


class PublicExportEvidenceTests(unittest.TestCase):
    def test_library_and_aggregate_proofs_use_the_owning_crates_build_output(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            environment, integration = tiny_rust_workspace(root)
            library = ("rust/crates/tokedex/src/lib.rs", "schema_uses_own_build_output")
            selected = {integration: {"sdk.alpha"}, library: {"sdk.schema"}}
            with patch.object(EVIDENCE, "ROOT", root):
                result = EVIDENCE.rust_proofs(selected, root, environment)
            self.assertEqual(len(result["executed"]), 2)
            self.assertEqual({target["kind"] for target in result["targets"]}, {"lib", "aggregate"})

    def test_cached_rust_proof_executes_without_rebuilding_or_reusing_pass_results(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            environment, proof = tiny_rust_workspace(root)
            selected = {proof: {"sdk.alpha"}}
            original_command = EVIDENCE.command

            def refuse_rebuild(arguments, cwd, env):
                if "--no-run" in arguments:
                    raise AssertionError("unexpected repeated Cargo build")
                return original_command(arguments, cwd, env)

            with patch.object(EVIDENCE, "ROOT", root):
                first = EVIDENCE.rust_proofs(selected, root, environment)
                self.assertEqual(len(first["executed"]), 1)
                self.assertFalse(first["targets"][0]["buildCacheHit"])
                with patch.object(EVIDENCE, "command", side_effect=refuse_rebuild):
                    second = EVIDENCE.rust_proofs(selected, root, environment)
                    self.assertEqual(second["executed"], first["executed"])
                    self.assertTrue(second["targets"][0]["buildCacheHit"])
                    state = root / "test-state"
                    self.assertEqual(
                        (state / "executions").read_text().splitlines(),
                        ['alpha:{"revision":1}', 'alpha:{"revision":1}'],
                    )
                    (state / "fail").touch()
                    with self.assertRaisesRegex(RuntimeError, "runtime proof failure"):
                        EVIDENCE.rust_proofs(selected, root, environment)
                    self.assertEqual(
                        len((state / "executions").read_text().splitlines()), 3
                    )

    def test_rust_build_cache_invalidates_all_behavior_inputs(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "checkout"
            environment, proof = tiny_rust_workspace(root)
            parent_config = root.parent / ".cargo/config.toml"
            parent_config.parent.mkdir()
            parent_config.write_text("[net]\noffline = true\n")
            selected = {proof: {"sdk.alpha"}}
            original_command = EVIDENCE.command
            builds = []

            def track_build(arguments, cwd, env):
                if "--no-run" in arguments:
                    builds.append(arguments)
                return original_command(arguments, cwd, env)

            with (
                patch.object(EVIDENCE, "ROOT", root),
                patch.object(EVIDENCE, "command", side_effect=track_build),
            ):
                first = EVIDENCE.rust_proofs(selected, root, environment)
                previous_key = first["buildCache"]["key"]
                source = root / "rust/crates/tokedex/src/lib.rs"
                nested_source = source.parent / "target/nested.rs"
                schema = (
                    root
                    / "typescript/catalogue/sdk-runtime/canonical-ir.v1.json"
                )
                inventory = root / "conformance/sdk-runtime/export-contract.v1.json"
                changes = [
                    (
                        "source",
                        lambda: source.write_text(source.read_text() + "// changed\n"),
                    ),
                    (
                        "source-directory-named-target",
                        lambda: nested_source.write_text("pub const VALUE: u8 = 2;\n"),
                    ),
                    ("schema", lambda: schema.write_text('{"revision":2}')),
                    (
                        "inventory",
                        lambda: inventory.write_text('{"exports":[],"revision":2}'),
                    ),
                    (
                        "ancestor-cargo-configuration",
                        lambda: parent_config.write_text("[net]\noffline = false\n"),
                    ),
                    (
                        "profile",
                        lambda: environment.update(CARGO_PROFILE_TEST_DEBUG="1"),
                    ),
                    (
                        "selection",
                        lambda: selected.update(
                            {
                                ("rust/crates/tokedex/tests/beta.rs", "beta"): {
                                    "sdk.beta"
                                }
                            }
                        ),
                    ),
                ]
                for name, change in changes:
                    with self.subTest(input=name):
                        change()
                        before = len(builds)
                        result = EVIDENCE.rust_proofs(selected, root, environment)
                        self.assertEqual(len(builds), before + 1)
                        self.assertNotEqual(result["buildCache"]["key"], previous_key)
                        self.assertFalse(result["targets"][0]["buildCacheHit"])
                        self.assertEqual(len(result["executed"]), len(selected))
                        previous_key = result["buildCache"]["key"]
                self.assertIn(
                    'alpha:{"revision":2}',
                    (root / "test-state/executions").read_text().splitlines(),
                )

    def test_changed_rust_test_cannot_reuse_a_cached_passing_executable(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            environment, proof = tiny_rust_workspace(root)
            selected = {proof: {"sdk.alpha"}}
            with patch.object(EVIDENCE, "ROOT", root):
                EVIDENCE.rust_proofs(selected, root, environment)
                source = root / proof[0]
                source.write_text(
                    source.read_text().replace(
                        'assert!(!state.join("fail").exists(), "runtime proof failure");',
                        'panic!("mutated proof body");',
                    )
                )
                with self.assertRaisesRegex(RuntimeError, "mutated proof body"):
                    EVIDENCE.rust_proofs(selected, root, environment)
                self.assertEqual(
                    len((root / "test-state/executions").read_text().splitlines()), 2
                )

    def test_invalid_cached_rust_artifacts_and_test_lists_rebuild_once(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            environment, proof = tiny_rust_workspace(root)
            selected = {proof: {"sdk.alpha"}}
            original_command = EVIDENCE.command
            builds = []
            loader_failure = False

            def run(arguments, cwd, env):
                nonlocal loader_failure
                if "--no-run" in arguments:
                    builds.append(arguments)
                if loader_failure and "--list" in arguments:
                    loader_failure = False
                    raise RuntimeError("fixture dynamic library could not be loaded")
                return original_command(arguments, cwd, env)

            with (
                patch.object(EVIDENCE, "ROOT", root),
                patch.object(EVIDENCE, "command", side_effect=run),
            ):
                first = EVIDENCE.rust_proofs(selected, root, environment)
                cache = Path(environment["TOKEDEX_SDK_RUST_PROOF_CACHE"])
                manifest = cache / first["buildCache"]["key"] / "manifest.json"
                for broken in (
                    "missing-manifest",
                    "invalid-manifest",
                    "invalid-entry",
                    "binary",
                    "non-executable",
                    "valid-sha-stale-list",
                    "loader-failure",
                ):
                    with self.subTest(artifact=broken):
                        if broken == "missing-manifest":
                            manifest.unlink()
                        elif broken == "invalid-manifest":
                            manifest.write_text("{invalid")
                        elif broken == "invalid-entry":
                            contents = json.loads(manifest.read_text())
                            for target in contents["targets"].values():
                                target["file"] = 123
                            manifest.write_text(json.dumps(contents))
                        elif broken in ("binary", "non-executable"):
                            binaries = [
                                path
                                for path in manifest.parent.rglob("*")
                                if path.is_file() and os.access(path, os.X_OK)
                            ]
                            self.assertEqual(len(binaries), 1)
                            if broken == "binary":
                                binaries[0].write_bytes(b"invalid executable")
                            else:
                                binaries[0].chmod(0o600)
                        elif broken == "valid-sha-stale-list":
                            beta = (
                                "rust/crates/tokedex/tests/beta.rs",
                                "beta",
                            )
                            other = EVIDENCE.rust_proofs(
                                {beta: {"sdk.beta"}}, root, environment
                            )
                            other_manifest = (
                                cache / other["buildCache"]["key"] / "manifest.json"
                            )
                            stale_target = next(
                                iter(
                                    json.loads(other_manifest.read_text())[
                                        "targets"
                                    ].values()
                                )
                            )
                            stale_binary = (
                                other_manifest.parent / stale_target["file"]
                            ).read_bytes()
                            contents = json.loads(manifest.read_text())
                            for target in contents["targets"].values():
                                (manifest.parent / target["file"]).write_bytes(
                                    stale_binary
                                )
                                target["sha256"] = hashlib.sha256(
                                    stale_binary
                                ).hexdigest()
                            manifest.write_text(json.dumps(contents))
                        else:
                            loader_failure = True
                        before = len(builds)
                        result = EVIDENCE.rust_proofs(selected, root, environment)
                        self.assertEqual(len(builds), before + 1)
                        self.assertEqual(result["executed"], first["executed"])
                        self.assertFalse(result["targets"][0]["buildCacheHit"])
                executed = (root / "test-state/executions").read_text().splitlines()
                self.assertEqual(sum(line.startswith("alpha:") for line in executed), 8)
                self.assertEqual(sum(line.startswith("beta:") for line in executed), 1)

    def test_rust_cache_toolchain_uses_build_cwd_and_excludes_only_artifact_roots(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            environment, proof = tiny_rust_workspace(root)
            selected = {proof: {"sdk.alpha"}}
            environment["CARGO_TARGET_DIR"] = str(root / "rust/custom-build-output")
            (root / "rust/rust-toolchain.toml").write_text(
                '[toolchain]\nchannel="1.88.0"\n'
            )
            version_queries = []

            def versions(arguments, cwd, env):
                version_queries.append(cwd)
                return (
                    "fixture compiler1.88"
                    if cwd == root / "rust"
                    else "fixture compiler1.99"
                )

            with (
                patch.object(EVIDENCE, "ROOT", root),
                patch.object(EVIDENCE, "command", side_effect=versions),
            ):
                original = EVIDENCE.rust_proof_cache_identity(selected, environment)
                for artifacts in (
                    root / "rust/custom-build-output",
                    root / "rust/target",
                ):
                    artifacts.mkdir(parents=True, exist_ok=True)
                    (artifacts / "new-artifact").write_text("build output")
                unchanged = EVIDENCE.rust_proof_cache_identity(selected, environment)
                self.assertEqual(unchanged["key"], original["key"])
                self.assertTrue(version_queries)
                self.assertTrue(all(cwd == root / "rust" for cwd in version_queries))
                self.assertEqual(
                    original["inputs"]["toolchain"]["rustc"], "fixture compiler1.88"
                )

    def test_changed_aggregate_executes_its_own_tests_in_a_shared_cargo_target(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            environment, alpha = tiny_rust_workspace(root)
            beta = ("rust/crates/tokedex/tests/beta.rs", "beta")
            with patch.object(EVIDENCE, "ROOT", root):
                first = EVIDENCE.rust_proofs({beta: {"sdk.beta"}}, root, environment)
                self.assertEqual(len(first["executed"]), 1)
                second = EVIDENCE.rust_proofs(
                    {alpha: {"sdk.alpha"}, beta: {"sdk.beta"}}, root, environment
                )
                self.assertEqual(len(second["executed"]), 2)
                self.assertEqual(
                    {proof["test"] for proof in second["proofs"]}, {"alpha", "beta"}
                )

    def test_every_listed_option_proof_is_an_independent_execution_obligation(
        self,
    ) -> None:
        inventory = {
            "exports": [],
            "optionContracts": [
                {
                    "id": "flat-fields",
                    "variants": [
                        {
                            "id": "extensions-and-nullable-display",
                            "python": {
                                "behavioralEvidence": [
                                    {
                                        "path": "tests/public.py",
                                        "test": "test_extensions",
                                    },
                                    {
                                        "path": "tests/public.py",
                                        "test": "test_display_null",
                                    },
                                ]
                            },
                        }
                    ],
                }
            ],
        }
        selected = EVIDENCE.select_proofs(inventory, "python")
        self.assertEqual(
            set(selected),
            {
                ("tests/public.py", "test_extensions"),
                ("tests/public.py", "test_display_null"),
            },
        )
        for covered in selected.values():
            self.assertIn(
                "options.flat-fields/extensions-and-nullable-display", covered
            )

    def test_option_deferral_changes_only_its_language_required_and_final_collection(
        self,
    ) -> None:
        native = {
            "behavioralEvidence": [{"path": "tests/public.py", "test": "native_proof"}]
        }
        inventory = {
            "exports": [
                {
                    "surface": "sdk",
                    "typescript": "Router",
                    "python": native,
                    "rust": native,
                }
            ],
            "optionContracts": [
                {
                    "id": "composition",
                    "variants": [
                        {"id": "existing", "python": native, "rust": native},
                        {
                            "id": "new",
                            "python": {
                                "deferred": {
                                    "reason": "explicit native profiles are deferred",
                                }
                            },
                            "rust": {
                                "behavioralEvidence": [
                                    {"path": "tests/public.rs", "test": "new_proof"}
                                ]
                            },
                        },
                    ],
                }
            ],
        }
        self.assertEqual(
            EVIDENCE.select_proofs(inventory, "python"),
            {
                ("tests/public.py", "native_proof"): {
                    "sdk.Router",
                    "options.composition/existing",
                },
            },
        )
        self.assertEqual(
            EVIDENCE.select_proofs(inventory, "rust"),
            {
                ("tests/public.py", "native_proof"): {
                    "sdk.Router",
                    "options.composition/existing",
                },
                ("tests/public.rs", "new_proof"): {"options.composition/new"},
            },
        )
        inventory["optionContracts"][0]["variants"][0]["python"] = {
            "behavioralEvidence": []
        }
        with self.assertRaisesRegex(
            ValueError, "no executable evidence.*options.composition/existing"
        ):
            EVIDENCE.select_proofs(inventory, "python")

    def test_typescript_option_evidence_requires_an_executed_named_test(self) -> None:
        proof = {
            "path": "typescript/packages/engine/src/catalogue/compiled-responses-input.test.ts",
            "test": "public native protocol proof",
        }
        inventory = {
            "optionContracts": [
                {
                    "id": "composition",
                    "variants": [
                        {"id": "native", "typescript": {"behavioralEvidence": [proof]}},
                    ],
                }
            ]
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            contract = root / "conformance/sdk-runtime/export-contract.v1.json"
            contract.parent.mkdir(parents=True)
            contract.write_text(json.dumps(inventory))
            with (
                patch.object(EVIDENCE, "ROOT", root),
                patch.object(EVIDENCE, "command", return_value=""),
                patch.object(
                    EVIDENCE,
                    "passed_xml",
                    return_value=["suite::public native protocol proof"],
                ) as executed,
            ):
                result = EVIDENCE.typescript_proofs(root, {})
                self.assertEqual(
                    result["optionProofs"],
                    [
                        {
                            **proof,
                            "executed": ["suite::public native protocol proof"],
                            "variant": "composition/native",
                        }
                    ],
                )
                executed.return_value = ["suite::unrelated test"]
                with self.assertRaisesRegex(
                    ValueError, "TypeScript runner did not execute"
                ):
                    EVIDENCE.typescript_proofs(root, {})

    def test_typescript_files_of_vitest_packages_run_under_vitest(self) -> None:
        proof = {"path": "typescript/packages/core/src/errors.test.ts", "test": "nested proof"}
        inventory = {
            "optionContracts": [
                {
                    "id": "composition",
                    "variants": [
                        {"id": "native", "typescript": {"behavioralEvidence": [proof]}},
                    ],
                }
            ]
        }
        files = [
            "packages/core/src/errors.test.ts",
            "packages/sdk/src/batch.test.ts",
            "integration/endpoint/unit/cells.test.ts",
        ]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            contract = root / "conformance/sdk-runtime/export-contract.v1.json"
            contract.parent.mkdir(parents=True)
            contract.write_text(json.dumps(inventory))
            vitest_name = "packages/core/src/errors.test.ts::Errors > nested proof"
            with (
                patch.object(EVIDENCE, "ROOT", root),
                patch.object(EVIDENCE, "TS_FILES", files),
                patch.object(EVIDENCE, "command", return_value="") as command,
                patch.object(
                    EVIDENCE,
                    "passed_xml",
                    return_value=["test::unrelated", vitest_name],
                ),
            ):
                result = EVIDENCE.typescript_proofs(root, {})
            # One Vitest run over every evidence file.
            (vitest,) = (call.args[0] for call in command.call_args_list)
            self.assertEqual(
                vitest,
                [
                    "pnpm",
                    "exec",
                    "vitest",
                    "run",
                    "--reporter=junit",
                    f"--outputFile={root / 'typescript-vitest.xml'}",
                    *files,
                ],
            )
            self.assertEqual(result["executed"], ["test::unrelated", vitest_name])
            self.assertEqual(result["optionProofs"][0]["executed"], [vitest_name])

    def test_shared_proof_selection_keeps_every_declared_export_in_the_denominator(
        self,
    ) -> None:
        inventory = {
            "exports": [
                {
                    "surface": "ir",
                    "typescript": symbol,
                    "python": {
                        "behavioralEvidence": [
                            {"path": "tests/public.py", "test": "test_shared"},
                            {"path": "tests/public.py", "test": f"test_{symbol}"},
                        ]
                    },
                }
                for symbol in ("request", "response", "event")
            ]
        }
        selected = EVIDENCE.select_proofs(inventory, "python")
        self.assertEqual(len(selected), 1)
        self.assertEqual(
            next(iter(selected.values())), {"ir.request", "ir.response", "ir.event"}
        )
        inventory["optionContracts"] = [
            {
                "id": "call",
                "variants": [
                    {
                        "id": "veto",
                        "python": {
                            "behavioralEvidence": [
                                {"path": "tests/public.py", "test": "test_shared"}
                            ]
                        },
                    }
                ],
            }
        ]
        selected = EVIDENCE.select_proofs(inventory, "python")
        self.assertIn("options.call/veto", next(iter(selected.values())))
        inventory["exports"][0]["python"]["behavioralEvidence"] = []
        with self.assertRaisesRegex(ValueError, "no executable evidence.*ir.request"):
            EVIDENCE.select_proofs(inventory, "python")

    def test_zero_skipped_or_failed_tests_cannot_mint_an_executed_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "report.xml"
            path.write_text('<testsuites><testsuite tests="0"/></testsuites>')
            with self.assertRaisesRegex(ValueError, "no executed tests"):
                EVIDENCE.passed_xml(path)
            for outcome in ("skipped", "failure", "error"):
                path.write_text(
                    f'<testsuites><testsuite><testcase name="proof"><{outcome}/>'
                    "</testcase></testsuite></testsuites>"
                )
                with self.assertRaisesRegex(ValueError, "non-passing public proof"):
                    EVIDENCE.passed_xml(path)
            path.write_text(
                '<testsuites><testsuite><testcase classname="public" name="proof"/>'
                "</testsuite></testsuites>"
            )
            self.assertEqual(EVIDENCE.passed_xml(path), ["public::proof"])

    def test_rust_zero_exit_with_an_ignored_proof_is_still_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            crate = root / "rust/crates/fixture"
            (crate / "src").mkdir(parents=True)
            (crate / "Cargo.toml").write_text(
                '[package]\nname="fixture"\nversion="0.1.0"\n'
            )
            source = crate / "src/lib.rs"
            source.write_text(
                "// The source contains the proof name, but libtest ignores it.\n"
            )
            selected = {("rust/crates/fixture/src/lib.rs", "proof"): {"sdk.public"}}
            artifact = json.dumps(
                {
                    "reason": "compiler-artifact",
                    "executable": "/fixture-tests",
                    "profile": {"test": True},
                }
            )
            with (
                patch.object(EVIDENCE, "ROOT", root),
                patch.object(
                    EVIDENCE,
                    "command",
                    side_effect=[
                        artifact,
                        "tests::proof: test\n",
                        "test tests::proof ... ignored\n",
                    ],
                ),
                self.assertRaisesRegex(
                    ValueError, "ignored, missing or extra public proof"
                ),
            ):
                EVIDENCE.rust_proofs(selected, root, {})

    def test_public_rust_aggregate_keeps_original_versions_and_checksums(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "rust").mkdir()
            manifest = root / "proof/Cargo.toml"
            manifest.parent.mkdir()
            original = (
                'version = 4\n[[package]]\nname = "public"\nversion = "1.0.0"\n'
                'dependencies = ["runtime", "dev-only"]\n'
                '[[package]]\nname = "runtime"\nversion = "2.0.0"\nchecksum = "original"\n'
                '[[package]]\nname = "dev-only"\nversion = "1.0.0"\n'
            )
            (root / "rust/Cargo.lock").write_text(original)
            reduced = original.replace('["runtime", "dev-only"]', '["runtime"]')
            lock = manifest.parent / "Cargo.lock"
            lock.write_text(reduced)
            with patch.object(EVIDENCE, "ROOT", root):
                EVIDENCE.assert_original_dependency_lock(manifest)
                for changed in (
                    reduced.replace('checksum = "original"', 'checksum = "changed"'),
                    reduced.replace('version = "2.0.0"', 'version = "3.0.0"'),
                ):
                    lock.write_text(changed)
                    with self.assertRaisesRegex(
                        ValueError, "differs from workspace lock"
                    ):
                        EVIDENCE.assert_original_dependency_lock(manifest)


if __name__ == "__main__":
    unittest.main()
