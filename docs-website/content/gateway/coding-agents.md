---
title: Connect a coding agent
description: Point Claude Code, Codex, Copilot, Cursor or another coding agent at the gateway with the setup the dashboard generates, check that it works and fix what goes wrong.
---

# Connect a coding agent

Point your coding agent at the gateway with the setup the dashboard writes, so each of its requests is traced and costed.

1. On **Home**, under **Connect your coding agent**, choose your agent, such as **Claude Code**.
2. Under **Gateway key**, choose **Create API key**, then **Copy key line**, and add the line to your shell profile. Or export a key you have as `TOKEDEX_API_KEY`.
3. Under **Model**, choose a model, such as `{{models.anthropic}}`. Review the [fidelity policy](#choose-a-fidelity-policy). For **Codex**, [check web search](#choose-web-search-for-codex) before copying the setup.
4. Choose **Copy setup prompt** and paste the prompt into a coding agent on this computer. It sets up yours.
5. In a new session of your agent, ask it to run `printf gateway-ok`. It reports `gateway-ok`.

![The Connect Claude Code panel, with a model chosen and the setup prompt to copy](/images/dashboard/connect-coding-agent.png)

You need: the agent, and an API key that can call the model or a role that can create one. Each request the agent sends can incur provider charges.

## Supported agents

Claude Code, Codex, Copilot, Cursor, OpenCode, Pi, Grok Build, Kimi Code, Mistral Vibe, DeepSeek Harness, Mirror, Cline and Stirrup.

**Model** lists the models your key can call that have a setup guide for the selected agent. For a standard setup, choose a model that can decide when to call a tool on an API your agent uses. If your key has no compatible model, choose another agent or ask for access to a model with automatic tool selection. For Claude Code, choose a model Anthropic serves. An OpenAI model can stop Claude Code when it [compacts its context](#claude-code-compaction-on-openai-models).

A key made on **Home** is your Quick start key: it calls every model you may use and expires after 30 days. Keep it for your own computer. For an agent anywhere else, such as a shared machine, create a key from the **Coding agent** template under **API keys**: it defaults to 30 days and a $500 monthly budget. Workspace policy or the end of your access can make either key expire sooner.

The budget stops new requests once it is spent, but requests already running can take spend past it ([when a budget is used up](/gateway/budgets#when-a-budget-is-used-up)).

For another API key, open the key in **API keys** and choose its **Connect** tab. Choose **More tools** to see the remaining agents. Export your saved copy of that key as `TOKEDEX_API_KEY`.

For **Stirrup**, save the generated Python module as `tokedex_client.py` beside your agent. Use `from tokedex_client import client` and pass `client=client` to your `Agent` with your existing tools. The module reads `TOKEDEX_API_KEY` from the environment and uses OpenAI Responses or OpenAI Chat Completions for your model.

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

## Choose a fidelity policy

All coding agents use [best effort by default](/gateway/models#check-feature-support). Omitting `x-tokedex-fidelity-policy` has the same effect as sending `best_effort`. To require `strict`, set that header in your agent’s configuration. The Mirror and Cursor setups cannot send it. Check the applied policy and changes in `x-tokedex-fidelity-policy` and `x-tokedex-fidelity-v1` on the response.

If your agent relies on a JSON schema, use `strict` and allow a provider that enforces it. If a provider pin leaves no such option, remove the pin or choose another model.

- **Keep the requested behaviour.** Set the header to `strict`. If you get a `422`, choose a model that supports the feature or change the specific client setting you can do without. For example, if Codex requests an unsupported reasoning summary, set `model_reasoning_summary = "none"` to continue without summaries.
- **Accept an approximation.** Use `best_effort` only if the change is acceptable. For example, [cached search can become a live query](#choose-web-search-for-codex). A model that cannot translate the request can still refuse it.

For **Codex**, edit the `http_headers` entry under `[model_providers.tokedex]` in `config.toml`. Add or replace `"x-tokedex-fidelity-policy" = "strict"` inside the existing braces, keeping the other headers.

For **Claude Code**, edit the header in `ANTHROPIC_CUSTOM_HEADERS` for the CLI or `inferenceCustomHeaders` for the desktop app. Check the setting again when you copy a new setup.

If Claude Code sends an Anthropic beta header, `strict` rules out Qwen4 35B A3B on CoreWeave and `z-ai/glm-5.4` on Amazon Bedrock, Bitdeer, DeepInfra, Mistral, Multiverse Computing, Nebius, Parasail and Wafer. Choose a provider that accepts the header if you need the beta feature. With `best_effort`, the gateway can omit the header, cache controls and request metadata. Check the fidelity report for the changes.

For **Stirrup**, add `"x-tokedex-fidelity-policy": "strict"` to `extra_headers` in `tokedex_client.py`. Keep the other headers.

Start a new session and test the feature you need. A successful shell command checks command execution alone.

## Check search in a headless session

1. **Check local permissions.** Look for a denied `WebSearch` permission in Claude Code or a sandbox error when Codex runs a command in a container. Allow only the operation you intend to run. A successful file read tests file access alone.
2. **Inspect the request.** Check that the client sent the search tool. If the gateway returns `422`, read which setting the model cannot honour, such as `max_uses`. Choose a compatible model or change that setting.
3. **Inspect the result.** Check for a [completed search](/gateway/models#check-web-search-support) in the final response. The agent can describe its own tool use incorrectly.
4. **Verify the answer.** Open the source URL and compare the page with the claim. Some searches return no structured citations.

## Troubleshoot Claude Code

- **Web search returns `422` and mentions `max_uses`.** Claude Code can limit how many searches a request may run. DeepSeek Flash 1214 through Chat Completions cannot enforce that limit. Even with `best_effort`, the gateway refuses the search before sending it to DeepSeek. Choose a model that [supports the limit through Anthropic Messages](/gateway/models#check-web-search-support), such as Claude on Anthropic.
- **401.** `ANTHROPIC_AUTH_TOKEN` must hold your API key and `ANTHROPIC_API_KEY` must be empty, in your shell and any saved environment. In the CLI, `/status` shows the gateway as the base URL.
- **422 "the reasoning control $.reasoning.budgetTokens is not supported by this model".** Use the hyphenated model ID, such as `anthropic/claude-opus-4-7` rather than `anthropic/claude-opus-4.7`. Claude Code recognizes Claude Opus 4.6, 4.7 and 4.8 and Sonnet 4.6 only by their hyphenated names. With the dotted ID it sends a manual thinking budget, which these models refuse.
- **The desktop app rejects the model.** Choose a Claude model under **Model**. Auto mode also needs a classifier model that the profile lists and the key can call.
- **`z-ai/glm-5.4` returns `422` when pinned to Novita.** Check the [combination of thinking budget and effort](/sdk/translation#fields-with-no-equivalent). Remove the pin to let the gateway try another compatible provider.
- **You want your Claude account back.** Sign out of third-party inference, choose **Sign in with Claude.ai** and relaunch.

### Claude Code compaction on OpenAI models

When its context fills during a tool loop, Claude Code asks the model for a text-only summary while a tool call is still pending. An OpenAI model can answer with another tool call instead, and Claude Code stops with "summarization produced empty response". This can happen on any model ID that an OpenAI model serves, including `{{models.openai}}` and routers that can choose an OpenAI model. To avoid it, choose a model that Anthropic serves, such as `{{models.anthropic}}`.

## Choose web search for Codex

Codex can declare web search even when you only ask it to write code. The dashboard first looks for a model your key can use with both native cached and live search. You can choose a different model. The choice does not change how a router ranks models.

- **Native search.** Keep your search preference. Cached search uses an index. Live search can query the public web.
- **Translated search.** With `best_effort`, a provider can run a cached request as a live public query and charge search fees. Choose a model with native cached search and use `strict` if your queries must stay in the cache.
- **Cached search only.** Choose **Use cached web search** to set `web_search = "cached"`. If queries must stay in the cache, also set the fidelity policy to `strict`, choose a model with native cached search, and keep Codex out of full access (below).
- **No web search.** Connect shows "This setup cannot run web search." The model's providers run no hosted search, as is common on inference hosts. Because Codex declares search, the gateway refuses each request with `422` until you select **Continue without web search**, which sets `web_search = "disabled"`. Codex then writes, runs and edits code as usual, without searching the web.
- **Unverified search.** Check the key's access. Choose a compatible model or select **Continue without web search**. If the model also lacks the tools Codex needs to run commands, choose another model or agent.

**Full access sends live search.** When Codex runs with full access (`sandbox_mode = "danger-full-access"` or `--dangerously-bypass-approvals-and-sandbox`), it asks for live search even when you set `web_search = "cached"`. The gateway serves what Codex asks for: a model with native live search queries the public web, and a model with only cached search refuses each request with `422`. To keep search in the cache, run Codex with the `read-only` or `workspace-write` sandbox, or set `web_search = "disabled"`. To check a served request, open its **Raw** record in [Request details](/gateway/requests-and-sessions#request-details) when the gateway captures request text: the `web_search` tool carries `"external_web_access": false` for cached search, and `true` or no such field for live search. A request the gateway refused before sending it to a provider has no captured request text, so **Raw** cannot show the tool. For a refused request, read its error message instead: when it says the model supports only `external_web_access` set to `false`, Codex asked for live search. Then check the sandbox Codex runs with: `sandbox_mode` in `config.toml` and any active profile, the `--sandbox` or `--dangerously-bypass-approvals-and-sandbox` flag that started it, and whether you chose full access in the app.

For Qwen4 35B A3B on Alibaba, the default policy allows translated search. Both `web_search = "live"` and `web_search = "cached"` can send public queries and incur search fees. If you need `strict`, choose a model with native support for your search mode or set `web_search = "disabled"`. Disabling thinking alone leaves search enabled.

Set `web_search = "disabled"` for these models and providers because they lack hosted search in Tokedex.

- Nemotron 3.5 Super VL on Baseten, Bitdeer or Crusoe
- MiniMax M3.1 Flash on DigitalOcean
- Inkling 2 Small on Nebius
- Quasar 1.2 358B on Multiverse Computing
- Qwen4 35B A3B on CoreWeave
- `z-ai/glm-5.4` on Amazon Bedrock, Bitdeer, DeepInfra, Mistral, Multiverse Computing, Nebius, Parasail or Wafer

Check the provider in [Request details](/gateway/requests-and-sessions#request-details) after a tool call.

The setup prompt, CLI and desktop instructions use your choice. In the shared `config.toml`, put `web_search` before the first table heading. Check any active profile for an older override. Keep intentional settings and remove an old workaround only if you want to restore search.

Test coding by asking Codex to write and run a Python Fibonacci script. Test search separately by asking it to look up a page and cite its URL. Check for a completed [web search call](/gateway/models#check-web-search-support) and verify the answer against the source.

## Troubleshoot Codex

- **Codex answers without searching.** In code mode with GPT-6 Luna on OpenAI, Codex can omit the web search tool even when you set `web_search = "live"`. The gateway cannot run a tool the client leaves out. If you need a sourced answer, use a client that sends `web_search` and check for a completed search and a source URL.
- **A `422` error mentions web search.** The gateway refused a search setting the route cannot preserve. Check the model and key, [choose a supported search mode](#choose-web-search-for-codex) or explicitly disable search, then copy the updated setup and start a new session. With `web_search = "cached"`, also check that Codex is not running with full access, which asks for live search. The refused request has no captured text in Observability, so check its error message and the sandbox setting rather than its **Raw** record.

- **An earlier configuration.** In `config.toml` and any active profile, replace the whole `[model_providers.tokedex]` table and its child tables, and remove `model_catalog_json` and `model_instructions_file` overrides. Restart Codex.
- **"This chat uses model provider "tokedex", which is no longer configured".** The Codex CLI keeps a background server that read `config.toml` before the provider was added. Quit Codex, run `codex app-server daemon restart`, then start Codex again.
- **No key.** Start the CLI where `TOKEDEX_API_KEY` is set. For the desktop app, fully quit it; on macOS run `launchctl setenv TOKEDEX_API_KEY "$TOKEDEX_API_KEY"` and `open -a Codex`, again after each macOS sign-out; on Windows, add the variable in **Edit environment variables for your account**.
- **The app's picker lacks the model.** Codex uses the one in `config.toml`.

## Switch providers in a session

For **Codex**, apply the generated setup for the new model before you resume. On a best-effort route, the gateway replays compatible namespaced tool calls and their results using prefixed names. The current tool list determines which tools the new model can call.

When you switch **Kimi Code** from OpenAI Responses to Anthropic Messages, start a new session on the new model. Carry forward a text summary of your work and any results the new session needs. A resumed session can send the old provider's signed thinking as Anthropic thinking, which Anthropic rejects with `Invalid signature`.

## Switch models mid-session

On Messages, keep the full assistant reply when your agent returns a tool result. If you change models, the gateway can omit incompatible thinking and report the omission under `best_effort`. Under `strict`, it refuses the switch. Finish open tool calls on their original host if the session requires it.

When you switch models in a coding agent, choose the full model ID from the gateway when the picker offers it. Some built-in pickers send the maker’s own model ID. The gateway accepts it when it identifies one model on that API and no model or router already owns the name. Your key needs access to the full gateway model ID. If the name is ambiguous, enter the full ID in the agent’s setup.

In Mirror, save the models file from **Connect your coding agent** and start Mirror with the generated command. In `/model`, choose a gateway model ID directly from the first list. These entries keep the gateway URL and fit the session’s API and limits. Choosing a provider opens that provider’s own picker and can change the server. For a model with different limits, generate its setup in Connect.

The first turn after you change model costs more. The new model has no prompt cache for the conversation, so that turn pays full price for the whole history and takes longer to start. A model from another provider also cannot read the earlier model's signed reasoning, or the signature Gemini puts on a tool call. Under the default `best_effort` policy, the gateway leaves out that state, keeps your messages, tool calls and results, and lists `foreign_reasoning_state_dropped` in the `x-tokedex-fidelity-v1` header. This includes a Responses client that moves to one of OpenAI's own models. Under `strict`, the gateway refuses the history before it calls the provider, so start a new session.

The cost comes once for each new model, because each model keeps its own cache. Later turns read the new model's cache. On Claude models, switching back within the cache lifetime reads the earlier model's cache again.

Changing the effort keeps the cache on Claude 5.5 models, and loses it on GPT and Gemini models. Turning thinking on or off loses it. Claude Code always keeps thinking on for Claude 5.x models, so its users lose the cache when they change model, not when they change thinking.

Before you switch, finish the current step or run `/compact`, so the new model starts from a short history.

## Use Mirror on a model that accepts one tool

On a single-tool route, Connect gives you a command for the HTTP worker bundled with Mirror. Choose this setup only if Bash is the only tool you need. Its local HTTP endpoint runs commands without asking for approval, so use a disposable sandbox with access to your gateway and keep the worker port inside it.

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

## When an attachment does not reach the model

Connect lists image input for Pi, OpenCode, Copilot CLI and Copilot in VS Code when a deployment available to your key can accept images. OpenCode also gets PDF input when available. For an `aa/*` address, the gateway checks the attachment and the rest of the request together before choosing a deployment. If none qualifies, it explains which part it cannot send.

After changing the model or the deployments your key can use, copy the new settings from Connect and start a fresh session. Pi and OpenCode can send a text notice when the selected model lacks the input type. In that case, choose a model that accepts the attachment.

In Copilot CLI, check `COPILOT_PROVIDER_VISION` in the command or `capabilities.supports.vision` in the model configuration. This setting describes image input. Over OpenAI Chat Completions, Copilot CLI can send only a PDF file name even when the gateway accepts PDFs. Check the request in **Observability**. If you need to send the document, use a setup that accepts PDFs, such as OpenCode with PDF input enabled. Switching fidelity cannot recover bytes that the client omitted.

## When Mirror shows only HTTP 422

Find the failed request in **Observability** and read the gateway’s explanation. For example, if the model cannot stream a reply, choose one that supports streaming. Mirror can show the HTTP status without the reason.

## When OpenCode describes a command without running it

For a shell task, try the `tokedex-shell` agent in the dashboard’s generated OpenCode setup. Copy its entry under `agents` into the project’s `opencode.json`, alongside the generated provider and model. Start a fresh run:

```sh
opencode run --standalone --agent tokedex-shell 'Run printf gateway-ok and tell me what it printed.'
```

Approve the command when prompted. The agent should run `shell` and show `gateway-ok` in the tool result. This profile gives the model one built-in tool and short instructions for using it. Disable extra plugin or MCP tools in this project if the model accepts only one tool.

## When a model requires an explicit tool choice

If **Connect** says the agent needs automatic tool selection, use **Copy setup prompt**. Paste the prompt into an existing AI assistant. It will help you find a compatible model and ask before configuring it. For manual setup, choose a compatible model first so the instructions use its settings.

You can still use models that require an explicit choice for text or call them directly through the [gateway API](/gateway/api-reference). If you send tools, set `tool_choice` to require a tool, name a function or disable tool selection for a text reply. Your client decides which choice to send on each turn.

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
