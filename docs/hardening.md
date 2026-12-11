# Security and hardening

Check these settings before a gateway serves production traffic. Each row says what to do and where the details are.

## Production checklist

| Control | What to do | Details |
| --- | --- | --- |
| HTTPS | Serve the dashboard and `/v1` over HTTPS, and set `TOKEDEX_PUBLIC_URL` to the exact browser origin | [HTTPS and reverse proxies](../docs-website/content/gateway/https.md) |
| Dashboard reach | Keep the dashboard on a private network or behind your own access control. It is an administrative console. | [Limit network exposure](#limit-network-exposure) |
| Proxy trust | List only your own proxies in `TOKEDEX_TRUSTED_PROXIES` | [Trust only the proxies you operate](../docs-website/content/gateway/https.md#trusted-proxies) |
| Master key | Keep it out of applications. Once people have accounts, use it only for recovery. | [Keep keys apart](#keep-keys-apart) |
| Master key on disk | Set `TOKEDEX_MASTER_KEY_SAVE=off`, and supply `TOKEDEX_MASTER_KEY` from your secret manager on the first start. The Helm chart does both; its default image, 0.1.1, does not read the setting and saves the key on the volume. | [Master key](#master-key) |
| API keys | Give each application its own key, limited to the models it needs, with a budget | [API keys](../docs-website/content/gateway/api-keys.md) |
| Admin keys | Give automation an admin key with the smallest preset that works, and an expiry | [Give a script an admin key](../docs-website/content/gateway/api-keys.md#give-a-script-an-admin-key) |
| Sign-in | Use single sign-on, and require it once it works | [Single sign-on](../docs-website/content/gateway/single-sign-on.md) |
| Provider credentials | Keep the key-encryption key in AWS KMS, or back it up apart from the database | [Deploy to production](../docs-website/content/gateway/deploy.md) |
| Shared keys | Keep the verifier root, fingerprint key and password pepper in a Secret, and back them up | [Shared state and replicas](self-host.md#share-keys-across-replicas) |
| Request size | Keep the default body limit unless your clients need more | [Limit request size](#limit-request-size) |
| Provider egress | Leave private-network access off unless a custom model needs it | [Control outbound requests](#control-outbound-requests) |
| Prompt text | Leave text capture off unless you need it for debugging | [Use request controls and protect content](../docs-website/content/gateway/recording-and-retention.md#keep-content-private) |
| Access | Restrict workspaces to the models and providers they need | [People and workspaces](../docs-website/content/gateway/people-and-workspaces.md) |
| Backups | Back up the database, the volume and the Secrets together | [Backup and restore](../docs-website/content/gateway/backup-restore.md) |

## Limit network exposure

| Deployment | Listens on | Reachable from |
| --- | --- | --- |
| Helm chart | Port 4000 in the Pod | Inside the cluster, through a `ClusterIP` Service, until you add an ingress |
| Docker Compose | `0.0.0.0` in the container | `127.0.0.1:4000` on the host |
| Node, store mode | `127.0.0.1:4000` | The same machine |
| Declarative mode | Every interface | Anyone who can reach the port. Restrict it with a firewall or a private network. |

The Helm chart also runs the gateway with these settings:

- As user and group 1000, never root, with a read-only root filesystem.
- With every Linux capability dropped, privilege escalation off and the `RuntimeDefault` seccomp profile.
- Without a mounted service account token or service links.
- With NetworkPolicies that admit only the gateway and its migration Job to the bundled Postgres and Redis, when `networkPolicy.bundledBackends` is `true` (the default). Your cluster's network plugin must enforce them.

Expose only the paths each audience needs. Clients need `/v1`. The dashboard, `/control` and `/observability` serve administrators.

## Master key

The gateway's configuration stores a verifier of the master key (`hmac1:v1:…`). Docker Compose and `npm start` also save the key itself in an owner-only `master-key` file in the gateway's state directory. Keep that file and any state backups private.

To keep the key off disk, set `TOKEDEX_MASTER_KEY_SAVE=off`. The gateway then never reads or writes the `master-key` file, and `master-key rotate` saves nothing. It needs `TOKEDEX_MASTER_KEY` only on the first start, which creates the store and its verifier, and to rotate the key. Without it, the first start refuses rather than generate a key it can't save. Later starts check sign-ins against the stored verifier and need no key, but they need the verifier root the store was made with, and refuse without it. A different `TOKEDEX_MASTER_KEY` on a later start replaces the master key. Check the state directory and its backups for a `master-key` file and delete it. The Helm chart sets `TOKEDEX_MASTER_KEY_SAVE=off` by default. The chart's default image, 0.1.1, does not read `TOKEDEX_MASTER_KEY_SAVE`: it saves the Secret's key as `master-key` on the volume at the first start.

| Start | Where the master key comes from |
| --- | --- |
| Helm chart | `TOKEDEX_MASTER_KEY` in the release's Secret |
| Docker Compose or `npm start` | `TOKEDEX_MASTER_KEY`, or a key the gateway generates on a new installation. With `TOKEDEX_MASTER_KEY_SAVE=off`, only `TOKEDEX_MASTER_KEY`, on the first start. |
| `tokedex-gateway` on a new installation, with no key set | The setup wizard generates a key, shows it once and stores its verifier |
| Declarative mode (`--config`) | You compute the verifier with `computeMasterKeyVerifier(masterKey, env)` from `@tokedex/gateway`, using the environment the gateway runs with, and put it in `server.masterKeyVerifier` |

## Keep keys apart

| Key | Give it to | Opens |
| --- | --- | --- |
| API key | Applications and coding agents | `/v1` only, for the models its key and workspace allow |
| Admin key | Automation | `/control` and `/observability`, within its permissions |
| Master key | The installation's owner | The dashboard and management endpoints. In store mode it is refused on `/v1`. |

The gateway stores verifiers for API and admin keys and shows each new key once. A provider credential can't use a name that starts with `TOKEDEX_`, so a stored credential never overrides the gateway's own settings. Error responses never repeat a key the client sent.

## Limit request size

The gateway refuses a `/v1` request body over 12,000,000 bytes with `413` and the code `request_too_large`, before it calls a provider and without reading past the limit. Inline images and files count after base64 encoding, which adds a third, so the default holds an 8 MiB file with room for the rest of the request.

| Setting | Effect | Default |
| --- | --- | --- |
| `TOKEDEX_MAX_REQUEST_BYTES` | The limit in bytes. A blank value counts as unset. | 12,000,000 |
| `server.maxRequestBytes` | The same, in a declarative configuration file. The environment variable wins. | 12,000,000 |

The value must be a positive whole number of bytes; any other value, `0` included, stops the gateway from starting. The gateway holds a request whole, in several copies, while it reads it and builds the provider call, so a higher limit raises the memory each replica needs.

Two other limits apply:

- **Your proxy's limit.** A reverse proxy or ingress enforces its own body limit first. NGINX allows 1 MiB unless you set `client_max_body_size`.
- **Stored conversations.** An OpenAI Responses conversation stored for `previous_response_id` is capped at 1.5 MB, inline files included. A larger one gets `413` with a message that says to send `"store": false`.

## Control outbound requests

A custom model on `localhost`, a private network or plain `http` is refused unless the gateway starts with `TOKEDEX_ALLOW_PRIVATE_NETWORK_ORIGINS=true`. A request can't change this setting. See [Connect your own model server](../docs-website/content/gateway/custom-models.md).

When a request names a document by URL, the gateway fetches public `https` URLs only.

If you route outbound traffic through an egress proxy or firewall, allow your providers' API hosts, your identity provider, your SMTP server and, for Slack alerts, `slack.com` and Slack's webhook hosts. Slack requests go out directly, not through a proxy set in the gateway's environment.
