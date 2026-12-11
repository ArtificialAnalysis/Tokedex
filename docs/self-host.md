# Shared state and replicas

Look up what Postgres and Redis hold, the variables that connect them, and what every replica must share. To install a production release with managed Postgres and Redis, follow [Run in production on Kubernetes](../docs-website/content/gateway/deploy.md).

## What each store holds

Without Postgres or Redis the gateway keeps its state in files on its volume, which serves one replica. `TOKEDEX_DATABASE_URL` selects Postgres and `TOKEDEX_REDIS_URL` selects Redis. Set both to run several replicas.

| Postgres | Redis | Configuration, people, keys, budgets, spend and audit log | Traces | Provider key cooldowns | Stored OpenAI Responses conversations |
| --- | --- | --- | --- | --- | --- |
| Off | Off | Files on the volume | SQLite on the volume | Each replica alone | Memory |
| On | Off | Postgres | Postgres | Each replica alone | Postgres |
| Off | On | Files on the volume | SQLite on the volume | Shared across replicas | Redis |
| On | On | Postgres | Postgres | Shared across replicas | Redis |

With Postgres and no Redis, or Redis and no Postgres, the gateway prints a warning at startup. Redis without Postgres keeps configuration on one volume, so it runs one replica.

Shared provider key cooldowns mean a key that one replica cools, after a provider's retry-after or a refusal of the key, is skipped on every replica until the cooldown ends. Only a provider with [several keys](../docs-website/content/gateway/provider-credentials.md#give-one-provider-several-keys) has keys that cool. Without Redis, each replica cools keys on its own traffic.

## Environment variables

### Connect the stores

| Variable | Purpose | Default |
| --- | --- | --- |
| `TOKEDEX_DATABASE_URL` | Postgres connection string, `postgres://` or `postgresql://`. Percent-encode a password that contains URL-reserved characters. | Unset: files on the volume |
| `TOKEDEX_DATABASE_SCHEMA` | Schema the gateway creates and searches first | `public` |
| `TOKEDEX_DATABASE_POOL_MAX` | Connections per replica | The driver's default |
| `TOKEDEX_DATABASE_MIGRATE` | `auto` applies pending migrations at startup. `check` and `off` apply none and refuse to start while any are pending. | `auto` |
| `TOKEDEX_CATALOGUE_UPGRADE` | `auto` adopts a newer image's catalogue at startup when its review finds nothing to stop on, and saves the replaced one. `review` stops on every catalogue upgrade until it is approved, with `TOKEDEX_CATALOGUE_ACKNOWLEDGE` or `catalogue apply`. See [What happens to the model catalogue](../docs-website/content/gateway/upgrades.md#what-happens-to-the-model-catalogue). | `auto` |
| `TOKEDEX_CATALOGUE_ACKNOWLEDGE` | Approves one catalogue upgrade that stopped for review: set it to the review digest the gateway printed (`sha256:…`). Startup adopts the upgrade when its review has exactly this digest, as `catalogue apply --acknowledge` would. Any other change has another digest, so a stale value applies nothing. With Docker Compose, run `docker compose up -d` after setting it: a restart keeps the container's old environment. | Unset |
| `TOKEDEX_CATALOGUE_RECOVERY_SIGNIN` | `on` lets an Owner sign in to the listener the gateway serves while it is stopped for a catalogue review, and approve that review in the browser. `off` keeps that listener to health and readiness only. | `on` |
| `TOKEDEX_REDIS_URL` | Redis connection string, `redis://` or `rediss://` for TLS | Unset: memory on each replica |
| `TOKEDEX_REDIS_KEY_PREFIX` | Prefix for every key the gateway writes. Give each gateway that shares a Redis its own. | `tokedex:` |

A variable that has no effect without its store, such as `TOKEDEX_DATABASE_SCHEMA` without a database, is reported once at startup.

### Tune replicas

| Variable | Purpose | Default |
| --- | --- | --- |
| `TOKEDEX_CONFIG_POLL_INTERVAL_MS` | How often a replica reads changes another replica made, in milliseconds. A key disabled or revoked on one replica keeps working on the others for up to this long. With Postgres, `0` and values above `2147483647` refuse to start. | `2000` |
| `TOKEDEX_HEALTH_SYNC_INTERVAL_MS` | How often a replica publishes its provider key cooldowns to Redis and reads the others', in milliseconds. At most `2147483647`. | `250` |
| `TOKEDEX_REPLICA_ID` | The replica's name in health and audit records. The Helm chart sets it to the Pod name. | `<host>:<process id>:<random>` |

### Size stored conversations

The gateway stores an OpenAI Responses conversation for `previous_response_id` when a request sets `store: true`. These limits apply with or without Postgres and Redis, and count across every replica when the conversations are shared.

