---
title: Gateway quickstart
description: Start the gateway on your own machine, connect a provider, send a first request and see what it cost.
platforms: [docker, npm]
---

# Gateway quickstart

Start the gateway on your machine, send it a first request and see the request's tokens and cost, in a few minutes.

## Start the gateway

:::when platform=npm

Use Node.js 22.23.4+, 24.22.1+ or 26.12.1+ with npm on macOS or Linux. Run this in a trusted directory.

```bash
npx @tokedex/cli gateway run
```

If you already have the CLI, run `tdx gateway run`. The first run installs the matching prebuilt gateway and dashboard in `~/.tokedex-runtime`. Later starts reuse that version. Node runs directly, without checking for Docker.

If an older CLI reports an unknown command on a fresh installation, try `npx --package=@tokedex/cli@latest tdx gateway run`. If the command is still missing, wait for a release that includes it.

For restarts, pin the version you installed. For example, check `npx @tokedex/cli@0.1.12 gateway run --help` first, replacing the version with yours. Only remove `--help` if the CLI shows help for `gateway run`.

Wait for the gateway to print its address after startup. Use that address throughout this guide. Node defaults to `http://127.0.0.1:4000` and keeps the port saved in an existing store. In a second, private terminal, read your master key.

```bash
cat ~/.tokedex/master-key
```

:::

:::when platform=docker

With Docker running locally, start the published image directly. You only need Docker. Check the selected endpoint before starting.

```bash
docker context inspect --format '{{.Endpoints.docker.Host}}'
```

Use a local Unix socket with an absolute path, such as `unix:///var/run/docker.sock`. A remote daemon publishes the port on another machine. The CLI refuses remote endpoints.

```bash
docker run --rm --name tokedex-gateway \
  -p 127.0.0.1:4000:4000 \
  -v tokedex-gateway-data:/home/node/.tokedex \
  -e PRODUCTION=1 -e TOKEDEX_UPDATE_CHECK=off \
  tokedex/gateway:0.1.12
```

If you already have the CLI, `tdx gateway run --docker` uses the image matching your CLI version. Both commands use the same named volume.

Once the gateway is ready, use the address published above (`http://127.0.0.1:4000`). Read your master key in a second, private terminal with the same Docker context and the same `DOCKER_HOST`, `DOCKER_CONTEXT` and `DOCKER_CONFIG` settings.

```bash
docker exec tokedex-gateway cat /home/node/.tokedex/master-key
```

:::

If the port is already in use, stop here. Identify the other service and free the port before retrying. Only sign in after a successful start.

Leave the gateway running in the first terminal. The gateway generates a private key on first start and keeps it out of the log. These commands ignore `.env`. You need a provider API key for your first model request.

## Sign in

1. Open your gateway’s address in a browser on the same machine.
2. Paste the master key and choose **Continue with master key**. The dashboard opens on **Home**.

The master key has full access, so keep it private. To sign in with a password from now on, choose **Create account** in the **Using master key** banner. Do it before you invite anyone, and keep the master key for recovery after that, so the key that can do everything stays out of daily use.

## Send your first request

Follow the **Quick start** card at the top of **Home**:

1. Under **Connect a model provider**, choose your provider, paste its API key and choose **Save key**. The card says the provider is connected.
2. Under **Make your first request**, choose **Create API key & copy cURL**. The card creates an API key, shown only this once, and copies a `curl` command that contains it. Choose **Show key** to see the key and save it.
3. Paste the command into a terminal and run it. If the copy failed, choose **Copy command with key**.

The command includes the key, and your clipboard and shell history can keep it. On a shared machine, use an existing key instead: set `TOKEDEX_API_KEY` in your terminal, then choose **Copy template**, which copies the command without the key.

Use the address you opened, without a trailing slash. Replace the default below if the gateway printed a different address.

```bash
export TOKEDEX_URL='http://127.0.0.1:4000'
curl "${TOKEDEX_URL:?Set the gateway address}/v1/chat/completions" \
  -H "Authorization: Bearer <your-api-key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"{{models.openai}}","messages":[{"role":"user","content":"Say hello in one short sentence."}]}'
```

```json
{"id":"chatcmpl-…","object":"chat.completion","model":"{{models.openai}}","choices":[{"index":0,"message":{"role":"assistant","content":"Hello there!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":14,"completion_tokens":2,"total_tokens":16}}
```

The card fills in a model that your provider serves, such as `{{models.openai}}` for OpenAI. The request calls your provider and can incur charges.

## See what it cost

The Quick start card shows what the request cost. Once the request is served, the card reads **You're set up**, and **See its trace and cost** shows what the request used:

```text
Your first request used 16 tokens (14 in, 2 out), costing <$0.0001.
```

![The Quick start card on Home with all three steps completed, showing the tokens and cost of the first request](/images/dashboard/home-quick-start.png)

Choose **Open its trace →** to open the request in **Observability**, with the provider and model that answered and its **Estimated cost**. If the request is refused or fails, the card says why and how to fix it.

## Check that the gateway is running

```bash
curl -sS "${TOKEDEX_URL:?Set the gateway address}/readyz"
```

```json
{"ok":true,"release":{"environment":"local"},"service":"tokedex"}
```

The check needs no key.

## State and the master key

Press Ctrl+C to stop. Start again with the same command and version to reuse your accounts, API keys and saved provider credentials. Run only one gateway per store.

:::when platform=docker

The container goes away when it stops. Keep the `tokedex-gateway-data` volume. A different volume, including a Compose project's volume, is a separate installation. [Back up the volume](/gateway/backup-restore) before changing the image tag.

:::

:::when platform=npm

The gateway reuses `~/.tokedex`, including state from a local source installation with default settings. If you rely on custom paths, environment variables or external databases, keep your existing launch method. Stop the gateway and back up the whole directory to private, encrypted storage before changing versions.

An unpinned command can select a newer release. Back up the state before upgrading an existing installation.

:::

Follow [Upgrades](/gateway/upgrades) to check the new catalogue and handle changes that need approval.

The gateway answers only on its own machine. Before anyone else uses it, serve it over [HTTPS](/gateway/https). To run it in production, see [Deploy to production](/gateway/deploy).

Next: [Connect your app](/gateway/connect-your-app), [Provider credentials](/gateway/provider-credentials) or [Observability](/gateway/requests-and-sessions).
