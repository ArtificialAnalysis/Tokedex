---
title: For agents
description: "A compact guide for coding agents: how to set up a gateway for a person, the machine-readable docs, the SDK, gateway and CLI quickstarts, and how to check a setup."
---

# For agents

Tokedex is a token router that calls OpenAI, Anthropic, Google, xAI and other providers through OpenAI Responses, OpenAI Chat Completions, Anthropic Messages or Gemini GenerateContent, with retries and failover. Use the SDK when you can change the application's code, or run the gateway when clients that use those APIs need shared provider access. Manage a running gateway from a shell or script with the CLI, `tdx`.

## Set up a gateway for a person

Follow these steps when a person asks you to run Tokedex for them. Rules:

- Never read, print or ask for the master key or a provider key. The person handles them.
- Pass a key only as a file path, never in a command's arguments.
- Keep every secret file under `~/.config/tokedex/`, outside the project directory.
- Add `--profile agent-setup` to every `tdx` command, so the person's own sign-in is never touched. If `ls "${XDG_CONFIG_HOME:-$HOME/.config}/tokedex"` already shows `agent-setup.json`, pick another name.

1. Check `docker compose version` (or `node --version`) and `tdx --version`. Install a missing `tdx` with `npm install --global @tokedex/cli`.

2. Start the gateway and wait until `/readyz` answers `{"ok":true,…}`. The first start can take a few minutes.

   ```bash
   git clone https://github.com/ArtificialAnalysis/Tokedex.git
   cd Tokedex
   docker compose up -d --no-build
   curl -sS http://127.0.0.1:4000/readyz
   ```

   Without Docker, ask the person to run `npm install && npm start` in the checkout in their own terminal, since it prints the master key.

3. Ask the person, in their own terminal, to read the master key (`docker compose logs gateway`, or `~/.tokedex/master-key` on Node), sign in at `http://127.0.0.1:4000` and choose **Create account** in the **Using master key** banner. Wait until they are signed in.

4. Sign in as the person. Run this in the background: it prints an address and a code, and waits up to ten minutes.

   ```bash
   tdx auth login --profile agent-setup --method browser --host http://127.0.0.1:4000
   ```

   The person opens the address, enters the code and chooses **Approve**. Wait for the command to exit, then check `tdx auth status --profile agent-setup`. If the person has no browser, stop; never sign in with the master key.

5. Connect a provider. The person saves their key under **Providers → Add key**, or writes it to a file in their own terminal:

   ```bash
   (umask 077; mkdir -p ~/.config/tokedex; cat > ~/.config/tokedex/openai.key)   # paste the key, press Enter, then Ctrl-D
   ```

   Save the file's key to the gateway, then ask the person to delete the file. `tdx providers keys list --profile agent-setup` names each key and shows `"source": "store"` once it is saved.

   ```bash
   tdx providers keys set --profile agent-setup --name OPENAI_API_KEY --value-file ~/.config/tokedex/openai.key
   ```

   After a `REQUEST_TIMEOUT`, check the list before you repeat a write. On a slow machine, add `--timeout <seconds>`.

   On a gateway set up for [workload identity](/gateway/workload-identity), OpenAI and Anthropic take a principal file in place of a key, under `OPENAI_WORKLOAD_IDENTITY` or `ANTHROPIC_WORKLOAD_IDENTITY`. `tdx` refuses a file that is not owner-only: `chmod 600 principal.json`, then `tdx providers keys set --name OPENAI_WORKLOAD_IDENTITY --value-file principal.json`. `tdx` does not show why the gateway refuses a principal; the person sees why when they save it under **Providers → Add key**. A principal wins over a key: if `tdx providers keys list` shows a `warning` that a key is ignored, ask the person to remove it.

   If the person asks how workload identity behaves: the gateway keeps an exchanged token until shortly before it expires and exchanges again after the identity token rotates, and the SDK calls its source's `read` each time it needs an identity token. Each replica's Pod gets its own identity token. A principal of only spaces is refused as not valid. Remove a key pool beside a principal only when every workspace should use the principal, because the pool still limits the provider to the workspaces it serves.

