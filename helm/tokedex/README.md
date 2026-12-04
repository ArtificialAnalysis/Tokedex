# Tokedex gateway Helm chart

Deploy the TypeScript self-hosted gateway and dashboard to Kubernetes. The
default deployment has one gateway, a persistent volume, and a private
ClusterIP Service. Choose PostgreSQL and Redis independently.

| Backend | Embedded behavior when disabled | Available alternatives |
| --- | --- | --- |
| PostgreSQL | Configuration, audit and SQLite on the gateway volume | A bundled StatefulSet with its own volume, or an external PostgreSQL endpoint |
| Redis | Routing health in memory. Continuation uses PostgreSQL when enabled and memory otherwise. | A bundled StatefulSet with its own volume, or an external Redis endpoint |

Use Kubernetes 1.32 or later, a Helm client compatible with your cluster, and
a StorageClass or pre-provisioned volumes. The chart uses standard Kubernetes
resources and supports Helm 3 and 4.

## Install

From the repository root, install into your current Kubernetes context. The
chart pulls the public `tokedex/gateway:0.1.1` image from Docker Hub,
which supports Linux AMD64 and ARM64.

```bash
kubectl create namespace tokedex
tokedex_master_key=$(openssl rand -hex 32)
printf 'TOKEDEX_MASTER_KEY=%s\n' "$tokedex_master_key" \
  | kubectl -n tokedex create secret generic tokedex-keys --from-env-file=/dev/stdin

helm upgrade --install tokedex ./helm/tokedex \
  --namespace tokedex \
  --set secrets.existingSecret=tokedex-keys \
  --wait --timeout 10m

helm test tokedex --namespace tokedex
kubectl -n tokedex port-forward svc/tokedex 4000:4000
```

Open <http://127.0.0.1:4000> and sign in with the value of `tokedex_master_key`
from your shell.

## Choose the image and credentials

Set `image.tag` to select another published release. To use your own image,
set `image.repository` and `image.tag`, or set `image.repository` and
`image.digest` to pin an immutable build. `image.digest` takes precedence when
both are present. For a private registry, set `imagePullSecrets` to a list of
`{ name: ... }` objects referring to pull Secrets in the release namespace.
The same list applies to bundled backends when you mirror their images.

Create the Secret named by `secrets.existingSecret` in the release namespace.
Keep the following keys stable across upgrades and pod replacements.

| Secret key | Required when | Format |
| --- | --- | --- |
| `TOKEDEX_MASTER_KEY` | Always | Private control-plane token. `openssl rand -hex 32` generates a suitable value. |
| `TOKEDEX_FINGERPRINT_KEY` | PostgreSQL is enabled | 64 hex characters |
| `TOKEDEX_VERIFIER_ROOT` | PostgreSQL is enabled | 64 hex characters |
| `TOKEDEX_PASSWORD_PEPPER` | PostgreSQL is enabled | 64 lowercase hex characters or a versioned pepper ring |

