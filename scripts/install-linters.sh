#!/usr/bin/env bash
# Install the pinned actionlint and shellcheck releases into a directory, after
# verifying their archives. Tokedex's release workflows are checked with them by
# hand before a change (.github/AGENTS.md, "Changing a Workflow").
set -euo pipefail

tool_bin_dir=${1:?usage: scripts/install-linters.sh <directory>}
mkdir -p "$tool_bin_dir"

actionlint_version="1.7.12"
shellcheck_version="0.11.0"
kernel_name="$(uname -s)"
machine_arch="$(uname -m)"

case "$kernel_name/$machine_arch" in
  Darwin/x86_64)
    actionlint_archive="actionlint_${actionlint_version}_darwin_amd64.tar.gz"
    actionlint_sha256="5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644"
    shellcheck_archive="shellcheck-v${shellcheck_version}.darwin.x86_64.tar.gz"
    shellcheck_sha256="c2c15e08df0e8fbc374c335b230a7ee958c313fa5714817a59aa59f1aa594f51"
    ;;
  Darwin/arm64)
    actionlint_archive="actionlint_${actionlint_version}_darwin_arm64.tar.gz"
    actionlint_sha256="aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f"
    shellcheck_archive="shellcheck-v${shellcheck_version}.darwin.aarch64.tar.gz"
    shellcheck_sha256="339b930feb1ea764467013cc1f72d09cd6b869ebf1013296ba9055ab2ffbd26f"
    ;;
  Linux/x86_64)
    actionlint_archive="actionlint_${actionlint_version}_linux_amd64.tar.gz"
    actionlint_sha256="8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8"
    shellcheck_archive="shellcheck-v${shellcheck_version}.linux.x86_64.tar.gz"
    shellcheck_sha256="b7af85e41cc99489dcc21d66c6d5f3685138f06d34651e6d34b42ec6d54fe6f6"
    ;;
  *)
    echo "Unsupported linter platform: $kernel_name/$machine_arch" >&2
    exit 1
    ;;
esac

verify_sha256() {
  local file_name="$1"
  local expected_digest="$2"
  local actual_digest
  if command -v sha256sum >/dev/null 2>&1; then
    actual_digest="$(sha256sum "$file_name" | awk '{print $1}')"
  else
    actual_digest="$(shasum -a 256 "$file_name" | awk '{print $1}')"
  fi
  [[ "$actual_digest" == "$expected_digest" ]] || {
    echo "Checksum verification failed for $(basename "$file_name")." >&2
    exit 1
  }
}

temporary_dir="$(mktemp -d "${TMPDIR:-/tmp}/tokedex-linters.XXXXXX")"
cleanup() {
  rm -r "$temporary_dir"
}
trap cleanup EXIT

if [[ ! -x "$tool_bin_dir/actionlint" ]] || \
  [[ "$("$tool_bin_dir/actionlint" -version 2>/dev/null)" != *"${actionlint_version}"* ]]; then
  curl --silent --show-error --fail --location \
    --connect-timeout 10 --max-time 120 --retry 2 \
    "https://github.com/rhysd/actionlint/releases/download/v${actionlint_version}/${actionlint_archive}" \
    --output "$temporary_dir/$actionlint_archive"
  verify_sha256 "$temporary_dir/$actionlint_archive" "$actionlint_sha256"
  tar -xzf "$temporary_dir/$actionlint_archive" -C "$temporary_dir"
  cp "$temporary_dir/actionlint" "$tool_bin_dir/actionlint"
  chmod 0755 "$tool_bin_dir/actionlint"
fi

if [[ ! -x "$tool_bin_dir/shellcheck" ]] || \
  [[ "$("$tool_bin_dir/shellcheck" --version 2>/dev/null)" != *"version: ${shellcheck_version}"* ]]; then
  curl --silent --show-error --fail --location \
    --connect-timeout 10 --max-time 120 --retry 2 \
    "https://github.com/koalaman/shellcheck/releases/download/v${shellcheck_version}/${shellcheck_archive}" \
    --output "$temporary_dir/$shellcheck_archive"
  verify_sha256 "$temporary_dir/$shellcheck_archive" "$shellcheck_sha256"
  tar -xzf "$temporary_dir/$shellcheck_archive" -C "$temporary_dir"
  cp "$temporary_dir/shellcheck-v${shellcheck_version}/shellcheck" "$tool_bin_dir/shellcheck"
  chmod 0755 "$tool_bin_dir/shellcheck"
fi

"$tool_bin_dir/actionlint" -version
"$tool_bin_dir/shellcheck" --version | sed -n '1,2p'
