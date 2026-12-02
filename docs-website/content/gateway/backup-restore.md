---
title: Backup and restore
description: Back up the gateway's state, restore it into a clean place, and check the result before clients return.
platforms: [kubernetes, docker]
---

# Backup and restore

Take one backup that brings back the whole gateway: its people, keys, settings, spend and the provider credentials it holds.

:::when platform=docker

```bash
umask 077
container=tokedex-gateway
volume=$(docker inspect --format '{{range .Mounts}}{{if and (eq .Type "volume") (eq .Destination "/home/node/.tokedex")}}{{.Name}}{{end}}{{end}}' "$container")
test -n "$volume" &&
  mkdir tokedex-backup &&
  docker inspect --format '{{.Image}}' "$container" > tokedex-backup/image-id &&
  docker stop "$container" &&
  docker run --rm --network none -v "$volume:/source:ro" alpine:3.20 \
    tar -czf - -C /source . > tokedex-backup/state.tgz &&
  docker start "$container"
```

Use this for a gateway with local storage started by the [Docker image quickstart](https://hub.docker.com/r/tokedex/gateway) or [Docker Compose quickstart](/gateway/quickstart). With Compose, run `docker compose ps --all -q gateway` from the project directory and use that container ID for `container`. The command discovers the actual volume name, including any Compose project prefix.

You need: Docker access to the container and its named volume, a maintenance window, and a fresh backup directory on private, encrypted storage. Block client traffic before you stop the container. The gateway restarts when the archive succeeds. If the backup fails after the container stops, run `docker start "$container"` to bring it back, then retry with a fresh backup directory.

:::

:::when platform=kubernetes

```bash
umask 077
helm upgrade tokedex ./helm/tokedex -n tokedex -f release-values.yaml \
  --set replicaCount=0 --set autoscaling.enabled=false --wait --timeout 10m
kubectl -n tokedex wait --for=delete pod --timeout=10m \
  -l app.kubernetes.io/instance=tokedex,app.kubernetes.io/component=gateway
# Take an on-demand snapshot of your managed Postgres now.
kubectl -n tokedex apply -f volume-pod.yaml
kubectl -n tokedex wait --for=condition=Ready pod/tokedex-volume --timeout=5m
kubectl -n tokedex exec tokedex-volume -- tar -czf - -C /state . > tokedex-data.tgz
kubectl -n tokedex delete pod tokedex-volume
helm upgrade tokedex ./helm/tokedex -n tokedex -f release-values.yaml --wait --timeout 10m
```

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
      image: tokedex/gateway:0.1.0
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

You need: `kubectl` and `helm` access to the release, here `tokedex` in the namespace `tokedex` with the values it runs in `release-values.yaml`, a maintenance window, and private, encrypted storage: the archive holds the key that decrypts stored provider credentials. Block client traffic first.

:::

## Backup contents

:::when platform=docker

The volume holds accounts, API keys, gateway settings, the master key, stored provider credentials and their encryption key, spend, and traces. Store the gateway's launch settings with the archive, including any Compose `.env` file and externally supplied credentials, so you can start the same gateway again. Stored OpenAI Responses conversations in local memory are lost when you stop the gateway.

:::

:::when platform=kubernetes

A complete backup is the database, the volume claim and the Secrets, taken together. Turn on your managed Postgres's automated backups and point-in-time recovery; the claim and the Secrets are what the gateway adds.

| State | Where it lives |
| --- | --- |
| People, workspaces, API keys, settings, budgets, spend, traces and the audit log | Postgres; on the claim for a release without Postgres |
| Master key | `TOKEDEX_MASTER_KEY` in the gateway Secret, with a copy at `master-key` on the claim |
| Verifier root and fingerprint key | The gateway Secret; on the claim for a release without Postgres |
| Password pepper | `TOKEDEX_PASSWORD_PEPPER` in the gateway Secret; on the claim if the Secret has no such key |
| Key that encrypts stored provider credentials | `kek/credential-kek.json` on the claim, or your KMS key with `custody.mode: kms` |
| Spend not yet written to the database | `state/spend-unwritten` on the claim |
| Stored OpenAI Responses conversations and provider key cooldowns | Redis |

The claim is `tokedex-data` unless you set `persistence.existingClaim`. With every backup, record the chart revision, your values file, the image digest and every Secret the release names.

:::

## Restore into a clean place

:::when platform=docker

```bash
docker volume create tokedex-data-restore &&
  docker run --rm -i --network none -v tokedex-data-restore:/state alpine:3.20 \
    sh -c 'test -z "$(ls -A /state)" && tar -xzpf - -C /state' \
    < tokedex-backup/state.tgz &&
  docker run -d --name tokedex-gateway-restore \
    -p 127.0.0.1:4001:4000 \
    -v tokedex-data-restore:/home/node/.tokedex \
    "$(cat tokedex-backup/image-id)"
```

Use a new volume so the restore can run beside the original gateway. The command starts an isolated test container for both Docker and Compose backups. If the recorded image is absent from this host, use the same image version from your original launch settings. Reapply any externally supplied gateway settings and credentials from the same backup when you start it.

:::

:::when platform=kubernetes

Restore every part from the same backup, with the gateway version that took it, and keep clients away until the checks below pass. Restore beside the running release, never over it, so it stays your way back if the restore fails. [Upgrade](/gateway/upgrades) afterwards: an earlier version cannot always read state a later one wrote.

1. Restore the database into a new instance from the snapshot, and create a Redis instance.
2. Create the namespace `tokedex-restore` and its Secrets from your secret manager. The gateway Secret must hold the original `TOKEDEX_MASTER_KEY`, `TOKEDEX_FINGERPRINT_KEY`, `TOKEDEX_VERIFIER_ROOT` and `TOKEDEX_PASSWORD_PEPPER`; point the Postgres and Redis Secrets at the new instances.
3. In a copy of `release-values.yaml` named `restore-values.yaml`, set `publicUrl` and `ingress.host` to a restore address such as `gateway-restore.example.com`, and `ingress.tlsSecretName` to a TLS Secret for that hostname in `tokedex-restore`, as [HTTPS and reverse proxies](/gateway/https) shows. Install with no replicas:

   ```bash
   helm upgrade --install tokedex ./helm/tokedex -n tokedex-restore -f restore-values.yaml \
     --set replicaCount=0 --set autoscaling.enabled=false --set postgresql.migrationMode=check
   ```

4. Copy the archive into the new, empty claim:

   ```bash
   kubectl -n tokedex-restore apply -f volume-pod.yaml
   kubectl -n tokedex-restore wait --for=condition=Ready pod/tokedex-volume --timeout=5m
   kubectl -n tokedex-restore exec -i tokedex-volume -- tar -xzpf - -C /state < tokedex-data.tgz
   kubectl -n tokedex-restore delete pod tokedex-volume
   ```

5. Start the gateway:

   ```bash
   helm upgrade tokedex ./helm/tokedex -n tokedex-restore -f restore-values.yaml \
     --set postgresql.migrationMode=check --wait --timeout 10m
   ```

With `migrationMode: check`, a gateway whose schema does not match its image refuses to start and names the pending migrations. A release without Postgres skips step 1 and both `migrationMode` settings. To serve clients, set the production address back and run `helm upgrade` again.

With KMS custody, the restored release needs access to the original KMS key. Stored OpenAI Responses conversations survive only with a restored Redis.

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
