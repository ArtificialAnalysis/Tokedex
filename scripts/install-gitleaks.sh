#!/usr/bin/env bash
# Install the pinned gitleaks release into a directory, after verifying its
# archive. Every CI install calls this script, and the release secret scan
# (typescript/packages/cli/scripts/release-boundary.ts) requires exactly this
# GITLEAKS_VERSION, so the version and checksum live only here.
set -euo pipefail

GITLEAKS_VERSION=8.30.1
GITLEAKS_SHA256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb

destination=${1:?usage: scripts/install-gitleaks.sh <directory>}
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
curl --silent --show-error --fail --location \
  --connect-timeout 10 --max-time 120 --retry 2 \
  "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz" \
  --output "$archive"
echo "$GITLEAKS_SHA256  $archive" | sha256sum --check --status
mkdir -p "$destination"
tar -xzf "$archive" -C "$destination" gitleaks
chmod 0755 "$destination/gitleaks"
