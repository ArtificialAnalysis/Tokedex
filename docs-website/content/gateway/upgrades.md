---
title: Upgrades and migrations
description: Move the gateway to a new release, apply its database migrations, review what its model catalogue changes, check it, and recover a failed upgrade.
---

# Upgrades and migrations

Move the gateway to a new release with its data intact, and check it before clients return.

```bash
helm upgrade tokedex ./helm/tokedex -n tokedex -f release-values.yaml \
  --set replicaCount=0 --set autoscaling.enabled=false --wait --timeout 10m &&
kubectl -n tokedex wait --for=delete pod --timeout=10m \
  -l app.kubernetes.io/instance=tokedex,app.kubernetes.io/component=gateway
```

After both commands succeed, take a [complete backup](/gateway/backup-restore). The next commands run the migration and start the new release.

```bash
(
  set -o pipefail
  for action in apply check; do
    migration=$(helm template tokedex ./helm/tokedex -n tokedex -f next-values.yaml \
      --set replicaCount=0 --set autoscaling.enabled=false --set "migrationJob.action=$action" \
      --show-only templates/migration-job.yaml | kubectl -n tokedex create -f - -o name) || exit 1
    deadline=$((SECONDS + 600))
    while :; do
      conditions=$(kubectl -n tokedex get "$migration" --request-timeout=10s \
        -o jsonpath='{range .status.conditions[?(@.status=="True")]}{.type}{" "}{end}') || exit 1
      if [[ " $conditions " == *" Failed "* ]] || (( SECONDS >= deadline )); then
        kubectl -n tokedex logs "$migration" || true
        exit 1
      fi
      [[ " $conditions " == *" Complete "* ]] && break
      sleep 2
    done
    kubectl -n tokedex logs "$migration" || exit 1
  done
  helm upgrade tokedex ./helm/tokedex -n tokedex -f next-values.yaml --wait --timeout 10m || exit 1
  helm test tokedex -n tokedex
)
```

The second Job's log ends with no migration pending:

```json
{
  "schemaVersion": "tokedex-gateway.admin.v1",
  "command": "migrate",
  "data": {
    "migrations": {
      "mode": "check",
      "applied": ["0001_state_tables", "…", "alerts/0003_model_budgets"],
      "pending": []
    },
    "preview": null
  }
}
```

`release-values.yaml` holds the running release's values and `next-values.yaml` a copy with the new `image.tag`. Run the commands from the new release's chart. The script starts the new release after both Jobs succeed. It stops and prints the Job log as soon as Kubernetes marks a Job `Failed`, or after ten minutes without completion. Keep the gateway stopped after a failure. Keep the release name, namespace, Secret references and claim unchanged in `next-values.yaml`.

You need: `kubectl`, Helm 3.17 or later, whose built-in Kubernetes version meets the chart's minimum, a release with Postgres and `postgresql.migrationMode: check` in `next-values.yaml`, a maintenance window, and a [complete backup](/gateway/backup-restore) taken with the release you run now.

## Prepare an upgrade