6. Create an API key. It goes only to the new file:

   ```bash
   (umask 077; mkdir -p ~/.config/tokedex)
   tdx api-keys create --profile agent-setup --name my-laptop --all-models --token-file ~/.config/tokedex/api.key
   ```

   If it fails and the file is missing or empty, find the key named `my-laptop` in `tdx api-keys list --profile agent-setup`, revoke it with `tdx api-keys revoke --profile agent-setup --id <id>`, then create one with a new name and file.

7. Connect the person's app or coding agent. For an app, follow [Connect an app](/gateway/connect-your-app) with `export TOKEDEX_API_KEY="$(cat ~/.config/tokedex/api.key)"`. For a coding agent, the person uses **Connect your coding agent** on **Home** ([Connect a coding agent](/gateway/coding-agents)). For Codex, prefer native cached and live search. Explain that translated search can send public queries and incur fees. Get the person’s agreement before disabling search.

8. Check the setup with `tdx doctor --profile agent-setup`. Then write a fresh header file and list the model IDs the key can call:

   ```bash
   (umask 077; rm -f ~/.config/tokedex/api.header; printf 'Authorization: Bearer %s\n' "$(cat ~/.config/tokedex/api.key)" > ~/.config/tokedex/api.header)
   curl -sS http://127.0.0.1:4000/v1/models -H @"$HOME/.config/tokedex/api.header"
   ```

   Send one request to a model whose `client_dialect_id` is `openai.chat-completions`. It can incur charges. Then delete the header file.

   ```bash
   curl -sS http://127.0.0.1:4000/v1/chat/completions \
     -H @"$HOME/.config/tokedex/api.header" \
     -H "Content-Type: application/json" \
     -d '{"model":"<model-id>","messages":[{"role":"user","content":"Reply with exactly the word \"hello\"."}]}'
   ```

## Machine assets

| Asset | Contents |
|---|---|
| [`/llms.txt`](/llms.txt) | An index of the docs, with a link to each page's Markdown |
| [`/llms-full.txt`](/llms-full.txt) | Every page's Markdown in reading order, in one file |
| `/<path>.md` | The Markdown of any page: append `.md` to its path, as in [`/gateway/quickstart.md`](/gateway/quickstart.md). A section index is at `<section>.md`, as in [`/gateway.md`](/gateway.md). |
| [`/errors.json`](/errors.json) | Every error ID with its cause, fix and whether it is retried |
| [`/catalog.json`](/catalog.json) | Providers and models: key variables, capabilities, and each model's model ID, Artificial Analysis price and quality |
| [`/language-support.json`](/language-support.json) | What each SDK language supports |
| `tdx schema --json` | Every CLI command with its flags, constraints, output fields and exit codes, from the installed CLI |
| `tdx guide` | This page, built into the CLI and read without a network; `tdx guide gateway`, `tdx guide sdk` or `tdx guide llms` prints one part |

## Quickstart — SDK

Install the SDK as the [SDK quickstart](/sdk/quickstart) describes, and set `OPENAI_API_KEY`. Call models through the `Router` object: `router.responses` takes OpenAI Responses requests and `router.chat.completions` takes OpenAI Chat Completions requests, each with that API's own fields. The sample makes two calls, prints `hello` twice and can incur charges.

```ts tab=agents-sdk
import { Router } from '@tokedex/sdk';

// The Router reads the key from OPENAI_API_KEY.
const router = new Router();

const response = await router.responses.create({
  model: '{{models.openai}}',
  input: 'Reply with exactly the word "hello".',
});
for (const item of response.output) {
  if (item.type !== 'message') continue;
  for (const part of item.content) if (part.type === 'output_text') console.log(part.text);
}

const completion = await router.chat.completions.create({
  model: '{{models.openai}}',
  messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }],
});
console.log(completion.choices[0]?.message.content);
```

```python tab=agents-sdk
from tokedex import Router

# The Router reads the key from OPENAI_API_KEY.
with Router() as router:
    response = router.responses.create(
        model="{{models.openai}}", input='Reply with exactly the word "hello".'
    )
    print(response.output_text)

    completion = router.chat.completions.create(
        model="{{models.openai}}",
        messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
    )
    print(completion.choices[0].message.content)
```

