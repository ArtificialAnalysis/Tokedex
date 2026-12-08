---
title: Migrations with several replicas
description: Apply a release's database migrations as a step of the upgrade, with every gateway replica stopped, when the gateway runs more than one replica on Postgres.
---

# Migrations with several replicas

Apply database migrations as a step of the upgrade, so no replica of the earlier release runs against a migrated database. Set `postgresql.migrationMode: check` in your values and keep it there: a starting gateway then refuses to run while a migration is pending, and the chart's catalogue check stops `helm upgrade` before Helm replaces the running gateway with one that would refuse to start.

With one replica and the default `postgresql.migrationMode: auto`, you do not need this page: the new gateway applies the migrations as it starts. See [Upgrades and migrations](/gateway/upgrades).

You need: Postgres, `kubectl` and Helm access to the release, here `tokedex` in the namespace `tokedex` with the values it runs in `release-values.yaml`, and a maintenance window. Copy `release-values.yaml` to `next-values.yaml` and set the new `image.tag` and `image.digest` there.

## Stop the gateway and back up

Block client traffic and stop every replica. The migration Job needs `replicaCount: 0` and autoscaling off; the chart refuses to render it otherwise.

```bash
helm upgrade tokedex ./helm/tokedex -n tokedex -f release-values.yaml \
  --set replicaCount=0 --set autoscaling.enabled=false --wait --timeout 10m &&
kubectl -n tokedex wait pod -l app.kubernetes.io/name=tokedex,app.kubernetes.io/instance=tokedex,app.kubernetes.io/component=gateway --for=delete --timeout=10m
```

Then take a [complete backup](/gateway/backup-restore) without its last `helm upgrade` line, which would start the gateway again. Keep it stopped.

## Migrate and start the new release

The script first checks that the release wants no replicas and that no gateway Pod remains, and stops if either is not so.

```bash
(
  set -o pipefail
  replicas=$(kubectl -n tokedex get deployment tokedex -o jsonpath='{.spec.replicas}') || exit 1
  pods=$(kubectl -n tokedex get pods -o name \
    -l app.kubernetes.io/name=tokedex,app.kubernetes.io/instance=tokedex,app.kubernetes.io/component=gateway) || exit 1
  if [[ "$replicas" != 0 || -n "$pods" ]]; then
    echo "Stop every gateway replica first: the release wants $replicas, and these remain: $pods" >&2
    exit 1
  fi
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

The script stops and prints the Job log as soon as Kubernetes marks a Job `Failed`, or after ten minutes without completion; keep the gateway stopped after a failure. The final `helm upgrade` runs the catalogue check after the migration, so a change that needs approval stops it there with the gateway still stopped: add `--set catalogue.acknowledge=<review digest>`, as [Approve a catalogue change](/gateway/upgrades#approve-a-catalogue-change) shows, and run that `helm upgrade` again. The second Job's log ends with no migration pending:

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

When the gateway is ready, make `next-values.yaml` your `release-values.yaml`, so every later `helm upgrade` keeps the new image, then [check the upgraded gateway](/gateway/upgrades#check-the-upgraded-gateway).

Next: [Upgrades and migrations](/gateway/upgrades), [Backup and restore](/gateway/backup-restore) or [Troubleshooting](/gateway/troubleshooting).
