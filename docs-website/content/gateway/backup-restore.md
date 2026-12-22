---
title: Backup and restore
description: Back up the gateway's state, restore it into a clean place, and check the result before clients return.
platforms: [kubernetes, docker]
---

# Backup and restore

Take one backup that brings back the whole gateway: its people, keys, settings, spend and the provider credentials it holds.

:::when platform=docker

Use the local-storage commands for the Docker image quickstart or `compose.yaml`. Use the Postgres and Redis commands for `compose.self-host.yaml`. Block new client traffic, wait for requests to finish, and keep the backup on private, encrypted storage.

### Back up local storage

```bash
umask 077
container=tokedex-gateway
volume=$(docker inspect --format '{{range .Mounts}}{{if and (eq .Type "volume") (eq .Destination "/home/node/.tokedex")}}{{.Name}}{{end}}{{end}}' "$container")
test -n "$volume" &&
  mkdir tokedex-backup &&
  docker inspect --format '{{.Image}}' "$container" > tokedex-backup/image-id &&
  docker inspect --format '{{index .Config.Labels "org.opencontainers.image.version"}}' "$container" > tokedex-backup/release &&
  docker stop "$container" &&
  docker run --rm --network none -v "$volume:/source:ro" alpine:3.20 \
    tar -czf - -C /source . > tokedex-backup/state.tgz &&
  if docker inspect "$container" >/dev/null 2>&1; then docker start "$container"; fi
```

Run this while the quickstart gateway is running. With `--rm`, stopping the gateway removes its container. After the backup, repeat the same launch command to start it again. A retained container restarts automatically after a successful backup. If the backup fails, restart the gateway and retry with a fresh backup directory.

With Compose, run `docker compose ps --all -q gateway` from the project directory and use that container ID for `container`. The command discovers the actual volume name, including any Compose project prefix.

### Back up Postgres and Redis

Run from the Compose project directory with your usual environment. These commands stop every gateway replica, dump Postgres, and stop Redis before archiving its append-only files and the gateway volumes.

```bash
(
  set -eu
  umask 077
  shared() { docker compose -f compose.self-host.yaml "$@"; }
  gateway=$(shared ps -q gateway | head -n 1)
  test -n "$gateway"
  project=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$gateway")
  mkdir tokedex-shared-backup
  docker inspect -f '{{.Image}}' "$gateway" > tokedex-shared-backup/image-id
  docker inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$gateway" > tokedex-shared-backup/release
  shared stop gateway
  shared exec -T postgres sh -ec 'pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
    > tokedex-shared-backup/postgres.dump
  shared exec -T redis redis-cli SAVE
  shared stop redis
  for name in state-data kek-data auth-data spend-unwritten redis-data; do
    volume="${project}_${name}"
    docker volume inspect "$volume" > /dev/null
    docker run --rm --network none -v "$volume:/source:ro" alpine:3.20 \
      tar -czf - -C /source . > "tokedex-shared-backup/$name.tgz"
  done
  shared start --wait redis gateway
)
```

Use the same Compose project options you normally pass to `docker compose`. If a step fails while the services are stopped, restart them with `docker compose -f compose.self-host.yaml start --wait redis gateway`, then retry with a fresh backup directory.

:::

:::when platform=kubernetes

```bash
(
  set -euo pipefail
  umask 077
  backup="tokedex-backup-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir "$backup"
  helm upgrade tokedex ./helm/tokedex -n tokedex -f release-values.yaml \
    --set replicaCount=0 --set autoscaling.enabled=false --wait --timeout 10m
  kubectl -n tokedex wait --for=delete pod --timeout=10m \
    -l app.kubernetes.io/instance=tokedex,app.kubernetes.io/component=gateway
  # With bundled Postgres, dump it; with managed Postgres, take an on-demand snapshot now instead.
  kubectl -n tokedex exec tokedex-postgresql-0 -- pg_dump -Fc -U postgres -d tokedex > "$backup/postgres.dump"
  # Take a Redis snapshot now if you need stored conversations to survive.
  kubectl -n tokedex apply -f volume-pod.yaml
  kubectl -n tokedex wait --for=condition=Ready pod/tokedex-volume --timeout=5m
  kubectl -n tokedex exec tokedex-volume -- tar -czf - -C /state . > "$backup/tokedex-data.tgz"
  kubectl -n tokedex delete pod tokedex-volume
  helm upgrade tokedex ./helm/tokedex -n tokedex -f release-values.yaml --wait --timeout 10m
)
```

