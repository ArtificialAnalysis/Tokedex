---
title: Troubleshooting
description: Find the symptom you see on a running gateway, its cause and the fix, and what to put in a report.
platforms: [kubernetes, docker]
---

# Troubleshooting

Find what is wrong with a running gateway from its status and start-up log. Read both before changing anything: most failures name their cause there.

:::when platform=kubernetes

```bash
kubectl -n tokedex get pods -l app.kubernetes.io/instance=tokedex,app.kubernetes.io/component=gateway
kubectl -n tokedex logs deployment/tokedex
kubectl -n tokedex port-forward svc/tokedex 4000:4000 &
curl -sS http://127.0.0.1:4000/readyz
```

:::

:::when platform=docker

```bash
docker ps -a --filter name=tokedex-gateway
docker logs tokedex-gateway
curl -sS http://127.0.0.1:4000/readyz
```

:::

```json
{"ok":true,"release":{"environment":"local"},"service":"tokedex"}
```

:::when platform=kubernetes

You need: `kubectl` access to the release (here `tokedex` in namespace `tokedex`). For request errors, see [Errors, limits and request IDs](/gateway/errors-and-limits).

:::

:::when platform=docker

For the [Gateway quickstart](/gateway/quickstart), read the foreground log if the container has already stopped. With Compose, run `docker compose ps -a` and `docker compose logs gateway` from the project directory. For request errors, see [Errors, limits and request IDs](/gateway/errors-and-limits).

:::

## The gateway is not ready

:::when platform=kubernetes

The Pods are `Running` but not ready, and `/readyz` returns `503` listing what the gateway cannot reach:

```json
{"ok":false,"release":{"environment":"local"},"service":"tokedex","unavailable":["redis"]}
```

| `unavailable` lists | Fix |
| --- | --- |
| `postgres` or `redis` | Check that the store is up and reachable from the cluster. Redis needs persistence on and the `noeviction` memory policy. |
| `catalogue_out_of_sync` | This replica cannot load the catalogue another stored, usually because it runs an earlier release. Finish the [upgrade](/gateway/upgrades). |

Pods become ready once the store answers without needing a restart, so fix the store rather than restarting Pods. A Pod not ready within five minutes of starting is restarted.

:::

:::when platform=docker

