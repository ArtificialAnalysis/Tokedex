---
title: Recover dashboard access
description: Get back into the dashboard after a refused address, a failed sign-in, a lost master key, password pepper, verifier root or key-encryption key, or unreadable configuration.
platforms: [kubernetes, docker]
---

# Recover dashboard access

Find the heading that matches what you see, and get back in without losing people, keys or settings.

:::when platform=kubernetes

The master key is in the gateway Secret:

```bash
kubectl -n tokedex get secret tokedex-keys \
  -o jsonpath='{.data.TOKEDEX_MASTER_KEY}' | base64 -d
```

:::

:::when platform=docker

The [quickstart](/gateway/quickstart) gateway stores its master key in the `master-key` file of its `gateway-data` volume and prints it in the start-up log. From the clone you started it in:

```bash
docker compose exec gateway cat /home/node/.tokedex/master-key
```

:::

You need: access to the gateway's [[platform kubernetes=release and its Secrets | docker=clone and its volume]]. Take a [backup](/gateway/backup-restore) before changing stored state.

## The dashboard refuses the address

The browser shows **This gateway does not answer to that address** (HTTP 421): the dashboard answers only at the gateway's public URL, or at `localhost` while none is set.

:::when platform=kubernetes

Set `publicUrl` in `release-values.yaml` to the URL you open (such as `https://gateway.example.com`) and `ingress.host` to its hostname, then run `helm upgrade`.

:::

:::when platform=docker

Open `http://127.0.0.1:4000` on the machine that runs the gateway. If `TOKEDEX_PUBLIC_URL` is set in your shell or `.env`, the dashboard answers only at that URL: update or remove it, then run `docker compose up -d`.

:::

Behind a proxy, pass the browser's `Host` header unchanged; see [HTTPS and reverse proxies](/gateway/https).

## A person cannot sign in

| Problem | Fix |
| --- | --- |
| Forgotten password | An administrator, or the master key, opens the person in **Members** and chooses **Danger zone → Create reset link**. The link works once, for an hour. |
| Identity provider outage | On the sign-in page, choose **Emergency sign-in with a password** (if enabled on the account), or **Use the master key**. |
| No Owner can sign in | Sign in with the master key. In **Members**, enable a disabled Owner and create a reset link. If no one holds the Owner role, choose **Create account** in the **Using master key** banner. |

Once anyone has an account, a master-key session ends after 15 minutes idle or one hour in total.

## The master key is lost or mismatched

If the master key is lost or refused, set a new one with every replica stopped: a gateway refuses a new key while another runs.

:::when platform=kubernetes

The active key is the `TOKEDEX_MASTER_KEY` the gateway last started with.

```bash
helm upgrade tokedex ./helm/tokedex -n tokedex -f release-values.yaml \
  --set replicaCount=0 --set autoscaling.enabled=false --wait --timeout 10m
kubectl -n tokedex wait --for=delete pod --timeout=10m \
  -l app.kubernetes.io/instance=tokedex,app.kubernetes.io/component=gateway
new_master_key=$(openssl rand -hex 32)
kubectl -n tokedex patch secret tokedex-keys --type merge \
  -p "{\"stringData\":{\"TOKEDEX_MASTER_KEY\":\"$new_master_key\"}}"
helm upgrade tokedex ./helm/tokedex -n tokedex -f release-values.yaml \
  --set replicaCount=1 --set autoscaling.enabled=false \
  --set podDisruptionBudget.enabled=false --wait --timeout 10m
helm upgrade tokedex ./helm/tokedex -n tokedex -f release-values.yaml --wait --timeout 10m
```

One replica adopts the new key first, then the release returns to its normal replica count and disruption budget.

:::

:::when platform=docker

Start the gateway once with a new `TOKEDEX_MASTER_KEY`, then read it from the volume:

```bash
TOKEDEX_MASTER_KEY="$(openssl rand -hex 32)" docker compose up -d --wait
docker compose exec gateway cat /home/node/.tokedex/master-key
```