Each run writes a new directory, `tokedex-backup-<time>`, and never overwrites an earlier backup. When a step fails, the rest do not run, and the gateway stays stopped: fix the cause, delete the incomplete directory, and run the commands again, or start the gateway with the last `helm upgrade` line.

`volume-pod.yaml` mounts the gateway's volume claim in a Pod that runs as root, so the archive keeps each file's owner and mode; a namespace that enforces the `restricted` Pod Security Standard refuses it. Set `image` to the image your release runs:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: tokedex-volume
spec:
  restartPolicy: Never
  containers:
    - name: shell
      image: tokedex/gateway:0.1.13
      command: ["sleep", "3600"]
      securityContext:
        runAsUser: 0
      volumeMounts:
        - name: state
          mountPath: /state
  volumes:
    - name: state
      persistentVolumeClaim:
        claimName: tokedex-data
```

You need: `kubectl` and `helm` access to the release, here `tokedex` in the namespace `tokedex` with the values it runs in `release-values.yaml`, a maintenance window, and private, encrypted storage: the archive holds the key that decrypts stored provider credentials. Skip the `pg_dump` line without bundled Postgres. Block client traffic first.

:::

## Backup contents

:::when platform=docker

With local storage, the volume holds accounts, API keys, gateway settings, the master key, stored provider credentials and their encryption key, spend, and traces. Conversations stored in local memory end when the gateway stops.

With `compose.self-host.yaml`, take the Postgres dump and all five volume archives together.

| State | Where it lives |
| --- | --- |
| Accounts, API keys, gateway settings, encrypted provider credentials, spend, traces and audit log | Postgres |
| Master key and other gateway state files | `state-data` |
| Key that decrypts stored provider credentials | `kek-data` |
| Password pepper when supplied by a file | `auth-data` |
| Spend waiting to be written to the ledger | `spend-unwritten` |
| Stored OpenAI Responses conversations and provider key cooldowns | `redis-data` |

For either backup, keep the original launch settings, including the Compose `.env` and any deployment overrides. Keep the original values of externally supplied credentials and keys in your secret store.

:::

:::when platform=kubernetes

Back up the database, volume claim and Secrets together. Include a Redis snapshot from the same maintenance window if you need to keep stored conversations. Turn on your managed Postgres's automated backups and point-in-time recovery.

| State | Where it lives |
| --- | --- |
| People, workspaces, API keys, settings, budgets, spend, traces and the audit log | Postgres; on the claim for a release without Postgres |
| Master key | Your secret manager. Supply `TOKEDEX_MASTER_KEY` through the gateway Secret for the first start or for rotation. The claim holds a copy at `master-key` when `secrets.saveMasterKey` is `true`. With the default `false`, check the claim and its backups for an old `master-key` file. Remove old copies after confirming you have the key in your secret manager. |
| Verifier root and fingerprint key | The gateway Secret; on the claim for a release without Postgres |
| Password pepper | `TOKEDEX_PASSWORD_PEPPER` in the gateway Secret; on the claim if the Secret has no such key |
| Key that encrypts stored provider credentials | `kek/credential-kek.json` on the claim, or your KMS key with `custody.mode: kms` |
| Spend not yet written to the database | `state/spend-unwritten` on the claim |
| Stored OpenAI Responses conversations and provider key cooldowns | Redis |

The claim is `tokedex-data` unless you set `persistence.existingClaim`. With every backup, record the chart revision, your values file, the image digest and every Secret the release names.

:::

## Restore into a clean place

:::when platform=docker

### Restore local storage

```bash
docker volume create tokedex-data-restore &&
  docker run --rm -i --network none -v tokedex-data-restore:/state alpine:3.20 \
    sh -c 'test -z "$(ls -A /state)" && tar -xzpf - -C /state' \
    < tokedex-backup/state.tgz &&
  docker run -d --name tokedex-gateway-restore -e PRODUCTION=1 \
    -p 127.0.0.1:4001:4000 \
    -v tokedex-data-restore:/home/node/.tokedex \
    "$(cat tokedex-backup/image-id)"
