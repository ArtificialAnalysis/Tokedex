---
title: Connect a coding agent
description: Point Claude Code, Codex, Copilot, Cursor or another coding agent at the gateway with the setup the dashboard generates, check that it works and fix what goes wrong.
---

# Connect a coding agent

Point your coding agent at the gateway with the setup the dashboard writes, so each of its requests is traced and costed.

1. On **Home**, under **Connect your coding agent**, choose your agent, such as **Claude Code**.
2. Under **Gateway key**, choose **Create API key**, then **Copy key line**, and add the line to your shell profile. Or export a key you have as `TOKEDEX_API_KEY`.
3. Under **Model**, choose a model, such as `{{models.anthropic}}`.
4. Choose **Copy setup prompt** and paste the prompt into a coding agent on this computer. It sets up yours.
5. In a new session of your agent, ask it to run `printf gateway-ok`. It reports `gateway-ok`.

![The Connect Claude Code panel, with a model chosen and the setup prompt to copy](/images/dashboard/connect-coding-agent.png)

You need: the agent, and an API key that can call the model or a role that can create one. Each request the agent sends can incur provider charges.

## Supported agents

Claude Code, Codex, Copilot, Cursor, OpenCode, Pi, Grok Build, Kimi Code, Mistral Vibe, DeepSeek Harness, Mirror and Cline. **Model** lists the compatible models your key can call with the selected agent. If the panel says there is no supported setup, choose another agent, such as Pi or OpenCode. For Claude Code, choose a model Anthropic serves. An OpenAI model can stop Claude Code when it [compacts its context](#claude-code-compaction-on-openai-models).

A key made on **Home** is your Quick start key: it calls every model you may use and expires after 30 days. Keep it for your own computer. For an agent anywhere else, such as a shared machine, create a key from the **Coding agent** template under **API keys**: it defaults to 30 days and a $500 monthly budget. Workspace policy or the end of your access can make either key expire sooner.

The budget stops new requests once it is spent, but requests already running can take spend past it ([when a budget is used up](/gateway/budgets#when-a-budget-is-used-up)).

For another API key, open the key in **API keys** and choose its **Connect** tab, where the last five agents are under **More tools**. Export your saved copy of that key as `TOKEDEX_API_KEY`.

## Setup prompt

The setup prompt has the agent read the key from `TOKEDEX_API_KEY` without printing it; the key is never in the prompt. Where there is a desktop app, it asks whether to set up the CLI, the app or both. It merges its settings into the agent's configuration, keeping your others, then checks the key:

```bash
export TOKEDEX_URL='http://127.0.0.1:4000'
curl -sS -o /dev/null -w '%{http_code}\n' "$TOKEDEX_URL/v1/models" \
  -H "Authorization: Bearer $TOKEDEX_API_KEY"
```

```text
200
```

A `200` proves only the key, so finish with the `printf gateway-ok` check. To set the agent up by hand, expand **Manual instructions**, with tabs for the **CLI** and the **Desktop app**. A command or configuration holds the key only right after you create it. Otherwise it reads `TOKEDEX_API_KEY` or says `<your Tokedex key>`, which you replace.

## See the agent's requests

In **Observability**, the newest request names your key and model. Every agent but Cursor and Mirror tags its requests `agent:<id>`; the Cline CLI does so through the header its setup command saves with Cline's provider settings. Under **Sessions**, a Claude Code, Codex or OpenCode session shows `agent:claude-code`, `agent:codex` or `agent:opencode` under **Tags**.

Give each computer you run an agent on its own key. Observability and the spend report then show each one's requests and spend apart, and revoking one key stops one computer only.

## Troubleshoot Claude Code

- **401.** `ANTHROPIC_AUTH_TOKEN` must hold your API key and `ANTHROPIC_API_KEY` must be empty, in your shell and any saved environment. In the CLI, `/status` shows the gateway as the base URL.
- **422 "the reasoning control $.reasoning.budgetTokens is not supported by this model".** Use the hyphenated model ID, such as `anthropic/claude-opus-4-7` rather than `anthropic/claude-opus-4.7`. Claude Code recognizes Claude Opus 4.6, 4.7 and 4.8 and Sonnet 4.6 only by their hyphenated names. With the dotted ID it sends a manual thinking budget, which these models refuse.
- **The desktop app rejects the model.** Choose a Claude model under **Model**. Auto mode also needs a classifier model that the profile lists and the key can call.
- **You want your Claude account back.** Sign out of third-party inference, choose **Sign in with Claude.ai** and relaunch.

### Claude Code compaction on OpenAI models

When its context fills during a tool loop, Claude Code asks the model for a text-only summary while a tool call is still pending. An OpenAI model can answer with another tool call instead, and Claude Code stops with "summarization produced empty response". This can happen on any model ID that an OpenAI model serves, including `{{models.openai}}` and routers that can choose an OpenAI model. To avoid it, choose a model that Anthropic serves, such as `{{models.anthropic}}`.

## Troubleshoot Codex

- **An earlier configuration.** In `config.toml` and any active profile, replace the whole `[model_providers.tokedex]` table and its child tables, and remove `model_catalog_json` and `model_instructions_file` overrides. Restart Codex.
- **"This chat uses model provider "tokedex", which is no longer configured".** The Codex CLI keeps a background server that read `config.toml` before the provider was added. Quit Codex, run `codex app-server daemon restart`, then start Codex again.
- **No key.** Start the CLI where `TOKEDEX_API_KEY` is set. For the desktop app, fully quit it; on macOS run `launchctl setenv TOKEDEX_API_KEY "$TOKEDEX_API_KEY"` and `open -a Codex`, again after each macOS sign-out; on Windows, add the variable in **Edit environment variables for your account**.
- **The app's picker lacks the model.** Codex uses the one in `config.toml`.

## Switch providers in a session

For **Codex**, apply the generated setup for the new model before you resume. On a best-effort route, the gateway replays compatible namespaced tool calls and their results using prefixed names. The current tool list determines which tools the new model can call.

When you switch **Kimi Code** from OpenAI Responses to Anthropic Messages, start a new session on the new model. Carry forward a text summary of your work and any results the new session needs. A resumed session can send the old provider's signed thinking as Anthropic thinking, which Anthropic rejects with `Invalid signature`.

## Switch models mid-session

When you switch models in a coding agent, choose the full model ID from the gateway when the picker offers it. Some built-in pickers send the maker’s own model ID. The gateway accepts it when it identifies one model on that API and no model or router already owns the name. Your key needs access to the full gateway model ID. If the name is ambiguous, enter the full ID in the agent’s setup.

In Mirror, save the models file from **Connect your coding agent** and start Mirror with the generated command. In `/model`, choose a gateway model ID directly from the first list. These entries keep the gateway URL and fit the session’s API and limits. Choosing a provider opens that provider’s own picker and can change the server. For a model with different limits, generate its setup in Connect.

The first turn after you change model costs more. The new model has no prompt cache for the conversation, so that turn pays full price for the whole history and takes longer to start. A model from another provider also cannot read the earlier model's reasoning. The generated Claude Code and Codex setups drop that reasoning where the new model offers best effort; other agents—and OpenAI models on OpenAI Responses or recent Claude models on Anthropic Messages—refuse the request, so start a new session when switching providers.

The cost comes once for each new model, because each model keeps its own cache. Later turns read the new model's cache. On Claude models, switching back within the cache lifetime reads the earlier model's cache again.

Changing the effort keeps the cache on Claude 5.5 models, and loses it on GPT and Gemini models. Turning thinking on or off loses it. Claude Code always keeps thinking on for Claude 5.x models, so its users lose the cache when they change model, not when they change thinking.

Before you switch, finish the current step or run `/compact`, so the new model starts from a short history.

## Use Mirror on a model that accepts one tool

On a single-tool route, Connect gives you a command for the HTTP worker bundled with Mirror. The worker exposes only Bash. Its local HTTP endpoint runs commands without asking for approval, so use a disposable sandbox with access to your gateway and keep the worker port inside it.

For a `uv tool install reflection-mirror` installation, locate the worker inside the sandbox:

```sh
mirror_python="$(uv tool dir)/reflection-mirror/bin/python"
MIRROR_AGENT_BIN=$("$mirror_python" -c 'from importlib.metadata import distribution; print(distribution("reflection-mirror").locate_file("mirror/bin/mirror-agent"))')
export MIRROR_AGENT_BIN
```

Run the command from Connect. Copy the `MIRROR_HTTP_ADDRESS=http://127.0.0.1:…` line it prints into a second shell in the same sandbox. Use that address to send a task and read its transcript:

```sh
curl --fail -H 'Content-Type: text/plain' --data 'Run printf gateway-ok and report its output.' "$MIRROR_HTTP_ADDRESS/message"
curl --fail "$MIRROR_HTTP_ADDRESS/trace"
```

The first request returns HTTP 204 when the turn finishes. Look for the Bash result and the final assistant reply in the transcript. Stop the worker with Ctrl+C when you finish.

## When OpenCode describes a command without running it

For a shell task, try the `tokedex-shell` agent in the dashboard’s generated OpenCode setup. Copy its entry under `agents` into the project’s `opencode.json`, alongside the generated provider and model. Start a fresh run:

```sh
opencode run --standalone --agent tokedex-shell 'Run printf gateway-ok and tell me what it printed.'
```

Approve the command when prompted. The agent should run `shell` and show `gateway-ok` in the tool result. This profile gives the model one built-in tool and short instructions for using it. Disable extra plugin or MCP tools in this project if the model accepts only one tool.

### When the model requires a named tool

For a task that needs one tool round, you can set `x-tokedex-tool-once` to the exact name of the function your agent offers. Start a fresh session with the API key and model from **Connect**. Keep the agent’s approval checks on.

| Agent | Where to set the header | Value |
| --- | --- | --- |
| Claude Code | `ANTHROPIC_CUSTOM_HEADERS` | `Bash` |
| Cline | The provider’s `settings.headers` in `providers.json` | `run_commands` |
| Copilot CLI | `COPILOT_PROVIDER_HEADERS` | `bash` |
| DeepSeek Harness | The provider’s `headers` in the YAML patch | `bash` |
| Grok Build | The model’s `extra_headers` | `Shell` |
| Kimi Code | `KIMI_CODE_CUSTOM_HEADERS` | `Bash` |
| Mistral Vibe | The provider’s `extra_headers` | `bash` |
| OpenCode | The provider’s `headers` | `shell` |
| Pi | The provider’s `headers` | `bash` |

For example, in a separate terminal with the Copilot CLI connection settings, run this command.

```bash
COPILOT_PROVIDER_HEADERS='x-tokedex-tool-once: bash' copilot --available-tools=bash
```

Ask the agent to run `printf gateway-ok`. Check the command before approving it, then compare the answer with the tool output. In Cline, disable `submit_and_exit` for this session so the agent can finish with text.

The gateway applies the header to Chat Completions, Messages and Responses requests with tools and automatic or omitted tool choice. It names the function on the first request and disables tool selection when the request includes a function call, its result or a Responses continuation. An explicit choice such as `none` takes precedence. A misspelt function name on the first request returns HTTP 400.

Use this setting only for a dedicated session. The gateway reads the history on each request. Starting a new session or removing the tool history can request the function again. Remove the header for ordinary conversations and multi-step tasks.

**Claude Code.** For a single command on a route that requires explicit tool selection, use two turns in the same session. Start with the gateway settings from Connect. On the first turn, set `CLAUDE_CODE_EXTRA_BODY='{"tool_choice":{"type":"tool","name":"Bash"}}'` and pass `--tools Bash --max-turns 1 --session-id <uuid>`. Allow the requested Bash command using your usual permission settings. Reaching the one-turn limit after Bash executes is expected.

On the second turn, set `CLAUDE_CODE_EXTRA_BODY='{"tool_choice":{"type":"none"}}'` and pass `--resume <uuid> --tools ""` with the same gateway settings. Ask Claude to copy the preceding Bash output verbatim. Check the final answer against the Bash result when exact output matters. Reka Flash 3 can execute the command correctly and still change characters in its answer.

**OpenCode.** For a task that needs one shell command, OpenCode 2 can select the shell by name, then ask the model to answer from its output.

1. Copy the [single-command plugin directory](https://github.com/ArtificialAnalysis/Tokedex/tree/main/scripts/sdk-runtime/opencode-shell-action) to your machine. Add its absolute directory path to `plugins` in the project’s `opencode.json`.
2. Copy the generated `tokedex-shell` agent entry to a new entry named `tokedex-shell-action`. Keep its permissions. Set its `system` instruction to `Run the requested command using shell. After it returns, answer with the stdout line verbatim. Copy the characters in order. Do not invent a value, describe the command, or give an example.`
3. Start the new agent and approve the command when prompted.

```sh
opencode run --standalone --agent tokedex-shell-action 'Run date -u and report its output exactly.'
```

Compare the final reply with the tool result. Both are visible in the session.

## When DeepSeek Harness asks for a Bash description

If the model sends a Bash command and DeepSeek Harness keeps asking for the missing `description` argument, you can use its persistent Bash plugin. It accepts just `command`. Each session keeps its working directory and shell variables between calls.

On Linux or macOS, append this block to the patch the dashboard generated at `~/.dsh/tokedex.patch.yml` and start a new DeepSeek Harness session.

```yaml
- id: tool-bash
  disabled: true
- insert:
    - id: terminal
      name: '@deepseek-ai/dsh-terminal'
    - id: terminal-bash
      name: '@deepseek-ai/dsh-terminal-bash'
    - id: tool-bash-persistent
      name: '@deepseek-ai/dsh-tool-bash-persistent'
```

Ask the agent to run `printf gateway-ok`. The Bash tool result should contain `gateway-ok`.

## Troubleshoot other agents

- In the **Cursor editor**, open **Settings → Models → API Keys**. Turn on **Use OpenAI API Key**, enable **Override OpenAI Base URL**, then add the exact model ID from the dashboard. This setup requires a public HTTPS gateway address and a signed-in editor. Use one of the other agents for a loopback-only gateway. [Cursor editor setup](https://forum.cursor.com/t/how-to-adjust-settings-for-custom-added-models/173253/21) · [HTTPS and reverse proxies](/gateway/https)
- If **Grok Build** exits with `invalid type: null, expected u32` after a model responds, use the unified Grok Build 2.0.15 release. It accepts the empty token counts some Chat Completions providers send. [Official unified installer](https://x.ai/cli/unified/install.sh)
- To resume **Cline**, open a terminal and run `cline --id <session-id>` for an interactive session. Use a fresh session for headless `--json` commands, which cannot currently resume by ID. [Cline CLI reference](https://docs.cline.bot/cli/cli-reference)
- In VS Code, keep the `apiKey` VS Code wrote for **Copilot**, and restart VS Code if the model is missing.
- **OpenCode** needs OpenCode 2 (`@opencode/cli`), **Copilot CLI** 1.0.106 or later, **Mistral Vibe** 3.1.2 or later, and **DeepSeek Harness** Node.js 24.9 or newer. An older Copilot CLI sends `frequency_penalty` and `presence_penalty` to a model without a thinking effort, and the gateway refuses them.
- **A snippet says `<model>`.** The key can call no model on that API. Put a model ID from [Find a model](/gateway/models) in its place.

Next: [API keys](/gateway/api-keys), [Find and inspect a request](/gateway/requests-and-sessions) or [Errors, limits and request IDs](/gateway/errors-and-limits).
