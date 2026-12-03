# Tokedex

[![PyPI publish](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/pypi-publish.yml/badge.svg?event=push&v=2)](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/pypi-publish.yml)
[![Rust crates.io publish](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/crates-publish.yml/badge.svg?event=push&v=2)](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/crates-publish.yml)
[![npm publish](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/npm-publish.yml/badge.svg?event=push&v=2)](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/npm-publish.yml)
[![Docker Hub publish](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/gateway-publish.yml/badge.svg?event=push&v=2)](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/gateway-publish.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Tokedex is the open-source router and token management gateway from [Artificial Analysis](https://artificialanalysis.ai). It packages what we've learned from benchmarking every model and inference provider, allowing you to measure and optimize your use of tokens.

[Documentation](https://tokedex.artificialanalysis.ai) · [For coding agents](https://tokedex.artificialanalysis.ai/for-agents) · [Examples](./typescript/examples)

## Features

- 🧩 **[One interface to use any model in any agent](https://tokedex.artificialanalysis.ai/gateway/coding-agents).** Use OpenAI Chat Completions, OpenAI Responses or Anthropic's Messages API with any model. Use your agent, whether a custom agent or Claude Code, with any model. You can now use GPT-6.2 Astra or Gemini 4 Neon in Claude Code.
- 📊 **[Routing on Artificial Analysis benchmarks](https://tokedex.artificialanalysis.ai/gateway/router#built-in-routers).** Use Artificial Analysis intelligence, speed and cost benchmarks to automatically pick the best model for your constraints, such as the cheapest model scoring 50+ on the Intelligence Index.
- 🔭 **[Observability so you can measure and improve your agents](https://tokedex.artificialanalysis.ai/gateway/requests-and-sessions).** Track and inspect traces to debug and improve your agents, with no data sent to a third party.
- 💰 **[Cost controls and team management](https://tokedex.artificialanalysis.ai/gateway/people-and-workspaces).** Set spend budgets and alerts, scope API keys, enable SSO and organize teams into workspaces.
- 🔁 **[Retries and fallback](https://tokedex.artificialanalysis.ai/sdk/routes-and-failover).** Increase availability with smart retries and fallback models to ensure your agents don't go down.
- 📦 **[SDKs for Python, TypeScript and Rust](https://tokedex.artificialanalysis.ai/sdk).** Call models from your own code with streaming, structured output and tool calling, directly or through your gateway. Plain HTTP and curl work too.

## Quick start

```bash
git clone https://github.com/ArtificialAnalysis/Tokedex.git
cd Tokedex

# Docker (recommended)
grep -qsE '^[[:space:]]*(export[[:space:]]+)?TOKEDEX_GATEWAY_IMAGE[[:space:]]*[=:]' .env ||
  printf '\n%s\n' 'TOKEDEX_GATEWAY_IMAGE=tokedex/gateway:0.1.0' >> .env
docker compose up --no-build

# or npm
npm install  # or: pnpm install
npm start    # or: pnpm start
```

The gateway prints its master key in the log. Open <http://127.0.0.1:4000>, sign in with the key, and follow the **Quick start** on **Home** to connect a provider and send your first request.

Continue with the [Gateway quickstart](https://tokedex.artificialanalysis.ai/gateway/quickstart), or [deploy to production](https://tokedex.artificialanalysis.ai/gateway/deploy) on Kubernetes.

If startup asks you to approve a catalogue change, inference and administration are unavailable until recovery completes. Run these commands from the repository root so they use the same `.env` as `npm start`. A missing `.env` is fine if startup used the default store or selected it through your shell. Use the settings from your original startup when they select a custom store.

1. Check catalogue status (read-only).

   ```bash
   node --env-file-if-exists=.env typescript/packages/gateway/dist/cli.js catalogue status --json
   ```

2. Preview the change (read-only).

   ```bash
   node --env-file-if-exists=.env typescript/packages/gateway/dist/cli.js catalogue preview
   ```

3. Choose how to recover.

   - **Apply if preview succeeds and you accept the change (writes catalogue state).** Review the proposed catalogue, router plan and entries the upgrade will disable. Stop the gateway before running the write command. Replace `<reviewDigest>` with the exact value from preview.

     ```bash
     node --env-file-if-exists=.env typescript/packages/gateway/dist/cli.js catalogue apply --acknowledge '<reviewDigest>'
     ```

   - **Rebuild if preview fails or you decline the reviewed change (writes catalogue state).** Stop the gateway before running the write command. Copy the full rebuild command from the startup log or from the status JSON's `data.status.message`. It already contains the SHA-256 of the stored catalogue bytes, labelled **File digest for rebuild** in Details. The catalogue revision is listed separately.

     ```bash
     node --env-file-if-exists=.env typescript/packages/gateway/dist/cli.js catalogue rebuild --acknowledge '<stored-catalogue-digest>'
     ```

     Rebuild keeps operator settings, keys and users. It backs up the old catalogue and its reports, then replaces the old catalogue routing, detached plan and catalogue overrides with the installed catalogue. Saved operator overrides stay in the operator store. If rebuild fails, stop and keep the status JSON and masked error for support. Remove credentials before sharing them.

4. Start the gateway again with `npm start`.

### Connect a coding agent

The dashboard writes the setup for Claude Code, Codex, Cursor and other coding agents.

1. On **Home**, under **Connect your coding agent**, choose your agent.
2. Choose **Create API key**, then **Copy key line**, and add the line to your shell profile.
3. Choose a model, then **Copy setup prompt**, and paste the prompt into your agent.

![The Connect Claude Code panel, with a model chosen and the setup prompt to copy](./docs-website/public/images/dashboard/connect-coding-agent.png)

See [Connect a coding agent](https://tokedex.artificialanalysis.ai/gateway/coding-agents), or [Connect an app](https://tokedex.artificialanalysis.ai/gateway/connect-your-app) to point an OpenAI or Anthropic client at the gateway.

## Use the SDK

Install it with `npm install @tokedex/sdk`, `uv add tokedex` or `cargo add tokedex`. While the npm packages are restricted, the TypeScript install requires an npm account or token with read access to the `@tokedex` packages. See the [SDK quickstart](https://tokedex.artificialanalysis.ai/sdk/quickstart).

### Call a provider directly

The `Router` reads provider keys such as `ANTHROPIC_API_KEY` from your environment. The sample can incur provider charges.

```ts
import { Router } from '@tokedex/sdk';

const router = new Router();

const message = await router.messages.create({
  model: 'anthropic/claude-haiku-5.5',
  messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }],
});
for (const block of message.content) if (block.type === 'text') console.log(block.text);
```

### Call through your gateway

Give the `Router` your gateway's address and an API key, and the same call goes through the gateway:

```ts
const router = new Router({ baseUrl: 'http://127.0.0.1:4000', apiKey: process.env['TOKEDEX_API_KEY']! });
```

## Contributing

We take bug reports, feature requests and docs fixes as [GitHub issues](https://github.com/ArtificialAnalysis/Tokedex/issues). We do not accept outside pull requests; [`CONTRIBUTING.md`](./CONTRIBUTING.md) explains what to put in an issue. Report a vulnerability privately, as [`SECURITY.md`](./SECURITY.md) describes, and follow the [code of conduct](./CODE_OF_CONDUCT.md).

## License

[MIT](./LICENSE) © Artificial Analysis