```

Use a new volume so the restore can run beside the original gateway. If the recorded image is absent from this host, use `tokedex/gateway:<release>`, with the release saved in `tokedex-backup/release`. Reapply externally supplied gateway settings and credentials from the same backup when you start it.

### Restore Postgres and Redis

Use the same gateway image and Compose file that took the backup. The recipe starts the image recorded in `image-id`, whatever `.env` names. If that image is absent from this host, set `TOKEDEX_GATEWAY_IMAGE` in the recipe to `tokedex/gateway:<release>` instead, with the release saved in `release`. Load your original Compose settings and credentials from the backup and your secret store. Use a new project name and a free loopback port so you can rehearse beside the original gateway.

```bash
(
  set -eu
  project=tokedex-restore
  backup=tokedex-shared-backup
  restore() { docker compose -p "$project" -f compose.self-host.yaml "$@"; }
  test -z "$(restore ps --all -q)"
  test -z "$(docker volume ls -q --filter "label=com.docker.compose.project=$project")"
  image=$(cat "$backup/image-id")
  test -n "$image"
  export TOKEDEX_GATEWAY_IMAGE="$image"
  for name in state-data kek-data auth-data spend-unwritten redis-data; do
    volume="${project}_${name}"
    docker volume create --label "com.docker.compose.project=$project" \
      --label "com.docker.compose.volume=$name" "$volume" > /dev/null
    docker run --rm -i --network none -v "$volume:/state" alpine:3.20 \
      sh -ec 'test -z "$(ls -A /state)" && tar -xzpf - -C /state' < "$backup/$name.tgz"
  done
  restore up --wait postgres redis
  restore exec -T postgres sh -ec '
    pg_restore --single-transaction --no-owner --no-acl -U "$POSTGRES_USER" -d "$POSTGRES_DB"
  ' < "$backup/postgres.dump"
  TOKEDEX_GATEWAY_PORTS=4001 TOKEDEX_PUBLIC_URL=http://127.0.0.1:4001 \
    TOKEDEX_DATABASE_MIGRATE=check TOKEDEX_SPEND_ALERTS_DELIVERY_INTERVAL_MS=0 \
    restore up --no-build --wait gateway
)
```

The new gateway listens on port `4001`, checks the restored schema, and keeps alert delivery off during the rehearsal. Use a fresh project if you need to start the restore again.

:::

:::when platform=kubernetes

Restore every part from the same backup, with the gateway version that took it, and keep clients away until the checks below pass. Restore beside the running release, never over it, so it stays your way back if the restore fails. [Upgrade](/gateway/upgrades) afterwards: an earlier version cannot always read state a later one wrote.

1. With managed Postgres, restore it into a new instance. With bundled Postgres, step 5 restores the dump into the new release's own Postgres. For stored conversations, restore Redis into a new instance from its matching snapshot. Start with empty Redis if you can discard those conversations and provider key cooldowns.
2. Create the namespace `tokedex-restore` and its Secrets from your secret manager. Keep the original gateway Secret values, including `TOKEDEX_MASTER_KEY`, `TOKEDEX_FINGERPRINT_KEY`, `TOKEDEX_VERIFIER_ROOT` and `TOKEDEX_PASSWORD_PEPPER` if set. Point the Postgres and Redis Secrets at the new instances; with bundled Postgres, create its Secret as for a new install.
3. In a copy of `release-values.yaml` named `restore-values.yaml`, set `publicUrl` and `ingress.host` to a restore address such as `gateway-restore.example.com`, and `ingress.tlsSecretName` to a TLS Secret for that hostname in `tokedex-restore`, as [HTTPS and reverse proxies](/gateway/https) shows. Install with no replicas:

   ```bash
   helm upgrade --install tokedex ./helm/tokedex -n tokedex-restore -f restore-values.yaml \
     --set replicaCount=0 --set autoscaling.enabled=false --set postgresql.migrationMode=check
   ```

4. Copy the archive into the new, empty claim:

   ```bash
   kubectl -n tokedex-restore apply -f volume-pod.yaml
   kubectl -n tokedex-restore wait --for=condition=Ready pod/tokedex-volume --timeout=5m
   kubectl -n tokedex-restore exec -i tokedex-volume -- tar -xzpf - -C /state < tokedex-backup-<time>/tokedex-data.tgz
   kubectl -n tokedex-restore delete pod tokedex-volume
   ```

5. With bundled Postgres, restore the dump into the new release's empty database, as the gateway's database user:

   ```bash
   kubectl -n tokedex-restore wait --for=condition=Ready pod/tokedex-postgresql-0 --timeout=5m
   kubectl -n tokedex-restore exec -i tokedex-postgresql-0 -- sh -ec 'PGPASSWORD="$POSTGRES_APP_PASSWORD" \
     pg_restore --single-transaction --no-owner --no-acl -h 127.0.0.1 -U tokedex -d tokedex' \
     < tokedex-backup-<time>/postgres.dump
   ```

6. Start the gateway:

   ```bash
   helm upgrade tokedex ./helm/tokedex -n tokedex-restore -f restore-values.yaml \
     --set postgresql.migrationMode=check --wait --timeout 10m
   ```

With `migrationMode: check`, a gateway whose schema does not match its image refuses to start and names the pending migrations. A release without Postgres skips the database restore and both `migrationMode` settings. To serve clients, set the production address back and run `helm upgrade` again.

With KMS custody, the restored release needs access to the original KMS key.

:::

## Check the restore

:::when platform=docker

```bash
export TOKEDEX_URL='http://127.0.0.1:4001'
curl -fsS "$TOKEDEX_URL/readyz"
```

:::

:::when platform=kubernetes

```bash
export TOKEDEX_URL='https://gateway-restore.example.com'
curl -fsS "$TOKEDEX_URL/readyz"
```

:::

```json
{"ok":true,"release":{"environment":"local"},"service":"tokedex"}
```

:::when platform=kubernetes

Check the `State backends` line from `kubectl -n tokedex-restore logs deployment/tokedex` to confirm which stores the gateway uses. Startup fails if it cannot decrypt a stored provider credential.

:::

List models with an API key that existed at the backup. `200` shows the restored key verifies. If you get `401`, check that the key was active at the time of the backup and that you restored the matching verifier root.

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$TOKEDEX_URL/v1/models" \
  -H "Authorization: Bearer $TOKEDEX_API_KEY"
```