The gateway saves the new key for later starts. If `.env` sets `TOKEDEX_MASTER_KEY`, update it there instead and run `docker compose up -d`.

:::

The start-up log reads:

```text
gateway: TOKEDEX_MASTER_KEY changed, so it is now the master key. The previous key no longer signs in.
```

The **Audit log** records the change. Store the new key before signing out, since the old one no longer works. A master key needs at least 32 characters and no access-key prefix such as `tokedex_ik_`.

## A password pepper is missing or wrong

The pepper keys every stored password.

:::when platform=kubernetes

It lives in `TOKEDEX_PASSWORD_PEPPER` in the gateway Secret or, if unset there, `auth/password-pepper.key` on the claim.

:::

:::when platform=docker

It lives in `auth/password-pepper.key` in the `gateway-data` volume.

:::

When it is missing or wrong, the gateway refuses to start with an error naming the pepper, or a replica answers password sign-ins with `503 pepper_mismatch`.

Restore it from the backup matching your state, identical on every replica. If it is lost for good, create a new pepper under the next version (`2:` plus 64 hex characters):

```bash
new_pepper="2:$(openssl rand -hex 32)"
```

:::when platform=kubernetes

Write it to `TOKEDEX_PASSWORD_PEPPER` in the gateway Secret with every replica stopped, then restart them as for the master key.

:::

:::when platform=docker

Write it to the pepper file with the gateway stopped, then start the gateway:

```bash
docker compose stop gateway
printf '%s\n' "$new_pepper" | docker compose run --rm --no-deps -T --entrypoint sh gateway \
  -c 'umask 077 && cat > /home/node/.tokedex/auth/password-pepper.key'
docker compose start gateway
```

:::

A new value under the lost version is refused. Every existing password stops working; create a reset link for each person.

## Rotate the password pepper

Keep the old pepper and add a new one under a higher version.

:::when platform=kubernetes

Set `TOKEDEX_PASSWORD_PEPPER` in the gateway Secret to both values (`1:<old-hex>,2:<new-hex>`) and restart every replica:

```bash
kubectl -n tokedex rollout restart deployment/tokedex
```

Until the rollout finishes, a password set on a restarted replica can fail on one that has not restarted yet.

:::

:::when platform=docker

With the gateway stopped, rewrite `auth/password-pepper.key` in the volume as two lines: `1:<old-hex>` and `2:<new-hex>`. A file with one bare key is version 1.

:::

New passwords use the highest version, and each person moves to it at their next sign-in. Remove the old entry only after no password uses it; a password under a removed version stops working.

## A verifier root or key-encryption key is lost

Restore both from the same backup as the state.

:::when platform=kubernetes

With Postgres, the verifier root is `TOKEDEX_VERIFIER_ROOT` in the gateway Secret; without Postgres, it is `auth/verifier-root.key` on the claim. The key-encryption key is `kek/credential-kek.json` on the claim, or your KMS key.

:::

:::when platform=docker

Both are files in the `gateway-data` volume: `auth/verifier-root.key` and `auth/credential-kek.json`.

:::

- **Verifier root lost:** A gateway using a file starts with a new one. Every API key and admin key then returns `401 invalid_api_key`, and the log reports that the master key changed. If lost for good, create the keys again.
- **Key-encryption key lost:** The gateway refuses to start with `Failed to open the stored credential "<NAME>"`. If lost for good, re-enter each named credential while the gateway is stopped.

:::when platform=kubernetes