| Variable | Purpose | Default |
| --- | --- | --- |
| `TOKEDEX_CONTINUATION_TTL_SECONDS` | How long a stored conversation lasts | `86400` (one day) |
| `TOKEDEX_CONTINUATION_MAX_RECORDS` | Stored conversations across every key | `65536` |
| `TOKEDEX_CONTINUATION_MAX_RECORDS_PER_OWNER` | Stored conversations for one key | `4096` |
| `TOKEDEX_CONTINUATION_MAX_BYTES` | Bytes across every key | 1 GiB |
| `TOKEDEX_CONTINUATION_MAX_BYTES_PER_OWNER` | Bytes for one key | 64 MiB, or a quarter of `TOKEDEX_CONTINUATION_MAX_BYTES` if that is smaller |

Each value is a positive whole number. When a key reaches a limit, the gateway removes that key's conversations that expire soonest to make room, and leaves other keys' conversations alone. A request that continues a removed conversation is refused the same way as an expired one, before any provider is called.

Each write in progress holds up to 1.5 MB of its key's byte limit until it finishes, so the default per-key limit allows at least 44 tool turns in flight at once. Raise `TOKEDEX_CONTINUATION_MAX_BYTES_PER_OWNER` for a key that many sessions share at once.

### Size Gemini file storage

Google's Gemini SDK uploads files through the gateway into the Google project behind the gateway's own Google key, which every key shares. Each key sees only the files it uploaded, and is held to these limits; an upload in progress counts at the size it declared. Google deletes a file 48 hours after its upload. With Postgres the record of who owns each file is shared by every replica; without it each replica keeps its own, and a restart forgets it.

| Variable | Purpose | Default |
| --- | --- | --- |
| `TOKEDEX_FILES_MAX_FILES_PER_KEY` | Files one key may hold at once | `1000` |
| `TOKEDEX_FILES_MAX_BYTES_PER_KEY` | Bytes one key may hold at once | 2 GiB |

### Keep spend and audit records