```rust tab=agents-sdk
use tokedex::{Router, wire};

// The Router reads the key from OPENAI_API_KEY.
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let prompt = r#"Reply with exactly the word "hello"."#;

    let response = router.responses().create(wire::ResponsesRequest::new("{{models.openai}}", prompt)).await?;
    println!("{}", response.output_text());

    let request = wire::ChatCompletionsRequest::new("{{models.openai}}", vec![wire::Message::user(prompt)]);
    let completion = router.chat().completions().create(request).await?;
    if let Some(wire::Content::Text(text)) = &completion.choices[0].message.content {
        println!("{text}");
    }
    Ok(())
}
```

The same object speaks Anthropic Messages (`router.messages`) and Gemini GenerateContent (`router.generateContent`). `router.models.list()` lists the model IDs you can call and the API each speaks. `new Router({ baseUrl, apiKey })` sends the same calls through a Tokedex gateway. The [SDK overview](/sdk) lists everything else the `Router` does.

## Quickstart — gateway

> **Tip:** To create keys and do other administration from a shell or script, use the CLI, as [Quickstart — CLI](#quickstart--cli) shows.

Start the gateway, create an API key, then send a request. Docker Compose runs the published gateway image. The [Gateway quickstart](/gateway/quickstart) covers Docker, npm and the first request in the dashboard, and [Deploy to production](/gateway/deploy) covers Kubernetes.

```bash
# 1. Start the gateway.
git clone https://github.com/ArtificialAnalysis/Tokedex.git
cd Tokedex
docker compose up --no-build
```

The gateway prints its master key in the log and saves it in `/home/node/.tokedex/master-key` in the `gateway-data` volume. With `-d`, read the key with `docker compose logs gateway`.

To run with Node instead, use npm or pnpm from the repository root:

```bash
npm install && npm start
```

```bash
pnpm install && pnpm start
```

Node prints the master key in an interactive terminal and saves it in `~/.tokedex/master-key`.

```bash
# 2. With the master key in TOKEDEX_MASTER_KEY, create an API key. The response
# shows the new key once, in `token`.
export TOKEDEX_API_KEY="$(curl -s http://127.0.0.1:4000/control/v1/inference-keys \
  -H "Authorization: Bearer $TOKEDEX_MASTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"agent","allowedModels":null}' \
  | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')"
```

```bash
# 3. List the model IDs the key can call.
curl -s http://127.0.0.1:4000/v1/models -H "Authorization: Bearer $TOKEDEX_API_KEY"
```

```bash
# 4. Replace <model-id> with an `id` whose `client_dialect_id` is
# `openai.chat-completions`. This calls a provider and can incur charges.
curl -s http://127.0.0.1:4000/v1/chat/completions \
  -H "Authorization: Bearer $TOKEDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"<model-id>","messages":[{"role":"user","content":"Reply with exactly the word \"hello\"."}]}'
```

`"allowedModels":null` lets the key call every model its workspace allows. The master key works on `/control` and the dashboard, never on `/v1`.

When someone wants to compare models on their own tasks, point them to **Compare in Optima** in the dashboard’s [Models & Routing](/gateway/models#routers) page. To turn a captured request into a benchmark task, choose **Create benchmark in Optima** in [Observability](/gateway/requests-and-sessions). Review one user message and any optional fields, then choose **Send to Optima**.

## Quickstart — CLI

Manage a running gateway with the [CLI](/cli), `tdx`: API keys, budgets, people, workspaces, spend and traces. A person at a terminal signs in with `tdx auth login` and approves a code in the browser. An agent signs in as a person with `tdx auth login --method browser`, as [Set up a gateway for a person](#set-up-a-gateway-for-a-person) shows. With no person to approve, it uses an admin key instead. Create the key in the dashboard under **API keys → Admin keys** or with the master key, as [Give a script an admin key](/gateway/api-keys#give-a-script-an-admin-key) shows.

1. Install the CLI with `npm install --global @tokedex/cli`. See the [CLI quickstart](/cli/quickstart#install-the-cli) for requirements.

```bash
# 2. Point it at the gateway with an admin key, for this shell only, and check who it is.
export TOKEDEX_HOST='http://127.0.0.1:4000'
export TOKEDEX_TOKEN='<your-admin-key>'
tdx auth status
```

```bash
# 3. List every command, then read one command's flags and output fields as JSON.
tdx schema --json
tdx api-keys create --help --json
```

```bash
# 4. Preview a write, then make it. The new API key goes only to a new owner-only file.
tdx api-keys create --name agent --all-models --dry-run
tdx api-keys create --name agent --all-models --token-file ./agent.key
```

Every command prints `{"schemaVersion": "tokedex.cli.v1", "command": …, "data": …}` on stdout, or `{"error": {"code": …, "hint": …, "fix": …}}` on stderr with an exit code from 1 to 7. Exit code 1 can mean a write was applied before a later step failed, so read the current state before you repeat a write. The CLI never prints a credential: `tdx api-keys create` writes a new key only to a new `--token-file`, or makes a `--secretless` offer, and `tdx api` masks secret fields. [Scripts and agents](/cli/scripts-and-agents) covers output, exit codes and credentials, and the [Command reference](/cli/reference) lists every command.

## Check a setup

- **SDK.** The SDK sample above prints `hello` twice.
- **Gateway.** Repeat the request with `curl -si` and look for the `x-tokedex-provider` and `x-tokedex-model` response headers, which name the provider and model that served the request. The request also appears in the dashboard under **Observability**.
- **CLI.** `tdx doctor` checks the connection and the credential, and exits with 1 if either fails.
- **Upgrades.** When a newer Tokedex release is out, `tdx doctor` and `tdx auth status` list it under `notices`, and, where tdx keeps saved profiles, other commands print it once a day as a `tdx:` line on stderr. Pass the message and its link on to the person in one sentence. Do not upgrade the gateway for them.

## What works per language

```support-matrix
Per-language support: ● stable · ◐ partial · ○ stub · — n/a. Machine-readable twin: /language-support.json
```

## When something breaks

Look up the error ID in [`/errors.json`](/errors.json). Each error has a stable ID, such as `Provider.RateLimit` or the gateway's `RateLimited`, with its cause and fix.

When several providers serve a model, a request tries them in provider order (cheapest first by default) and moves to the next on a rate limit, an outage or a timeout; follow-up turns retry each provider before moving on. To override the order or restrict providers, send `x-tokedex-provider-order` (`providerOrder` in the SDK) or `x-tokedex-provider` (`providers`); see [Choose a provider](/gateway/models#choose-a-provider). For custom routes built with the core package, see [Routes and failover](/sdk/routes-and-failover).

Gateway answers agents often meet:

- **`422` `unsupported` after a conversation moves to another provider's model.** The new model cannot read the earlier model's reasoning. Send `x-tokedex-fidelity-policy: best_effort` to drop that reasoning, or start a new session. An OpenAI model on OpenAI Responses or a recent Claude model on Anthropic Messages refuses it even then.
- **`422` naming `$.headers.anthropic-beta`.** The request allows only providers that refuse one of its `anthropic-beta` values, such as Amazon Bedrock with `advanced-tool-use-2025-11-20`. Allow another provider or leave the value out.
- **A cancelled stream's cost.** It is charged its input plus its whole output allowance, so send `max_tokens` on long-running streams you may cancel.

## SCIM provisioning details

These details of [SCIM provisioning](/gateway/scim-provisioning) matter when you set it up or debug it:

- The gateway reads Microsoft Entra ID's requests with or without the `aadOptscim062020` flag.
- Until the provider's `scim.groups` is set, the gateway answers its group requests with 404.
- With `groups.key: externalId`, bindings and `roleMapping.orgRoles` name Entra ID groups by object id, the value Entra ID's tokens carry.
- A full update of a group (`PUT`) must list its members. An empty list removes everyone.
- Okta sends a full update (`PUT`) for every change to a user or a group, and removes a member with a `PUT` that lists the rest. It never deletes a user. It deletes a pushed group (`DELETE`) when you unlink the group and choose to delete it in the app.
- Okta pushes a user before their Okta account is activated. The person is active in the gateway, with an unverified address.
- A group push that names a person the provider has deleted leaves that person out and adds the rest.
- A push that would change the groups of a record in conflict with the person it signs in as is refused until you resolve the conflict. The inventory lists it under `conflicts`.
- After the provider's issuer changes, the groups the old issuer pushed give nobody anything. Push them again.
- A verified address in a person's ID token that matches the pushed address becomes verified at their next sign-in.
- A sign-in refused with `sso_account_exists`, or the person's confirmation of their sign-in, proves the conflict. From then on, the provider's changes to that user's `active` state, and its deletions of that user, get 409.