1. Read what the new release changes.
2. Rehearse on a backup [restored into a clean place](/gateway/backup-restore#restore-into-a-clean-place): upgrade it, then test the client APIs and features your applications use, including a streamed response and a follow-up turn.
3. Block new client traffic before you stop the gateway.

Time the migration Job in your rehearsal, so you know how long a maintenance window to book. Pin `image.digest` in `next-values.yaml` as well as the tag, so production runs the exact build you rehearsed.

## Database migrations

`postgresql.migrationMode` decides what a starting gateway does with pending migrations: `auto`, the default, applies them, and `check` refuses to start while one is pending. With several replicas, use `check` and apply migrations as a step, so no replica of the earlier release runs against a migrated database. Keep `check` in your values after the upgrade, so the next one is a deliberate step too. The migration Job needs Postgres, `replicaCount: 0` and autoscaling off; the chart refuses to render it otherwise.

With `auto` and one replica on a `ReadWriteOnce` claim, `helm upgrade` with `next-values.yaml` is the whole upgrade: the chart stops the old Pod, and the new one applies the migrations as it starts.

A release without Postgres keeps its state on the claim and runs no migration command. Run `helm upgrade` with `next-values.yaml`, then `helm test`.

## Models the new catalogue turns off

Each release carries its own model catalogue. A change to the built-in router plan can require your approval before the gateway becomes ready. If the new catalogue drops a model that one of your routers or model IDs points to, the gateway turns that entry off and logs an `operator_entry_disabled` event for it.

In your rehearsal, and again after the upgrade, list the entries that are off. The command is read-only and calls no provider.

```bash
kubectl -n tokedex exec deployment/tokedex -- node /app/dist/cli.js catalogue status --json
```

`data.status.disabled` lists them, and is `[]` when there are none.

Repair or remove each entry in **Models & Routing**.

## Check the upgraded gateway

```bash
curl -sS https://gateway.example.com/readyz
kubectl -n tokedex logs deployment/tokedex | grep 'State backends'
kubectl -n tokedex get deployment tokedex -o jsonpath='{.spec.template.spec.containers[0].image}'
```

```json
{"ok":true,"release":{"environment":"local"},"service":"tokedex"}
```

1. Check that the gateway is ready and that the `State backends` line names the storage you expect.
2. Sign in as an Owner and check **Workspaces**, **API keys**, **Providers** and **Models & Routing**, and that **Usage** and **Observability** still show earlier activity.
3. Send one request through each client API your applications use. It calls your provider and can incur charges.
4. Let clients back in.

Then make the new values the running values, so every later `helm upgrade` keeps the new image:

```bash
mv next-values.yaml release-values.yaml
```

## Recover a failed upgrade

If the startup log says catalogue recovery is required, inference and administration are unavailable. Keep clients blocked and keep the logs of the failed run. Remove the master key and other secrets before sharing diagnostics.

1. Check catalogue status (read-only). Set `values=next-values.yaml` and open the maintenance container. [Run a gateway command while the gateway is stopped](/gateway/recover-access#run-a-gateway-command-while-the-gateway-is-stopped)

   ```bash
   kubectl -n tokedex exec deployment/tokedex -- node /app/dist/cli.js catalogue status --json
   ```

2. If the startup log asks for approval, preview the change (read-only).

   ```bash
   kubectl -n tokedex exec deployment/tokedex -- node /app/dist/cli.js catalogue preview
   ```

3. Choose how to recover.

   - **Apply if preview succeeds and you accept the change (writes catalogue state).** Review the proposed catalogue, router plan and entries the upgrade will disable. When a detailed comparison is unavailable, the model and key change lists are `null`. Run the write command in the maintenance container with the gateway stopped. Replace `<reviewDigest>` with the exact value from preview.

     ```bash
     kubectl -n tokedex exec deployment/tokedex -- node /app/dist/cli.js catalogue apply --acknowledge '<reviewDigest>'
     ```

   - **Rebuild if preview fails or you decline the reviewed change (writes catalogue state).** Use this path too when startup calls for a rebuild directly. Run the write command in the maintenance container with the gateway stopped. Copy the full rebuild command from the startup log or from the status JSON's `data.status.message`. It already contains the SHA-256 of the stored catalogue bytes, labelled **File digest for rebuild** in Details. The catalogue revision is listed separately.

     ```bash
     kubectl -n tokedex exec deployment/tokedex -- node /app/dist/cli.js catalogue rebuild --acknowledge '<stored-catalogue-digest>'
     ```

     Rebuild keeps operator settings, keys and users. It backs up the old catalogue and its reports, then replaces the old catalogue routing, detached plan and catalogue overrides with the installed catalogue. Saved operator overrides stay in the operator store. If rebuild fails, stop and keep the status JSON and masked error for support. Remove credentials before sharing them.

4. Start the repaired gateway and check it before unblocking clients. For other failures, deploy a corrected release or restore the pre-upgrade backup with the release and Secrets it was taken with.

An earlier release cannot always read state that a later one wrote, so a restore is the way back. Keep the pre-upgrade backup until you are sure you will not need to go back. Never delete the gateway's claim to clear an upgrade error: it holds keys nothing else can rebuild.

> **Warning:** `helm rollback` changes Kubernetes resources only. It leaves the database migrated, and an earlier release must not run against it. Restore the whole backup instead.

Next: [Backup and restore](/gateway/backup-restore), [Troubleshooting](/gateway/troubleshooting) or [Recover dashboard access](/gateway/recover-access).