`docker compose ps` shows `(health: starting)` or `(unhealthy)`. A gateway on its own volume is ready as soon as it listens, so read the start-up log as in [The gateway keeps restarting](#the-gateway-keeps-restarting).

:::

## The gateway keeps restarting

:::when platform=kubernetes

The Pod shows `Error` or `CrashLoopBackOff`. Read the failed run with `kubectl -n tokedex logs <pod-name> --previous` before deleting the Pod: a replacement Pod does not keep the earlier log.

:::

:::when platform=docker

`docker compose ps -a` shows the gateway as `Restarting`, or `Exited` after three restarts. Read `docker compose logs gateway`.

:::

The log ends with `gateway: startup failed` and the reason:

| Reason in the log | Fix |
| --- | --- |
| A database connection error, such as `password authentication failed` | Fix the connection string and restart: the gateway reads secrets only at start. |
| `the database schema is behind this gateway: pending migration(s) …` | Apply the migrations; see [Migrations with several replicas](/gateway/migrations). |
| `a running gateway owns this store` | Another gateway runs on the same state. Stop every replica, then start them together. |
| The master key, the password pepper, `Failed to open the stored credential`, or `invalid configuration document` | Follow [Recover dashboard access](/gateway/recover-access). |
| `the unwritten spend in … could not be written to the spend ledger` | Check the database connection and keep the files in `state/spend-unwritten`: they hold uncounted spend. |

Stop every replica before running a gateway write command on the same state: write commands refuse while a gateway runs. See [Run a gateway command while the gateway is stopped](/gateway/recover-access#run-a-gateway-command-while-the-gateway-is-stopped).

## The dashboard will not open

Check first that the gateway is ready. Then:

- **You are on another computer.** [[platform kubernetes=The gateway answers other computers only at its public URL, through the ingress | docker=The quickstart's gateway answers only on the machine that runs it]]. To serve other computers, [deploy it](/gateway/deploy) over [HTTPS](/gateway/https).
- **The browser shows "This gateway does not answer to that address" (HTTP 421).** Set the public URL to the address you open; see [The dashboard refuses the address](/gateway/recover-access#the-dashboard-refuses-the-address).
- **The page opens but sign-in fails.** See [A person cannot sign in](/gateway/recover-access#a-person-cannot-sign-in), or [Single sign-on](/gateway/single-sign-on) for an identity provider.

## No models appear

**Playground** and `GET /v1/models` list only models the API key can call.

1. Open **Providers**. Any provider showing **Not configured** needs a credential; see [Provider credentials](/gateway/provider-credentials).
2. Open the model in **Models & Routing**. **Routing by API format** must list your client API, with **Accept requests** and **Show in model list** selected.
3. Check that the key and its workspace may call the model; see [Model access and limits](/gateway/model-access-and-limits).
4. In **Playground**, choose **Refresh models** after changing a key or credential.

## Traces or prompt text are missing

- **A request is not in Observability.** Check that recording reports `ok` ([Check that recording works](/gateway/recording-and-retention#check-that-recording-works)), then check the time range and selected workspace in the sidebar. Requests sent with `x-tokedex-trace: false` are not recorded.
- **The page reads "Observability store disabled".** Choose **Enable observability**, then restart the gateway.
- **A trace reads "Text not captured".** Text capture is off on the gateway, or the request did not opt in; see [What the gateway records](/gateway/recording-and-retention).

## An upgrade stops or fails

:::when platform=kubernetes

Read the pre-upgrade check log. Helm 4 prints it directly; with Helm 3 or after a timeout:

```bash
kubectl -n tokedex logs job/tokedex-catalogue-check
kubectl -n tokedex describe pod -l job-name=tokedex-catalogue-check
```

| What you see | Cause and fix |
| --- | --- |
| A review and its digest | The catalogue change needs approval: [approve it](/gateway/upgrades#approve-a-catalogue-change) or stay on your current release. |
| `postgresql.migrationMode is check` | A migration is pending: apply it first as in [Migrations with several replicas](/gateway/migrations). |
| Helm times out with no log, and Pod events show `FailedScheduling` or `FailedAttachVolume` | The check Pod could not start or attach the `ReadWriteOnce` claim (`Multi-Attach`). The check prefers the running gateway's node (even if cordoned), then falls back to your values' placement — for example, if your values no longer tolerate a taint on that node. Fix what the events name, or scale the gateway to zero first and re-run `helm upgrade`. |

The running gateway is unchanged in every case. Never delete the gateway's claim to clear an upgrade error: it holds keys nothing else can rebuild.

The chart skips the pre-rollout check with `persistence.accessMode: ReadWriteOncePod` (which only the running gateway can mount) or `--no-hooks`. The new gateway reviews the catalogue at start-up instead and stops, not ready, if approval is needed; [Approve a catalogue change](/gateway/upgrades#approve-a-catalogue-change) shows both ways to approve it.

### Roll back with Helm

`helm rollback` reverts Kubernetes resources only — it leaves the database migrated and the new catalogue in the store. It runs the target revision's catalogue check, blocking rollback to an image older than the stored catalogue before anything changes. Because the check does not detect a database migrated by a later release, [restore your pre-upgrade backup](/gateway/backup-restore#restore-into-a-clean-place) instead of rolling back after a migration.

:::

:::when platform=docker

Run the new image's catalogue check before `docker compose up`, as [Upgrades](/gateway/upgrades) shows: if it stops, the running gateway is unchanged. A gateway started without the check reviews the catalogue at start-up and stops, not ready, with the review and approval instructions in its log.

:::

### Go back after an adopted upgrade

An earlier release cannot start on a catalogue adopted by a newer one. If the new release migrated the database, [restore your pre-upgrade backup](/gateway/backup-restore#restore-into-a-clean-place) instead.

Otherwise, restore the replaced catalogue that the gateway saved as `<catalogue>.replaced-<hash>` (named in the upgrade report's `backup` field). Using the currently installed release with every gateway stopped, run `catalogue restore` with two values from `catalogue status --json`: `backup` and `catalogueHash` (the SHA-256 of the currently stored catalogue). It refuses without changing anything if the backup is unrecognised or corrupted, if the stored catalogue changed since you read `catalogueHash`, or if that backup is already active. It also saves the catalogue it replaces as another `replaced-<hash>` backup so you can undo the restore.

:::when platform=kubernetes

Run `catalogue status --json` and `catalogue restore` using [Run a gateway command while the gateway is stopped](/gateway/recover-access#run-a-gateway-command-while-the-gateway-is-stopped), then start the earlier image with `helm upgrade` (passing its `image.tag` and `image.digest`) and save them in `release-values.yaml`.

:::

:::when platform=docker

Run the restore with the current image, then start the earlier one:

```bash
docker compose stop gateway
docker compose run --rm --no-deps gateway catalogue status --json
docker compose run --rm --no-deps gateway catalogue restore --backup '<backup>' --acknowledge <catalogueHash>
TOKEDEX_GATEWAY_IMAGE=tokedex/gateway:<earlier tag> docker compose up -d --no-build gateway
```

Save `TOKEDEX_GATEWAY_IMAGE` to the earlier tag wherever you configure it so later restarts do not load the newer image.

:::

## A restored or upgraded gateway will not start

Keep clients away, read the start-up log and save a copy (a catalogue fix needs the command it prints). Check that:

- The gateway runs the release that took the backup (restore first, then upgrade).
- Every part of the backup is restored, including the gateway's secrets.
- No migration is pending and the stored catalogue is in sync; see [An upgrade stops or fails](#an-upgrade-stops-or-fails).

Never delete the [[platform kubernetes=claim | docker=volume]] to get past an error: it holds keys nothing else can rebuild.

## Report a problem

[Open an issue on GitHub](https://github.com/ArtificialAnalysis/tokedex/issues/new) to report a bug, request a feature or flag a docs issue. In the dashboard, **Help → Open an issue on GitHub** pre-fills the release and browser details. Tokedex does not accept pull requests; see [Contributing](https://github.com/ArtificialAnalysis/tokedex/blob/main/CONTRIBUTING.md).

Include the [[platform kubernetes=image tag | docker=commit of your clone]], the client API, a minimal request, the HTTP status, the error body, the `x-request-id` response header and the start-up log. Remove keys, provider credentials and sensitive text first: issues are public, and the start-up log can print the master key. Report security issues privately as described in [SECURITY.md](https://github.com/ArtificialAnalysis/tokedex/blob/main/SECURITY.md).

Next: [Recover dashboard access](/gateway/recover-access), [Upgrades and migrations](/gateway/upgrades) or [Gateway commands](/gateway/commands).