Generate each shared key independently. In embedded mode the gateway keeps its
generated auth material on the gateway volume. Keep provider credentials and
SMTP or KMS secrets in separate Kubernetes Secrets and reference them in
`extraEnv` using `valueFrom.secretKeyRef`. Use `extraEnv` for non-secret gateway
settings such as `TOKEDEX_DATABASE_SCHEMA`, `TOKEDEX_DATABASE_POOL_MAX` or
`TOKEDEX_REDIS_KEY_PREFIX`. See the [shared-state environment variables](../../docs/self-host.md#environment-variables).

## Enable bundled or external backends

For bundled PostgreSQL, create a Secret with keys `admin-password` and
`password` for the `postgres` administrator and `tokedex` application role.
The application role owns the `tokedex` database. For bundled Redis, create a
Secret with the `password` key. Use distinct URI-unreserved application
passwords using letters, digits, `-`, `.`, `_` or `~`. PostgreSQL initialization
applies its passwords on an empty data volume. For an existing volume, change
the database role passwords separately from updating the Secret.

```yaml
postgresql:
  mode: bundled
  bundled:
    secretName: tokedex-postgres
redis:
  mode: bundled
  bundled:
    secretName: tokedex-redis
```

Both bundled services stay inside the cluster. The chart adds backend ingress
NetworkPolicies when `networkPolicy.bundledBackends` is enabled. Enforcement
depends on the cluster's networking plugin. Bundled Redis uses authentication,
append-only persistence, and `noeviction`. For database failover, backend TLS,
or managed backups, configure external endpoints.
On a fresh install, the gateway may restart until bundled services are ready.

For external mode, create a Secret per endpoint in the release namespace. Put
the complete connection string in its `url` key, or set the corresponding
`external.secretKey` to a different key. Percent-encode credentials where the
URL requires it. Configure PostgreSQL TLS in its connection string and use
`rediss://` for TLS Redis. Use a Redis endpoint that supports the standalone
protocol, scripts, persistence and `noeviction`. Mount private CA certificates
with `extraVolumes` and `extraVolumeMounts` where required.

```yaml
postgresql:
  mode: external
  external:
    secretName: managed-postgres
redis:
  mode: external
  external:
    secretName: managed-redis
```

Combine `bundled`, `external`, and `disabled` as needed. PostgreSQL alone
stores continuations and leaves routing health per replica. Redis alone stores
continuations and fleet health while configuration and user management stay
embedded, so that setup runs one gateway replica. Keep each deployment's Redis
prefix distinct when sharing an endpoint. Changing the backend mode requires a
planned data cutover. Installing a different mode does not copy existing data.

## Configure storage, replicas and ingress

- **Storage.** The gateway claim is 1 GiB by default. Bundled PostgreSQL and
  Redis each get a `ReadWriteOnce` claim, with defaults of 8 GiB and 4 GiB.
  Set the relevant `persistence.storageClass` and `persistence.size` before
  install. A bound claim's StorageClass and access mode are fixed. Check your
  StorageClass for expansion support before increasing capacity. For a bundled
  backend, expand the PVC directly when supported. Kubernetes treats the
  StatefulSet's claim template as immutable. `null`
  selects the cluster default StorageClass. An empty string
  selects storage provisioned without a StorageClass. To reuse a gateway claim,
  set `persistence.existingClaim`. Provision storage writable by gateway UID/GID
  1000 and by UID/GID 999 for the bundled database and Redis volumes. A driver
  that honors `fsGroup` can supply the required group access. The gateway does
  not need to own the claim's root directory. When another user owns it, the
  gateway keeps its secret files `0600` in `0700` directories and logs once that
  it could not make the root directory owner-only.
- **Replicas.** To run multiple replicas, enable PostgreSQL and set
  `persistence.accessMode: ReadWriteMany` with a compatible StorageClass or
  claim. The volume holds unwritten spend and, in file custody mode, the key
  that decrypts stored provider credentials. File custody requires a filesystem
  supporting Unix permissions, hard links and `fsync`. The gateway creates its
  private custody directory inside the mounted volume. Single-replica RWO
  deployments use `Recreate` and briefly stop serving during a rollout. For
  single-pod access enforced across manual pod replacements as well, use
  `persistence.accessMode: ReadWriteOncePod` with a compatible CSI driver.
- **Custody.** For AWS KMS, set `custody.mode: kms` and `custody.kmsKeyId`.
  Supply `TOKEDEX_KEK_KMS_REGION` and the AWS credentials required by the
  [gateway custody implementation](../../docs/credential-custody.md#kms-aws)
  through `extraEnv`. The gateway volume still preserves unwritten spend.
- **Scaling.** Use `replicaCount` for fixed capacity or `autoscaling` for CPU
  autoscaling. Autoscaling requires the Kubernetes resource metrics API and a
  gateway CPU request. For two or more serving replicas, enable
  `podDisruptionBudget` if needed and set `minAvailable` below the minimum
  replica count. Configure `resources`, `nodeSelector`, `tolerations`,
  `affinity` and `topologySpreadConstraints` for your cluster and workload.
  To spread replacement Pods across nodes during rolling updates, match the
  release's gateway Pods in the spread constraint and include
  `pod-template-hash` in `matchLabelKeys` so the scheduler counts each
  Deployment revision separately. See
  [Kubernetes topology spread constraints](https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/#spread-constraint-definition).
- **HTTPS.** To use a pre-installed Ingress controller, set `ingress.enabled`,
  `ingress.className`, `ingress.host` and `ingress.tlsSecretName`. Set
  `publicUrl` to the exact browser origin, `https://` followed by `ingress.host`,
  without a trailing slash. Use `ingress.annotations` to configure controller
  behavior for streamed responses, request sizes and timeouts. Restrict
  dashboard access, preserve the original Host header and configure
  `TOKEDEX_TRUSTED_PROXIES` for your proxy peers. See the [HTTPS and reverse
  proxies guide](../../docs-website/content/gateway/https.md).

With PostgreSQL already enabled, add replicas using an existing RWX claim.

```yaml
replicaCount: 2
persistence:
  existingClaim: gateway-shared
  accessMode: ReadWriteMany
```

To expose the gateway through a private Ingress, use your controller's class
and a TLS Secret that covers the host.

```yaml
publicUrl: https://gateway.example.com
ingress:
  enabled: true
  className: private
  host: gateway.example.com
  tlsSecretName: gateway-tls
```

See [values.yaml](values.yaml) for the full set of options.

Keep operator values files outside the chart directory. Apply your values with
`helm upgrade --install tokedex ./helm/tokedex -n
tokedex -f release-values.yaml --wait --timeout 10m`. With the default names the
gateway Service is `tokedex` and the backend Services are
`tokedex-postgresql` and `tokedex-redis`. `/healthz` checks liveness and
`/readyz` reports that the gateway initialized and is serving. Verify the
backend services and any configured provider separately.

## Migrate and upgrade

The default `postgresql.migrationMode: auto` runs pending migrations during
gateway boot under the database's migration locks. To run migrations in a
separate operation, use `postgresql.migrationMode: check` and back up the
database, custody material and gateway volume before upgrading. The following
maintenance rollout pauses serving while the candidate image applies its schema.
`current.yaml` and `next.yaml` are the full values files for the running and
candidate versions.

For a first install, use `helm upgrade --install` with `next.yaml`,
`replicaCount=0` and `autoscaling.enabled=false`. Omit `--wait`. A new claim
using a [WaitForFirstConsumer StorageClass](https://kubernetes.io/docs/concepts/storage/storage-classes/#volume-binding-mode)
stays pending until the migration Job uses it. Wait for any bundled backend
StatefulSets to become ready, then run the migration Jobs below.

For an existing release, stop the gateway Pods before running the Jobs.

```bash
helm upgrade tokedex ./helm/tokedex -n tokedex -f current.yaml \
  --set replicaCount=0 --set autoscaling.enabled=false --wait --timeout 10m
kubectl -n tokedex wait --for=delete pod --timeout=10m \
  -l app.kubernetes.io/instance=tokedex,app.kubernetes.io/component=gateway
```

```bash
(
  set -o pipefail
  for action in apply check; do
    migration=$(helm template tokedex ./helm/tokedex -n tokedex -f next.yaml \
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
)
```

Wait for both Jobs to succeed before restoring replicas. After a failure, inspect
the Job logs before continuing.

```bash
helm upgrade tokedex ./helm/tokedex -n tokedex -f next.yaml \
  --set postgresql.migrationMode=check --wait --timeout 10m
helm test tokedex -n tokedex
```

Keep the migration mode in the ongoing values. Helm rollback changes Kubernetes
resources. Use the [upgrade and recovery procedure](../../docs-website/content/gateway/upgrades.md)
for database changes.

A new image whose catalogue differs from the stored one adopts it at startup when
the review finds nothing to stop on, and keeps the replaced catalogue as
`<catalogue>.replaced-<hash>`. Set `catalogue.upgrade: review` to approve every
catalogue upgrade with `catalogue preview` and `catalogue apply`. Going back to
the earlier image after an adoption needs that catalogue put back first; see
[Go back after an adopted upgrade](../../docs-website/content/gateway/upgrades.md#go-back-after-an-adopted-upgrade).

## Retain and recover data

Helm uninstall leaves the chart-created gateway claim and StatefulSet volume
claims in the namespace. Operator-provided claims and Secrets remain under
their operator's lifecycle. With the default release name, `kubectl -n tokedex
get pvc` lists `tokedex-data` and, when bundled, `data-tokedex-postgresql-0`
and `data-tokedex-redis-0`. Back up those claims, the application and backend
Secrets, and any managed data before removing a namespace or replacing storage.
See [backup and restore](../../docs-website/content/gateway/backup-restore.md)
for the state that must be recovered together.

The chart sets `PRODUCTION=true` so the gateway startup banner shows the master-key
location without printing the key. Local containers print the key only when both
`CI` and `PRODUCTION` are unset or empty.