| Variable | Purpose | Default |
| --- | --- | --- |
| `TOKEDEX_STATE_DIR` | Absolute path of the gateway's state directory, which holds the saved master key | `~/.tokedex`; `/home/node/.tokedex` in the container |
| `TOKEDEX_MASTER_KEY_SAVE` | `on` (or `1`, `true`, `yes`) saves the master key as `master-key` in the state directory. `off` (or `0`, `false`, `no`) never reads or writes that file, and needs `TOKEDEX_MASTER_KEY` only on the first start and to rotate the key. See [Master key](hardening.md#master-key). | `on`; `off` in the Helm chart |
| `TOKEDEX_SPEND_SPILL_DIR` | Where the gateway keeps spend on disk when it cannot write to the ledger yet. Replicas can share one directory. | `~/.tokedex/spend-unwritten`; with Postgres, `~/.tokedex/state/spend-unwritten` |
| `TOKEDEX_CONTROL_JOURNAL_MAX_AGE_SECONDS` | How long Postgres keeps audit log entries | 30 days |
| `TOKEDEX_CONTROL_JOURNAL_MAX_EVENTS` | How many audit log entries Postgres keeps | No limit |

On restart, the gateway replays spend it already saved to this directory. A hard crash can lose recent settlements still in memory, including while a ledger write is pending. Mount the directory on persistent storage so the files survive container replacement. [Spend recovery details](user-management/README.md#7-budgets-and-limits)

## Share keys across replicas

Every replica must check keys, record audit entries and open stored provider credentials with the same keys. Generate each once and give the same value to every replica.

| Variable | Holds | Format |
| --- | --- | --- |
| `TOKEDEX_VERIFIER_ROOT` | The root every master key, API key, admin key and session is checked against | 64 lowercase hexadecimal characters |
| `TOKEDEX_FINGERPRINT_KEY` | The key that identifies callers in audit and trace records without storing their keys | 64 lowercase hexadecimal characters |
| `TOKEDEX_PASSWORD_PEPPER` | The key every dashboard password is hashed with | 64 lowercase hexadecimal characters, or `<version>:<hex>` entries separated by commas |
| `TOKEDEX_KEK_DIR` or `TOKEDEX_KEK_CUSTODY=kms` | The key-encryption key that opens stored provider credentials: a directory every replica mounts, or an AWS KMS key | A path, or `kms` with `TOKEDEX_KEK_KMS_KEY_ID` |

`openssl rand -hex 32` generates a value for each of the first three. With Postgres and no value set, the gateway creates the verifier root and fingerprint key in its state directory, and the password pepper in its `auth` directory; every replica must then mount the same directory. With Postgres and the `file` tier, the gateway refuses to start until `TOKEDEX_KEK_DIR` is set.

The Helm chart reads `TOKEDEX_VERIFIER_ROOT`, `TOKEDEX_FINGERPRINT_KEY` and `TOKEDEX_PASSWORD_PEPPER` from the gateway Secret, and keeps the KEK on the shared volume claim. See [Recover dashboard access](../docs-website/content/gateway/recover-access.md) for what to do when one is lost.

### Rotate the password pepper

A gateway that finds passwords in its store but no pepper refuses to start, rather than reject every password. The store records each pepper version, so a replica started with a different key under a recorded version refuses to start too.

To rotate the pepper, add an entry under a higher version and keep the old one: `1:<old-hex>,2:<new-hex>`. New passwords use the highest version, and each person moves to it at their next sign-in. If a pepper is lost, set a new key under a version above every recorded one, such as `2:<hex>`. Every password made with the lost pepper stops working, and each person needs a reset link from a master-key session.

### Prepare the volume

The gateway runs as user and group 1000. It creates the KEK file with mode `0600` in a `0700` directory the first time you store a provider credential, and writes unwritten spend only during a store outage. A directory it cannot write fails then, on a replica that otherwise looks healthy, so make the volume writable by user 1000 before you start. On Kubernetes, the chart sets `fsGroup: 1000`. The gateway does not need to own the volume's root directory.

## Check readiness

| Endpoint | Answers | Status |
| --- | --- | --- |
| `GET /healthz` | That the process is running | Always `200` |
| `GET /readyz` | That every configured Postgres and Redis answers, checked on every call with a one-second limit | `200` when all answer, `503` otherwise |

Neither endpoint needs a key. Check readiness:

```bash
curl -sS "$TOKEDEX_URL/readyz"
```

```json
{"ok":false,"release":{"environment":"local"},"service":"tokedex","unavailable":["redis"]}
```

`unavailable` names each store that did not answer. The gateway returns to `200` when the store recovers, without a restart. `/readyz` checks that each store accepts a connection; it does not check disk space, the schema or providers. Without Postgres or Redis it returns `200` once the gateway is serving.

The Helm chart uses `/readyz` for its startup and readiness probes and `/healthz` for its liveness probe. For other health signals, see [Check storage and service health](../docs-website/content/gateway/recording-and-retention.md#check-that-recording-works).

## Apply database migrations

| Command | Effect |
| --- | --- |
| `tokedex-gateway migrate` | Applies pending migrations to `TOKEDEX_DATABASE_URL` |
| `tokedex-gateway migrate --check` | Exits non-zero when migrations are pending |

Migrations run under a database lock, so replicas that start together apply them once. To make migrations an explicit step of each upgrade, set `TOKEDEX_DATABASE_MIGRATE=check`, or `postgresql.migrationMode: check` in the Helm chart. See [Migrations with several replicas](../docs-website/content/gateway/migrations.md).

The gateway does not copy file-based state into Postgres when you add `TOKEDEX_DATABASE_URL`. Choose the stores before the first install.

## Redis requirements

- Set `maxmemory-policy noeviction`. Every key the gateway writes is live state: an evicted conversation breaks a tool loop, and an evicted cooldown sends traffic back to a provider key that was cooling.
- Turn persistence on, so a Redis restart keeps stored conversations.
- Use a standalone Redis endpoint that supports scripts.
- Make Redis reachable before the gateway starts. While Redis is down, stored conversations are unavailable and `/readyz` returns `503`.

The Helm chart's bundled Redis uses authentication, append-only persistence and `noeviction`. For a managed Redis, set these on the service.

## Map the settings to the Helm chart

| Setting | Helm value |
| --- | --- |
| Postgres | `postgresql.mode: external` and a Secret named in `postgresql.external.secretName`, with the URL in its `url` key |
| Redis | `redis.mode: external` and a Secret named in `redis.external.secretName`, with the URL in its `url` key |
| `TOKEDEX_DATABASE_MIGRATE` | `postgresql.migrationMode` |
| `TOKEDEX_CATALOGUE_UPGRADE` | `catalogue.upgrade` |
| `TOKEDEX_CATALOGUE_ACKNOWLEDGE` | `catalogue.acknowledge` |
| `TOKEDEX_MASTER_KEY_SAVE` | `secrets.saveMasterKey`: `false` (the default) sets `off`, `true` sets `on` |
| Verifier root, fingerprint key and password pepper | Keys of the Secret named in `secrets.existingSecret` |
| KEK | `custody.mode: file` keeps it on the volume claim; `custody.mode: kms` with `custody.kmsKeyId` uses AWS KMS |
| Several replicas | `replicaCount` or `autoscaling`, with Postgres and `persistence.accessMode: ReadWriteMany` |
| Any other variable on this page | `extraEnv` |

## Try shared state locally

The repository's `compose.self-host.yaml` runs one gateway with Postgres and Redis on one machine, to try shared state before you deploy it.
