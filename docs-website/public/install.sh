#!/usr/bin/env bash
# Placeholder installer served at https://tokedex.artificialanalysis.ai/install.sh
# Tokedex installs from npm, PyPI, crates.io and its Docker image, not from a
# script. This one exists so `curl -fsSL https://tokedex.artificialanalysis.ai/install.sh | bash`
# fails loudly and points people at the docs rather than silently doing nothing.
set -euo pipefail

printf '%s\n' "Tokedex has no install script."
printf '%s\n' "SDK: npm install @tokedex/sdk, uv add tokedex or cargo add tokedex."
printf '%s\n' "Gateway: https://tokedex.artificialanalysis.ai/gateway/quickstart"
printf '%s\n' "Docs for agents: https://tokedex.artificialanalysis.ai/for-agents"

exit 1
