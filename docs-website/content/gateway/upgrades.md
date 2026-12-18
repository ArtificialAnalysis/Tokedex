---
title: Upgrades and migrations
description: Move the gateway to a new release, check its model catalogue change before the running gateway stops, approve the change when it asks, and go back when an upgrade fails.
platforms: [kubernetes, docker, npm]
---

# Upgrades and migrations

Move the gateway to a new release with its data intact. Take a [complete backup](/gateway/backup-restore) first: an earlier release cannot always read what a later one wrote, and going back after a database migration needs that backup.

Each release ships its own model catalogue, bringing new models, prices and providers. Before replacing the running gateway, the catalogue check compares the new catalogue with your store, read-only, and reports what the new gateway will do at start-up. On Kubernetes and Docker the running gateway keeps serving during the check; with npm, stop it first and back up the entire `~/.tokedex` directory securely.

:::when platform=kubernetes

Fetch and check out the new release tag from [Releases](https://github.com/ArtificialAnalysis/Tokedex/releases) so you run its chart:

```bash
git fetch https://github.com/ArtificialAnalysis/Tokedex.git tag v<new version> --no-tags
git checkout v<new version>
```

Then run `helm upgrade` with your values and the new image:

```bash
helm upgrade tokedex ./helm/tokedex -n tokedex -f release-values.yaml \
  --set image.tag=<new version> --set image.digest=<new digest, or ""> --wait --timeout 10m
helm test tokedex -n tokedex
```

You need: `kubectl` and Helm 3.17 or later.

Before changing anything, the chart runs the new image's catalogue check. One of three things happens:

- **No approval needed.** The upgrade rolls out, and the new gateway adopts the new catalogue as it starts.
- **Approval needed.** `helm upgrade` fails immediately and the running gateway stays unchanged. Read the review and digest in the check log, then [approve the catalogue change](#approve-a-catalogue-change).
- **Action needed first** (for example, the image is older than the stored catalogue). `helm upgrade` fails immediately; follow the instructions in the log.

Helm 4 prints the check log directly. With Helm 3, run `kubectl -n tokedex logs job/tokedex-catalogue-check` (Helm 3 deletes the Job once the upgrade succeeds).

Always pass `image.digest` alongside `image.tag`: a leftover digest starts the previous image. `--reuse-values` works in place of `-f release-values.yaml`. Once the upgrade succeeds, save the new `image.tag` and `image.digest` in `release-values.yaml`.

With `persistence.accessMode: ReadWriteOncePod`, only the running gateway can mount the claim, so the chart skips the pre-rollout check. The new gateway reviews the catalogue at start-up instead and stops, not ready, if approval is needed.

:::

:::when platform=docker

### Docker run or the CLI

For `docker run` or `tdx gateway run --docker`, record the running release and check the replacement against your volume. Replace `<new version>` with the release number. If you used a different volume, substitute its name.

```bash
docker inspect --format '{{index .Config.Labels "org.opencontainers.image.version"}}' tokedex-gateway
docker pull tokedex/gateway:<new version>
docker run --rm -v tokedex-gateway-data:/home/node/.tokedex tokedex/gateway:<new version> catalogue check
```

After the check passes, stop the old gateway with Ctrl+C. Repeat the [quickstart](/gateway/quickstart) with the new tag, or run `npx @tokedex/cli@<new version> gateway run --docker`. Keep the same volume. For an installation with custom settings, pass the same `-e` flags to the check and the gateway.

### Docker Compose

First note your current release and keep it with your backup:

```bash
docker inspect --format '{{index .Config.Labels "org.opencontainers.image.version"}}' "$(docker compose ps -q gateway | head -n 1)"
```

Then check out the new release tag from [Releases](https://github.com/ArtificialAnalysis/Tokedex/releases) to use its Compose file, and pull, check and start the new image. With `compose.self-host.yaml`, add `-f compose.self-host.yaml` to each `docker compose` command.

```bash
git fetch https://github.com/ArtificialAnalysis/Tokedex.git tag v<new version> --no-tags
git checkout v<new version>
docker compose pull gateway
docker compose run --rm --no-deps gateway catalogue check
docker compose up -d --no-build --wait gateway
```

`docker compose pull` fetches `tokedex/gateway:latest` unless `.env` sets `TOKEDEX_GATEWAY_IMAGE`. For anything beyond a trial, pin `TOKEDEX_GATEWAY_IMAGE=tokedex/gateway:<release>` in `.env` and update it before `pull`. Only `up` replaces the running gateway, and `--no-build` ensures it runs the pulled image rather than building from source.

With several replicas on `compose.self-host.yaml`, keep your `--scale` option on `up`. If the check reports database migrations, stop every replica (`docker compose -f compose.self-host.yaml stop gateway`) before `up` so no older replica runs against the migrated database.

:::

:::when platform=npm

### With the CLI on Node

Stop `tdx gateway run` and back up `~/.tokedex`. Use the same account and home directory in a trusted, empty directory outside any project, with a trusted `PATH`. Choose an exact [release](https://github.com/ArtificialAnalysis/Tokedex/releases). Run this in Bash and enter its number without the leading `v` when prompted.

```bash
read -r -p 'Release number: ' version
```

Use this helper in the same shell for every gateway command below. It runs the matching executable against `~/.tokedex`, ignoring `.env` and inherited settings such as `TOKEDEX_STATE_DIR` and `TOKEDEX_DATABASE_URL`. No checkout is needed.

```bash
gateway_admin() {
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-(preview|alpha|beta|rc)\.[0-9]+)?$ ]] || return 1
  env -i HOME="$HOME" PATH="$PATH" npx --ignore-scripts "@tokedex/gateway@$version" "$@"
}
gateway_admin catalogue check
```

After a successful check, run `npx "@tokedex/cli@${version:?}" gateway run` in another trusted terminal with the same `version` set. Keep this shell for administration. All versions share your state, so restore the backup before reverting after a migration.

### From a source checkout

Stop the gateway, check out the new release tag from [Releases](https://github.com/ArtificialAnalysis/Tokedex/releases), build it and run the catalogue check:

```bash
git fetch https://github.com/ArtificialAnalysis/Tokedex.git tag v<new version> --no-tags
git checkout v<new version>
npm install
npm run build
node --env-file-if-exists=.env typescript/packages/gateway/dist/cli.js catalogue check
npm start
```

The check reads `.env` and `~/.tokedex`, matching `npm start`. If you set `TOKEDEX_STATE_DIR`, pass `--store <state directory>/config.json` to the check; otherwise it reads `~/.tokedex` and can report "Nothing is stored yet".

:::

:::when platform=docker,npm

The check's exit code tells you what to do next:

| Exit code | What the new gateway would do | What to do |
| --- | --- | --- |
| `0` | Start. The catalogue is unchanged, needs no approval, or is approved by `TOKEDEX_CATALOGUE_ACKNOWLEDGE`. Prints model changes when the catalogue changes. | Read the list, then start the new release. |
| `0`, starting with "Cannot check the catalogue yet" | Apply database migrations, then review the catalogue (which can still stop start-up). Scripts see `outcome: "migrates-first"` in `catalogue check --json`. | Confirm you have a backup, then start the new release. |
| `10` | Stop, not ready: the catalogue change needs approval. Prints the model changes, review and digest. | [Approve the change](#approve-a-catalogue-change), or stay on your current release. |
| `11` | Stop, not ready: a person must act first (for example, the image is older than the stored catalogue). | Follow the message. |
| `12` | Refuse to start: `TOKEDEX_DATABASE_MIGRATE` is `check` or `off` and a migration is pending. | Stop the gateway, run the new image's `migrate` command, check again, then start. |

If the check answers `Unknown command`, the target release predates `catalogue check`: skip it and start the new gateway, which reviews the catalogue at start-up and stops if approval is needed.

:::

When migrations are pending, the new gateway applies them before reviewing the catalogue. If that review stops for approval, the gateway stays stopped until you approve it, and going back requires your pre-upgrade backup. With several replicas on Kubernetes, run migrations as a separate step: see [Migrations with several replicas](/gateway/migrations).

## Approve a catalogue change

Read the check output for model, price and router changes, plus any entries the upgrade turns off (run `catalogue preview --json` for the full details). Approve that review using its digest:

:::when platform=kubernetes

```bash
helm upgrade tokedex ./helm/tokedex -n tokedex -f release-values.yaml \
  --set image.tag=<new version> --set image.digest=<new digest, or ""> \
  --set catalogue.acknowledge=<review digest> --wait --timeout 10m
```

A digest never approves any other change, so `catalogue.acknowledge` is safe to leave in your values; a different change stops again with a new digest.

If the pre-rollout check could not run and the new gateway stopped at start-up instead, approve it with the `helm upgrade` command above or in the browser: run the `kubectl port-forward` command printed in the gateway log (the stopped Pod is out of the Service and ingress), sign in as an Owner with a password or the master key (single sign-on is off while stopped), and choose **Approve and start** (re-entering your password or master key). If the log says recovery sign-in is unavailable, use `helm upgrade`.

To decline, keep your current release. If the pre-rollout check stopped the upgrade, nothing changed; if the new gateway stopped at start-up after applying migrations, [restore your pre-upgrade backup](/gateway/backup-restore#restore-into-a-clean-place).

:::

:::when platform=docker,npm

With `gateway run`, read the review and start the new version. If the log offers a recovery page, open the address it prints, sign in as an Owner and choose **Approve and start** only if you accept the changes. The CLI ignores `.env`.

:::

:::when platform=npm

If the page is unavailable, stop the gateway. In the same [CLI shell](#with-the-cli-on-node), run `gateway_admin catalogue preview --json`. Only if you accept the review, set `digest` to its exact digest and run `gateway_admin catalogue apply --acknowledge "${digest:?}"`. Check again before starting.

:::

:::when platform=docker,npm

For Compose or a source checkout, add the digest to `.env`, check again and start the new release.

```bash
TOKEDEX_CATALOGUE_ACKNOWLEDGE=<review digest>
```

The check now exits `0`. A digest never approves any other change, so the variable is safe to leave in `.env`. With `docker run`, pass it with `-e` to both the check and the gateway.

If you started the new release without checking first and it stopped for approval, either set `.env` as above and restart, or (when the log offers the recovery page) open the gateway on its own machine, sign in as an Owner with a password or the master key, and choose **Approve and start**.

To decline, stay on your current release. If the check stopped before start-up, nothing changed.

:::

:::when platform=docker

Pin `TOKEDEX_GATEWAY_IMAGE=tokedex/gateway:<release>` in `.env` and check out your previous release tag again (fetching it as above if needed) so the next `docker compose up` does not start the new image. With `docker run` or the CLI, keep running your existing version.

:::

:::when platform=npm

With the CLI, run the previous pinned version. From source, check out your previous release tag (`git checkout -`), then run `npm install` and `npm start`.

:::

## Check the upgraded gateway

:::when platform=kubernetes

```bash
curl -sS https://gateway.example.com/readyz
kubectl -n tokedex exec deployment/tokedex -- node /app/dist/cli.js catalogue status --json
```

:::

:::when platform=docker

For the quickstart use `docker exec tokedex-gateway node /app/dist/cli.js catalogue status --json` and check `/readyz`. For Compose, run the following commands.

```bash
curl -sS http://127.0.0.1:4000/readyz
docker inspect --format '{{index .Config.Labels "org.opencontainers.image.version"}}' "$(docker compose ps -q gateway | head -n 1)"
docker compose exec gateway node /app/dist/cli.js catalogue status --json
```

The second command prints the new release. If it still prints the earlier one, check `TOKEDEX_GATEWAY_IMAGE` and the checked-out tag.

:::

:::when platform=npm

```bash
curl -sS "${TOKEDEX_URL:?Set the address printed at startup}/readyz"
gateway_admin catalogue status --json
```

:::

1. Confirm the gateway is ready and `data.status.disabled` in the catalogue status is `[]`. Repair or remove any listed entry in **Models & Routing**.
2. Sign in as an Owner and check **Workspaces**, **API keys**, **Providers** and **Models & Routing**.
3. Send one request through each client API your applications use. This calls your provider and can incur charges.

## Recover a failed upgrade

How you go back depends on how far the upgrade went:

- **The check stopped the upgrade.** Nothing changed; keep your current release. See [An upgrade stops or fails](/gateway/troubleshooting#an-upgrade-stops-or-fails).
- **The new release adopted its catalogue and no migration ran.** [Restore the replaced catalogue](/gateway/troubleshooting#go-back-after-an-adopted-upgrade), then start the earlier release.
- **The new release migrated the database.** [Restore your pre-upgrade backup](/gateway/backup-restore#restore-into-a-clean-place).

:::when platform=kubernetes

Read [Roll back with Helm](/gateway/troubleshooting#roll-back-with-helm) before running `helm rollback`.

:::

:::when platform=npm

If no migration ran, stop the gateway. With the [CLI helper](#with-the-cli-on-node) still set to the release that adopted the catalogue, run `gateway_admin catalogue status --json`. Set `backup` to the report's exact `backup` value and `catalogueHash` to the current stored catalogue's hash. Restore it before restarting the previous pinned CLI release.

```bash
gateway_admin catalogue restore --backup "${backup:?}" --acknowledge "${catalogueHash:?}"
```

For a source checkout, use `node --env-file-if-exists=.env typescript/packages/gateway/dist/cli.js` in place of `gateway_admin`. Then check out the earlier release tag and run `npm install` and `npm start`.

:::

## Database migrations

:::when platform=kubernetes

With one replica and the default `postgresql.migrationMode: auto`, the new gateway applies pending migrations as it starts. With several replicas, run them as a separate step: see [Migrations with several replicas](/gateway/migrations).

:::

:::when platform=docker,npm

With Postgres and the default `TOKEDEX_DATABASE_MIGRATE=auto`, the new gateway applies pending migrations as it starts.

:::

## What happens to the model catalogue

A new release compares its catalogue against the stored one (as `catalogue preview` does), adopts it if nothing blocks it, backs up the replaced catalogue and records a change report. The review stops for approval when the update would:

- turn off any saved alias, custom router, custom model or other saved entry
- remove a model named in an API key's model list (removed models reachable only by unrestricted API keys are listed without stopping the upgrade)
- leave a built-in router without members or a plan
- fail to compare catalogues or read keys' model lists

Set `TOKEDEX_CATALOGUE_UPGRADE=review` (or `catalogue.upgrade: review` in the chart) to require approval on every catalogue upgrade.

After an adopted upgrade, the dashboard shows a **The installed catalogue was updated** banner with added, changed and removed model counts. Choose **Review catalogue changes** to inspect per-model changes, price changes, disabled entries and the backup of the replaced catalogue. An organisation Owner or Admin chooses **Acknowledge changes** to dismiss the banner; the new catalogue stays in place. You can view and dismiss the same reports with `catalogue status` and `catalogue acknowledge` in [Gateway commands](/gateway/commands).

## Know when a release is out

The local quickstart disables the daily release check. When enabled, each gateway replica asks GitHub once a day for the newest Tokedex release. When a newer one is out, the dashboard shows organisation Owners and Admins a banner, and its **Help** section names the release for everyone signed in. `tdx doctor` and `tdx auth status` list it under `notices`, and, where `tdx` keeps saved profiles, its other commands print it on stderr at most once a day. The gateway never upgrades itself.

The check reads the latest release from `api.github.com`, then that release's catalogue file from `raw.githubusercontent.com`, to say whether its catalogue change needs a check first. It sends nothing about your gateway: GitHub sees only the replica's address. A gateway built from source doesn't check. Without access to GitHub, the gateway shows nothing and logs one line a day.

:::when platform=kubernetes

To turn the check off, add `--set updateCheck.enabled=false` to `helm upgrade`, or set `updateCheck.enabled: false` in your values.

:::

:::when platform=docker,npm

To turn the check off, set `TOKEDEX_UPDATE_CHECK=off` in the gateway's environment. With Compose, set it in `.env`, then run `docker compose up -d` so the container is recreated with it.

:::
