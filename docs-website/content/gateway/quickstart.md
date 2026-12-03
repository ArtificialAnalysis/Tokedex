---
title: Gateway quickstart
description: Start the gateway on your own machine, connect a provider, send a first request and see what it cost.
platforms: [docker, npm]
---

# Gateway quickstart

Start the gateway on your machine, send it a first request and see the request's tokens and cost, in a few minutes.

:::when platform=docker

```bash
git clone https://github.com/ArtificialAnalysis/Tokedex.git
cd Tokedex
grep -qsE '^[[:space:]]*(export[[:space:]]+)?TOKEDEX_GATEWAY_IMAGE[[:space:]]*[=:]' .env ||
  printf '\n%s\n' 'TOKEDEX_GATEWAY_IMAGE=tokedex/gateway:0.1.0' >> .env
docker compose up --no-build
```

```text
gateway-1  | Gateway is ready. Sign in with this master key:
gateway-1  |
gateway-1  |     <master-key>
gateway-1  |
gateway-1  | Find it as /home/node/.tokedex/master-key. Follow the Quick start on Home after signing in.
```

You need: Docker with Compose, and an API key from a model provider, such as OpenAI, Anthropic or Google. Docker pulls the published image on the first start. Compose reads the image and tag from `.env` on subsequent starts.

Keep the container logs private because they contain the master key.

:::

:::when platform=npm

```bash
git clone https://github.com/ArtificialAnalysis/Tokedex.git
cd Tokedex
npm install
npm start
```

```text
  ● Gateway is up

  Dashboard  http://127.0.0.1:4000/
  API        http://127.0.0.1:4000/v1
  Control    http://127.0.0.1:4000/control

  Master key

    <master-key>

  Saved as ~/.tokedex/master-key. Sign in with it, then follow the Quick start
  on Home.
```

You need a supported Node.js LTS release (see `engines` in [`package.json`](https://github.com/ArtificialAnalysis/Tokedex/blob/main/package.json)) and an API key from a model provider, such as OpenAI, Anthropic or Google. `npm start` builds the gateway and its dashboard first, which takes a few minutes. With pnpm, `pnpm install` and `pnpm start` do the same.

:::

## Sign in

1. Open `http://127.0.0.1:4000` in a browser on the same machine.
2. Paste the master key and choose **Continue with master key**. The dashboard opens on **Home**.

The master key has full access, so keep it private. To sign in with a password from now on, choose **Create account** in the **Using master key** banner. Do it before you invite anyone, and keep the master key for recovery after that, so the key that can do everything stays out of daily use.

## Send your first request

Follow the **Quick start** card at the top of **Home**:

1. Under **Connect a model provider**, choose your provider, paste its API key and choose **Save key**. The card says the provider is connected.
2. Under **Make your first request**, choose **Create API key**. The card's command now holds a new API key, shown this once.
3. Choose **Copy command** and run it in a terminal.

```bash
curl http://127.0.0.1:4000/v1/chat/completions \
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
curl -sS http://127.0.0.1:4000/readyz
```

```json
{"ok":true,"release":{"environment":"local"},"service":"tokedex"}
```

The check needs no key.

## State and the master key

:::when platform=docker

The gateway keeps its state, the master key and the provider keys you save in the `gateway-data` volume. `docker compose down` keeps the volume. To choose your own master key, set `TOKEDEX_MASTER_KEY` to at least 32 characters in a `.env` file in the repository root before the first start.

To back up the volume and rehearse a restore, choose **Docker** under **Run with**. [Backup and restore](/gateway/backup-restore)

> **Important:** Stop the gateway with `docker compose down`, without `-v`. Deleting the volume deletes your accounts, API keys and saved provider keys, and the gateway starts again as a new installation.

If startup asks you to approve a catalogue change, inference and administration are unavailable until recovery completes. Run these commands from your Compose project directory.

1. Check catalogue status (read-only).

   ```bash
   docker compose run --rm --no-deps gateway catalogue status --json
   ```

2. Preview the change (read-only).

   ```bash
   docker compose run --rm --no-deps gateway catalogue preview
   ```

3. Choose how to recover.

   - **Apply if preview succeeds and you accept the change (writes catalogue state).** Review the proposed catalogue, router plan and entries the upgrade will disable. Stop the gateway with `docker compose stop gateway` before running the write command. Replace `<reviewDigest>` with the exact value from preview.

     ```bash
     docker compose run --rm --no-deps gateway catalogue apply --acknowledge '<reviewDigest>'
     ```

   - **Rebuild if preview fails or you decline the reviewed change (writes catalogue state).** Stop the gateway with `docker compose stop gateway` before running the write command. Copy the full rebuild command from the startup log or from the status JSON's `data.status.message`. It already contains the SHA-256 of the stored catalogue bytes, labelled **File digest for rebuild** in Details. The catalogue revision is listed separately.

     ```bash
     docker compose run --rm --no-deps gateway catalogue rebuild --acknowledge '<stored-catalogue-digest>'
     ```

     Rebuild keeps operator settings, keys and users. It backs up the old catalogue and its reports, then replaces the old catalogue routing, detached plan and catalogue overrides with the installed catalogue. Saved operator overrides stay in the operator store. If rebuild fails, stop and keep the status JSON and masked error for support. Remove credentials before sharing them.

4. Start the gateway again with `docker compose start gateway`.

:::

:::when platform=npm

The gateway keeps its state and the master key in `~/.tokedex`. To back it up, stop the gateway and archive that directory with your `.env` if you made one. Keep the archive in private, encrypted storage because it contains credentials.

To upgrade, take a backup, check out the new release, then run `npm install` and `npm start`. The gateway keeps using its saved state.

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

If the new release fails, use the backup to restore the release you ran and its state.

To choose your own master key, set `TOKEDEX_MASTER_KEY` to at least 32 characters in a `.env` file in the repository root before the first start. `.env.example` lists the other settings.

:::

The gateway answers only on its own machine. Before anyone else uses it, serve it over [HTTPS](/gateway/https). To run it in production, see [Deploy to production](/gateway/deploy).

Next: [Connect your app](/gateway/connect-your-app), [Provider credentials](/gateway/provider-credentials) or [Observability](/gateway/requests-and-sessions).