```text
200
```

Sign in as an Owner and review **Workspaces**, **Members**, **API keys**, **Providers** and **Audit log**. Repeat every revocation and administrative change made since the backup before you let clients back in.

> **Important:** An old backup brings back sessions, API keys and permissions revoked since it was taken, and rewinds spend and budget counters.

## Recommendations

:::when platform=docker

- **Back up before every upgrade.** Restore the archive into a new volume if you need to go back to the earlier gateway version.
- **Keep the archive in private, encrypted storage.** It holds the keys that sign in as the owner and decrypt stored provider credentials.
- **Rehearse a restore before an upgrade.** Check that the restored gateway accepts an original API key and has the state you expect.

:::

:::when platform=kubernetes

- **Back up before every upgrade and after each change the database does not hold.** That is when you first store a provider credential and whenever you change the gateway's Secrets. A restore is the only way back from an upgrade, and those two changes are not in a database backup.
- **Rehearse a restore on a schedule and before each upgrade.** You find a missing part, such as a Secret, before you need it.
- **Keep the archive apart from the database snapshots.** It holds the key that decrypts the stored provider credentials, so a leaked database snapshot alone cannot open them.

:::

Next: [Upgrades and migrations](/gateway/upgrades), [Recover dashboard access](/gateway/recover-access) or [Troubleshooting](/gateway/troubleshooting).
