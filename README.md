# Tokedex

[![PyPI publish](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/pypi-publish.yml/badge.svg?event=push&v=2)](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/pypi-publish.yml)
[![Rust crates.io publish](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/crates-publish.yml/badge.svg?event=push&v=2)](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/crates-publish.yml)
[![npm publish](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/npm-publish.yml/badge.svg?event=push&v=2)](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/npm-publish.yml)
[![Docker Hub publish](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/gateway-publish.yml/badge.svg?event=push&v=2)](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/gateway-publish.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Tokedex is the open-source router and token management gateway from [Artificial Analysis](https://artificialanalysis.ai). It packages what we've learned from benchmarking every model and inference provider, allowing you to measure and optimize your use of tokens.

[Documentation](https://tokedex.artificialanalysis.ai) · [For coding agents](https://tokedex.artificialanalysis.ai/for-agents) · [Examples](./typescript/examples)

<table>
  <tr>
    <th width="50%">Use GPT-6.3 Astra in Claude Code</th>
    <th width="50%">Route on Artificial Analysis benchmarks</th>
  </tr>
  <tr>
    <td><a href="./docs/images/readme/claude-code.png"><img width="440" src="./docs/images/readme/claude-code.png" alt="Claude Code showing a TypeScript retry example with GPT-6.3 Astra selected through Tokedex"></a></td>
    <td><a href="./docs/images/readme/routing.png"><img width="440" src="./docs/images/readme/routing.png" alt="GPT-6.3 Astra ranks first by estimated time per task at 57.4 seconds, with an Intelligence Index of 43.2 against a minimum of 40."></a></td>
  </tr>
  <tr>
    <th>Inspect every agent session</th>
    <th>Track spend and set budgets</th>
  </tr>
  <tr>
    <td><a href="./docs/images/readme/session.png"><img width="440" src="./docs/images/readme/session.png" alt="Claude Code session with 10 requests, 11 tool calls and 84% of input tokens read from the cache"></a></td>
    <td><a href="./docs/images/readme/spend.png"><img width="440" src="./docs/images/readme/spend.png" alt="Daily spend across Claude Code, Codex, OpenCode and Cursor against a $1,500 monthly budget"></a></td>
  </tr>
</table>

Demo data and simulated replies. Click any image to enlarge.

## Features

- 🧩 **[One interface to use any model in any agent](https://tokedex.artificialanalysis.ai/gateway/coding-agents).** Use OpenAI Chat Completions, OpenAI Responses or Anthropic's Messages API with any model. Use your agent, whether a custom agent or Claude Code, with any model. You can now use GPT-6.3 Astra or Gemini 4 Neon in Claude Code.
- 📊 **[Routing on Artificial Analysis benchmarks](https://tokedex.artificialanalysis.ai/gateway/router#built-in-routers).** Use Artificial Analysis intelligence, speed and cost benchmarks to automatically pick the best model for your constraints, such as the cheapest model scoring 50+ on the Intelligence Index.
- 🔭 **[Observability so you can measure and improve your agents](https://tokedex.artificialanalysis.ai/gateway/requests-and-sessions).** Track and inspect traces to debug and improve your agents, with no data sent to a third party.
- 💰 **[Cost controls and team management](https://tokedex.artificialanalysis.ai/gateway/people-and-workspaces).** Set spend budgets and alerts, scope API keys, enable SSO and organize teams into workspaces.
- 🔁 **[Retries and fallback](https://tokedex.artificialanalysis.ai/sdk/routes-and-failover).** Increase availability with smart retries and fallback models to ensure your agents don't go down.
- 📦 **[SDKs for Python, TypeScript and Rust](https://tokedex.artificialanalysis.ai/sdk).** Call models from your own code with streaming, structured output and tool calling, directly or through your gateway. Plain HTTP and curl work too.

## Quick start

### Start with your agent

```bash
npm install --global @tokedex/cli
```

Then paste this prompt into your coding agent, such as Claude Code or Codex:

```text
Help me run Tokedex with the tdx CLI. Run "tdx guide" first and follow it.
```

The agent starts the gateway and sets it up. You read the master key, sign in to the dashboard and approve the agent's sign-in in your browser yourself, so the agent never sees the master key or your provider key.

### Run it yourself

Choose one command. Docker stores state in a separate volume. Node.js is the default and stores state in `~/.tokedex`.

```bash
# Docker (recommended)
npx @tokedex/cli gateway run --docker

# or Node.js
npx @tokedex/cli gateway run
```

With the CLI installed, use `tdx gateway run --docker` or `tdx gateway run`. Wait for successful startup, open the printed address and read the master key in a private terminal as shown in the [Gateway quickstart](https://tokedex.artificialanalysis.ai/gateway/quickstart).

You can also use the [standalone Docker command](./docker/README.md#quick-start) or [deploy to production](https://tokedex.artificialanalysis.ai/gateway/deploy) on Kubernetes.

### Connect a coding agent

The dashboard writes the setup for Claude Code, Codex, Cursor and other coding agents. For Codex, review the web search setting before copying. Translated search can send public queries and incur fees.

1. On **Home**, under **Connect your coding agent**, choose your agent.
2. Choose **Create API key**, then **Copy key line**, and add the line to your shell profile.
3. Choose a model, then **Copy setup prompt**, and paste the prompt into your agent.

![The Connect Claude Code panel, with a model chosen and the setup prompt to copy](./docs-website/public/images/dashboard/connect-coding-agent.png)

See [Connect a coding agent](https://tokedex.artificialanalysis.ai/gateway/coding-agents), or [Connect an app](https://tokedex.artificialanalysis.ai/gateway/connect-your-app) to point an OpenAI or Anthropic client at the gateway.

## Use the SDK

Install it with `npm install @tokedex/sdk`, `uv add tokedex` or `cargo add tokedex`. See the [SDK quickstart](https://tokedex.artificialanalysis.ai/sdk/quickstart).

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

Set `TOKEDEX_URL` to the address printed at startup, without a trailing slash. Give the `Router` that address and a gateway API key.

```ts
const router = new Router({ baseUrl: process.env['TOKEDEX_URL']!, apiKey: process.env['TOKEDEX_API_KEY']! });
```

## Contributing

We take bug reports, feature requests and docs fixes as [GitHub issues](https://github.com/ArtificialAnalysis/Tokedex/issues). We do not accept outside pull requests; [`CONTRIBUTING.md`](./CONTRIBUTING.md) explains what to put in an issue. Report a vulnerability privately, as [`SECURITY.md`](./SECURITY.md) describes, and follow the [code of conduct](./CODE_OF_CONDUCT.md).

## License

[MIT](./LICENSE) © [Artificial Analysis](https://artificialanalysis.ai)
