"""Synthetic tests of the Rust catalogue asset boundaries without registry dependencies."""

from __future__ import annotations

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
ASSETS = ("runtime.v1.json", "provider-facts.v1.json", "canonical-ir.v1.json")


class RustCatalogueBuildTests(unittest.TestCase):
    def test_checkout_precedence_and_extracted_archive_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            build = root / "catalogue-build"
            rustc = shutil.which("rustc") or str(Path.home() / ".cargo/bin/rustc")
            subprocess.run(
                [rustc, str(ROOT / "rust/crates/tokedex-catalogue/build.rs"), "-o", str(build)],
                check=True,
                capture_output=True,
            )
            crate = root / "checkout/rust/crates/tokedex-catalogue"
            (crate / "packaged").mkdir(parents=True)
            (crate.parents[1] / "Cargo.toml").write_text("[workspace]\n")
            shared = root / "checkout/typescript/catalogue/sdk-runtime"
            shared.mkdir(parents=True)
            output = root / "out"
            output.mkdir()
            for name in ASSETS:
                (crate / "packaged" / name).write_text("stale staged bytes")
                (shared / name).write_text(f"shared {name}")

            def run(manifest: Path) -> subprocess.CompletedProcess[str]:
                return subprocess.run(
                    [str(build)],
                    env={**os.environ, "CARGO_MANIFEST_DIR": str(manifest), "OUT_DIR": str(output)},
                    capture_output=True,
                    text=True,
                    check=False,
                )

            self.assertEqual(run(crate).returncode, 0)
            for name in ASSETS:
                self.assertEqual((output / name).read_text(), f"shared {name}")
            (shared / ASSETS[0]).unlink()
            self.assertNotEqual(
                run(crate).returncode, 0, "missing authority cannot use staged bytes"
            )

            extracted = root / "consumer/vendor/tokedex-catalogue"
            shutil.copytree(crate / "packaged", extracted / "packaged")
            (root / "consumer/Cargo.toml").write_text("[workspace]\n")
            self.assertNotEqual(
                run(extracted).returncode, 0, "loose staging is not a Cargo archive"
            )
            (extracted / "Cargo.toml.orig").write_text("[package]\n")
            self.assertEqual(run(extracted).returncode, 0)
            for name in ASSETS:
                self.assertEqual((output / name).read_text(), "stale staged bytes")
            adjacent = root / "typescript/catalogue/sdk-runtime"
            adjacent.mkdir(parents=True)
            for name in ASSETS:
                (adjacent / name).write_text("unrelated consumer authority")
            self.assertEqual(run(extracted).returncode, 0)
            for name in ASSETS:
                self.assertEqual((output / name).read_text(), "stale staged bytes")
            (extracted / "packaged" / ASSETS[-1]).unlink()
            self.assertNotEqual(run(extracted).returncode, 0, "incomplete archives fail closed")


if __name__ == "__main__":
    unittest.main()
