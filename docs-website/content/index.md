---
title: Tokedex
description: What Tokedex does and where to start.
---

# Tokedex

Tokedex is an open-source token router by [Artificial Analysis](https://artificialanalysis.ai). Route, observe and budget requests to language models from your apps, coding agents and team across every provider.

- **Provider knowledge.** Each model's price, limits and capabilities, and routing by Artificial Analysis benchmarks.
- **Observability, spend and budgets.** For one person, a team or an enterprise.
- **Open source.** Run the gateway as a container in your cloud, or use the SDK in your code.

## Start with your agent

Install the [CLI](/cli), then paste this prompt into your coding agent, such as Claude Code or Codex:

```bash
npm install --global @tokedex/cli
```

```text
Help me run Tokedex with the tdx CLI. Run "tdx guide" first and follow it.
```

The agent starts the gateway and sets it up. You read the master key, sign in to the dashboard and approve the agent's sign-in in your browser yourself, so the agent never sees the master key or your provider key. [Set up a gateway for a person](/for-agents#set-up-a-gateway-for-a-person) lists every step it takes.

## Gateway

A self-hosted server between your applications and the providers. It holds the provider credentials, and clients call it with API keys you issue.

- Works with the Tokedex SDK, any OpenAI or Anthropic client, and coding agents such as Claude Code, Codex and Cursor.
- Gives each team a workspace with its own API keys, roles and budgets.
- Records a trace of every request, with its model, tokens, latency and cost.

Start the gateway locally with Node and npm.

```bash
npx @tokedex/cli gateway run
```

Or use Docker with a separate state volume.

```bash
npx @tokedex/cli gateway run --docker
```

If you already have the CLI, use `tdx gateway run` for Node or `tdx gateway run --docker` for Docker.

Then follow the [Gateway quickstart](/gateway/quickstart), read the [Gateway overview](/gateway), or manage it from a terminal with the [CLI](/cli).

## SDK

A library that calls the providers from your own process, with provider keys read from your environment.

- For TypeScript, Python and Rust.
- The same code runs through a gateway when you change the line that creates the Router.
- Build a router from your own routes, with hooks and sinks.

Start with the [SDK quickstart](/sdk/quickstart), or read the [SDK overview](/sdk).

## Start with your job

- [Connect an app](/gateway/connect-your-app): keep your OpenAI or Anthropic client and point it at the gateway.
- [Connect a coding agent](/gateway/coding-agents): set up Claude Code, Codex, Cursor and others from the dashboard.
- [Manage keys and budgets](/gateway/api-keys): issue API keys, invite people and cap what each team spends.
- [Deploy to production](/gateway/deploy): run the gateway on Kubernetes with the Helm chart.

## What it does

- **[One interface to use any model in any agent](/gateway/coding-agents).** Use OpenAI Chat Completions, OpenAI Responses or Anthropic's Messages API with any model. Use your agent, whether a custom agent or Claude Code, with any model. You can now use GPT-6.2 Astra or Gemini 4 Neon in Claude Code.
- **[Routing on Artificial Analysis benchmarks](/gateway/router#built-in-routers).** Use Artificial Analysis intelligence, speed and cost benchmarks to automatically pick the best model for your constraints, such as the cheapest model scoring 50+ on the Intelligence Index.
- **[Observability so you can measure and improve your agents](/gateway/requests-and-sessions).** Track and inspect traces to debug and improve your agents, with no data sent to a third party.
- **[Cost controls and team management](/gateway/people-and-workspaces).** Set spend budgets and alerts, scope API keys, enable SSO and organise teams into workspaces.
- **[Retries and fallback](/sdk/routes-and-failover).** Increase availability with smart retries and fallback models to ensure your agents don't go down.
- **[SDKs for Python, TypeScript and Rust](/sdk).** Call models from your own code with streaming, structured output and tool calling, directly or through your gateway. Plain HTTP and curl work too.

## Contribute

Tokedex does not accept pull requests, so an issue is the way to suggest a change.

- [Open an issue](https://github.com/ArtificialAnalysis/Tokedex/issues/new): report a bug, request a feature or point out a problem in the docs.
- [Read the contributing guide](https://github.com/ArtificialAnalysis/Tokedex/blob/main/CONTRIBUTING.md): see what to include so an issue can be acted on.
- [Report a vulnerability](https://github.com/ArtificialAnalysis/Tokedex/blob/main/SECURITY.md): report a security problem privately, as the security policy describes.
