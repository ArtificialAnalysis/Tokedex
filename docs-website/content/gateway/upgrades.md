---
title: Upgrades and migrations
description: Move the gateway to a new release, check its model catalogue change before the running gateway stops, approve the change when it asks, and go back when an upgrade fails.
platforms: [kubernetes, docker, npm]
---

# Upgrades and migrations

Move the gateway to a new release with its data intact. Keep a complete backup so you can [restore your data](#restore-a-backup) if the earlier release cannot read the migrated store.

Each release ships its own model catalogue, bringing new models, prices and providers. Before replacing the running gateway, the catalogue check compares the new catalogue with your store, read-only, and reports what the new gateway will do at start-up. The gateway can keep serving during the dashboard check. For a manual upgrade, follow the shutdown and backup steps for your installation below.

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

For a local Node gateway started with the CLI, leave its terminal open. Sign in as the organisation Owner or with the master key. If **Check for updates** is unavailable, follow the manual steps below.

1. Open **Help → Gateway updates → Check for updates**. The launcher contacts the public npm registry, downloads the latest stable gateway if newer and compares the catalogue with your local store.
2. Review the release notes and model counts. **Upgrade now** appears only when the check confirms the gateway can start without a separate decision. For a conflict or an unavailable check, follow the manual steps below.
3. Choose **Upgrade now** when you can pause requests. The launcher stops the gateway, repeats the check and copies your local store to a private backup under `~/.tokedex-runtime` before starting the selected release.
4. Wait for **Reconnected** and choose **Reload dashboard**. Keep the backup path printed in the terminal private. For future starts, use the exact CLI version shown after the upgrade.

The gateway software and model catalogue ship together. A software-only upgrade keeps your catalogue. A release with new models or prices updates both. The launcher leaves your installed CLI in place.

Before upgrading, record the running gateway version and save the [recovery steps](#restore-a-backup) outside the dashboard. The local manual goes offline when the gateway stops.

For a manual upgrade, stop `tdx gateway run` and back up `~/.tokedex`. Use the same account and home directory in a trusted, empty directory outside any project, with a trusted `PATH`. Choose an exact [release](https://github.com/ArtificialAnalysis/Tokedex/releases). Run this in Bash and enter its number without the leading `v` when prompted.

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

Read the check output for model, price and router changes, plus any entries the upgrade turns off. Run `catalogue preview --json` for the full details.

If the gateway stops at start-up and offers a recovery page, sign in as an Owner using the address in the start-up log.

1. Open **Review upgrade** and expand the affected models, routers and API keys.
2. Open **Compare models** for each conflicting custom model. Choose **Stop and resolve** to keep the change pending, or **Disable saved model** to let the catalogue take over the model ID. A saved model can also lose its provider.
3. Check the **Recovery plan** and your complete backup. Choose **Approve and start** only when you accept every change. The gateway saves the previous catalogue and attempts to start.

If the gateway can prepare a review but cannot list the model changes, the impact is unknown. Approve only if you accept that uncertainty.

If you see **Review unavailable**, the gateway recognises the stored catalogue but could not prepare a review. There is nothing to approve. Check your saved settings and choose **Retry review**. This reads the store again without applying changes. If the problem persists or you cannot sign in, [recover the previous installation](#recover-a-failed-upgrade).

When the check produces a review, you can also apply it using its exact digest.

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

With `gateway run`, start the selected version and follow the browser steps above. The CLI ignores `.env`.

:::

:::when platform=npm

If recovery sign-in is unavailable and the check produced a review, stop the gateway. In the same [CLI shell](#with-the-cli-on-node), run `gateway_admin catalogue preview --json`. Only if you accept the review, set `digest` to its exact digest and run `gateway_admin catalogue apply --acknowledge "${digest:?}"`. Check again before starting.

:::

:::when platform=docker,npm

For Compose or a source checkout, add the digest to `.env`, check again and start the new release.

```bash
TOKEDEX_CATALOGUE_ACKNOWLEDGE=<review digest>
```

The check now exits `0`. A digest never approves any other change, so the variable is safe to leave in `.env`. With `docker run`, pass it with `-e` to both the check and the gateway.

If the new release stops for approval at start-up, you can follow the browser steps above instead.

To decline, stay on your current release. If the check stopped before start-up, nothing changed.

:::

:::when platform=docker

Pin `TOKEDEX_GATEWAY_IMAGE=tokedex/gateway:<release>` in `.env` and check out your previous release tag again (fetching it as above if needed) so the next `docker compose up` does not start the new image. With `docker run` or the CLI, keep running your existing version.

:::

:::when platform=npm

With the CLI, run the previous pinned version. From source, check out your previous release tag (`git checkout -`), then run `npm install` and `npm start`.

:::

## Check the upgraded gateway

Return to the open review and choose **Verify upgrade**. **Reconnected** means the gateway answered ready and reported the selected version with its matching catalogue. Choose **Reload dashboard** to see the running release and any catalogue change report.

If you closed the manual review, open **Help → Gateway updates → Verify gateway** to check the running release. Compare its version with the release you intended to install. For a rollout, check every replica.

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

If an older gateway detects that a newer release replaced its catalogue, open its local address in a browser. Select your installation and check your records for the exact release that upgraded the store. Use the same settings and storage to run that release, or open **View recovery options** to restore a compatible backup. The page only shows instructions.

How you go back depends on how far the upgrade went.

- **The check stopped the upgrade.** Nothing changed; keep your current release. See [An upgrade stops or fails](/gateway/troubleshooting#an-upgrade-stops-or-fails).
- **The new release adopted its catalogue and no migration ran.** [Restore the replaced catalogue](/gateway/troubleshooting#go-back-after-an-adopted-upgrade), then start the earlier release.
- **The new release migrated the database.** [Restore your pre-upgrade backup](#restore-a-backup).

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

## Restore a backup

:::when platform=kubernetes,docker

Follow [Back up and restore](/gateway/backup-restore#restore-into-a-clean-place) for your installation. For a local Node gateway, select **npm** under **Run with**.

:::

:::when platform=npm

For a managed Node upgrade, use the exact `~/.tokedex-runtime/backup-…/store` path printed by the launcher. This private snapshot includes keys, settings and databases. Restoring it discards later changes from the active store and can reactivate revoked keys and sessions.

1. Block client traffic. Stop the launcher with Ctrl+C, wait for it to exit and stop every other writer to `~/.tokedex`, including automatic restarts.
2. Confirm the snapshot belongs to this upgrade. Never use `.incomplete`, a catalogue-only backup or a directory chosen by date alone.
3. Run this in Bash as the original gateway user with the same home directory, without `sudo`. Enter only the directory name starting with `backup-`. The commands copy the whole snapshot into a fresh directory, then move the failed store aside.

```bash
(
  set -eu
  umask 077
  read -r -p 'Backup directory name: ' name
  [[ $name =~ ^backup-[a-zA-Z0-9]+$ ]]
  cache="$HOME/.tokedex-runtime"
  snapshot="$cache/$name/store"
  live="$HOME/.tokedex"
  for dir in "$cache" "$cache/$name" "$snapshot" "$live"; do
    [[ -d $dir && -O $dir && ! -L $dir ]]
  done
  [[ -f $snapshot/events/manifest.json ]]
  unsafe=$(find "$snapshot" ! -type d ! -type f -print)
  [[ -z $unsafe ]]
  work=$(mktemp -d "$HOME/.tokedex-restore.XXXXXX")
  cp -RP "$snapshot" "$work/restored"
  find "$work/restored" -type d -exec chmod 700 {} +
  find "$work/restored" -type f -exec chmod 600 {} +
  mv "$live" "$work/failed"
  mv "$work/restored" "$live"
  printf 'Previous store saved in ~/%s/failed\n' "${work##*/}"
)
```

If any step fails, stop. Keep both copies private. If the last move failed, the previous store is in `failed` under the new `~/.tokedex-restore.…` directory. Never start with a missing or partially restored store.

**If there is no backup**, leave the store in place. If the launcher confirms it stopped before switching, restart the original release below. If the newer gateway may have written data, keep a private copy of the stopped store and use the last release that wrote it or recover a compatible full backup. Avoid starting an older release against migrated data.

Start from a trusted empty directory with a trusted `PATH`. Enter the exact gateway version running immediately before the upgrade, without the leading `v`. The matching CLI and gateway must already be cached for this offline start.

```bash
(
  set -eu
  read -r -p 'Original release number: ' original
  [[ $original =~ ^[0-9]+\.[0-9]+\.[0-9]+(-(preview|alpha|beta|rc)\.[0-9]+)?$ ]]
  [[ -f "$HOME/.tokedex/events/manifest.json" && -d "$HOME/.tokedex-runtime/$original" ]]
  env -i HOME="$HOME" PATH="$PATH" npx --offline --ignore-scripts "@tokedex/cli@$original" gateway run
)
```

If a package is missing, obtain that exact release before retrying. In another Bash terminal, enter the loopback address printed at start-up without a trailing slash. Use an API key that was active at backup time. Both checks should return `200` without calling a provider or displaying the key.

```bash
(
  set +x
  read -r -p 'Gateway address: ' TOKEDEX_URL
  [[ $TOKEDEX_URL =~ ^http://127\.0\.0\.1:[0-9]+$ ]] || exit 1
  curl -q --noproxy '*' -fsS -o /dev/null -w '%{http_code}\n' "$TOKEDEX_URL/readyz" || exit 1
  unset key
  read -rs -p 'API key: ' key || exit 1
  printf '\n'
  printf 'Authorization: Bearer %s\n' "$key" |
    curl -q --noproxy '*' -fsS -o /dev/null -w '%{http_code}\n' -H @- "$TOKEDEX_URL/v1/models"
)
```

Sign in as an Owner, confirm the original version and review **API keys**, **Workspaces** and **Spend & budgets**. Reapply revocations and access changes before reopening traffic. Keep the snapshot and failed store until you have verified recovery.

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

The local quickstart disables the daily release check. When enabled, each gateway replica asks GitHub once a day for the newest Tokedex release. When a newer one is out, the dashboard shows organisation Owners and Admins a banner, and its **Help** section names the release for everyone signed in. `tdx doctor` and `tdx auth status` list it under `notices`, and, where `tdx` keeps saved profiles, its other commands print it on stderr at most once a day. An update notice leaves your gateway running until you choose to upgrade.

The daily check is optional. Source builds skip it. If GitHub is unreachable, the gateway keeps the last successful result and logs at most once a day. The check reads release information from `api.github.com` and the list of supported catalogues from `raw.githubusercontent.com`. GitHub sees the replica’s address. Your model inventory, API keys and settings stay local.

:::when platform=kubernetes

To turn the check off, add `--set updateCheck.enabled=false` to `helm upgrade`, or set `updateCheck.enabled: false` in your values.

:::

:::when platform=docker,npm

To turn the check off, set `TOKEDEX_UPDATE_CHECK=off` in the gateway's environment. With Compose, set it in `.env`, then run `docker compose up -d` so the container is recreated with it.

:::

### Review a gateway upgrade

You can review upgrades as an organisation Owner or Admin or with the master key. When there’s no release notice, open **Help → Gateway updates** to see the check status and the upgrade guide.

1. On **Home**, choose **Review upgrade** to compare the running and available versions and open the **Release notes**. **Remind me later** hides the notice for this release in this browser for 24 hours. **Help → Review upgrade** stays available.
2. For a manual upgrade, choose how you normally start Tokedex. Enter the exact stable release if asked. Read the **Recovery plan**. Copy each command from its step and run it in your terminal. To ask a coding agent, open **Preview prompt** and choose **Copy prompt for your agent**. Nothing is sent automatically.
3. Check the release against your storage before switching. Only this local comparison can tell you how it affects your models and access.

If the recovery page says your catalogue needs a newer gateway, it offers the same two choices. Use the release that last upgraded your store. If you are unsure which release to run, check the previous installation or use the prompt to help identify it. Keep the same storage and settings.