With Postgres, a missing `TOKEDEX_VERIFIER_ROOT` leaves the Pod in `CreateContainerConfigError`; a different value acts as a new root. Re-enter a credential using [Run a gateway command while the gateway is stopped](#run-a-gateway-command-while-the-gateway-is-stopped), replacing `catalogue status` with:

```bash
kubectl -n tokedex exec -i deployment/tokedex -- \
  node /app/dist/cli.js keys set --name OPENAI_API_KEY --value-stdin < openai-key.txt
```

:::

:::when platform=docker

```bash
docker compose stop gateway
docker compose run --rm --no-deps -T gateway \
  keys set --name OPENAI_API_KEY --value-stdin < openai-key.txt
docker compose start gateway
```

:::

## Catalogue or configuration is unreadable

| The gateway | Fix |
| --- | --- |
| Starts and logs a `catalogue_rebuilt` event | Nothing: it replaced a damaged model catalogue with its own and kept the damaged copy, named in `backup`. |
| Stops, not ready: the catalogue upgrade needs approval | The start-up log shows the review and how to approve it; see [An upgrade stops or fails](/gateway/troubleshooting#an-upgrade-stops-or-fails). |
| Refuses to start: the catalogues are out of sync | Keep the gateway stopped and follow the start-up log. If a newer release wrote the stored catalogue, upgrade to that release or [go back to the earlier one](/gateway/troubleshooting#go-back-after-an-adopted-upgrade). |
| Refuses to start: `invalid configuration document` | Restore the gateway's configuration from your backup. |

## Run a gateway command while the gateway is stopped

:::when platform=kubernetes

Use this only when the gateway log or this guide tells you to. Approving a model catalogue change does not need it: see [Approve a catalogue change](/gateway/upgrades#approve-a-catalogue-change).

Swap the gateway process for `sleep`, run the command, then undo the swap and restore the release. Set `values` to the values file the release last ran.

```bash
values=release-values.yaml
kubectl -n tokedex patch deployment tokedex --type json -p '[
  {"op": "add", "path": "/spec/template/spec/containers/0/command", "value": ["sleep", "infinity"]},
  {"op": "remove", "path": "/spec/template/spec/containers/0/startupProbe"},
  {"op": "remove", "path": "/spec/template/spec/containers/0/readinessProbe"},
  {"op": "remove", "path": "/spec/template/spec/containers/0/livenessProbe"}
]'
kubectl -n tokedex scale deployment/tokedex --replicas=1
kubectl -n tokedex rollout status deployment/tokedex --timeout=5m
kubectl -n tokedex exec -i deployment/tokedex -- node /app/dist/cli.js catalogue status
kubectl -n tokedex scale deployment/tokedex --replicas=0
kubectl -n tokedex wait pod -l app.kubernetes.io/name=tokedex,app.kubernetes.io/instance=tokedex,app.kubernetes.io/component=gateway --for=delete --timeout=5m
kubectl -n tokedex patch deployment tokedex --type json \
  -p '[{"op": "remove", "path": "/spec/template/spec/containers/0/command"}]'
helm upgrade tokedex ./helm/tokedex -n tokedex -f "$values" --wait --timeout 10m
```

Scale to zero before undoing the swap so the gateway only starts via `helm upgrade` with the image in `$values`. Undo the swap before `helm upgrade`: the chart does not set `command`, so Helm leaves it in place. If `autoscaling` is enabled, first run `helm upgrade` with `--set autoscaling.enabled=false` so the autoscaler does not restart the gateway.

:::

:::when platform=docker

```bash
docker compose stop gateway
docker compose run --rm --no-deps gateway catalogue status
docker compose start gateway
```

:::

Replace `catalogue status` with any command from [Gateway commands](/gateway/commands). Commands that change state refuse while a gateway runs on the same state.

## Recommendations

- **Keep copies of the password pepper, verifier root and key-encryption key with your backups.** A restored copy keeps passwords, API keys and stored provider credentials working; a new one breaks them.
- **Keep at least two Owners, and give one emergency sign-in.** An absent Owner then needs no master key, and someone can sign in during an identity provider outage. Choose one the identity provider does not provision over [SCIM](/gateway/scim-provisioning): a provisioned person cannot have emergency sign-in.
- **Rotate the password pepper instead of replacing it.** Rotation keeps every password working; replacement invalidates them all.

Next: [Troubleshooting](/gateway/troubleshooting), [Backup and restore](/gateway/backup-restore) or [Single sign-on](/gateway/single-sign-on).
