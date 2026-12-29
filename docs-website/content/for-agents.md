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
- Add `--profile agent-setup` to every `tdx` management command, so the person's own sign-in is never touched. If `ls "${XDG_CONFIG_HOME:-$HOME/.config}/tokedex"` already shows `agent-setup.json`, pick another name.

1. Check `node --version` and `tdx --version`. Install a missing `tdx` with `npm install --global @tokedex/cli`.

2. Run `tdx gateway run` in a dedicated terminal, without a profile. Use `--docker` only when requested. If an older CLI reports an unknown command, see the [gateway quickstart](/gateway/quickstart#start-the-gateway). If startup fails, stop here. A different service might own the port. Wait for `Gateway is up` and set `TOKEDEX_URL` to the dashboard address shown there, without a trailing slash. Node uses the saved port, which can differ from the default 4000. Check `curl -fsS "${TOKEDEX_URL:?}/readyz"`.

3. Ask the person to read the master key in their own private terminal (`~/.tokedex/master-key` on Node, or `docker exec tokedex-gateway cat /home/node/.tokedex/master-key` with the same local Docker context and environment used at startup), sign in at the address the gateway printed and choose **Create account** in the **Using master key** banner. Wait until they are signed in.

4. Sign in as the person. Run this in the background: it prints an address and a code, and waits up to ten minutes.

   ```bash
   tdx auth login --profile agent-setup --method browser --host "${TOKEDEX_URL:?}"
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

   For [workload identity](/gateway/workload-identity), bind a private token file at an absolute path in `TOKEDEX_IDENTITY_SOURCES` on the host or in the container. The issuer or its agent renews the token. For local use, start the matching installed `tokedex-gateway --local` directly. The `tdx gateway run` shortcuts omit the binding and do not mount token files. A credential admin names the source in the [principal file](/gateway/provider-credentials#use-workload-identity-in-place-of-a-key) for the provider. A rejected token never falls back to static keys. Use `AWS_BEDROCK_WORKLOAD_IDENTITY` with `AWS_BEDROCK_REGION` for Amazon Bedrock. OpenAI uses `OPENAI_WORKLOAD_IDENTITY` and Anthropic uses `ANTHROPIC_WORKLOAD_IDENTITY`.

   Restrict access with `chmod 600 principal.json`. For [Google Vertex AI](/gateway/workload-identity#set-up-google-vertex-ai), use `tdx providers keys set --name VERTEX_WORKLOAD_IDENTITY --value-file principal.json --setting VERTEX_PROJECT=fixture-project` with the inference project ID. Add `serviceAccountEmail` to the principal only for impersonation. For OpenAI, run `tdx providers keys set --name OPENAI_WORKLOAD_IDENTITY --value-file principal.json`. If the gateway refuses the principal, the person can see why under **Providers → Add key**. A configured principal takes precedence even when the exchange fails. If `tdx providers keys list` warns that a key is ignored, ask the person to remove it.

   The gateway refreshes short-lived credentials before expiry. Only Anthropic requires the identity token to rotate first. The SDK calls the source's `read` each time it needs an identity token. On Kubernetes, each replica’s Pod gets its own identity token.

   A principal made up of spaces is invalid. Remove a key pool beside a principal only when every workspace should use the principal, because the pool still limits the provider to the workspaces it serves.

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
   curl -sS "${TOKEDEX_URL:?}/v1/models" -H @"$HOME/.config/tokedex/api.header"
   ```

   Send one request to a model whose `client_dialect_id` is `openai.chat-completions`. It can incur charges. Then delete the header file.

   ```bash
   curl -sS "${TOKEDEX_URL:?}/v1/chat/completions" \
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

Start the gateway on Node and leave it running in the foreground. If the CLI is installed, use `tdx gateway run`.

```bash
npx @tokedex/cli gateway run
```

The first run installs the matching prebuilt gateway. Wait for successful startup and use the address printed by the gateway, including its port. Use `--docker` only when requested. For Docker without npm, see [Gateway quickstart](/gateway/quickstart). For Kubernetes, see [Deploy to production](/gateway/deploy).

Follow [Set up a gateway for a person](/for-agents#set-up-a-gateway-for-a-person) to create an API key and check `/v1/models`. The person reads the master key privately and signs in. Keep the master key out of agent sessions. Press Ctrl+C to stop the gateway. Restart with the same release and mode to reuse its state.

When someone wants to compare models on their own tasks, point them to **Compare in Optima** in the dashboard’s [Models & Routing](/gateway/models#routers) page. To turn a captured request into a benchmark task, choose **Create benchmark in Optima** in [Observability](/gateway/requests-and-sessions). Review one user message and any optional fields, then choose **Send to Optima**.

## Quickstart — CLI

Manage a running gateway with the [CLI](/cli), `tdx`: API keys, budgets, people, workspaces, spend and traces. A person at a terminal signs in with `tdx auth login` and approves a code in the browser. An agent signs in as a person with `tdx auth login --method browser`, as [Set up a gateway for a person](#set-up-a-gateway-for-a-person) shows. With no person to approve, it uses an admin key instead. Create the key in the dashboard under **API keys → Admin keys** or with the master key, as [Give a script an admin key](/gateway/api-keys#give-a-script-an-admin-key) shows.

1. Install the CLI with `npm install --global @tokedex/cli`. See the [CLI quickstart](/cli/quickstart#install-the-cli) for requirements.

```bash
# 2. Point it at the gateway with an admin key, for this shell only, and check who it is.
export TOKEDEX_HOST="${TOKEDEX_URL:?Set the address printed at startup}"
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

Use `--json` for management commands. The CLI prints `{"schemaVersion": "tokedex.cli.v1", "command": …, "data": …}` on stdout, or `{"error": {"code": …, "hint": …, "fix": …}}` on stderr with an exit code from 1 to 7. Exit code 1 can mean a write was applied before a later step failed, so read the current state before you repeat a write. The CLI never prints a credential: `tdx api-keys create` writes a new key only to a new `--token-file`, or makes a `--secretless` offer, and `tdx api` masks secret fields. [Scripts and agents](/cli/scripts-and-agents) covers output, exit codes and credentials, and the [Command reference](/cli/reference) lists every command.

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

When several providers serve a model, a request tries them in provider order (cheapest first by default) and moves to the next on a rate limit, an outage or a timeout. Follow-up turns can retry the same provider first. Before any output reaches you, a provider's HTTP 404 triggers fallback even if the body is empty or gives no model ID. The call ends if the request uses a private model or a provider resource such as a stored response, file or container. It also ends if the 404 response names a different model in `model` or `model_id`, or a parameter other than `model` in `param`. A structured route or path error, malformed JSON or an unreadable body also ends the call. On a server URL you supply, fallback requires a structured model-not-found signal. Message text alone never decides fallback. To override the order or restrict providers, send `x-tokedex-provider-order` (`providerOrder` in the SDK) or `x-tokedex-provider` (`providers`); see [Choose a provider](/gateway/models#choose-a-provider). For custom routes built with the core package, see [Routes and failover](/sdk/routes-and-failover).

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
