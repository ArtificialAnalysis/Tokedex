# Tokedex CLI

Use `tdx` to manage API keys, budgets, workspaces, and other settings on a running Tokedex gateway.

```sh
npm install --global @tokedex/cli
tdx --version
```

To start a gateway locally, run `tdx gateway run` or `npx @tokedex/cli gateway run`. This installs the matching gateway on first use. If an older CLI reports an unknown command, use `npx @tokedex/cli@latest gateway run` for a new installation. Pin a specific release for restarts. Add `--docker` to use the matching Docker image with its own state volume. See the [Gateway quickstart](https://tokedex.artificialanalysis.ai/gateway/quickstart) for the private master key and restart instructions.

Follow the [CLI quickstart](https://tokedex.artificialanalysis.ai/cli/quickstart) to sign in to a gateway. See the [command reference](https://tokedex.artificialanalysis.ai/cli/reference) for all commands.
