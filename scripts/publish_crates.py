#!/usr/bin/env python3
"""Publish a verified Cargo package family, resuming identical crates after rate limits."""

import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen


def published_version(name: str, version: str) -> dict | None:
    # The Cargo sparse index contains a checksum for every published version.
    url = f"https://index.crates.io/{name[:2]}/{name[2:4]}/{name}"
    request = Request(url, headers={"Cache-Control": "no-cache"})
    try:
        with urlopen(request, timeout=30) as response:
            for line in response:
                entry = json.loads(line)
                if entry["vers"] == version:
                    return entry
    except HTTPError as error:
        if error.code != 404:
            raise
    return None


def publish(version: str, checksums: dict[str, str]) -> None:
    attempts = 16
    for attempt in range(attempts):
        pending = []
        for name, checksum in checksums.items():
            entry = published_version(name, version)
            if entry is None:
                pending.extend(["-p", name])
            elif entry["cksum"] != checksum or entry["yanked"]:
                raise SystemExit(f"{name}@{version} is already on crates.io with different bytes or is yanked")
            else:
                print(f"{name}@{version} is already published with the same checksum", flush=True)
        if not pending:
            return

        # Cargo orders the packages by dependency. Verification ran without credentials.
        result = subprocess.run(
            ["cargo", "publish", "--registry", "crates-io", "--all-features", "--locked", "--no-verify", *pending],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, check=False,
        )
        print(result.stdout, end="", flush=True)
        if result.returncode == 0:
            return
        if attempt == attempts - 1 or not re.search(r"\b(?:got 429|429 Too Many Requests)\b", result.stdout):
            raise SystemExit(result.returncode)

        # Creating crate names has a separate registry rate limit. Recheck the
        # index before retrying since a batch may have uploaded some crates.
        print("crates.io rate limited the publish. Retrying in about 10 minutes.", flush=True)
        time.sleep(610)


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 publish_crates.py <release-version>")
    version = sys.argv[1]
    suffix = f"-{version}.crate"
    checksums = {}
    for archive in sorted(Path("target/package").glob(f"*{suffix}")):
        name = archive.name.removesuffix(suffix)
        if not re.fullmatch(r"tokedex(?:-[a-z0-9-]+)?", name):
            raise SystemExit(f"Unexpected SDK crate: {name}")
        with archive.open("rb") as file:
            checksums[name] = hashlib.file_digest(file, "sha256").hexdigest()
    if "tokedex" not in checksums:
        raise SystemExit(f"No packaged tokedex SDK found for {version}")
    publish(version, checksums)


if __name__ == "__main__":
    main()
